import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { FileError } from '@earendil-works/pi-durable/env'
import { errorMessageOf, HelmxError, isAbsoluteTargetPath, targetPathShape } from '@helmx/protocol'
import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { ExecutionTargetPort } from './execution-ports.js'
import { MAX_ARTIFACT_BYTES, detectWorkspaceFileMime } from '../services/index.js'
import { isTildePath, targetPlatformForNode } from './target-platform.js'
import { artifactOpenFlags, readArtifactBytesFromHandle } from './tools/artifact-tools.js'
import { basenameForShape } from './tools/file-env.js'
import { resolveTargetPath, isStrictlyInsideRoot, nodePathForShape } from './tools/target-path.js'

export type ConversationFileReadScope = 'workspace' | 'node'

export interface ConversationFileContent {
  bytes: Uint8Array
  mimeType: string
  name: string
  resolvedPath: string
  insideCwd: boolean
  workspacePath?: string
}

export interface ReadWorkspaceFileDeps {
  expectedResolvedPath?: string
  assertWorkspacePath?: (path: string) => void
  nodeId: string; cwd: string; rawPath: string; scope?: ConversationFileReadScope
  envFabric: ExecutionTargetPort; redact?: (text: string) => string; signal?: AbortSignal
}

interface WorkspaceReadTarget {
  expectedResolvedPath?: string
  assertWorkspacePath?: (path: string) => void
  nodeId: string; cwd: string; rawPath: string; scope: ConversationFileReadScope
  cwdNorm: string; lexicalAbs?: string; lexicalShape: 'posix' | 'win32' | undefined; signal?: AbortSignal
}
type WorkspaceFileAccess = {
  resolvedPath: string; insideCwd: boolean; workspacePath?: string
} & ({ requestedPath: string } | { rawBytes: Uint8Array })

const assertNotAborted = (signal?: AbortSignal): void => { if (signal?.aborted) throw new HelmxError('aborted', 'workspace file read cancelled', 499) }
const pathsEqual = (a: string, b: string, shape: 'posix' | 'win32' | undefined): boolean => (shape === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

function relativizeInsideRoot(target: string, root: string, shape: 'posix' | 'win32' | undefined): string | undefined {
  if (!isStrictlyInsideRoot(target, root, shape)) return undefined
  const sep = shape === 'win32' ? '\\' : '/'
  const rel = target.slice(root.endsWith(sep) ? root.length : root.length + 1)
  return rel === '' ? undefined : shape === 'win32' ? rel.replace(/\\/g, '/') : rel
}

function isHubSelfProcPath(canonicalPath: string): boolean {
  if (process.platform !== 'linux') return false
  const pidPrefix = `/proc/${process.pid}`
  return canonicalPath === '/proc/self' || canonicalPath.startsWith('/proc/self/') || canonicalPath === pidPrefix || canonicalPath.startsWith(`${pidPrefix}/`)
}

function checkContainment({ scope, expectedResolvedPath, assertWorkspacePath }: WorkspaceReadTarget, targetReal: string, cwdReal: string | undefined, cwdNorm: string, lexicalShape: 'posix' | 'win32' | undefined) {
  const realShape = (cwdReal !== undefined ? targetPathShape(cwdReal) : undefined) ?? targetPathShape(targetReal) ?? lexicalShape
  const workspacePath = cwdReal !== undefined ? relativizeInsideRoot(targetReal, cwdReal, realShape) : relativizeInsideRoot(targetReal, cwdNorm, lexicalShape)
  const insideCwd = workspacePath !== undefined
  if (scope === 'workspace' && !insideCwd) throw new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
  if (expectedResolvedPath !== undefined && expectedResolvedPath !== targetReal) {
    throw new HelmxError('file_changed', 'file resolved to a different path than expected', 409)
  }
  if (workspacePath) assertWorkspacePath?.(workspacePath)
  return { insideCwd, workspacePath }
}

function mapLocalFsError(error: unknown, rawPath: string, fromOpenNoFollow = false): HelmxError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return new HelmxError('file_not_found', `file not found: ${rawPath}`, 404)
  if (code === 'EISDIR') return new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
  if (code === 'ELOOP') {
    return fromOpenNoFollow
      ? new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
      : new HelmxError('invalid_path', `symlink loop at path: ${rawPath}`, 400)
  }
  if (code === 'EACCES' || code === 'EPERM') return new HelmxError('permission_denied', `permission denied: ${rawPath}`, 403)
  return new HelmxError('file_read_failed', errorMessageOf(error), 500)
}

function mapRemoteFileError(error: FileError, rawPath: string): HelmxError {
  if (error.code === 'not_found' || error.code === 'not_directory') return new HelmxError('file_not_found', `file not found: ${rawPath}`, 404)
  if (error.code === 'is_directory') return new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
  if (error.code === 'permission_denied') return new HelmxError('permission_denied', `permission denied: ${rawPath}`, 403)
  if (error.code === 'aborted') return new HelmxError('aborted', 'workspace file read cancelled', 499)
  if (error.code === 'invalid') {
    const msg = error.message.toLowerCase()
    if (msg.includes('symbolic link') || msg.includes('symlink') || msg.includes('eloop')) {
      return new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
    }
    return new HelmxError('not_a_regular_file', error.message, 400)
  }
  return new HelmxError('file_read_failed', error.message, 502)
}

function assertLexicalContainment(target: WorkspaceReadTarget, lexicalAbs: string, cwdReal: string | undefined): void {
  const { scope, cwdNorm, lexicalShape } = target
  if (scope === 'workspace' && cwdReal !== undefined) {
    if (!isStrictlyInsideRoot(lexicalAbs, cwdNorm, lexicalShape) && !isStrictlyInsideRoot(lexicalAbs, cwdReal, targetPathShape(cwdReal) ?? lexicalShape)) {
      throw new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
    }
  }
}

async function readLocalWorkspaceFile(target: WorkspaceReadTarget, inspectOnly: boolean): Promise<WorkspaceFileAccess> {
  const { rawPath, scope, cwdNorm, lexicalShape, signal } = target
  const lexicalAbs = target.lexicalAbs!
  assertNotAborted(signal)
  let cwdReal: string | undefined
  try { cwdReal = await realpath(cwdNorm) } catch (error) {
    if (scope === 'workspace') throw mapLocalFsError(error, cwdNorm)
  }
  assertLexicalContainment(target, lexicalAbs, cwdReal)
  assertNotAborted(signal)
  let targetReal: string
  try { targetReal = await realpath(lexicalAbs) } catch (error) { throw mapLocalFsError(error, rawPath) }
  const { insideCwd, workspacePath } = checkContainment(target, targetReal, cwdReal, cwdNorm, lexicalShape)
  if (isHubSelfProcPath(targetReal)) throw new HelmxError('permission_denied', `refusing to read Hub process /proc entry: ${rawPath}`, 403)
  assertNotAborted(signal)

  let handle: Awaited<ReturnType<typeof open>>
  try { handle = await open(targetReal, artifactOpenFlags({ noFollow: true })) } catch (error) { throw mapLocalFsError(error, rawPath, true) }
  try {
    const st = await handle.stat()
    if (!st.isFile()) throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    if (st.size > MAX_ARTIFACT_BYTES) {
      throw new HelmxError('file_too_large', `file size ${st.size} exceeds ${MAX_ARTIFACT_BYTES} byte limit`, 413, { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: st.size })
    }
    if (inspectOnly) return { requestedPath: lexicalAbs, resolvedPath: targetReal, insideCwd }
    const read = await readArtifactBytesFromHandle(handle)
    if (!read.ok) {
      if (read.code === 'artifact_too_large') {
        throw new HelmxError('file_too_large', `file size ${read.read} exceeds ${MAX_ARTIFACT_BYTES} byte limit`, 413, { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: read.read })
      }
      throw new HelmxError('file_changed', read.detail, 409)
    }
    if (st.size === 0 && read.size > 0) throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    return {
      rawBytes: new Uint8Array(read.bytes.buffer, read.bytes.byteOffset, read.bytes.byteLength),
      resolvedPath: targetReal, insideCwd, ...(workspacePath !== undefined ? { workspacePath } : {}),
    }
  } finally { await handle.close() }
}

async function readRemoteWorkspaceFile(envFabric: ExecutionTargetPort, target: WorkspaceReadTarget, inspectOnly: boolean): Promise<WorkspaceFileAccess> {
  const { nodeId, cwd, rawPath, scope, cwdNorm, lexicalShape, signal } = target
  if (!envFabric.isOnline(nodeId)) throw new HelmxError('node_offline', `node ${nodeId} is offline, cannot read remote workspace file`, 409, { nodeId })
  assertNotAborted(signal)
  const env = envFabric.envFor(nodeId, cwd)
  const ctx = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT

  let lexicalAbs = target.lexicalAbs
  if (lexicalAbs === undefined) {
    const expanded = await env.absolutePath(rawPath, ctx)
    if (!expanded.ok) throw mapRemoteFileError(expanded.error, rawPath)
    if (!isAbsoluteTargetPath(expanded.value)) throw new HelmxError('invalid_path', `node ${nodeId} returned non-absolute path for '${rawPath}'`, 502)
    lexicalAbs = expanded.value
  }

  const cwdRealR = await env.canonicalPath(cwdNorm, ctx)
  if (!cwdRealR.ok && scope === 'workspace') throw mapRemoteFileError(cwdRealR.error, cwdNorm)
  const cwdReal = cwdRealR.ok ? cwdRealR.value : undefined
  assertLexicalContainment(target, lexicalAbs, cwdReal)
  const targetRealR = await env.canonicalPath(lexicalAbs, ctx)
  if (!targetRealR.ok) throw mapRemoteFileError(targetRealR.error, rawPath)
  const targetReal = targetRealR.value
  const { insideCwd, workspacePath } = checkContainment(target, targetReal, cwdReal, cwdNorm, lexicalShape)

  const readerR = await env.openBinaryReader(targetReal, { noFollow: true }, ctx)
  if (!readerR.ok) throw mapRemoteFileError(readerR.error, rawPath)
  const reader = readerR.value
  try {
    const openedR = await reader.info(ctx)
    if (!openedR.ok) throw mapRemoteFileError(openedR.error, rawPath)
    const opened = openedR.value
    if (opened.kind !== 'file') throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    if (opened.size > MAX_ARTIFACT_BYTES) {
      throw new HelmxError('file_too_large', `file size ${opened.size} exceeds ${MAX_ARTIFACT_BYTES} byte limit`, 413, { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: opened.size })
    }
    if (inspectOnly) return { requestedPath: lexicalAbs, resolvedPath: targetReal, insideCwd }
    const readR = await reader.read(0, MAX_ARTIFACT_BYTES + 1, ctx)
    if (!readR.ok) throw mapRemoteFileError(readR.error, rawPath)
    const readBytes = readR.value
    if (readBytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new HelmxError('file_too_large', `file size ${readBytes.byteLength} exceeds ${MAX_ARTIFACT_BYTES} byte limit`, 413, { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: readBytes.byteLength })
    }
    if (opened.size === 0 && readBytes.byteLength > 0) throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    const afterR = await reader.info(ctx)
    if (!afterR.ok) throw mapRemoteFileError(afterR.error, rawPath)
    const after = afterR.value
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || readBytes.byteLength !== opened.size) {
      throw new HelmxError('file_changed', `file changed while reading: ${rawPath} (size ${opened.size} -> ${after.size}, read ${readBytes.byteLength})`, 409)
    }
    return { rawBytes: readBytes, resolvedPath: targetReal, insideCwd, ...(workspacePath !== undefined ? { workspacePath } : {}) }
  } finally { await reader.close(BACKGROUND_CONTEXT) }
}

async function accessWorkspaceFile(deps: ReadWorkspaceFileDeps, inspectOnly: boolean): Promise<WorkspaceFileAccess> {
  const { nodeId, cwd, rawPath, envFabric, signal } = deps
  const scope: ConversationFileReadScope = deps.scope ?? 'workspace'
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new HelmxError('invalid_path', 'path must be a non-empty string', 400)
  if (rawPath.length > 1024) throw new HelmxError('invalid_path', 'path length must be <= 1024 characters', 400)
  if (rawPath.includes('\0')) throw new HelmxError('invalid_path', 'path must not contain NUL bytes', 400)

  const platformInfo = targetPlatformForNode(envFabric, nodeId)
  const platform = platformInfo.known ? platformInfo.platform : undefined
  const cwdNormR = resolveTargetPath('.', cwd, platform)
  if (!cwdNormR.ok) throw new HelmxError('invalid_path', cwdNormR.reason, 400)
  const cwdNorm = cwdNormR.abs

  let lexicalAbs: string | undefined
  if (scope === 'node' && isTildePath(rawPath)) {
    if (rawPath === '~') throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    if (nodeId === 'local') {
      const home = homedir()
      lexicalAbs = nodePathForShape(targetPathShape(home)).resolve(home, rawPath.slice(2))
    }
  } else {
    const resolved = resolveTargetPath(rawPath, cwd, platform)
    if (!resolved.ok) throw new HelmxError('invalid_path', resolved.reason, 400)
    lexicalAbs = resolved.abs
  }

  const lexicalShape = targetPathShape(cwdNorm) ?? (lexicalAbs !== undefined ? targetPathShape(lexicalAbs) : undefined)
  if (scope === 'workspace' && lexicalAbs !== undefined && pathsEqual(lexicalAbs, cwdNorm, lexicalShape)) {
    throw new HelmxError('invalid_path', 'requested path must not resolve to conversation workspace root', 400)
  }

  const target: WorkspaceReadTarget = {
    assertWorkspacePath: deps.assertWorkspacePath,
    ...(deps.expectedResolvedPath !== undefined ? { expectedResolvedPath: deps.expectedResolvedPath } : {}),
    nodeId, cwd, rawPath, scope, cwdNorm, ...(lexicalAbs !== undefined ? { lexicalAbs } : {}), lexicalShape, signal,
  }
  return nodeId === 'local'
    ? readLocalWorkspaceFile(target, inspectOnly)
    : readRemoteWorkspaceFile(envFabric, target, inspectOnly)
}

export async function inspectWorkspaceFile(deps: ReadWorkspaceFileDeps) {
  const file = await accessWorkspaceFile(deps, true)
  const { resolvedPath } = file
  // Observe replacement of a link as well as edits to its already-authorized referent.
  const targets = [{ path: resolvedPath }]
  if ('requestedPath' in file && file.requestedPath !== resolvedPath) targets.push({ path: file.requestedPath })
  return { resolvedPath, targets }
}

export async function readWorkspaceFile(deps: ReadWorkspaceFileDeps): Promise<ConversationFileContent> {
  const { redact } = deps
  const file = await accessWorkspaceFile(deps, false)
  if (!('rawBytes' in file)) throw new HelmxError('file_read_failed', 'missing workspace file bytes', 500)
  const { rawBytes, resolvedPath, insideCwd, workspacePath } = file
  const name = basenameForShape(resolvedPath)
  const detected = detectWorkspaceFileMime(name, rawBytes)
  const base = { name, resolvedPath, insideCwd, ...(workspacePath !== undefined ? { workspacePath } : {}) }
  if (detected.isText) {
    const decoded = Buffer.from(rawBytes).toString('utf8')
    return { ...base, bytes: new TextEncoder().encode(redact ? redact(decoded) : decoded), mimeType: `${detected.mimeType}; charset=utf-8` }
  }
  return { ...base, bytes: rawBytes, mimeType: detected.mimeType }
}
