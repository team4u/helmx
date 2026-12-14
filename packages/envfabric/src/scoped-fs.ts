/**
 * Generic cross-node logical target lock (`createTargetLock`) and cross-node scoped filesystem
 * (`createScopedNodeFs`).
 *
 * Pure mechanism (zero business/notes semantics):
 * - 0ms offline fail-fast (`409 node_offline`) on every operation;
 * - Cross-OS path normalization via `@helmx/protocol` (`targetPathShape`, `normalizeTargetPath`,
 *   `pathRulesForShape`), so a Linux Hub seamlessly operates on remote Windows (`D:\Docs`) and POSIX nodes;
 * - NEVER invokes local `node:fs` (`realpath`) on remote paths;
 * - Strict canonical symlink containment inside `canonicalRoot` (`403 path_escape`);
 * - Atomic CAS / exclusive / binary writes serialized by `withTargetLock`;
 * - Chunked binary streaming (`openBinaryStream`) via `ExecutionEnv.openBinaryReader(..., { noFollow: true })`
 *   with magic-byte MIME sniffing (`sniffBinaryMime` from `@helmx/env-io`).
 */
import { createHash } from 'node:crypto'
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError } from '@earendil-works/pi-durable/env'
import { applyTextEdits, sniffBinaryMime, type KeyedAsyncMutex, type TextEditError } from '@helmx/env-io'
import {
  HelmxError,
  normalizeTargetPath,
  pathRulesForShape,
  targetPathShape,
  targetPlatformOf,
  type EnvScanTreeOptions,
  type EnvScanTreeResult,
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
const DEFAULT_BINARY_STREAM_CHUNK_BYTES = 1024 * 1024 // 1 MiB
const MIN_BINARY_STREAM_CHUNK_BYTES = 4 * 1024 // 4 KiB
const MAX_BINARY_STREAM_CHUNK_BYTES = 8 * 1024 * 1024 // 8 MiB
const HEAD_SNIFF_BYTES = 16 * 1024 // 16 KiB (within 4 KiB - 64 KiB)
const DEFAULT_TEXT_TAIL_MAX_BYTES = 64 * 1024 // 64 KiB
const MAX_TEXT_TAIL_BYTES = 1024 * 1024 // 1 MiB

export type TargetLockFn = <T>(
  target: TargetPathRef,
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal },
) => Promise<T>

export interface TargetLockHostDeps {
  nodePlatformOf(nodeId: string): string | undefined
}

export interface ScopedFsHostDeps {
  isOnline(nodeId: string): boolean
  nodePlatformOf(nodeId: string): string | undefined
  envFor(nodeId: string, cwd: string): ExecutionEnv
  scanTree(nodeId: string, rootPath: string, opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult>
  withTargetLock: TargetLockFn
}

function sha256Digest(data: string | Uint8Array): string {
  return typeof data === 'string'
    ? createHash('sha256').update(data, 'utf8').digest('hex')
    : createHash('sha256').update(data).digest('hex')
}

function copyToDedicatedBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Strip trailing non-root separators while preserving `/` and Windows drive/UNC roots (`C:\`, `\\s\share\`). */
export function stripNonRootTrailingSep(targetPath: string, shape: 'posix' | 'win32'): string {
  return stripLockTrailingSep(targetPath, shape)
}

/** Determine target path shape (`'posix' | 'win32'`) from node platform fact or path syntax. */
export function resolveTargetShape(
  nodePlatform: string | undefined,
  pathHint: string,
): 'posix' | 'win32' {
  if (nodePlatform !== undefined && nodePlatform !== '') {
    return targetPlatformOf(nodePlatform)
  }
  return targetPathShape(pathHint) ?? 'posix'
}

/** Normalize an absolute target path for `shape` and strip non-root trailing separators. */
export function normalizeAbsoluteForShape(
  rawPath: string,
  shape: 'posix' | 'win32',
  nodeId: string,
): string {
  const res = normalizeTargetPath(rawPath, shape)
  if (!res.ok) {
    throw new HelmxError('validation_error', res.reason, 400, { nodeId, path: rawPath })
  }
  return stripNonRootTrailingSep(res.path, shape)
}

/**
 * Validate and normalize a POSIX relative path for `ScopedNodeFs` and `readOnlyGitHistory`.
 * Rejects leading `/`, backslashes `\`, Windows drive prefixes (`C:`), `.` / `..`, NUL/control chars.
 */
export function normalizeScopedRelPath(
  rawRelPath: string,
  opts: { allowEmpty?: boolean } = {},
): string {
  if (typeof rawRelPath !== 'string') {
    throw new HelmxError('validation_error', 'relative path must be a string', 400)
  }
  if (rawRelPath.length > MAX_REL_PATH_LENGTH) {
    throw new HelmxError(
      'validation_error',
      `relative path exceeds maximum length of ${MAX_REL_PATH_LENGTH} characters`,
      400,
    )
  }
  if (hasControlChar(rawRelPath)) {
    throw new HelmxError('validation_error', 'relative path must not contain NUL or control characters', 400)
  }
  if (rawRelPath.includes('\\')) {
    throw new HelmxError('validation_error', `relative path must use POSIX '/' separators (got '${rawRelPath}')`, 400, {
      path: rawRelPath,
    })
  }
  if (/^[A-Za-z]:/.test(rawRelPath)) {
    throw new HelmxError('validation_error', `relative path must not contain a Windows drive prefix (got '${rawRelPath}')`, 400, {
      path: rawRelPath,
    })
  }
  if (rawRelPath.startsWith('/')) {
    throw new HelmxError('validation_error', `relative path must not be absolute (got '${rawRelPath}')`, 400, {
      path: rawRelPath,
    })
  }

  if (rawRelPath === '') {
    if (opts.allowEmpty) return ''
    throw new HelmxError('validation_error', 'relative path must not be empty', 400)
  }

  const trimmed = opts.allowEmpty && rawRelPath.endsWith('/') ? rawRelPath.replace(/\/+$/, '') : rawRelPath
  if (trimmed === '') {
    if (opts.allowEmpty) return ''
    throw new HelmxError('validation_error', 'relative path must not be empty', 400)
  }

  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new HelmxError(
        'validation_error',
        `relative path contains invalid segment '${seg}' (got '${rawRelPath}')`,
        400,
        { path: rawRelPath },
      )
    }
  }
  return segments.join('/')
}

/** Join a canonical root with a validated POSIX relative path using target OS path rules. */
export function joinCanonicalRootAndRel(
  canonRoot: string,
  relPath: string,
  shape: 'posix' | 'win32',
): string {
  if (relPath === '') return canonRoot
  const rules = pathRulesForShape(shape)
  return stripNonRootTrailingSep(rules.join(canonRoot, ...relPath.split('/')), shape)
}

/** Cross-OS canonical path containment check (case-insensitive on `win32`). */
export function isCanonicalInsideRoot(
  canonRoot: string,
  candidate: string,
  shape: 'posix' | 'win32',
  allowEqual = false,
): boolean {
  const rules = pathRulesForShape(shape)
  const normRoot = stripNonRootTrailingSep(rules.normalize(canonRoot), shape)
  const normCand = stripNonRootTrailingSep(rules.normalize(candidate), shape)
  const r = shape === 'win32' ? normRoot.toLowerCase() : normRoot
  const c = shape === 'win32' ? normCand.toLowerCase() : normCand
  if (c === r) return allowEqual
  const sep = shape === 'win32' ? '\\' : '/'
  const prefix = r.endsWith(sep) ? r : `${r}${sep}`
  return c.startsWith(prefix)
}

/** Compute POSIX `/`-separated relative path from `baseAbs` to `targetAbs` (cross-OS pure string rules). */
export function computeCrossOsPosixRelative(
  baseAbs: string,
  targetAbs: string,
  shape: 'posix' | 'win32',
): string | undefined {
  const rules = pathRulesForShape(shape)
  const normBase = stripNonRootTrailingSep(rules.normalize(baseAbs), shape)
  const normTarget = stripNonRootTrailingSep(rules.normalize(targetAbs), shape)
  if (!isCanonicalInsideRoot(normBase, normTarget, shape, true)) {
    return undefined
  }
  const cmpBase = shape === 'win32' ? normBase.toLowerCase() : normBase
  const cmpTarget = shape === 'win32' ? normTarget.toLowerCase() : normTarget
  if (cmpBase === cmpTarget) return ''
  const sep = shape === 'win32' ? '\\' : '/'
  const cutLen = normBase.endsWith(sep) ? normBase.length : normBase.length + 1
  const tail = normTarget.slice(cutLen)
  return shape === 'win32' ? tail.replace(/\\/g, '/') : tail
}

/**
 * Create a cross-node logical target lock backed by the unified `sharedFileMutationMutex` (by default)
 * so `withTargetLock`, `ScopedNodeFs`, `envWithFileMutationQueue`, and `localWithFileMutationQueue`
 * strictly serialize on the same `(nodeId, canonicalPath)`.
 * Local targets canonicalize via local `realpath` + missing-ancestor walk + dangling-symlink resolution;
 * remote targets normalize purely via target OS path rules without ever touching local `node:fs`.
 */
export function createTargetLock(
  deps: TargetLockHostDeps,
  mutex: KeyedAsyncMutex = sharedFileMutationMutex,
): TargetLockFn {
  return async function withTargetLock<T>(
    target: TargetPathRef,
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    if (!target || typeof target !== 'object') {
      throw new HelmxError('validation_error', 'withTargetLock requires a target object { nodeId, path }', 400)
    }
    const { nodeId, path: rawPath } = target
    if (typeof nodeId !== 'string' || nodeId.trim() === '') {
      throw new HelmxError('validation_error', 'withTargetLock requires a non-empty nodeId', 400)
    }
    if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\u0000')) {
      throw new HelmxError('validation_error', 'withTargetLock requires a non-empty path without NUL bytes', 400, {
        nodeId,
      })
    }
    if (opts?.signal?.aborted) {
      throw new HelmxError('aborted', 'target lock cancelled', 499, { nodeId, path: rawPath })
    }

    const ns = lockNamespaceForNodeId(nodeId)
    try {
      if (nodeId === 'local') {
        return await runWithResolvedLockKey(
          mutex,
          async () => `${ns}\u0000${await localCanonicalLockPath(rawPath, { fallbackOnLoop: true })}`,
          fn,
          opts?.signal,
        )
      }
      // NEVER call local fs.realpath on remote paths.
      const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), rawPath)
      const key = `${ns}\u0000${normalizeRemoteLockPath(rawPath, shape)}`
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

function toContext(signal?: AbortSignal): Context {
  return signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
}

function mapFsError(error: FileError, nodeId: string, relPath: string): HelmxError {
  switch (error.code) {
    case 'not_found':
      return new HelmxError('not_found', `path not found on node ${nodeId}: ${relPath}`, 404, { nodeId, path: relPath })
    case 'not_directory':
      return new HelmxError('not_a_directory', `path is not a directory on node ${nodeId}: ${relPath}`, 400, {
        nodeId,
        path: relPath,
      })
    case 'is_directory':
      return new HelmxError('is_directory', `path is a directory on node ${nodeId}: ${relPath}`, 400, {
        nodeId,
        path: relPath,
      })
    case 'permission_denied':
      return new HelmxError('permission_denied', `permission denied on node ${nodeId}: ${relPath}`, 403, {
        nodeId,
        path: relPath,
      })
    case 'invalid':
      return new HelmxError('validation_error', error.message, 400, { nodeId, path: relPath })
    case 'aborted':
      return new HelmxError('aborted', 'filesystem operation cancelled', 499, { nodeId, path: relPath })
    case 'not_supported':
      return new HelmxError('not_supported', error.message, 501, { nodeId, path: relPath })
    default:
      return new HelmxError('fs_error', error.message, 502, { nodeId, path: relPath, code: error.code })
  }
}

function pathEscapeError(nodeId: string, relPath: string, reason?: string): HelmxError {
  return new HelmxError(
    'path_escape',
    reason ?? `path '${relPath}' escapes scoped root boundary`,
    403,
    { nodeId, path: relPath },
  )
}

function assertValidMaxBytes(maxBytes: number | undefined, nodeId: string): void {
  if (maxBytes !== undefined && (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new HelmxError('validation_error', 'maxBytes must be a non-negative safe integer', 400, { nodeId })
  }
}

function decodeStrictUtf8Bytes(bytes: Uint8Array, nodeId: string, normRel: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new HelmxError(
      'invalid_utf8',
      `file '${normRel}' on node ${nodeId} contains invalid UTF-8 bytes`,
      400,
      { nodeId, path: normRel },
    )
  }
}

function mapTextEditError(error: TextEditError, nodeId: string, normRel: string): HelmxError {
  const base = {
    nodeId,
    path: normRel,
    ...(error.editIndex !== undefined ? { editIndex: error.editIndex } : {}),
  }
  switch (error.code) {
    case 'invalid_args':
      return new HelmxError('validation_error', error.message, 400, base)
    case 'not_found':
      return new HelmxError('edit_not_found', error.message, 400, {
        ...base,
        ...(error.closestMatch !== undefined ? { closestMatch: error.closestMatch } : {}),
      })
    case 'ambiguous':
      return new HelmxError('edit_ambiguous', error.message, 409, {
        ...base,
        ...(error.matchCount !== undefined ? { matchCount: error.matchCount } : {}),
        ...(error.matchLines !== undefined ? { lines: [...error.matchLines] } : {}),
      })
    case 'overlap':
      return new HelmxError('edit_overlap', error.message, 409, {
        ...base,
        ...(error.conflictingEditIndex !== undefined ? { conflictingEditIndex: error.conflictingEditIndex } : {}),
      })
    case 'embedded_match':
      return new HelmxError('edit_embedded_match', error.message, 409, {
        ...base,
        ...(error.line !== undefined ? { line: error.line } : {}),
        ...(error.surroundingToken !== undefined ? { surroundingToken: error.surroundingToken } : {}),
      })
  }
}

/**
 * Construct a generic cross-node `ScopedNodeFs` handle rooted at `(target.nodeId, target.rootPath)`.
 */
export function createScopedNodeFs(deps: ScopedFsHostDeps, target: ScopedFsTarget): ScopedNodeFs {
  if (!target || typeof target !== 'object') {
    throw new HelmxError('validation_error', 'scopedFs requires { nodeId, rootPath }', 400)
  }
  const { nodeId, rootPath } = target
  if (typeof nodeId !== 'string' || nodeId.trim() === '') {
    throw new HelmxError('validation_error', 'scopedFs requires a non-empty nodeId', 400)
  }
  if (typeof rootPath !== 'string' || rootPath.trim() === '' || rootPath.length > 4096 || rootPath.includes('\u0000')) {
    throw new HelmxError('validation_error', 'scopedFs requires a non-empty rootPath without NUL bytes', 400, {
      nodeId,
    })
  }

  const assertOnline = (signal?: AbortSignal): void => {
    if (signal?.aborted) {
      throw new HelmxError('aborted', 'filesystem operation cancelled', 499, { nodeId })
    }
    if (nodeId !== 'local' && !deps.isOnline(nodeId)) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline`, 409, { nodeId })
    }
  }

  type ResolvedRoot = { canonRoot: string; shape: 'posix' | 'win32'; env: ExecutionEnv; ctx: Context }

  const resolveRoot = async (signal?: AbortSignal): Promise<ResolvedRoot> => {
    assertOnline(signal)
    const ctx = toContext(signal)
    const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), rootPath)
    const normalizedRoot = rootPath.startsWith('~')
      ? rootPath
      : normalizeAbsoluteForShape(rootPath, shape, nodeId)
    const env = deps.envFor(nodeId, normalizedRoot === '' ? '/' : normalizedRoot)

    let targetRoot = normalizedRoot
    if (targetRoot === '~' || targetRoot.startsWith('~/') || targetRoot.startsWith('~\\')) {
      const absRes = await env.absolutePath(targetRoot, ctx)
      if (!absRes.ok) throw mapFsError(absRes.error, nodeId, rootPath)
      targetRoot = absRes.value
    }

    const canonRes = await env.canonicalPath(targetRoot, ctx)
    if (!canonRes.ok) {
      throw mapFsError(canonRes.error, nodeId, rootPath)
    }
    const effectiveShape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRes.value)
    const canonRoot = stripNonRootTrailingSep(
      pathRulesForShape(effectiveShape).normalize(canonRes.value),
      effectiveShape,
    )

    const infoRes = await env.fileInfo(canonRoot, ctx)
    if (!infoRes.ok) {
      throw mapFsError(infoRes.error, nodeId, rootPath)
    }
    if (infoRes.value.kind !== 'directory') {
      throw new HelmxError('not_a_directory', `scoped root is not a directory on node ${nodeId}: ${rootPath}`, 400, {
        nodeId,
        rootPath,
      })
    }

    return { canonRoot, shape: effectiveShape, env, ctx }
  }

  const withLockedTarget = async <T>(
    lockRelPath: string,
    signal: AbortSignal | undefined,
    fn: (root: ResolvedRoot) => Promise<T>,
    resolvedRoot?: ResolvedRoot,
  ): Promise<T> => {
    const root = resolvedRoot ?? (await resolveRoot(signal))
    const lockAbs = joinCanonicalRootAndRel(root.canonRoot, lockRelPath, root.shape)
    return deps.withTargetLock(
      { nodeId, path: lockAbs },
      async () => {
        assertOnline(signal)
        return fn(root)
      },
      { signal },
    )
  }

  const assertCanonicalContained = async (
    env: ExecutionEnv,
    canonRoot: string,
    absPath: string,
    relPath: string,
    shape: 'posix' | 'win32',
    ctx: Context,
    onNotFound: 'dangling' | 'fs_error' = 'dangling',
  ): Promise<string> => {
    const canonRes = await env.canonicalPath(absPath, ctx)
    if (!canonRes.ok) {
      if (onNotFound === 'dangling' && canonRes.error.code === 'not_found') {
        throw pathEscapeError(nodeId, relPath, `dangling symbolic link rejected for '${relPath}'`)
      }
      throw mapFsError(canonRes.error, nodeId, relPath)
    }
    if (!isCanonicalInsideRoot(canonRoot, canonRes.value, shape, false)) {
      throw pathEscapeError(nodeId, relPath)
    }
    return canonRes.value
  }

  const assertWithinMaxBytes = (
    size: number,
    normRel: string,
    maxBytes: number | undefined,
    subject: 'file' | 'content for' | 'binary payload for' = 'file',
  ): void => {
    if (maxBytes !== undefined && size > maxBytes) {
      throw new HelmxError(
        'payload_too_large',
        `${subject} '${normRel}' (${size} bytes) exceeds maxBytes limit (${maxBytes} bytes)`,
        413,
        { nodeId, path: normRel, size, maxBytes },
      )
    }
  }

  const assertExpectedSha256 = (
    normRel: string,
    expectedSha256: string | undefined,
    actualSha256: string,
  ): void => {
    if (expectedSha256 !== undefined && actualSha256 !== expectedSha256) {
      throw new HelmxError(
        'conflict',
        `CAS mismatch for '${normRel}': file was modified concurrently`,
        409,
        { nodeId, path: normRel, expectedSha256, actualSha256 },
      )
    }
  }

  const commitFileWrite = async (
    env: ExecutionEnv,
    absPath: string,
    normRel: string,
    data: string | Uint8Array,
    size: number,
    ctx: Context,
  ): Promise<ScopedFsWriteResult> => {
    const writeRes = await env.writeFile(absPath, data, ctx)
    if (!writeRes.ok) throw mapFsError(writeRes.error, nodeId, normRel)
    const afterInfo = await env.fileInfo(absPath, ctx)
    return {
      size,
      mtimeMs: afterInfo.ok ? afterInfo.value.mtimeMs : Date.now(),
      sha256: sha256Digest(data),
    }
  }

  /**
   * Verify every existing ancestor segment of `relPath` stays canonically inside `canonRoot`,
   * and verify the leaf itself (which must exist) stays inside `canonRoot`.
   */
  const resolveExistingContained = async (
    env: ExecutionEnv,
    canonRoot: string,
    relPath: string,
    shape: 'posix' | 'win32',
    ctx: Context,
    opts: { allowRoot?: boolean; rejectSymlinkLeaf?: boolean } = {},
  ): Promise<{ absPath: string; canonPath: string; info: { name: string; kind: 'file' | 'directory' | 'symlink'; size: number; mtimeMs: number } }> => {
    if (relPath === '') {
      if (!opts.allowRoot) {
        throw new HelmxError('validation_error', 'relative path must not be empty', 400, { nodeId })
      }
      const rootInfo = await env.fileInfo(canonRoot, ctx)
      if (!rootInfo.ok) throw mapFsError(rootInfo.error, nodeId, relPath)
      return { absPath: canonRoot, canonPath: canonRoot, info: rootInfo.value }
    }

    const segments = relPath.split('/')
    const rules = pathRulesForShape(shape)
    let cursor = canonRoot

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!
      const isLeaf = i === segments.length - 1
      cursor = stripNonRootTrailingSep(rules.join(cursor, seg), shape)

      const infoRes = await env.fileInfo(cursor, ctx)
      if (!infoRes.ok) {
        throw mapFsError(infoRes.error, nodeId, relPath)
      }

      if (infoRes.value.kind === 'symlink') {
        if (isLeaf && opts.rejectSymlinkLeaf) {
          throw pathEscapeError(nodeId, relPath, `symbolic link leaf rejected for '${relPath}'`)
        }
        await assertCanonicalContained(env, canonRoot, cursor, relPath, shape, ctx)
      }

      if (isLeaf) {
        const canonPath = await assertCanonicalContained(env, canonRoot, cursor, relPath, shape, ctx)
        return { absPath: cursor, canonPath, info: infoRes.value }
      }
    }

    // Unreachable because segments.length >= 1.
    throw new HelmxError('validation_error', 'invalid relative path', 400, { nodeId, path: relPath })
  }

  /**
   * Verify containment of every ancestor segment for `relPath` (creating missing parent
   * directories when `mkdirParents` is true) and return the normalized leaf absolute path.
   */
  const prepareParentDir = async (
    env: ExecutionEnv,
    canonRoot: string,
    relPath: string,
    shape: 'posix' | 'win32',
    ctx: Context,
    mkdirParents: boolean,
  ): Promise<string> => {
    const segments = relPath.split('/')
    const rules = pathRulesForShape(shape)
    let cursor = canonRoot

    // Walk parent directory segments.
    for (let i = 0; i < segments.length - 1; i += 1) {
      cursor = stripNonRootTrailingSep(rules.join(cursor, segments[i]!), shape)
      const infoRes = await env.fileInfo(cursor, ctx)
      if (!infoRes.ok) {
        if (infoRes.error.code === 'not_found') {
          if (!mkdirParents) {
            throw new HelmxError('not_found', `parent directory does not exist on node ${nodeId}: ${relPath}`, 404, {
              nodeId,
              path: relPath,
            })
          }
          const mkRes = await env.createDir(cursor, { recursive: false }, ctx)
          if (!mkRes.ok) {
            // Re-check in case a concurrent operation created the directory.
            const recheck = await env.fileInfo(cursor, ctx)
            if (!recheck.ok) throw mapFsError(mkRes.error, nodeId, relPath)
          }
          await assertCanonicalContained(env, canonRoot, cursor, relPath, shape, ctx, 'fs_error')
          continue
        }
        throw mapFsError(infoRes.error, nodeId, relPath)
      }

      if (infoRes.value.kind === 'symlink') {
        const canonRes = await env.canonicalPath(cursor, ctx)
        if (!canonRes.ok) {
          throw pathEscapeError(nodeId, relPath)
        }
        if (!isCanonicalInsideRoot(canonRoot, canonRes.value, shape, false)) {
          throw pathEscapeError(nodeId, relPath)
        }
        const resolvedInfo = await env.fileInfo(canonRes.value, ctx)
        if (!resolvedInfo.ok || resolvedInfo.value.kind !== 'directory') {
          throw new HelmxError('not_a_directory', `parent path is not a directory on node ${nodeId}: ${relPath}`, 400, {
            nodeId,
            path: relPath,
          })
        }
      } else if (infoRes.value.kind !== 'directory') {
        throw new HelmxError('not_a_directory', `parent path is not a directory on node ${nodeId}: ${relPath}`, 400, {
          nodeId,
          path: relPath,
        })
      }
    }

    return stripNonRootTrailingSep(rules.join(cursor, segments[segments.length - 1]!), shape)
  }

  /**
   * Prepare and verify containment for a write target (file may or may not exist yet).
   * Checks every existing ancestor segment (preventing parent symlink escapes), creates missing
   * parent directories when `mkdirParents` is true, and verifies any existing leaf stays contained.
   */
  const prepareWriteTarget = async (
    env: ExecutionEnv,
    canonRoot: string,
    relPath: string,
    shape: 'posix' | 'win32',
    ctx: Context,
    mkdirParents: boolean,
  ): Promise<{ absPath: string; existingInfo?: { kind: 'file' | 'directory' | 'symlink'; size: number; mtimeMs: number } }> => {
    const absPath = await prepareParentDir(env, canonRoot, relPath, shape, ctx, mkdirParents)
    const leafInfoRes = await env.fileInfo(absPath, ctx)
    if (!leafInfoRes.ok) {
      if (leafInfoRes.error.code === 'not_found') {
        return { absPath }
      }
      throw mapFsError(leafInfoRes.error, nodeId, relPath)
    }

    if (leafInfoRes.value.kind === 'directory') {
      throw new HelmxError('is_directory', `target path is a directory on node ${nodeId}: ${relPath}`, 400, {
        nodeId,
        path: relPath,
      })
    }

    const leafCanon = await assertCanonicalContained(env, canonRoot, absPath, relPath, shape, ctx)
    if (leafInfoRes.value.kind === 'symlink') {
      const targetInfo = await env.fileInfo(leafCanon, ctx)
      if (targetInfo.ok && targetInfo.value.kind === 'directory') {
        throw new HelmxError('is_directory', `target symlink points to a directory on node ${nodeId}: ${relPath}`, 400, {
          nodeId,
          path: relPath,
        })
      }
    }
    return { absPath, existingInfo: leafInfoRes.value }
  }

  const readStrictTextContent = async (
    env: ExecutionEnv,
    absPath: string,
    normRel: string,
    ctx: Context,
    maxBytes?: number,
  ): Promise<{ content: string; size: number; sha256: string }> => {
    if (typeof env.readBinaryFile === 'function') {
      const binRes = await env.readBinaryFile(absPath, ctx)
      if (!binRes.ok) throw mapFsError(binRes.error, nodeId, normRel)
      const bytes = binRes.value
      assertWithinMaxBytes(bytes.byteLength, normRel, maxBytes)
      return {
        content: decodeStrictUtf8Bytes(bytes, nodeId, normRel),
        size: bytes.byteLength,
        sha256: sha256Digest(bytes),
      }
    }
    const contentRes = await env.readTextFile(absPath, ctx)
    if (!contentRes.ok) throw mapFsError(contentRes.error, nodeId, normRel)
    const content = contentRes.value
    const byteSize = Buffer.byteLength(content, 'utf8')
    assertWithinMaxBytes(byteSize, normRel, maxBytes)
    return { content, size: byteSize, sha256: sha256Digest(content) }
  }

  const readExistingTextContained = async (
    env: ExecutionEnv,
    canonRoot: string,
    normRel: string,
    shape: 'posix' | 'win32',
    ctx: Context,
    maxBytes?: number,
  ): Promise<{ absPath: string; content: string; size: number; mtimeMs: number; sha256: string }> => {
    const resolved = await resolveExistingContained(env, canonRoot, normRel, shape, ctx)
    let fileMeta = resolved.info
    if (fileMeta.kind === 'symlink') {
      const targetInfo = await env.fileInfo(resolved.canonPath, ctx)
      if (!targetInfo.ok) throw mapFsError(targetInfo.error, nodeId, normRel)
      fileMeta = targetInfo.value
    }
    if (fileMeta.kind === 'directory') {
      throw new HelmxError('is_directory', `path is a directory on node ${nodeId}: ${normRel}`, 400, {
        nodeId,
        path: normRel,
      })
    }
    assertWithinMaxBytes(fileMeta.size, normRel, maxBytes)
    const decoded = await readStrictTextContent(env, resolved.absPath, normRel, ctx, maxBytes)
    return {
      absPath: resolved.absPath,
      content: decoded.content,
      size: decoded.size,
      mtimeMs: fileMeta.mtimeMs,
      sha256: decoded.sha256,
    }
  }

  const assertTextSizeWithinMaxBytes = (content: string, normRel: string, maxBytes?: number): number => {
    const byteSize = Buffer.byteLength(content, 'utf8')
    assertWithinMaxBytes(byteSize, normRel, maxBytes, 'content for')
    return byteSize
  }

  const updateExistingTextLocked = async (
    normRel: string,
    computeNext: (snapshot: ScopedFsUpdateTextSnapshot) => string | Promise<string>,
    opts?: ScopedFsUpdateTextCasOptions,
  ): Promise<ScopedFsUpdateTextResult> => {
    assertValidMaxBytes(opts?.maxBytes, nodeId)
    return withLockedTarget(normRel, opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
      const current = await readExistingTextContained(env, canonRoot, normRel, shape, ctx, opts?.maxBytes)
      assertExpectedSha256(normRel, opts?.expectedSha256, current.sha256)

      const nextContent = await computeNext({
        content: current.content,
        size: current.size,
        mtimeMs: current.mtimeMs,
        sha256: current.sha256,
      })
      if (typeof nextContent !== 'string') {
        throw new HelmxError('validation_error', 'updater must return a string', 400, { nodeId, path: normRel })
      }
      const nextByteSize = assertTextSizeWithinMaxBytes(nextContent, normRel, opts?.maxBytes)

      if (nextContent === current.content) {
        return {
          content: current.content,
          size: current.size,
          mtimeMs: current.mtimeMs,
          sha256: current.sha256,
          changed: false,
        }
      }

      const written = await commitFileWrite(env, current.absPath, normRel, nextContent, nextByteSize, ctx)
      return {
        content: nextContent,
        ...written,
        changed: true,
      }
    })
  }

  return {
    nodeId,
    rootPath,

    async canonicalRoot(signal?: AbortSignal): Promise<string> {
      const { canonRoot } = await resolveRoot(signal)
      return canonRoot
    },

    async stat(relPath: string, signal?: AbortSignal): Promise<ScopedFsStat> {
      const normRel = normalizeScopedRelPath(relPath, { allowEmpty: true })
      const { canonRoot, shape, env, ctx } = await resolveRoot(signal)
      const resolved = await resolveExistingContained(env, canonRoot, normRel, shape, ctx, { allowRoot: true })
      let effectiveInfo = resolved.info
      if (resolved.info.kind === 'symlink') {
        const targetInfo = await env.fileInfo(resolved.canonPath, ctx)
        if (targetInfo.ok) {
          effectiveInfo = targetInfo.value
        }
      }
      const name = normRel === '' ? pathRulesForShape(shape).basename(canonRoot) : normRel.slice(normRel.lastIndexOf('/') + 1)
      return {
        name,
        relPath: normRel,
        path: resolved.absPath,
        kind: effectiveInfo.kind,
        size: effectiveInfo.size,
        mtimeMs: effectiveInfo.mtimeMs,
      }
    },

    async readText(relPath: string, opts?: ScopedFsReadTextOptions): Promise<ScopedFsReadTextResult> {
      const normRel = normalizeScopedRelPath(relPath)
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      const { canonRoot, shape, env, ctx } = await resolveRoot(opts?.signal)
      const read = await readExistingTextContained(env, canonRoot, normRel, shape, ctx, opts?.maxBytes)
      return {
        content: read.content,
        size: read.size,
        mtimeMs: read.mtimeMs,
        sha256: read.sha256,
      }
    },

    async readTextTail(relPath: string, opts?: ScopedFsReadTextTailOptions): Promise<ScopedFsReadTextTailResult> {
      const normRel = normalizeScopedRelPath(relPath)
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      const budget = Math.min(MAX_TEXT_TAIL_BYTES, opts?.maxBytes ?? DEFAULT_TEXT_TAIL_MAX_BYTES)

      const { canonRoot, shape, env, ctx } = await resolveRoot(opts?.signal)
      const resolved = await resolveExistingContained(env, canonRoot, normRel, shape, ctx, {
        rejectSymlinkLeaf: true,
      })
      if (resolved.info.kind === 'directory') {
        throw new HelmxError('is_directory', `path is a directory on node ${nodeId}: ${normRel}`, 400, {
          nodeId,
          path: normRel,
        })
      }

      const opened = await env.openBinaryReader(resolved.absPath, { noFollow: true }, ctx)
      if (!opened.ok) {
        if (opened.error.code === 'invalid') {
          const recheck = await env.fileInfo(resolved.absPath, ctx)
          if (recheck.ok && recheck.value.kind === 'symlink') {
            throw pathEscapeError(nodeId, normRel, `symbolic link leaf rejected for '${normRel}'`)
          }
        }
        throw mapFsError(opened.error, nodeId, normRel)
      }

      const reader = opened.value
      try {
        const infoRes = await reader.info(ctx)
        if (!infoRes.ok) throw mapFsError(infoRes.error, nodeId, normRel)
        const info = infoRes.value
        if (info.kind !== 'file') {
          throw new HelmxError(
            info.kind === 'directory' ? 'is_directory' : 'validation_error',
            `path is not a regular file on node ${nodeId}: ${normRel}`,
            400,
            { nodeId, path: normRel },
          )
        }
        if (info.size === 0 || budget === 0) {
          return { content: '', size: info.size, mtimeMs: info.mtimeMs, truncated: info.size > 0 }
        }

        const startOffset = Math.max(0, info.size - budget)
        const targetBytes = info.size - startOffset
        const chunks: Uint8Array[] = []
        let offset = startOffset
        let collected = 0
        while (collected < targetBytes) {
          assertOnline(opts?.signal)
          const readRes = await reader.read(offset, targetBytes - collected, ctx)
          if (!readRes.ok) throw mapFsError(readRes.error, nodeId, normRel)
          const chunk = readRes.value
          if (chunk.byteLength === 0) break
          chunks.push(chunk)
          offset += chunk.byteLength
          collected += chunk.byteLength
        }

        const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
        // Skip any leading UTF-8 continuation bytes when seeking mid-file so a split multi-byte char never yields U+FFFD.
        let trimStart = 0
        if (startOffset > 0) {
          while (trimStart < merged.byteLength && (merged[trimStart]! & 0xc0) === 0x80) {
            trimStart += 1
          }
        }
        const content = Buffer.from(
          merged.buffer,
          merged.byteOffset + trimStart,
          merged.byteLength - trimStart,
        ).toString('utf8')
        return {
          content,
          size: info.size,
          mtimeMs: info.mtimeMs,
          truncated: startOffset > 0,
        }
      } finally {
        await reader.close(BACKGROUND_CONTEXT).catch(() => undefined)
      }
    },

    async writeTextCas(
      relPath: string,
      content: string,
      opts?: ScopedFsWriteTextCasOptions,
    ): Promise<ScopedFsWriteResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (typeof content !== 'string') {
        throw new HelmxError('validation_error', 'content must be a string', 400, { nodeId, path: normRel })
      }
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      const byteSize = assertTextSizeWithinMaxBytes(content, normRel, opts?.maxBytes)

      return withLockedTarget(normRel, opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
        const { absPath, existingInfo } = await prepareWriteTarget(
          env,
          canonRoot,
          normRel,
          shape,
          ctx,
          opts?.mkdirParents === true,
        )

        if (opts?.expectedSha256 !== undefined) {
          if (existingInfo === undefined) {
            throw new HelmxError(
              'conflict',
              `CAS mismatch for '${normRel}': expected existing file with sha256 ${opts.expectedSha256}, but file does not exist`,
              409,
              { nodeId, path: normRel, expectedSha256: opts.expectedSha256, actualSha256: null },
            )
          }
          const currentRes =
            typeof env.readBinaryFile === 'function'
              ? await env.readBinaryFile(absPath, ctx)
              : await env.readTextFile(absPath, ctx)
          if (!currentRes.ok) {
            if (currentRes.error.code === 'not_found') {
              throw new HelmxError(
                'conflict',
                `CAS mismatch for '${normRel}': file disappeared before write`,
                409,
                { nodeId, path: normRel, expectedSha256: opts.expectedSha256, actualSha256: null },
              )
            }
            throw mapFsError(currentRes.error, nodeId, normRel)
          }
          assertExpectedSha256(normRel, opts.expectedSha256, sha256Digest(currentRes.value))
        }

        return commitFileWrite(env, absPath, normRel, content, byteSize, ctx)
      })
    },

    async updateTextCas(
      relPath: string,
      updater: (snapshot: ScopedFsUpdateTextSnapshot) => string | Promise<string>,
      opts?: ScopedFsUpdateTextCasOptions,
    ): Promise<ScopedFsUpdateTextResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (typeof updater !== 'function') {
        throw new HelmxError('validation_error', 'updater must be a function', 400, { nodeId, path: normRel })
      }
      return updateExistingTextLocked(normRel, updater, opts)
    },

    async editText(
      relPath: string,
      edits: readonly ScopedFsTextEdit[],
      opts?: ScopedFsEditTextOptions,
    ): Promise<ScopedFsEditTextResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (!Array.isArray(edits) || edits.length === 0) {
        throw new HelmxError('validation_error', 'edits must be a non-empty array of replacements', 400, {
          nodeId,
          path: normRel,
        })
      }
      if (opts?.transformContent !== undefined && typeof opts.transformContent !== 'function') {
        throw new HelmxError('validation_error', 'transformContent must be a function', 400, { nodeId, path: normRel })
      }

      let totalReplacements = 0
      const updated = await updateExistingTextLocked(
        normRel,
        ({ content }) => {
          const applied = applyTextEdits(content, edits, {
            displayPath: normRel,
            fuzzy: opts?.fuzzy === true,
            ...(opts?.redact !== undefined ? { redact: opts.redact } : {}),
          })
          if (!applied.ok) {
            throw mapTextEditError(applied.error, nodeId, normRel)
          }
          totalReplacements = applied.totalReplacements
          if (opts?.transformContent === undefined) return applied.updatedContent
          assertTextSizeWithinMaxBytes(applied.updatedContent, normRel, opts.maxBytes)
          const finalContent = opts.transformContent(applied.updatedContent)
          if (typeof finalContent !== 'string') {
            throw new HelmxError('validation_error', 'transformContent must return a string', 400, {
              nodeId,
              path: normRel,
            })
          }
          return finalContent
        },
        opts,
      )
      return { ...updated, totalReplacements }
    },

    async createExclusive(
      relPath: string,
      content: string,
      opts?: ScopedFsCreateExclusiveOptions,
    ): Promise<ScopedFsWriteResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (typeof content !== 'string') {
        throw new HelmxError('validation_error', 'content must be a string', 400, { nodeId, path: normRel })
      }
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      const byteSize = assertTextSizeWithinMaxBytes(content, normRel, opts?.maxBytes)

      return withLockedTarget(normRel, opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
        const { absPath, existingInfo } = await prepareWriteTarget(
          env,
          canonRoot,
          normRel,
          shape,
          ctx,
          opts?.mkdirParents === true,
        )
        if (existingInfo !== undefined) {
          throw new HelmxError('already_exists', `file already exists on node ${nodeId}: ${normRel}`, 409, {
            nodeId,
            path: normRel,
          })
        }
        return commitFileWrite(env, absPath, normRel, content, byteSize, ctx)
      })
    },

    async writeBinary(
      relPath: string,
      bytes: Uint8Array,
      opts?: ScopedFsWriteBinaryOptions,
    ): Promise<ScopedFsWriteResult> {
      const normRel = normalizeScopedRelPath(relPath)
      if (!(bytes instanceof Uint8Array)) {
        throw new HelmxError('validation_error', 'bytes must be a Uint8Array', 400, { nodeId, path: normRel })
      }
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      assertWithinMaxBytes(bytes.byteLength, normRel, opts?.maxBytes, 'binary payload for')

      return withLockedTarget(normRel, opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
        const { absPath } = await prepareWriteTarget(
          env,
          canonRoot,
          normRel,
          shape,
          ctx,
          opts?.mkdirParents === true,
        )
        return commitFileWrite(env, absPath, normRel, bytes, bytes.byteLength, ctx)
      })
    },

    async openBinaryStream(
      relPath: string,
      opts?: ScopedFsOpenBinaryStreamOptions,
    ): Promise<ScopedFsBinaryStreamResult> {
      const normRel = normalizeScopedRelPath(relPath)
      assertValidMaxBytes(opts?.maxBytes, nodeId)
      const rawChunkBytes = opts?.chunkBytes ?? DEFAULT_BINARY_STREAM_CHUNK_BYTES
      if (typeof rawChunkBytes !== 'number' || !Number.isSafeInteger(rawChunkBytes) || rawChunkBytes < 1) {
        throw new HelmxError('validation_error', 'chunkBytes must be a positive safe integer', 400, { nodeId })
      }
      const chunkBytes = Math.min(MAX_BINARY_STREAM_CHUNK_BYTES, Math.max(MIN_BINARY_STREAM_CHUNK_BYTES, rawChunkBytes))

      const { canonRoot, shape, env, ctx } = await resolveRoot(opts?.signal)
      const resolved = await resolveExistingContained(env, canonRoot, normRel, shape, ctx, {
        rejectSymlinkLeaf: true,
      })
      if (resolved.info.kind === 'directory') {
        throw new HelmxError('is_directory', `path is a directory on node ${nodeId}: ${normRel}`, 400, {
          nodeId,
          path: normRel,
        })
      }
      assertWithinMaxBytes(resolved.info.size, normRel, opts?.maxBytes)

      const opened = await env.openBinaryReader(resolved.absPath, { noFollow: true }, ctx)
      if (!opened.ok) {
        if (opened.error.code === 'invalid') {
          const recheck = await env.fileInfo(resolved.absPath, ctx)
          if (recheck.ok && recheck.value.kind === 'symlink') {
            throw pathEscapeError(nodeId, normRel, `symbolic link leaf rejected for '${normRel}'`)
          }
        }
        throw mapFsError(opened.error, nodeId, normRel)
      }

      const reader = opened.value
      let closed = false
      const close = async (): Promise<void> => {
        if (closed) return
        closed = true
        await reader.close(BACKGROUND_CONTEXT).catch(() => undefined)
      }

      try {
        const infoRes = await reader.info(ctx)
        if (!infoRes.ok) throw mapFsError(infoRes.error, nodeId, normRel)
        const info = infoRes.value
        if (info.kind !== 'file') {
          throw new HelmxError(
            info.kind === 'directory' ? 'is_directory' : 'validation_error',
            `path is not a regular file on node ${nodeId}: ${normRel}`,
            400,
            { nodeId, path: normRel },
          )
        }
        assertWithinMaxBytes(info.size, normRel, opts?.maxBytes)

        const headLen = info.size > 0 ? Math.min(info.size, Math.min(HEAD_SNIFF_BYTES, chunkBytes)) : 0
        let headBytes: Uint8Array
        if (headLen > 0) {
          const headRes = await reader.read(0, headLen, ctx)
          if (!headRes.ok) throw mapFsError(headRes.error, nodeId, normRel)
          // Dedicated copy so caller inspection never shares Node Buffer pool slabs.
          headBytes = copyToDedicatedBytes(headRes.value)
        } else {
          headBytes = new Uint8Array(0)
        }

        const filename = normRel.slice(normRel.lastIndexOf('/') + 1)
        const sniffed = sniffBinaryMime(headBytes, filename)

        let headEmitted = false
        let offset = headBytes.byteLength
        let totalStreamed = 0
        const assertStreamBudget = (): void => {
          if (opts?.maxBytes !== undefined && totalStreamed > opts.maxBytes) {
            throw new HelmxError(
              'payload_too_large',
              `file '${normRel}' exceeded maxBytes limit (${opts.maxBytes} bytes)`,
              413,
              { nodeId, path: normRel, maxBytes: opts.maxBytes },
            )
          }
        }

        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              if (opts?.signal?.aborted) {
                throw new HelmxError('aborted', 'binary stream cancelled', 499, { nodeId, path: normRel })
              }
              if (!headEmitted) {
                headEmitted = true
                if (headBytes.byteLength === 0) {
                  await close()
                  controller.close()
                  return
                }
                totalStreamed += headBytes.byteLength
                assertStreamBudget()
                controller.enqueue(copyToDedicatedBytes(headBytes))
                if (headBytes.byteLength < headLen || offset >= info.size) {
                  await close()
                  controller.close()
                }
                return
              }

              assertOnline(opts?.signal)
              const readRes = await reader.read(offset, chunkBytes, ctx)
              if (!readRes.ok) throw mapFsError(readRes.error, nodeId, normRel)
              const chunk = readRes.value
              if (chunk.byteLength === 0) {
                await close()
                controller.close()
                return
              }
              offset += chunk.byteLength
              totalStreamed += chunk.byteLength
              assertStreamBudget()
              controller.enqueue(copyToDedicatedBytes(chunk))
            } catch (err) {
              await close()
              controller.error(err)
            }
          },
          async cancel() {
            await close()
          },
        })

        return {
          size: info.size,
          mtimeMs: info.mtimeMs,
          mimeType: sniffed.mime,
          inlineSafe: sniffed.inlineSafe,
          headBytes,
          stream,
          close,
        }
      } catch (error) {
        await close()
        throw error
      }
    },

    async removeFile(relPath: string, opts?: ScopedFsRemoveFileOptions): Promise<void> {
      const normRel = normalizeScopedRelPath(relPath)
      const rejectSymlink = opts?.rejectSymlink !== false

      await withLockedTarget(normRel, opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
        const resolved = await resolveExistingContained(env, canonRoot, normRel, shape, ctx, {
          rejectSymlinkLeaf: rejectSymlink,
        })
        if (resolved.info.kind === 'directory') {
          throw new HelmxError('is_directory', `cannot removeFile on directory '${normRel}'`, 400, {
            nodeId,
            path: normRel,
          })
        }
        const removeRes = await env.remove(resolved.absPath, { recursive: false, force: false }, ctx)
        if (!removeRes.ok) throw mapFsError(removeRes.error, nodeId, normRel)
      })
    },

    async renameFile(
      fromRelPath: string,
      toRelPath: string,
      opts?: ScopedFsRenameFileOptions,
    ): Promise<ScopedFsRenameFileResult> {
      const normFrom = normalizeScopedRelPath(fromRelPath)
      const normTo = normalizeScopedRelPath(toRelPath)
      const rejectSymlink = opts?.rejectSymlink !== false

      return withLockedTarget('', opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
        const resolvedFrom = await resolveExistingContained(env, canonRoot, normFrom, shape, ctx, {
          rejectSymlinkLeaf: rejectSymlink,
        })
        if (resolvedFrom.info.kind === 'directory') {
          throw new HelmxError('is_directory', `cannot renameFile on directory '${normFrom}'`, 400, {
            nodeId,
            path: normFrom,
          })
        }
        if (normFrom === normTo) {
          return { size: resolvedFrom.info.size, mtimeMs: resolvedFrom.info.mtimeMs }
        }

        const dest = await prepareWriteTarget(
          env,
          canonRoot,
          normTo,
          shape,
          ctx,
          opts?.mkdirParents === true,
        )
        const caseOnlySameFile = normFrom.toLowerCase() === normTo.toLowerCase()
        if (dest.existingInfo !== undefined && opts?.overwrite !== true && !caseOnlySameFile) {
          throw new HelmxError('already_exists', `file already exists on node ${nodeId}: ${normTo}`, 409, {
            nodeId,
            path: normTo,
          })
        }

        const renameRes = await env.renameFile(resolvedFrom.absPath, dest.absPath, ctx)
        if (!renameRes.ok) throw mapFsError(renameRes.error, nodeId, normTo)
        const afterInfo = await env.fileInfo(dest.absPath, ctx)
        return {
          size: afterInfo.ok ? afterInfo.value.size : resolvedFrom.info.size,
          mtimeMs: afterInfo.ok ? afterInfo.value.mtimeMs : Date.now(),
        }
      })
    },

    async createDir(relPath: string, opts?: ScopedFsCreateDirOptions): Promise<void> {
      const normRel = normalizeScopedRelPath(relPath)
      const recursive = opts?.recursive === true

      await withLockedTarget(normRel, opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
        const absPath = await prepareParentDir(env, canonRoot, normRel, shape, ctx, recursive)
        const leafInfo = await env.fileInfo(absPath, ctx)
        if (leafInfo.ok) {
          const leafCanon = await env.canonicalPath(absPath, ctx)
          if (!leafCanon.ok) {
            throw pathEscapeError(nodeId, normRel, `dangling symbolic link rejected for '${normRel}'`)
          }
          if (!isCanonicalInsideRoot(canonRoot, leafCanon.value, shape, false)) {
            throw pathEscapeError(nodeId, normRel)
          }
          if (leafInfo.value.kind === 'directory' && recursive) {
            return
          }
          throw new HelmxError('already_exists', `path already exists on node ${nodeId}: ${normRel}`, 409, {
            nodeId,
            path: normRel,
          })
        }
        if (leafInfo.error.code !== 'not_found') {
          throw mapFsError(leafInfo.error, nodeId, normRel)
        }

        const mkRes = await env.createDir(absPath, { recursive: false }, ctx)
        if (!mkRes.ok) throw mapFsError(mkRes.error, nodeId, normRel)
        await assertCanonicalContained(env, canonRoot, absPath, normRel, shape, ctx, 'fs_error')
      })
    },

    async renameDir(
      fromRelPath: string,
      toRelPath: string,
      opts?: ScopedFsRenameDirOptions,
    ): Promise<void> {
      const normFrom = normalizeScopedRelPath(fromRelPath)
      const normTo = normalizeScopedRelPath(toRelPath)
      const rejectSymlink = opts?.rejectSymlink !== false
      const root = await resolveRoot(opts?.signal)

      const descendantCheckFrom = root.shape === 'win32' ? normFrom.toLowerCase() : normFrom
      const descendantCheckTo = root.shape === 'win32' ? normTo.toLowerCase() : normTo
      if (descendantCheckTo.startsWith(`${descendantCheckFrom}/`)) {
        throw new HelmxError(
          'validation_error',
          `cannot move directory '${normFrom}' into its own descendant '${normTo}'`,
          400,
          { nodeId, from: normFrom, to: normTo },
        )
      }

      await withLockedTarget(
        '',
        opts?.signal,
        async ({ canonRoot, shape, env, ctx }) => {
          const resolvedFrom = await resolveExistingContained(env, canonRoot, normFrom, shape, ctx, {
            rejectSymlinkLeaf: rejectSymlink,
          })
          if (resolvedFrom.info.kind !== 'directory') {
            throw new HelmxError('not_a_directory', `cannot renameDir on non-directory '${normFrom}'`, 400, {
              nodeId,
              path: normFrom,
            })
          }
          if (normFrom === normTo) return

          const destAbsPath = await prepareParentDir(
            env,
            canonRoot,
            normTo,
            shape,
            ctx,
            opts?.mkdirParents === true,
          )
          const destInfo = await env.fileInfo(destAbsPath, ctx)
          if (destInfo.ok) {
            const destCanon = await env.canonicalPath(destAbsPath, ctx)
            const sameUnderlyingDir =
              destCanon.ok &&
              normFrom.toLowerCase() === normTo.toLowerCase() &&
              (shape === 'win32'
                ? destCanon.value.toLowerCase() === resolvedFrom.canonPath.toLowerCase()
                : destCanon.value === resolvedFrom.canonPath)
            if (!sameUnderlyingDir) {
              throw new HelmxError('already_exists', `directory or file already exists on node ${nodeId}: ${normTo}`, 409, {
                nodeId,
                path: normTo,
              })
            }
          } else if (destInfo.error.code !== 'not_found') {
            throw mapFsError(destInfo.error, nodeId, normTo)
          }

          const renameRes = await env.renameFile(resolvedFrom.absPath, destAbsPath, ctx)
          if (!renameRes.ok) throw mapFsError(renameRes.error, nodeId, normTo)
        },
        root,
      )
    },

    async removeDir(relPath: string, opts?: ScopedFsRemoveDirOptions): Promise<void> {
      const normRel = normalizeScopedRelPath(relPath)
      const rejectSymlink = opts?.rejectSymlink !== false
      const recursive = opts?.recursive === true

      await withLockedTarget(normRel, opts?.signal, async ({ canonRoot, shape, env, ctx }) => {
        const resolved = await resolveExistingContained(env, canonRoot, normRel, shape, ctx, {
          rejectSymlinkLeaf: rejectSymlink,
        })
        if (resolved.info.kind !== 'directory') {
          throw new HelmxError('not_a_directory', `cannot removeDir on non-directory '${normRel}'`, 400, {
            nodeId,
            path: normRel,
          })
        }
        if (!recursive) {
          const listed = await env.listDir(resolved.absPath, ctx)
          if (!listed.ok) throw mapFsError(listed.error, nodeId, normRel)
          const nonDot = listed.value.filter((entry) => entry.name && entry.name !== '.' && entry.name !== '..')
          if (nonDot.length > 0) {
            throw new HelmxError('directory_not_empty', `directory is not empty on node ${nodeId}: ${normRel}`, 409, {
              nodeId,
              path: normRel,
              entryCount: nonDot.length,
            })
          }
        }
        // `env.remove` uses `fs.rm`, which requires `recursive: true` even for empty directories
        // (emptiness has already been strictly enforced above inside `withTargetLock` when `!recursive`).
        const removeRes = await env.remove(resolved.absPath, { recursive: true, force: false }, ctx)
        if (!removeRes.ok) throw mapFsError(removeRes.error, nodeId, normRel)
      })
    },

    async listDir(relDirPath = '', signal?: AbortSignal): Promise<ScopedFsDirEntry[]> {
      const normRel = normalizeScopedRelPath(relDirPath, { allowEmpty: true })
      const { canonRoot, shape, env, ctx } = await resolveRoot(signal)
      const resolved = await resolveExistingContained(env, canonRoot, normRel, shape, ctx, { allowRoot: true })
      let dirKind = resolved.info.kind
      if (dirKind === 'symlink') {
        const targetInfo = await env.fileInfo(resolved.canonPath, ctx)
        if (!targetInfo.ok) throw mapFsError(targetInfo.error, nodeId, normRel)
        dirKind = targetInfo.value.kind
      }
      if (dirKind !== 'directory') {
        throw new HelmxError('not_a_directory', `path is not a directory on node ${nodeId}: ${normRel}`, 400, {
          nodeId,
          path: normRel,
        })
      }
      const listed = await env.listDir(resolved.absPath, ctx)
      if (!listed.ok) throw mapFsError(listed.error, nodeId, normRel)
      return listed.value
        .filter((entry) => entry.name && entry.name !== '.' && entry.name !== '..')
        .map((entry) => ({
          name: entry.name,
          relPath: normRel === '' ? entry.name : `${normRel}/${entry.name}`,
          path: entry.path,
          kind: entry.kind,
          size: entry.size,
          mtimeMs: entry.mtimeMs,
        }))
    },

    async scanTree(opts?: EnvScanTreeOptions, signal?: AbortSignal): Promise<EnvScanTreeResult> {
      const { canonRoot } = await resolveRoot(signal)
      return deps.scanTree(nodeId, canonRoot, opts, signal)
    },
  }
}
