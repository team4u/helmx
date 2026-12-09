/**
 * Conversation file reader: reads a single regular file on a conversation's bound node.
 *
 * Two explicit scopes share the same bounded regular-file reader:
 * - `workspace` (default): strictly within the conversation's bound `(nodeId, cwd)` (enforces lexical +
 *   canonical containment, catching `..` and symlink escapes on both local and remote nodes). Used by
 *   `@file` context references and auto-loaded inline media.
 * - `node`: allows reading any regular file on the conversation's bound node via cwd-relative paths,
 *   absolute paths, or target-node `~/` paths (for explicit user preview clicks with `X-Helmx-File-Scope: node`).
 *   Reports canonical `resolvedPath`, `insideCwd`, and `workspacePath` (when inside `cwd`).
 *
 * - Uses bounded O_NONBLOCK + O_NOFOLLOW local reads and remote openBinaryReader
 *   capped at MAX_ARTIFACT_BYTES (15 MiB) with concurrent-modification and pseudo-file checks.
 * - Text files are decoded as UTF-8, redacted via SecretStash, and returned with
 *   `; charset=utf-8`; binary files are returned byte-for-byte untouched.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { FileError } from '@earendil-works/pi-durable/env'
import { HelmxError, isAbsoluteTargetPath, targetPathShape } from '@helmx/protocol'
import { open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { ExecutionTargetPort } from './execution-ports.js'
import { MAX_ARTIFACT_BYTES, detectWorkspaceFileMime } from '../services/index.js'
import { targetPlatformForNode } from './target-platform.js'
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
  /** Normalized POSIX relative path inside `cwd` when `insideCwd === true`. */
  workspacePath?: string
}

interface ReadWorkspaceFileDeps {
  nodeId: string
  cwd: string
  rawPath: string
  /** Read boundary: `'workspace'` (default, strictly inside `cwd`) or `'node'` (any regular file on target node). */
  scope?: ConversationFileReadScope
  /** Execution port (required): remote reads go over the node env, local reads stay in-process. */
  envFabric: ExecutionTargetPort
  redact?: (text: string) => string
  signal?: AbortSignal
}

/** Lexically resolved read target shared by the local and remote readers. */
interface WorkspaceReadTarget {
  /** Node the conversation is bound to (`'local'` or a registry node id). */
  nodeId: string
  /** Conversation cwd as bound (remote lookup key for `envFabric.envFor`). */
  cwd: string
  /** Path exactly as requested (used verbatim in diagnostics). */
  rawPath: string
  scope: ConversationFileReadScope
  cwdNorm: string
  /** Pre-resolved lexical absolute path, or undefined when remote `~/` expansion is deferred to the node env. */
  lexicalAbs?: string
  lexicalShape: 'posix' | 'win32' | undefined
  signal?: AbortSignal
}

interface WorkspaceFileBytes {
  rawBytes: Uint8Array
  resolvedPath: string
  insideCwd: boolean
  workspacePath?: string
}

function isTildePath(path: string): boolean {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\')
}

function relativizeInsideRoot(
  target: string,
  root: string,
  shape: 'posix' | 'win32' | undefined,
): string | undefined {
  if (!isStrictlyInsideRoot(target, root, shape)) return undefined
  const sep = shape === 'win32' ? '\\' : '/'
  const prefixLen = root.endsWith(sep) ? root.length : root.length + 1
  const rel = target.slice(prefixLen)
  if (rel === '') return undefined
  return shape === 'win32' ? rel.replace(/\\/g, '/') : rel
}

function isHubSelfProcPath(canonicalPath: string): boolean {
  if (process.platform !== 'linux') return false
  const pidPrefix = `/proc/${process.pid}`
  return (
    canonicalPath === '/proc/self' ||
    canonicalPath.startsWith('/proc/self/') ||
    canonicalPath === pidPrefix ||
    canonicalPath.startsWith(`${pidPrefix}/`)
  )
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'workspace file read cancelled', 499)
  }
}

function pathsEqualForShape(a: string, b: string, shape: 'posix' | 'win32' | undefined): boolean {
  return shape === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function mapLocalFsError(error: unknown, rawPath: string, fromOpenNoFollow = false): HelmxError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new HelmxError('file_not_found', `file not found: ${rawPath}`, 404)
  }
  if (code === 'EISDIR') {
    return new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
  }
  if (code === 'ELOOP') {
    return fromOpenNoFollow
      ? new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
      : new HelmxError('invalid_path', `symlink loop at path: ${rawPath}`, 400)
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new HelmxError('permission_denied', `permission denied: ${rawPath}`, 403)
  }
  return new HelmxError(
    'file_read_failed',
    error instanceof Error ? error.message : String(error),
    500,
  )
}

function mapRemoteFileError(error: FileError, rawPath: string): HelmxError {
  if (error.code === 'not_found' || error.code === 'not_directory') {
    return new HelmxError('file_not_found', `file not found: ${rawPath}`, 404)
  }
  if (error.code === 'is_directory') {
    return new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
  }
  if (error.code === 'permission_denied') {
    return new HelmxError('permission_denied', `permission denied: ${rawPath}`, 403)
  }
  if (error.code === 'aborted') {
    return new HelmxError('aborted', 'workspace file read cancelled', 499)
  }
  if (error.code === 'invalid') {
    const msg = error.message.toLowerCase()
    if (msg.includes('symbolic link') || msg.includes('symlink') || msg.includes('eloop')) {
      return new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
    }
    return new HelmxError('not_a_regular_file', error.message, 400)
  }
  return new HelmxError('file_read_failed', error.message, 502)
}

async function readLocalWorkspaceFile(target: WorkspaceReadTarget): Promise<WorkspaceFileBytes> {
  const { rawPath, scope, cwdNorm, lexicalShape, signal } = target
  const lexicalAbs = target.lexicalAbs!
  assertNotAborted(signal)
  let cwdReal: string | undefined
  if (scope === 'workspace') {
    try {
      cwdReal = await realpath(cwdNorm)
    } catch (error) {
      throw mapLocalFsError(error, cwdNorm)
    }
    const realShape = targetPathShape(cwdReal) ?? lexicalShape
    if (!isStrictlyInsideRoot(lexicalAbs, cwdNorm, lexicalShape) && !isStrictlyInsideRoot(lexicalAbs, cwdReal, realShape)) {
      throw new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
    }
  } else {
    try {
      cwdReal = await realpath(cwdNorm)
    } catch {
      cwdReal = undefined
    }
  }
  assertNotAborted(signal)
  let targetReal: string
  try {
    targetReal = await realpath(lexicalAbs)
  } catch (error) {
    throw mapLocalFsError(error, rawPath)
  }
  const realShape = (cwdReal !== undefined ? targetPathShape(cwdReal) : undefined) ?? targetPathShape(targetReal) ?? lexicalShape
  const workspacePath =
    cwdReal !== undefined
      ? relativizeInsideRoot(targetReal, cwdReal, realShape)
      : relativizeInsideRoot(targetReal, cwdNorm, lexicalShape)
  const insideCwd = workspacePath !== undefined
  if (scope === 'workspace' && !insideCwd) {
    throw new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
  }
  if (isHubSelfProcPath(targetReal)) {
    throw new HelmxError('permission_denied', `refusing to read Hub process /proc entry: ${rawPath}`, 403)
  }
  assertNotAborted(signal)
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(targetReal, artifactOpenFlags({ noFollow: true }))
  } catch (error) {
    throw mapLocalFsError(error, rawPath, true)
  }
  try {
    const statInfo = await handle.stat()
    if (!statInfo.isFile()) {
      throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    }
    if (statInfo.size > MAX_ARTIFACT_BYTES) {
      throw new HelmxError(
        'file_too_large',
        `file size ${statInfo.size} exceeds ${MAX_ARTIFACT_BYTES} byte limit`,
        413,
        { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: statInfo.size },
      )
    }
    const read = await readArtifactBytesFromHandle(handle)
    if (!read.ok) {
      if (read.code === 'artifact_too_large') {
        throw new HelmxError(
          'file_too_large',
          `file size ${read.read} exceeds ${MAX_ARTIFACT_BYTES} byte limit`,
          413,
          { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: read.read },
        )
      }
      throw new HelmxError('file_changed', read.detail, 409)
    }
    if (statInfo.size === 0 && read.size > 0) {
      throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    }
    return {
      rawBytes: new Uint8Array(read.bytes.buffer, read.bytes.byteOffset, read.bytes.byteLength),
      resolvedPath: targetReal,
      insideCwd,
      ...(workspacePath !== undefined ? { workspacePath } : {}),
    }
  } finally {
    await handle.close()
  }
}

async function readRemoteWorkspaceFile(
  envFabric: ExecutionTargetPort,
  target: WorkspaceReadTarget,
): Promise<WorkspaceFileBytes> {
  const { nodeId, cwd, rawPath, scope, cwdNorm, lexicalShape, signal } = target
  if (!envFabric.isOnline(nodeId)) {
    throw new HelmxError(
      'node_offline',
      `node ${nodeId} is offline, cannot read remote workspace file`,
      409,
      { nodeId },
    )
  }
  assertNotAborted(signal)
  const env = envFabric.envFor(nodeId, cwd)
  const ctx = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT

  let lexicalAbs = target.lexicalAbs
  if (lexicalAbs === undefined) {
    // Deferred remote `~/` expansion (`scope === 'node'` only): expand on the target node, never Hub's homedir.
    const expandedR = await env.absolutePath(rawPath, ctx)
    if (!expandedR.ok) throw mapRemoteFileError(expandedR.error, rawPath)
    if (!isAbsoluteTargetPath(expandedR.value)) {
      throw new HelmxError('invalid_path', `node ${nodeId} returned non-absolute path for '${rawPath}'`, 502)
    }
    lexicalAbs = expandedR.value
  }

  let cwdReal: string | undefined
  if (scope === 'workspace') {
    const cwdRealR = await env.canonicalPath(cwdNorm, ctx)
    if (!cwdRealR.ok) throw mapRemoteFileError(cwdRealR.error, cwdNorm)
    cwdReal = cwdRealR.value
    const realShape = targetPathShape(cwdReal) ?? lexicalShape
    if (!isStrictlyInsideRoot(lexicalAbs, cwdNorm, lexicalShape) && !isStrictlyInsideRoot(lexicalAbs, cwdReal, realShape)) {
      throw new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
    }
  } else {
    const cwdRealR = await env.canonicalPath(cwdNorm, ctx)
    cwdReal = cwdRealR.ok ? cwdRealR.value : undefined
  }

  const targetRealR = await env.canonicalPath(lexicalAbs, ctx)
  if (!targetRealR.ok) throw mapRemoteFileError(targetRealR.error, rawPath)
  const targetReal = targetRealR.value
  const realShape = (cwdReal !== undefined ? targetPathShape(cwdReal) : undefined) ?? targetPathShape(targetReal) ?? lexicalShape
  const workspacePath =
    cwdReal !== undefined
      ? relativizeInsideRoot(targetReal, cwdReal, realShape)
      : relativizeInsideRoot(targetReal, cwdNorm, lexicalShape)
  const insideCwd = workspacePath !== undefined
  if (scope === 'workspace' && !insideCwd) {
    throw new HelmxError('path_outside_workspace', 'requested path is outside conversation workspace', 403)
  }
  const readerR = await env.openBinaryReader(targetReal, { noFollow: true }, ctx)
  if (!readerR.ok) throw mapRemoteFileError(readerR.error, rawPath)
  const reader = readerR.value
  try {
    const openedR = await reader.info(ctx)
    if (!openedR.ok) throw mapRemoteFileError(openedR.error, rawPath)
    const opened = openedR.value
    if (opened.kind !== 'file') {
      throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    }
    if (opened.size > MAX_ARTIFACT_BYTES) {
      throw new HelmxError(
        'file_too_large',
        `file size ${opened.size} exceeds ${MAX_ARTIFACT_BYTES} byte limit`,
        413,
        { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: opened.size },
      )
    }
    const readR = await reader.read(0, MAX_ARTIFACT_BYTES + 1, ctx)
    if (!readR.ok) throw mapRemoteFileError(readR.error, rawPath)
    const readBytes = readR.value
    if (readBytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new HelmxError(
        'file_too_large',
        `file size ${readBytes.byteLength} exceeds ${MAX_ARTIFACT_BYTES} byte limit`,
        413,
        { maxBytes: MAX_ARTIFACT_BYTES, actualBytes: readBytes.byteLength },
      )
    }
    if (opened.size === 0 && readBytes.byteLength > 0) {
      throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    }
    const afterR = await reader.info(ctx)
    if (!afterR.ok) throw mapRemoteFileError(afterR.error, rawPath)
    const after = afterR.value
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || readBytes.byteLength !== opened.size) {
      throw new HelmxError(
        'file_changed',
        `file changed while reading: ${rawPath} (size ${opened.size} -> ${after.size}, read ${readBytes.byteLength})`,
        409,
      )
    }
    return {
      rawBytes: readBytes,
      resolvedPath: targetReal,
      insideCwd,
      ...(workspacePath !== undefined ? { workspacePath } : {}),
    }
  } finally {
    await reader.close(BACKGROUND_CONTEXT)
  }
}

/** Read a file on the conversation's bound node (strictly within `cwd` by default, or anywhere on the node when `scope === 'node'`). */
export async function readWorkspaceFile(deps: ReadWorkspaceFileDeps): Promise<ConversationFileContent> {
  const { nodeId, cwd, rawPath, envFabric, redact, signal } = deps
  const scope: ConversationFileReadScope = deps.scope ?? 'workspace'
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new HelmxError('invalid_path', 'path must be a non-empty string', 400)
  }
  if (rawPath.length > 1024) {
    throw new HelmxError('invalid_path', 'path length must be <= 1024 characters', 400)
  }
  if (rawPath.includes('\0')) {
    throw new HelmxError('invalid_path', 'path must not contain NUL bytes', 400)
  }

  const platformInfo = targetPlatformForNode(envFabric, nodeId)
  const platform = platformInfo.known ? platformInfo.platform : undefined
  const cwdNormR = resolveTargetPath('.', cwd, platform)
  if (!cwdNormR.ok) {
    throw new HelmxError('invalid_path', cwdNormR.reason, 400)
  }
  const cwdNorm = cwdNormR.abs

  let lexicalAbs: string | undefined
  if (scope === 'node' && isTildePath(rawPath)) {
    if (rawPath === '~') {
      throw new HelmxError('not_a_regular_file', `requested path is not a regular file: ${rawPath}`, 400)
    }
    if (nodeId === 'local') {
      const home = homedir()
      const rules = nodePathForShape(targetPathShape(home))
      lexicalAbs = rules.resolve(home, rawPath.slice(2))
    }
  } else {
    const resolved = resolveTargetPath(rawPath, cwd, platform)
    if (!resolved.ok) {
      throw new HelmxError('invalid_path', resolved.reason, 400)
    }
    lexicalAbs = resolved.abs
  }

  const lexicalShape = targetPathShape(cwdNorm) ?? (lexicalAbs !== undefined ? targetPathShape(lexicalAbs) : undefined)
  if (scope === 'workspace' && lexicalAbs !== undefined && pathsEqualForShape(lexicalAbs, cwdNorm, lexicalShape)) {
    throw new HelmxError('invalid_path', 'requested path must not resolve to conversation workspace root', 400)
  }

  const target: WorkspaceReadTarget = {
    nodeId,
    cwd,
    rawPath,
    scope,
    cwdNorm,
    ...(lexicalAbs !== undefined ? { lexicalAbs } : {}),
    lexicalShape,
    signal,
  }
  const { rawBytes, resolvedPath, insideCwd, workspacePath } =
    nodeId === 'local'
      ? await readLocalWorkspaceFile(target)
      : await readRemoteWorkspaceFile(envFabric, target)

  const name = basenameForShape(resolvedPath)
  const detected = detectWorkspaceFileMime(name, rawBytes)
  if (detected.isText) {
    const decoded = Buffer.from(rawBytes).toString('utf8')
    const safeText = redact !== undefined ? redact(decoded) : decoded
    return {
      bytes: new TextEncoder().encode(safeText),
      mimeType: `${detected.mimeType}; charset=utf-8`,
      name,
      resolvedPath,
      insideCwd,
      ...(workspacePath !== undefined ? { workspacePath } : {}),
    }
  }
  return {
    bytes: rawBytes,
    mimeType: detected.mimeType,
    name,
    resolvedPath,
    insideCwd,
    ...(workspacePath !== undefined ? { workspacePath } : {}),
  }
}
