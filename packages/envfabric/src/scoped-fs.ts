/**
 * Cross-node logical target lock (`createTargetLock`) and cross-node scoped filesystem
 * (`createScopedNodeFs`): 0ms offline fail-fast, cross-OS path rules, canonical symlink
 * containment, atomic CAS/exclusive/binary writes, and chunked binary streaming.
 */
import { watchScopedTarget } from './scoped-watch.js'
import { createHash } from 'node:crypto'
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import type { BinaryReader, ExecutionEnv, FileError, FileInfo, Result } from '@earendil-works/pi-durable/env'
import { applyTextEdits, checkEditSnapshot, extractEditOperations, FILE_REVISION_RE, skipLeadingUtf8Continuation, sniffBinaryMime, type KeyedAsyncMutex, type NormalizedTextEditOperation, type TextEditError } from '@helmx/env-io'
import { computeTextEditDiff, SCOPED_EDIT_DIFF_MAX_BYTES } from '@helmx/env-io/text-edit-diff'
import {
  HelmxError,
  normalizeTargetPath,
  pathRulesForShape,
  targetPathShape,
  targetPlatformOf,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
  type FileCasResult,
  type ScopedFsBinaryStreamResult,
  type ScopedFsCreateDirOptions,
  type ScopedFsCreateExclusiveOptions,
  type ScopedFsDirEntry,
  type ScopedFsEditTextOptions,
  type ScopedFsEditTextResult,
  type ScopedFsOpenBinaryStreamOptions,
  type ScopedFsReadTextOptions,
  type ScopedFsReadTextResult,
  type ScopedFsReadTextTailOptions,
  type ScopedFsReadTextTailResult,
  type ScopedFsRemoveDirOptions,
  type ScopedFsRemoveFileOptions,
  type ScopedFsRenameDirOptions,
  type ScopedFsRenameFileOptions,
  type ScopedFsRenameFileResult,
  type ScopedFsStat,
  type ScopedFsTarget,
  type ScopedFsTextEdit,
  type ScopedFsUpdateTextCasOptions,
  type ScopedFsUpdateTextResult,
  type ScopedFsUpdateTextSnapshot,
  type ScopedFsWriteBinaryOptions,
  type ScopedFsWriteResult,
  type ScopedFsWriteTextCasOptions,
  type ScopedNodeFs,
  type TargetPathRef,
  type ToolEditDiff,
} from '@helmx/protocol'
import {
  localCanonicalLockPath,
  lockNamespaceForNodeId,
  normalizeRemoteLockPath,
  runWithResolvedLockKey,
  sharedFileMutationMutex,
  stripLockTrailingSep,
} from './file-mutation-queue.js'

const MAX_REL_PATH_LENGTH = 1024
const DEFAULT_BINARY_STREAM_CHUNK_BYTES = 1024 * 1024
const MIN_BINARY_STREAM_CHUNK_BYTES = 4 * 1024
const MAX_BINARY_STREAM_CHUNK_BYTES = 8 * 1024 * 1024
const HEAD_SNIFF_BYTES = 16 * 1024
const DEFAULT_TEXT_TAIL_MAX_BYTES = 64 * 1024
const MAX_TEXT_TAIL_BYTES = 1024 * 1024

export type TargetLockFn = <T>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }) => Promise<T>

export interface TargetLockHostDeps {
  nodePlatformOf(nodeId: string): string | undefined
}

type ScopedFileEnv = ExecutionEnv & {
  writeFileCas?(path: string, content: string, expectedSha256: string, context: Context): Promise<Result<FileCasResult, FileError>>
}

export interface ScopedFsHostDeps {
  isOnline(nodeId: string): boolean
  nodePlatformOf(nodeId: string): string | undefined
  envFor(nodeId: string, cwd: string): ScopedFileEnv
  scanTree(nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
  withTargetLock: TargetLockFn
}

const sha256Digest = (data: string | Uint8Array): string =>
  typeof data === 'string'
    ? createHash('sha256').update(data, 'utf8').digest('hex')
    : createHash('sha256').update(data).digest('hex')

const copyToDedicatedBytes = (bytes: Uint8Array): Uint8Array => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

const toContext = (signal?: AbortSignal): Context =>
  signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT

export const stripNonRootTrailingSep = (targetPath: string, shape: 'posix' | 'win32'): string =>
  stripLockTrailingSep(targetPath, shape)

export const resolveTargetShape = (nodePlatform: string | undefined, pathHint: string): 'posix' | 'win32' =>
  nodePlatform ? targetPlatformOf(nodePlatform) : (targetPathShape(pathHint) ?? 'posix')

export function normalizeAbsoluteForShape(rawPath: string, shape: 'posix' | 'win32', nodeId: string): string {
  const res = normalizeTargetPath(rawPath, shape)
  if (!res.ok) throw new HelmxError('validation_error', res.reason, 400, { nodeId, path: rawPath })
  return stripNonRootTrailingSep(res.path, shape)
}

export function normalizeScopedRelPath(rawRelPath: string, opts: { allowEmpty?: boolean } = {}): string {
  if (typeof rawRelPath !== 'string') throw new HelmxError('validation_error', 'relative path must be a string', 400)
  if (rawRelPath.length > MAX_REL_PATH_LENGTH) {
    throw new HelmxError('validation_error', `relative path exceeds maximum length of ${MAX_REL_PATH_LENGTH} characters`, 400)
  }
  if (/[\x00-\x1f\x7f]/.test(rawRelPath)) throw new HelmxError('validation_error', 'relative path must not contain NUL or control characters', 400)
  if (rawRelPath.includes('\\')) throw new HelmxError('validation_error', `relative path must use POSIX '/' separators (got '${rawRelPath}')`, 400, { path: rawRelPath })
  if (/^[A-Za-z]:/.test(rawRelPath)) throw new HelmxError('validation_error', `relative path must not contain a Windows drive prefix (got '${rawRelPath}')`, 400, { path: rawRelPath })
  if (rawRelPath.startsWith('/')) throw new HelmxError('validation_error', `relative path must not be absolute (got '${rawRelPath}')`, 400, { path: rawRelPath })
  const trimmed = opts.allowEmpty && rawRelPath.endsWith('/') ? rawRelPath.replace(/\/+$/, '') : rawRelPath
  if (trimmed === '') {
    if (opts.allowEmpty) return ''
    throw new HelmxError('validation_error', 'relative path must not be empty', 400)
  }
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new HelmxError('validation_error', `relative path contains invalid segment '${seg}' (got '${rawRelPath}')`, 400, { path: rawRelPath })
    }
  }
  return segments.join('/')
}

export function joinCanonicalRootAndRel(canonRoot: string, relPath: string, shape: 'posix' | 'win32'): string {
  return relPath === '' ? canonRoot : stripNonRootTrailingSep(pathRulesForShape(shape).join(canonRoot, ...relPath.split('/')), shape)
}

export function isCanonicalInsideRoot(canonRoot: string, candidate: string, shape: 'posix' | 'win32', allowEqual = false): boolean {
  const rules = pathRulesForShape(shape)
  const normRoot = stripNonRootTrailingSep(rules.normalize(canonRoot), shape)
  const normCand = stripNonRootTrailingSep(rules.normalize(candidate), shape)
  const r = shape === 'win32' ? normRoot.toLowerCase() : normRoot
  const c = shape === 'win32' ? normCand.toLowerCase() : normCand
  if (c === r) return allowEqual
  const sep = shape === 'win32' ? '\\' : '/'
  return c.startsWith(r.endsWith(sep) ? r : `${r}${sep}`)
}

export function computeCrossOsPosixRelative(baseAbs: string, targetAbs: string, shape: 'posix' | 'win32'): string | undefined {
  const rules = pathRulesForShape(shape)
  const normBase = stripNonRootTrailingSep(rules.normalize(baseAbs), shape)
  const normTarget = stripNonRootTrailingSep(rules.normalize(targetAbs), shape)
  if (!isCanonicalInsideRoot(normBase, normTarget, shape, true)) return undefined
  if ((shape === 'win32' ? normBase.toLowerCase() : normBase) === (shape === 'win32' ? normTarget.toLowerCase() : normTarget)) return ''
  const sep = shape === 'win32' ? '\\' : '/'
  const tail = normTarget.slice(normBase.endsWith(sep) ? normBase.length : normBase.length + 1)
  return shape === 'win32' ? tail.replace(/\\/g, '/') : tail
}

export function createTargetLock(deps: TargetLockHostDeps, mutex: KeyedAsyncMutex = sharedFileMutationMutex): TargetLockFn {
  return async function withTargetLock<T>(target: TargetPathRef, fn: () => Promise<T>, opts?: { signal?: AbortSignal }): Promise<T> {
    if (!target || typeof target !== 'object') throw new HelmxError('validation_error', 'withTargetLock requires a target object { nodeId, path }', 400)
    const { nodeId, path: rawPath } = target
    if (typeof nodeId !== 'string' || nodeId.trim() === '') throw new HelmxError('validation_error', 'withTargetLock requires a non-empty nodeId', 400)
    if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\u0000')) {
      throw new HelmxError('validation_error', 'withTargetLock requires a non-empty path without NUL bytes', 400, { nodeId })
    }
    if (opts?.signal?.aborted) throw new HelmxError('aborted', 'target lock cancelled', 499, { nodeId, path: rawPath })
    const ns = lockNamespaceForNodeId(nodeId)
    try {
      if (nodeId === 'local') {
        return await runWithResolvedLockKey(mutex, async () => `${ns}\u0000${await localCanonicalLockPath(rawPath, { fallbackOnLoop: true })}`, fn, opts?.signal)
      }
      const key = `${ns}\u0000${normalizeRemoteLockPath(rawPath, resolveTargetShape(deps.nodePlatformOf(nodeId), rawPath))}`
      return await mutex.withLock(key, fn, opts?.signal)
    } catch (error) {
      if (error instanceof HelmxError) throw error
      if ((error as { name?: string } | null)?.name === 'AbortError' || opts?.signal?.aborted) {
        throw new HelmxError('aborted', 'target lock cancelled', 499, { nodeId, path: rawPath })
      }
      if ((error as { code?: string } | null)?.code === 'lock_reentrant') {
        throw new HelmxError('lock_reentrant', (error as Error).message, 409, { nodeId, path: rawPath })
      }
      throw error
    }
  }
}

const FS_ERR_MAP: Readonly<Record<string, [string, number, (n: string, r: string, m: string) => string]>> = {
  not_found: ['not_found', 404, (n, r) => `path not found on node ${n}: ${r}`],
  not_directory: ['not_a_directory', 400, (n, r) => `path is not a directory on node ${n}: ${r}`],
  is_directory: ['is_directory', 400, (n, r) => `path is a directory on node ${n}: ${r}`],
  permission_denied: ['permission_denied', 403, (n, r) => `permission denied on node ${n}: ${r}`],
  invalid: ['validation_error', 400, (_n, _r, m) => m],
  aborted: ['aborted', 499, () => 'filesystem operation cancelled'],
  not_supported: ['not_supported', 501, (_n, _r, m) => m],
}

function mapFsError(error: FileError, nodeId: string, relPath: string): HelmxError {
  const mapped = FS_ERR_MAP[error.code]
  return mapped
    ? new HelmxError(mapped[0], mapped[2](nodeId, relPath, error.message), mapped[1], { nodeId, path: relPath })
    : new HelmxError('fs_error', error.message, 502, { nodeId, path: relPath, code: error.code })
}

const pathEscapeError = (nodeId: string, relPath: string, reason?: string): HelmxError =>
  new HelmxError('path_escape', reason ?? `path '${relPath}' escapes scoped root boundary`, 403, { nodeId, path: relPath })

function assertValidMaxBytes(maxBytes: number | undefined, nodeId: string): void {
  if (maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new HelmxError('validation_error', 'maxBytes must be a non-negative safe integer', 400, { nodeId })
  }
}

function mapTextEditError(error: TextEditError, nodeId: string, normRel: string): HelmxError {
  const base = { nodeId, path: normRel, ...(error.editIndex !== undefined ? { editIndex: error.editIndex } : {}) }
  switch (error.code) {
    case 'invalid_args': return new HelmxError('validation_error', error.message, 400, base)
    case 'not_found': return new HelmxError('edit_not_found', error.message, 400, { ...base, ...(error.closestMatch !== undefined ? { closestMatch: error.closestMatch } : {}) })
    case 'ambiguous': return new HelmxError('edit_ambiguous', error.message, 409, { ...base, ...(error.matchCount !== undefined ? { matchCount: error.matchCount } : {}), ...(error.matchLines !== undefined ? { lines: [...error.matchLines] } : {}), ...(error.matches !== undefined ? { matches: error.matches } : {}) })
    case 'overlap': return new HelmxError('edit_overlap', error.message, 409, { ...base, ...(error.conflictingEditIndex !== undefined ? { conflictingEditIndex: error.conflictingEditIndex } : {}) })
    case 'embedded_match': return new HelmxError('edit_embedded_match', error.message, 409, { ...base, ...(error.line !== undefined ? { line: error.line } : {}), ...(error.surroundingToken !== undefined ? { surroundingToken: error.surroundingToken } : {}) })
  }
}

/** Construct a cross-node `ScopedNodeFs` handle rooted at `(target.nodeId, target.rootPath)`. */
export function createScopedNodeFs(deps: ScopedFsHostDeps, target: ScopedFsTarget): ScopedNodeFs {
  if (!target || typeof target !== 'object') throw new HelmxError('validation_error', 'scopedFs requires { nodeId, rootPath }', 400)
  const { nodeId, rootPath } = target
  if (typeof nodeId !== 'string' || nodeId.trim() === '') throw new HelmxError('validation_error', 'scopedFs requires a non-empty nodeId', 400)
  if (typeof rootPath !== 'string' || rootPath.trim() === '' || rootPath.length > 4096 || rootPath.includes('\u0000')) {
    throw new HelmxError('validation_error', 'scopedFs requires a non-empty rootPath without NUL bytes', 400, { nodeId })
  }

  const assertOnline = (signal?: AbortSignal): void => {
    if (signal?.aborted) throw new HelmxError('aborted', 'filesystem operation cancelled', 499, { nodeId })
    if (nodeId !== 'local' && !deps.isOnline(nodeId)) throw new HelmxError('node_offline', `node ${nodeId} is offline`, 409, { nodeId })
  }

  type ResolvedRoot = { canonRoot: string; shape: 'posix' | 'win32'; env: ScopedFileEnv; ctx: Context }

  const resolveRoot = async (signal?: AbortSignal): Promise<ResolvedRoot> => {
    assertOnline(signal)
    const ctx = toContext(signal)
    const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), rootPath)
    const normRoot = rootPath.startsWith('~') ? rootPath : normalizeAbsoluteForShape(rootPath, shape, nodeId)
    const env = deps.envFor(nodeId, normRoot || '/')
    let targetRoot = normRoot
    if (targetRoot === '~' || targetRoot.startsWith('~/') || targetRoot.startsWith('~\\')) {
      const absRes = await env.absolutePath(targetRoot, ctx)
      if (!absRes.ok) throw mapFsError(absRes.error, nodeId, rootPath)
      targetRoot = absRes.value
    }
    const canonRes = await env.canonicalPath(targetRoot, ctx)
    if (!canonRes.ok) throw mapFsError(canonRes.error, nodeId, rootPath)
    const effectiveShape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRes.value)
    const canonRoot = stripNonRootTrailingSep(pathRulesForShape(effectiveShape).normalize(canonRes.value), effectiveShape)
    const infoRes = await env.fileInfo(canonRoot, ctx)
    if (!infoRes.ok) throw mapFsError(infoRes.error, nodeId, rootPath)
    if (infoRes.value.kind !== 'directory') {
      throw new HelmxError('not_a_directory', `scoped root is not a directory on node ${nodeId}: ${rootPath}`, 400, { nodeId, rootPath })
    }
    return { canonRoot, shape: effectiveShape, env, ctx }
  }

  type TargetAccess = { signal?: AbortSignal; allowEmpty?: boolean; lock?: boolean; resolvedRoot?: ResolvedRoot }
  const withResolvedTarget = async <T>(
    normRel: string,
    opts: TargetAccess,
    fn: (ctx: ResolvedRoot & { normRel: string }) => Promise<T>,
  ): Promise<T> => {
    const root = opts.resolvedRoot ?? await resolveRoot(opts.signal)
    const target = { ...root, normRel }
    if (!opts.lock) return fn(target)
    const lockAbs = joinCanonicalRootAndRel(root.canonRoot, normRel, root.shape)
    return deps.withTargetLock({ nodeId, path: lockAbs }, () => {
      assertOnline(opts.signal)
      return fn(target)
    }, { signal: opts.signal })
  }

  const withScopedTarget = <T>(relPath: string, opts: TargetAccess, fn: (ctx: ResolvedRoot & { normRel: string }) => Promise<T>): Promise<T> =>
    withResolvedTarget(normalizeScopedRelPath(relPath, opts), opts, fn)

  const assertCanonicalContained = async (
    r: ResolvedRoot,
    absPath: string,
    relPath: string,
    onNotFound: 'dangling' | 'fs_error' = 'dangling',
  ): Promise<string> => {
    const canonRes = await r.env.canonicalPath(absPath, r.ctx)
    if (!canonRes.ok) {
      if (onNotFound === 'dangling' && canonRes.error.code === 'not_found') {
        throw pathEscapeError(nodeId, relPath, `dangling symbolic link rejected for '${relPath}'`)
      }
      throw mapFsError(canonRes.error, nodeId, relPath)
    }
    if (!isCanonicalInsideRoot(r.canonRoot, canonRes.value, r.shape, false)) throw pathEscapeError(nodeId, relPath)
    return canonRes.value
  }

  const assertWithinMaxBytes = (size: number, normRel: string, maxBytes: number | undefined, subject: 'file' | 'content for' | 'binary payload for' = 'file'): void => {
    if (maxBytes !== undefined && size > maxBytes) {
      throw new HelmxError('payload_too_large', `${subject} '${normRel}' (${size} bytes) exceeds maxBytes limit (${maxBytes} bytes)`, 413, { nodeId, path: normRel, size, maxBytes })
    }
  }

  const assertExpectedSha256 = (normRel: string, expectedSha256: string | undefined, actualSha256: string): void => {
    if (expectedSha256 !== undefined && actualSha256 !== expectedSha256) {
      throw new HelmxError('conflict', `CAS mismatch for '${normRel}': file was modified concurrently`, 409, { nodeId, path: normRel, expectedSha256, actualSha256 })
    }
  }

  const commitFileWrite = async (r: ResolvedRoot, absPath: string, normRel: string, data: string | Uint8Array, size: number): Promise<ScopedFsWriteResult> => {
    const writeRes = await r.env.writeFile(absPath, data, r.ctx)
    if (!writeRes.ok) throw mapFsError(writeRes.error, nodeId, normRel)
    return readWriteResult(r, absPath, data, size)
  }

  const readWriteResult = async (r: ResolvedRoot, absPath: string, data: string | Uint8Array, size: number): Promise<ScopedFsWriteResult> => {
    const afterInfo = await r.env.fileInfo(absPath, r.ctx)
    return { size, mtimeMs: afterInfo.ok ? afterInfo.value.mtimeMs : Date.now(), sha256: sha256Digest(data) }
  }

  const createWriteConflict = (normRel: string, expectedSha256: string, reason: string, actualSha256: string | null) => new HelmxError(
    'conflict', `CAS mismatch for '${normRel}': ${reason}`, 409, { nodeId, path: normRel, expectedSha256, actualSha256 },
  )

  const commitGuardedText = async (r: ResolvedRoot, path: string, normRel: string, content: string, size: number, expectedSha256: string): Promise<ScopedFsWriteResult> => {
    if (r.env.writeFileCas === undefined) {
      throw new HelmxError('not_supported', 'execution environment does not support conditional file writes', 501, { nodeId, path: normRel })
    }
    const written = await r.env.writeFileCas(path, content, expectedSha256, r.ctx)
    if (!written.ok) throw mapFsError(written.error, nodeId, normRel)
    if (!written.value.written) {
      const { actualSha256 } = written.value
      const reason = actualSha256 === null ? 'file disappeared before write' : 'file was modified concurrently'
      throw createWriteConflict(normRel, expectedSha256, reason, actualSha256)
    }
    return readWriteResult(r, path, content, size)
  }

  const resolveExistingContained = async (
    r: ResolvedRoot,
    relPath: string,
    opts: { allowRoot?: boolean; rejectSymlinkLeaf?: boolean } = {},
  ): Promise<{ absPath: string; canonPath: string; info: FileInfo }> => {
    if (relPath === '') {
      if (!opts.allowRoot) throw new HelmxError('validation_error', 'relative path must not be empty', 400, { nodeId })
      const rootInfo = await r.env.fileInfo(r.canonRoot, r.ctx)
      if (!rootInfo.ok) throw mapFsError(rootInfo.error, nodeId, relPath)
      return { absPath: r.canonRoot, canonPath: r.canonRoot, info: rootInfo.value }
    }
    const segments = relPath.split('/')
    const rules = pathRulesForShape(r.shape)
    let cursor = r.canonRoot
    for (let i = 0; i < segments.length; i += 1) {
      const isLeaf = i === segments.length - 1
      cursor = stripNonRootTrailingSep(rules.join(cursor, segments[i]!), r.shape)
      const infoRes = await r.env.fileInfo(cursor, r.ctx)
      if (!infoRes.ok) throw mapFsError(infoRes.error, nodeId, relPath)
      if (infoRes.value.kind === 'symlink') {
        if (isLeaf && opts.rejectSymlinkLeaf) throw pathEscapeError(nodeId, relPath, `symbolic link leaf rejected for '${relPath}'`)
        await assertCanonicalContained(r, cursor, relPath)
      }
      if (isLeaf) return { absPath: cursor, canonPath: await assertCanonicalContained(r, cursor, relPath), info: infoRes.value }
    }
    throw new HelmxError('validation_error', 'invalid relative path', 400, { nodeId, path: relPath })
  }

  const prepareParentDir = async (r: ResolvedRoot, relPath: string, mkdirParents: boolean): Promise<string> => {
    const segments = relPath.split('/')
    const rules = pathRulesForShape(r.shape)
    let cursor = r.canonRoot
    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = stripNonRootTrailingSep(rules.join(cursor, segments[i]!), r.shape)
      const infoRes = await r.env.fileInfo(cursor, r.ctx)
      if (!infoRes.ok) {
        if (infoRes.error.code !== 'not_found') throw mapFsError(infoRes.error, nodeId, relPath)
        if (!mkdirParents) throw new HelmxError('not_found', `parent directory does not exist on node ${nodeId}: ${relPath}`, 404, { nodeId, path: relPath })
        const mkRes = await r.env.createDir(cursor, { recursive: false }, r.ctx)
        if (!mkRes.ok && !(await r.env.fileInfo(cursor, r.ctx)).ok) throw mapFsError(mkRes.error, nodeId, relPath)
        await assertCanonicalContained(r, cursor, relPath, 'fs_error')
        continue
      }
      let effectiveKind = infoRes.value.kind
      if (effectiveKind === 'symlink') {
        const canonRes = await r.env.canonicalPath(cursor, r.ctx)
        if (!canonRes.ok || !isCanonicalInsideRoot(r.canonRoot, canonRes.value, r.shape, false)) throw pathEscapeError(nodeId, relPath)
        const targetInfo = await r.env.fileInfo(canonRes.value, r.ctx)
        effectiveKind = targetInfo.ok ? targetInfo.value.kind : 'file'
      }
      if (effectiveKind !== 'directory') {
        throw new HelmxError('not_a_directory', `parent path is not a directory on node ${nodeId}: ${relPath}`, 400, { nodeId, path: relPath })
      }
    }
    return stripNonRootTrailingSep(rules.join(cursor, segments[segments.length - 1]!), r.shape)
  }

  const prepareWriteTarget = async (r: ResolvedRoot, relPath: string, mkdirParents: boolean) => {
    const absPath = await prepareParentDir(r, relPath, mkdirParents)
    const leafInfo = await r.env.fileInfo(absPath, r.ctx)
    if (!leafInfo.ok) {
      if (leafInfo.error.code === 'not_found') return { absPath, existingInfo: undefined }
      throw mapFsError(leafInfo.error, nodeId, relPath)
    }
    if (leafInfo.value.kind === 'directory') {
      throw new HelmxError('is_directory', `target path is a directory on node ${nodeId}: ${relPath}`, 400, { nodeId, path: relPath })
    }
    const leafCanon = await assertCanonicalContained(r, absPath, relPath)
    if (leafInfo.value.kind === 'symlink') {
      const targetInfo = await r.env.fileInfo(leafCanon, r.ctx)
      if (targetInfo.ok && targetInfo.value.kind === 'directory') {
        throw new HelmxError('is_directory', `target symlink points to a directory on node ${nodeId}: ${relPath}`, 400, { nodeId, path: relPath })
      }
    }
    return { absPath, existingInfo: leafInfo.value }
  }

  const readExistingText = async (r: ResolvedRoot, normRel: string, maxBytes?: number, requireExactUtf8 = false) => {
    const resolved = await resolveExistingContained(r, normRel)
    let fileMeta = resolved.info
    if (fileMeta.kind === 'symlink') {
      const targetInfo = await r.env.fileInfo(resolved.canonPath, r.ctx)
      if (!targetInfo.ok) throw mapFsError(targetInfo.error, nodeId, normRel)
      fileMeta = targetInfo.value
    }
    if (fileMeta.kind === 'directory') {
      throw new HelmxError('is_directory', `path is a directory on node ${nodeId}: ${normRel}`, 400, { nodeId, path: normRel })
    }
    assertWithinMaxBytes(fileMeta.size, normRel, maxBytes)
    if (typeof r.env.readBinaryFile === 'function') {
      const binRes = await r.env.readBinaryFile(resolved.canonPath, r.ctx)
      if (!binRes.ok) throw mapFsError(binRes.error, nodeId, normRel)
      assertWithinMaxBytes(binRes.value.byteLength, normRel, maxBytes)
      let content: string
      try {
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(binRes.value)
      } catch {
        throw new HelmxError('invalid_utf8', `file '${normRel}' on node ${nodeId} contains invalid UTF-8 bytes`, 400, { nodeId, path: normRel })
      }
      return { absPath: resolved.absPath, canonicalPath: resolved.canonPath, content, size: binRes.value.byteLength, mtimeMs: fileMeta.mtimeMs, sha256: sha256Digest(binRes.value) }
    }
    if (requireExactUtf8) throw new HelmxError('not_supported', 'Versioned editing requires a byte-exact UTF-8 snapshot', 501, { nodeId, path: normRel })
    const textRes = await r.env.readTextFile(resolved.canonPath, r.ctx)
    if (!textRes.ok) throw mapFsError(textRes.error, nodeId, normRel)
    const size = Buffer.byteLength(textRes.value, 'utf8')
    assertWithinMaxBytes(size, normRel, maxBytes)
    return { absPath: resolved.absPath, canonicalPath: resolved.canonPath, content: textRes.value, size, mtimeMs: fileMeta.mtimeMs, sha256: sha256Digest(textRes.value) }
  }

  /** Shared noFollow open + regular-file verification used by `readTextTail` and `openBinaryStream`. */
  const openNoFollowRegularFile = async (
    r: ResolvedRoot,
    normRel: string,
    maxBytes?: number,
  ): Promise<{ reader: BinaryReader; info: FileInfo }> => {
    const resolved = await resolveExistingContained(r, normRel, { rejectSymlinkLeaf: true })
    if (resolved.info.kind === 'directory') {
      throw new HelmxError('is_directory', `path is a directory on node ${nodeId}: ${normRel}`, 400, { nodeId, path: normRel })
    }
    if (maxBytes !== undefined) assertWithinMaxBytes(resolved.info.size, normRel, maxBytes)
    const opened = await r.env.openBinaryReader(resolved.absPath, { noFollow: true }, r.ctx)
    if (!opened.ok) {
      if (opened.error.code === 'invalid') {
        const recheck = await r.env.fileInfo(resolved.absPath, r.ctx)
        if (recheck.ok && recheck.value.kind === 'symlink') {
          throw pathEscapeError(nodeId, normRel, `symbolic link leaf rejected for '${normRel}'`)
        }
      }
      throw mapFsError(opened.error, nodeId, normRel)
    }
    const reader = opened.value
    try {
      const infoRes = await reader.info(r.ctx)
      if (!infoRes.ok) throw mapFsError(infoRes.error, nodeId, normRel)
      if (infoRes.value.kind !== 'file') {
        throw new HelmxError(
          infoRes.value.kind === 'directory' ? 'is_directory' : 'validation_error',
          `path is not a regular file on node ${nodeId}: ${normRel}`,
          400,
          { nodeId, path: normRel },
        )
      }
      if (maxBytes !== undefined) assertWithinMaxBytes(infoRes.value.size, normRel, maxBytes)
      return { reader, info: infoRes.value }
    } catch (error) {
      await reader.close(BACKGROUND_CONTEXT).catch(() => undefined)
      throw error
    }
  }

  const updateExistingTextLocked = (
    normRel: string,
    computeNext: (snapshot: ScopedFsUpdateTextSnapshot) => string | Promise<string>,
    opts?: ScopedFsUpdateTextCasOptions,
    operations: readonly NormalizedTextEditOperation[] = [],
  ): Promise<ScopedFsUpdateTextResult> => {
    assertValidMaxBytes(opts?.maxBytes, nodeId)
    const revision = opts?.revision
    if (revision !== undefined && (typeof revision !== 'string' || !FILE_REVISION_RE.test(revision))) {
      throw new HelmxError('validation_error', 'revision must be 64 lowercase hexadecimal characters', 400, { nodeId, path: normRel })
    }
    return withResolvedTarget(normRel, { signal: opts?.signal, lock: true }, async (r) => {
      const read = () => readExistingText(r, r.normRel, opts?.maxBytes, revision !== undefined || opts?.requireExactUtf8)
      const validate = (snapshot: ScopedFsUpdateTextSnapshot) => {
        if (revision !== undefined) {
          const failure = checkEditSnapshot(snapshot.content, nodeId, snapshot.canonicalPath, revision, operations, opts?.redact ?? ((text) => text))
          if (failure) {
            const { code, message, ...details } = failure
            throw new HelmxError(code, message, code === 'revision_conflict' ? 409 : 400, { nodeId, path: r.normRel, ...details })
          }
        }
        assertExpectedSha256(r.normRel, opts?.expectedSha256, snapshot.sha256)
      }
      const { absPath, ...current } = await read()
      validate(current)
      const nextContent = await computeNext(current)
      if (typeof nextContent !== 'string') throw new HelmxError('validation_error', 'updater must return a string', 400, { nodeId, path: r.normRel })
      const nextByteSize = Buffer.byteLength(nextContent, 'utf8')
      assertWithinMaxBytes(nextByteSize, r.normRel, opts?.maxBytes, 'content for')
      if (nextContent === current.content) return { ...current, changed: false }
      // The queue serializes Helmx writers. Recheck a versioned request against outside writers too.
      if (revision !== undefined) validate(await read())
      const writePath = revision === undefined ? absPath : current.canonicalPath
      const written = opts?.expectedSha256 === undefined
        ? await commitFileWrite(r, writePath, r.normRel, nextContent, nextByteSize)
        : await commitGuardedText(r, writePath, r.normRel, nextContent, nextByteSize, opts.expectedSha256)
      return { ...written, canonicalPath: current.canonicalPath, content: nextContent, changed: true }
    })
  }

  const writeText = async (relPath: string, content: string, opts?: ScopedFsWriteTextCasOptions, exclusive = false): Promise<ScopedFsWriteResult> => {
    const normRel = normalizeScopedRelPath(relPath)
    if (typeof content !== 'string') throw new HelmxError('validation_error', 'content must be a string', 400, { nodeId, path: normRel })
    assertValidMaxBytes(opts?.maxBytes, nodeId)
    const byteSize = Buffer.byteLength(content, 'utf8')
    assertWithinMaxBytes(byteSize, normRel, opts?.maxBytes, 'content for')
    const expectedSha256 = exclusive ? undefined : opts?.expectedSha256
    if (expectedSha256 !== undefined && (typeof expectedSha256 !== 'string' || !FILE_REVISION_RE.test(expectedSha256))) {
      throw new HelmxError('validation_error', 'expectedSha256 must be 64 lowercase hexadecimal characters', 400, { nodeId, path: normRel })
    }
    return withResolvedTarget(normRel, { signal: opts?.signal, lock: true }, async (r) => {
      const { absPath, existingInfo } = await prepareWriteTarget(r, normRel, opts?.mkdirParents === true)
      if (exclusive && existingInfo !== undefined) {
        throw new HelmxError('already_exists', `file already exists on node ${nodeId}: ${normRel}`, 409, { nodeId, path: normRel })
      }
      if (expectedSha256 === undefined) return commitFileWrite(r, absPath, normRel, content, byteSize)
      if (existingInfo === undefined) throw createWriteConflict(normRel, expectedSha256, 'file does not exist', null)
      return commitGuardedText(r, absPath, normRel, content, byteSize, expectedSha256)
    })
  }

  return {
    nodeId,
    rootPath,

    async canonicalRoot(signal?: AbortSignal): Promise<string> {
      return (await resolveRoot(signal)).canonRoot
    },

    async watch(target, onChange, signal) {
      const rel = normalizeScopedRelPath(target?.path, { allowEmpty: true })
      if (target.path.startsWith('/')) throw new HelmxError('validation_error', 'file watch path must be relative', 400)
      const { recursive, exclude } = target
      if ((recursive !== undefined && typeof recursive !== 'boolean') || typeof onChange !== 'function' ||
          (exclude !== undefined && (!exclude || typeof exclude !== 'object' || Array.isArray(exclude) ||
            (exclude.hidden !== undefined && typeof exclude.hidden !== 'boolean') ||
            (exclude.names !== undefined && (!Array.isArray(exclude.names) || exclude.names.length > 256 ||
              exclude.names.some(name => typeof name !== 'string' || !name || name.length > 255 || /[\x00-\x1f/\\]/.test(name))))))) {
        throw new HelmxError('validation_error', 'invalid file watch options', 400)
      }
      const r = await resolveRoot(signal)
      const resolved = await resolveExistingContained(r, rel, { allowRoot: true, rejectSymlinkLeaf: true })
      if (computeCrossOsPosixRelative(r.canonRoot, resolved.canonPath, r.shape) !== rel) throw pathEscapeError(nodeId, rel)
      return watchScopedTarget(deps.envFor(nodeId, r.canonRoot), r.canonRoot, r.shape, resolved.canonPath, { path: rel, recursive, exclude }, onChange, signal)
    },

    async stat(relPath: string, signal?: AbortSignal): Promise<ScopedFsStat> {
      return withScopedTarget(relPath, { signal, allowEmpty: true }, async (r) => {
        const resolved = await resolveExistingContained(r, r.normRel, { allowRoot: true })
        let info = resolved.info
        if (info.kind === 'symlink') {
          const targetInfo = await r.env.fileInfo(resolved.canonPath, r.ctx)
          if (targetInfo.ok) info = targetInfo.value
        }
        const name = r.normRel === '' ? pathRulesForShape(r.shape).basename(r.canonRoot) : r.normRel.slice(r.normRel.lastIndexOf('/') + 1)
        return { name, relPath: r.normRel, path: resolved.absPath, kind: info.kind, size: info.size, mtimeMs: info.mtimeMs }
      })
    },

    async readText(relPath: string, opts?: ScopedFsReadTextOptions): Promise<ScopedFsReadTextResult> {
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      return withScopedTarget(relPath, { signal: opts?.signal }, async (r) => {
        const { absPath: _, ...snapshot } = await readExistingText(r, r.normRel, opts?.maxBytes, opts?.requireExactUtf8)
        return snapshot
      })
    },

    async readTextTail(relPath: string, opts?: ScopedFsReadTextTailOptions): Promise<ScopedFsReadTextTailResult> {
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      const budget = Math.min(MAX_TEXT_TAIL_BYTES, opts?.maxBytes ?? DEFAULT_TEXT_TAIL_MAX_BYTES)
      return withScopedTarget(relPath, { signal: opts?.signal }, async (r) => {
        const { reader, info } = await openNoFollowRegularFile(r, r.normRel)
        try {
          if (info.size === 0 || budget === 0) return { content: '', size: info.size, mtimeMs: info.mtimeMs, truncated: info.size > 0 }
          const startOffset = Math.max(0, info.size - budget)
          const targetBytes = info.size - startOffset
          const chunks: Uint8Array[] = []
          for (let offset = startOffset, collected = 0; collected < targetBytes; ) {
            assertOnline(opts?.signal)
            const readRes = await reader.read(offset, targetBytes - collected, r.ctx)
            if (!readRes.ok) throw mapFsError(readRes.error, nodeId, r.normRel)
            if (readRes.value.byteLength === 0) break
            chunks.push(readRes.value)
            offset += readRes.value.byteLength
            collected += readRes.value.byteLength
          }
          const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
          const trimmed = startOffset > 0 ? skipLeadingUtf8Continuation(merged) : merged
          const content = Buffer.from(trimmed.buffer, trimmed.byteOffset, trimmed.byteLength).toString('utf8')
          return { content, size: info.size, mtimeMs: info.mtimeMs, truncated: startOffset > 0 }
        } finally {
          await reader.close(BACKGROUND_CONTEXT).catch(() => undefined)
        }
      })
    },

    writeTextCas: (relPath, content, opts) => writeText(relPath, content, opts),

    async updateTextCas(relPath: string, updater: (snapshot: ScopedFsUpdateTextSnapshot) => string | Promise<string>, opts?: ScopedFsUpdateTextCasOptions): Promise<ScopedFsUpdateTextResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (typeof updater !== 'function') throw new HelmxError('validation_error', 'updater must be a function', 400, { nodeId, path: normRel })
      return updateExistingTextLocked(normRel, updater, opts)
    },

    async editText(relPath: string, edits: readonly ScopedFsTextEdit[], opts?: ScopedFsEditTextOptions): Promise<ScopedFsEditTextResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (!Array.isArray(edits) || edits.length === 0) {
        throw new HelmxError('validation_error', 'edits must be a non-empty array of replacements', 400, { nodeId, path: normRel })
      }
      if (opts?.transformContent !== undefined && typeof opts.transformContent !== 'function') {
        throw new HelmxError('validation_error', 'transformContent must be a function', 400, { nodeId, path: normRel })
      }
      const parsed = extractEditOperations({ edits, revision: opts?.revision })
      if (!parsed.ok) throw mapTextEditError(parsed.error, nodeId, normRel)
      const redact = opts?.redact ?? ((text: string) => text)
      let edit: { totalReplacements: number; diff: ToolEditDiff } | undefined
      const updated = await updateExistingTextLocked(normRel, ({ content }) => {
        const applied = applyTextEdits(content, parsed.operations, {
          displayPath: normRel, redact, allowLineOperations: parsed.revision !== undefined,
        })
        if (!applied.ok) throw mapTextEditError(applied.error, nodeId, normRel)
        assertWithinMaxBytes(Buffer.byteLength(applied.updatedContent, 'utf8'), normRel, opts?.maxBytes, 'content for')
        const finalContent = opts?.transformContent === undefined ? applied.updatedContent : opts.transformContent(applied.updatedContent)
        if (typeof finalContent !== 'string') throw new HelmxError('validation_error', 'transformContent must return a string', 400, { nodeId, path: normRel })
        assertWithinMaxBytes(Buffer.byteLength(finalContent, 'utf8'), normRel, opts?.maxBytes, 'content for')
        edit = {
          totalReplacements: applied.totalReplacements,
          diff: computeTextEditDiff(content, finalContent, redact, { maxDetailsBytes: SCOPED_EDIT_DIFF_MAX_BYTES },
            finalContent === applied.updatedContent ? applied.appliedSpans : undefined),
        }
        return finalContent
      }, opts, parsed.operations)
      return { ...updated, ...edit! }
    },

    createExclusive: (relPath: string, content: string, opts?: ScopedFsCreateExclusiveOptions) => writeText(relPath, content, opts, true),

    async writeBinary(relPath: string, bytes: Uint8Array, opts?: ScopedFsWriteBinaryOptions): Promise<ScopedFsWriteResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (!(bytes instanceof Uint8Array)) throw new HelmxError('validation_error', 'bytes must be a Uint8Array', 400, { nodeId, path: normRel })
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      assertWithinMaxBytes(bytes.byteLength, normRel, opts?.maxBytes, 'binary payload for')
      return withResolvedTarget(normRel, { signal: opts?.signal, lock: true }, async (r) => {
        const { absPath } = await prepareWriteTarget(r, normRel, opts?.mkdirParents === true)
        return commitFileWrite(r, absPath, normRel, bytes, bytes.byteLength)
      })
    },

    async openBinaryStream(relPath: string, opts?: ScopedFsOpenBinaryStreamOptions): Promise<ScopedFsBinaryStreamResult> {
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      const rawChunk = opts?.chunkBytes ?? DEFAULT_BINARY_STREAM_CHUNK_BYTES
      if (typeof rawChunk !== 'number' || !Number.isSafeInteger(rawChunk) || rawChunk < 1) {
        throw new HelmxError('validation_error', 'chunkBytes must be a positive safe integer', 400, { nodeId })
      }
      const chunkBytes = Math.min(MAX_BINARY_STREAM_CHUNK_BYTES, Math.max(MIN_BINARY_STREAM_CHUNK_BYTES, rawChunk))
      return withScopedTarget(relPath, { signal: opts?.signal }, async (r) => {
        const { reader, info } = await openNoFollowRegularFile(r, r.normRel, opts?.maxBytes)
        let closed = false
        const close = async (): Promise<void> => {
          if (closed) return
          closed = true
          await reader.close(BACKGROUND_CONTEXT).catch(() => undefined)
        }
        try {
          const headLen = info.size > 0 ? Math.min(info.size, Math.min(HEAD_SNIFF_BYTES, chunkBytes)) : 0
          let headBytes: Uint8Array = new Uint8Array(0)
          if (headLen > 0) {
            const headRes = await reader.read(0, headLen, r.ctx)
            if (!headRes.ok) throw mapFsError(headRes.error, nodeId, r.normRel)
            headBytes = copyToDedicatedBytes(headRes.value)
          }
          const sniffed = sniffBinaryMime(headBytes, r.normRel.slice(r.normRel.lastIndexOf('/') + 1))
          let headEmitted = false
          let offset = headBytes.byteLength
          let totalStreamed = 0
          const assertBudget = () => {
            if (opts?.maxBytes !== undefined && totalStreamed > opts.maxBytes) {
              throw new HelmxError('payload_too_large', `file '${r.normRel}' exceeded maxBytes limit (${opts.maxBytes} bytes)`, 413, { nodeId, path: r.normRel, maxBytes: opts.maxBytes })
            }
          }
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                if (opts?.signal?.aborted) throw new HelmxError('aborted', 'binary stream cancelled', 499, { nodeId, path: r.normRel })
                if (!headEmitted) {
                  headEmitted = true
                  if (headBytes.byteLength === 0) { await close(); controller.close(); return }
                  totalStreamed += headBytes.byteLength
                  assertBudget()
                  controller.enqueue(copyToDedicatedBytes(headBytes))
                  if (headBytes.byteLength < headLen || offset >= info.size) { await close(); controller.close() }
                  return
                }
                assertOnline(opts?.signal)
                const readRes = await reader.read(offset, chunkBytes, r.ctx)
                if (opts?.signal?.aborted) throw new HelmxError('aborted', 'binary stream cancelled', 499, { nodeId, path: r.normRel })
                if (!readRes.ok) throw mapFsError(readRes.error, nodeId, r.normRel)
                if (readRes.value.byteLength === 0) { await close(); controller.close(); return }
                offset += readRes.value.byteLength
                totalStreamed += readRes.value.byteLength
                assertBudget()
                controller.enqueue(copyToDedicatedBytes(readRes.value))
              } catch (err) {
                await close()
                controller.error(err)
              }
            },
            cancel: () => close(),
          }, { highWaterMark: 0 })
          return { size: info.size, mtimeMs: info.mtimeMs, mimeType: sniffed.mime, inlineSafe: sniffed.inlineSafe, headBytes, stream, close }
        } catch (error) {
          await close()
          throw error
        }
      })
    },

    async removeFile(relPath: string, opts?: ScopedFsRemoveFileOptions): Promise<void> {
      return withScopedTarget(relPath, { signal: opts?.signal, lock: true }, async (r) => {
        const resolved = await resolveExistingContained(r, r.normRel, { rejectSymlinkLeaf: opts?.rejectSymlink !== false })
        if (resolved.info.kind === 'directory') {
          throw new HelmxError('is_directory', `cannot removeFile on directory '${r.normRel}'`, 400, { nodeId, path: r.normRel })
        }
        const res = await r.env.remove(resolved.absPath, { recursive: false, force: false }, r.ctx)
        if (!res.ok) throw mapFsError(res.error, nodeId, r.normRel)
      })
    },

    async renameFile(fromRelPath: string, toRelPath: string, opts?: ScopedFsRenameFileOptions): Promise<ScopedFsRenameFileResult> {
      const normFrom = normalizeScopedRelPath(fromRelPath)
      const normTo = normalizeScopedRelPath(toRelPath)
      return withScopedTarget('', { signal: opts?.signal, allowEmpty: true, lock: true }, async (r) => {
        const resolvedFrom = await resolveExistingContained(r, normFrom, { rejectSymlinkLeaf: opts?.rejectSymlink !== false })
        if (resolvedFrom.info.kind === 'directory') {
          throw new HelmxError('is_directory', `cannot renameFile on directory '${normFrom}'`, 400, { nodeId, path: normFrom })
        }
        if (normFrom === normTo) return { size: resolvedFrom.info.size, mtimeMs: resolvedFrom.info.mtimeMs }
        const dest = await prepareWriteTarget(r, normTo, opts?.mkdirParents === true)
        if (dest.existingInfo !== undefined && opts?.overwrite !== true && normFrom.toLowerCase() !== normTo.toLowerCase()) {
          throw new HelmxError('already_exists', `file already exists on node ${nodeId}: ${normTo}`, 409, { nodeId, path: normTo })
        }
        const renameRes = await r.env.renameFile(resolvedFrom.absPath, dest.absPath, r.ctx)
        if (!renameRes.ok) throw mapFsError(renameRes.error, nodeId, normTo)
        const afterInfo = await r.env.fileInfo(dest.absPath, r.ctx)
        return { size: afterInfo.ok ? afterInfo.value.size : resolvedFrom.info.size, mtimeMs: afterInfo.ok ? afterInfo.value.mtimeMs : Date.now() }
      })
    },

    async createDir(relPath: string, opts?: ScopedFsCreateDirOptions): Promise<void> {
      const recursive = opts?.recursive === true
      return withScopedTarget(relPath, { signal: opts?.signal, lock: true }, async (r) => {
        const absPath = await prepareParentDir(r, r.normRel, recursive)
        const leafInfo = await r.env.fileInfo(absPath, r.ctx)
        if (leafInfo.ok) {
          await assertCanonicalContained(r, absPath, r.normRel)
          if (leafInfo.value.kind === 'directory' && recursive) return
          throw new HelmxError('already_exists', `path already exists on node ${nodeId}: ${r.normRel}`, 409, { nodeId, path: r.normRel })
        }
        if (leafInfo.error.code !== 'not_found') throw mapFsError(leafInfo.error, nodeId, r.normRel)
        const mkRes = await r.env.createDir(absPath, { recursive: false }, r.ctx)
        if (!mkRes.ok) throw mapFsError(mkRes.error, nodeId, r.normRel)
        await assertCanonicalContained(r, absPath, r.normRel, 'fs_error')
      })
    },

    async renameDir(fromRelPath: string, toRelPath: string, opts?: ScopedFsRenameDirOptions): Promise<void> {
      const normFrom = normalizeScopedRelPath(fromRelPath)
      const normTo = normalizeScopedRelPath(toRelPath)
      const root = await resolveRoot(opts?.signal)
      const cmpFrom = root.shape === 'win32' ? normFrom.toLowerCase() : normFrom
      const cmpTo = root.shape === 'win32' ? normTo.toLowerCase() : normTo
      if (cmpTo.startsWith(`${cmpFrom}/`)) {
        throw new HelmxError('validation_error', `cannot move directory '${normFrom}' into its own descendant '${normTo}'`, 400, { nodeId, from: normFrom, to: normTo })
      }
      await withScopedTarget('', { signal: opts?.signal, allowEmpty: true, lock: true, resolvedRoot: root }, async (r) => {
        const resolvedFrom = await resolveExistingContained(r, normFrom, { rejectSymlinkLeaf: opts?.rejectSymlink !== false })
        if (resolvedFrom.info.kind !== 'directory') {
          throw new HelmxError('not_a_directory', `cannot renameDir on non-directory '${normFrom}'`, 400, { nodeId, path: normFrom })
        }
        if (normFrom === normTo) return
        const destAbsPath = await prepareParentDir(r, normTo, opts?.mkdirParents === true)
        const destInfo = await r.env.fileInfo(destAbsPath, r.ctx)
        if (destInfo.ok) {
          const destCanon = await r.env.canonicalPath(destAbsPath, r.ctx)
          const sameUnderlying = destCanon.ok && normFrom.toLowerCase() === normTo.toLowerCase() &&
            (r.shape === 'win32' ? destCanon.value.toLowerCase() === resolvedFrom.canonPath.toLowerCase() : destCanon.value === resolvedFrom.canonPath)
          if (!sameUnderlying) {
            throw new HelmxError('already_exists', `directory or file already exists on node ${nodeId}: ${normTo}`, 409, { nodeId, path: normTo })
          }
        } else if (destInfo.error.code !== 'not_found') {
          throw mapFsError(destInfo.error, nodeId, normTo)
        }
        const renameRes = await r.env.renameFile(resolvedFrom.absPath, destAbsPath, r.ctx)
        if (!renameRes.ok) throw mapFsError(renameRes.error, nodeId, normTo)
      })
    },

    async removeDir(relPath: string, opts?: ScopedFsRemoveDirOptions): Promise<void> {
      return withScopedTarget(relPath, { signal: opts?.signal, lock: true }, async (r) => {
        const resolved = await resolveExistingContained(r, r.normRel, { rejectSymlinkLeaf: opts?.rejectSymlink !== false })
        if (resolved.info.kind !== 'directory') {
          throw new HelmxError('not_a_directory', `cannot removeDir on non-directory '${r.normRel}'`, 400, { nodeId, path: r.normRel })
        }
        if (opts?.recursive !== true) {
          const listed = await r.env.listDir(resolved.absPath, r.ctx)
          if (!listed.ok) throw mapFsError(listed.error, nodeId, r.normRel)
          const nonDot = listed.value.filter((e) => e.name && e.name !== '.' && e.name !== '..')
          if (nonDot.length > 0) {
            throw new HelmxError('directory_not_empty', `directory is not empty on node ${nodeId}: ${r.normRel}`, 409, { nodeId, path: r.normRel, entryCount: nonDot.length })
          }
        }
        const res = await r.env.remove(resolved.absPath, { recursive: true, force: false }, r.ctx)
        if (!res.ok) throw mapFsError(res.error, nodeId, r.normRel)
      })
    },

    async listDir(relDirPath = '', signal?: AbortSignal): Promise<ScopedFsDirEntry[]> {
      return withScopedTarget(relDirPath, { signal, allowEmpty: true }, async (r) => {
        const resolved = await resolveExistingContained(r, r.normRel, { allowRoot: true })
        let dirKind = resolved.info.kind
        if (dirKind === 'symlink') {
          const targetInfo = await r.env.fileInfo(resolved.canonPath, r.ctx)
          if (!targetInfo.ok) throw mapFsError(targetInfo.error, nodeId, r.normRel)
          dirKind = targetInfo.value.kind
        }
        if (dirKind !== 'directory') {
          throw new HelmxError('not_a_directory', `path is not a directory on node ${nodeId}: ${r.normRel}`, 400, { nodeId, path: r.normRel })
        }
        const listed = await r.env.listDir(resolved.absPath, r.ctx)
        if (!listed.ok) throw mapFsError(listed.error, nodeId, r.normRel)
        return listed.value
          .filter((e) => e.name && e.name !== '.' && e.name !== '..')
          .map((e) => ({ name: e.name, relPath: r.normRel === '' ? e.name : `${r.normRel}/${e.name}`, path: e.path, kind: e.kind, size: e.size, mtimeMs: e.mtimeMs }))
      })
    },

    async scanTree(opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult> {
      return deps.scanTree(nodeId, (await resolveRoot(signal)).canonRoot, opts, signal)
    },
  }
}
