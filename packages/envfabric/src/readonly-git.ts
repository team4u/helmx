/**
 * Generic cross-node read-only Git history primitive (`createReadOnlyGitHistory`).
 *
 * Pure mechanism (zero business/notes semantics):
 * - Works uniformly on `local` and online remote POSIX/Windows nodes via `ExecutionEnv.exec`
 *   (argv array — zero shell interpolation, bounded 10s timeout);
 * - 0ms offline fail-fast (`409 node_offline`);
 * - Enforces canonical root containment (`403 path_escape`) and strict lowercase hex SHA
 *   validation (`^[0-9a-f]{7,40}$`) on revision reads;
 * - Safe opt-in `initRepo` strictly when `canInitGit === true` (`409` if already inside a repo,
 *   `501` if git is unavailable);
 * - NEVER runs `git checkout`, `git reset`, `git restore`, or any working-tree-mutating command.
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import {
  HelmxError,
  normalizeTargetPath,
  pathRulesForShape,
  type HelmxHostReadOnlyGitHistoryApi,
  type ReadOnlyGitCommitPathsOptions,
  type ReadOnlyGitCommitPathsResult,
  type ReadOnlyGitHistoryEntry,
  type ReadOnlyGitHistoryResult,
  type ReadOnlyGitInitResult,
  type ReadOnlyGitRepoInfo,
  type ReadOnlyGitRevisionResult,
  type ScopedNodeFs,
} from '@helmx/protocol'
import {
  computeCrossOsPosixRelative,
  isCanonicalInsideRoot,
  joinCanonicalRootAndRel,
  normalizeScopedRelPath,
  resolveTargetShape,
  stripNonRootTrailingSep,
  type TargetLockFn,
} from './scoped-fs.js'

const GIT_EXEC_TIMEOUT_SEC = 10
const DEFAULT_HISTORY_LIMIT = 30
const MAX_HISTORY_LIMIT = 200
const DEFAULT_REVISION_MAX_BYTES = 10 * 1024 * 1024
const STRICT_HEX_SHA_RE = /^[0-9a-f]{7,40}$/
const GIT_LOG_FORMAT = '%x1e%H%x1f%h%x1f%aI%x1f%at%x1f%an%x1f%s%x1f'

/** The daemon's `git` could not be executed (missing binary / launcher failure). */
const gitUnavailable = (nodeId: string): HelmxError =>
  new HelmxError('git_unavailable', `Git binary is not available on node ${nodeId}`, 501, { nodeId })

/** Operator-facing reason for a non-zero git exit: its stderr, or the bare exit code when stderr is empty. */
const describeGitFailure = (outcome: GitExecOutcome): string => outcome.stderr.trim() || `exit ${String(outcome.exitCode)}`

export interface ReadOnlyGitHistoryHostDeps {
  isOnline(nodeId: string): boolean
  nodePlatformOf(nodeId: string): string | undefined
  envFor(nodeId: string, cwd: string): ExecutionEnv
  scopedFs(target: { nodeId: string; rootPath: string }): ScopedNodeFs
  withTargetLock: TargetLockFn
}

interface GitExecOutcome {
  spawnFailed: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  exceededMaxBytes: boolean
}

function sameCanonical(a: string, b: string, shape: 'posix' | 'win32'): boolean {
  const rules = pathRulesForShape(shape)
  const na = stripNonRootTrailingSep(rules.normalize(a), shape)
  const nb = stripNonRootTrailingSep(rules.normalize(b), shape)
  return shape === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

async function execGit(
  env: ExecutionEnv,
  nodeId: string,
  cwd: string,
  args: readonly string[],
  opts: { maxStdoutBytes?: number; signal?: AbortSignal } = {},
): Promise<GitExecOutcome> {
  if (opts.signal?.aborted) {
    throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
  }
  const internalAbort = new AbortController()
  const combinedSignal =
    opts.signal === undefined ? internalAbort.signal : AbortSignal.any([opts.signal, internalAbort.signal])
  const ctx = withAbortSignal(combinedSignal, BACKGROUND_CONTEXT)

  let stdout = ''
  let stderr = ''
  let stdoutBytes = 0
  let exceededMaxBytes = false

  const result = await env.exec(
    ['git', ...args],
    {
      cwd,
      env: { GIT_TERMINAL_PROMPT: '0' },
      inheritEnv: true,
      timeout: GIT_EXEC_TIMEOUT_SEC,
      onOutput: (text, _ctx, info) => {
        if (info.stream === 'stderr') {
          if (stderr.length < 64 * 1024) stderr += text
          return
        }
        if (opts.maxStdoutBytes !== undefined) {
          stdoutBytes += Buffer.byteLength(text, 'utf8')
          if (stdoutBytes > opts.maxStdoutBytes) {
            exceededMaxBytes = true
            internalAbort.abort()
            return
          }
        }
        stdout += text
      },
    },
    ctx,
  )

  if (exceededMaxBytes) {
    return { spawnFailed: false, exitCode: null, stdout: '', stderr, exceededMaxBytes: true }
  }
  if (opts.signal?.aborted) {
    throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
  }
  if (!result.ok) {
    if (result.error.code === 'aborted') {
      throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
    }
    if (result.error.code === 'timeout') {
      throw new HelmxError('timeout', `git ${args[0] ?? ''} timed out after ${GIT_EXEC_TIMEOUT_SEC}s on node ${nodeId}`, 504, {
        nodeId,
      })
    }
    if (result.error.code === 'spawn_error' || result.error.code === 'shell_unavailable') {
      return { spawnFailed: true, exitCode: null, stdout, stderr: stderr || result.error.message, exceededMaxBytes: false }
    }
    throw new HelmxError('git_error', `git execution failed on node ${nodeId}: ${result.error.message}`, 502, {
      nodeId,
      code: result.error.code,
    })
  }
  return {
    spawnFailed: false,
    exitCode: result.value.exitCode,
    stdout,
    stderr,
    exceededMaxBytes: false,
  }
}

function looksLikeMissingGit(outcome: GitExecOutcome): boolean {
  if (outcome.spawnFailed) return true
  if (outcome.exitCode === 127) return true
  const errLower = outcome.stderr.toLowerCase()
  return errLower.includes('enoent') || errLower.includes('not recognized') || errLower.includes('command not found')
}

/**
 * Verify all existing path segments of `relPath` under `canonRoot` do not escape via symlinks.
 * Tolerates non-existent leaves/ancestors so deleted historical files can still be inspected.
 */
async function assertExistingSegmentsContained(
  env: ExecutionEnv,
  nodeId: string,
  canonRoot: string,
  relPath: string,
  shape: 'posix' | 'win32',
  signal?: AbortSignal,
): Promise<void> {
  const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
  const rules = pathRulesForShape(shape)
  const segments = relPath.split('/')
  let cursor = canonRoot

  for (const seg of segments) {
    cursor = stripNonRootTrailingSep(rules.join(cursor, seg), shape)
    const infoRes = await env.fileInfo(cursor, ctx)
    if (!infoRes.ok) {
      if (infoRes.error.code === 'not_found' || infoRes.error.code === 'not_directory') {
        return
      }
      if (infoRes.error.code === 'aborted') {
        throw new HelmxError('aborted', 'git history operation cancelled', 499, { nodeId })
      }
      throw new HelmxError('fs_error', infoRes.error.message, 502, { nodeId, path: relPath })
    }
    if (infoRes.value.kind === 'symlink') {
      const canonRes = await env.canonicalPath(cursor, ctx)
      if (!canonRes.ok || !isCanonicalInsideRoot(canonRoot, canonRes.value, shape, false)) {
        throw new HelmxError('path_escape', `path '${relPath}' escapes root boundary`, 403, {
          nodeId,
          path: relPath,
        })
      }
    }
  }
}

export function createReadOnlyGitHistory(deps: ReadOnlyGitHistoryHostDeps): HelmxHostReadOnlyGitHistoryApi {
  const assertOnline = (nodeId: string, signal?: AbortSignal): void => {
    if (signal?.aborted) {
      throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
    }
    if (nodeId !== 'local' && !deps.isOnline(nodeId)) {
      throw new HelmxError('node_offline', `node ${nodeId} is offline`, 409, { nodeId })
    }
  }

  const probeGitVersion = async (nodeId: string, signal?: AbortSignal): Promise<boolean> => {
    const fallbackCwd = nodeId === 'local' ? process.cwd() : '/'
    const env = deps.envFor(nodeId, fallbackCwd)
    const outcome = await execGit(env, nodeId, fallbackCwd, ['--version'], { signal })
    return !looksLikeMissingGit(outcome) && outcome.exitCode === 0
  }

  const detectRepoForCanonicalRoot = async (
    nodeId: string,
    canonRoot: string,
    shape: 'posix' | 'win32',
    env: ExecutionEnv,
    signal?: AbortSignal,
  ): Promise<ReadOnlyGitRepoInfo> => {
    const outcome = await execGit(env, nodeId, canonRoot, ['rev-parse', '--show-toplevel'], { signal })
    if (looksLikeMissingGit(outcome)) {
      return { gitAvailable: false, isOwnRepo: false, canInitGit: false }
    }
    if (outcome.exitCode !== 0) {
      const stderrLower = outcome.stderr.toLowerCase()
      if (stderrLower.includes('not a git repository') || outcome.exitCode === 128) {
        return { gitAvailable: true, isOwnRepo: false, canInitGit: true }
      }
      return { gitAvailable: false, isOwnRepo: false, canInitGit: false }
    }

    const rawRoot = outcome.stdout.trim()
    if (rawRoot === '') {
      return { gitAvailable: true, isOwnRepo: false, canInitGit: true }
    }

    // Git on Windows prints POSIX-like paths (e.g. `D:/Docs/repo`); normalize to target OS shape before canonicalizing.
    let normalizedRoot = rawRoot
    if (shape === 'win32') {
      const norm = normalizeTargetPath(rawRoot, 'win32')
      normalizedRoot = norm.ok ? norm.path : pathRulesForShape('win32').normalize(rawRoot)
    } else {
      normalizedRoot = pathRulesForShape('posix').normalize(rawRoot)
    }
    const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
    const canonRepoRes = await env.canonicalPath(normalizedRoot, ctx)
    const repoRoot = stripNonRootTrailingSep(
      pathRulesForShape(shape).normalize(canonRepoRes.ok ? canonRepoRes.value : normalizedRoot),
      shape,
    )

    return {
      gitAvailable: true,
      repoRoot,
      isOwnRepo: sameCanonical(repoRoot, canonRoot, shape),
      canInitGit: false,
    }
  }

  return {
    async detectRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitRepoInfo> {
      assertOnline(nodeId, signal)
      let canonRoot: string
      try {
        canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(signal)
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          const gitAvailable = await probeGitVersion(nodeId, signal)
          return { gitAvailable, isOwnRepo: false, canInitGit: false }
        }
        throw error
      }
      const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
      const env = deps.envFor(nodeId, canonRoot)
      return detectRepoForCanonicalRoot(nodeId, canonRoot, shape, env, signal)
    },

    async listFileHistory(
      nodeId: string,
      rootPath: string,
      relPath: string,
      opts?: { limit?: number; signal?: AbortSignal },
    ): Promise<ReadOnlyGitHistoryResult> {
      assertOnline(nodeId, opts?.signal)
      const normRel = normalizeScopedRelPath(relPath)
      const rawLimit = opts?.limit ?? DEFAULT_HISTORY_LIMIT
      if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1) {
        throw new HelmxError(
          'validation_error',
          `history limit must be a positive safe integer between 1 and ${MAX_HISTORY_LIMIT}`,
          400,
          { limit: rawLimit },
        )
      }
      const effectiveLimit = Math.min(MAX_HISTORY_LIMIT, rawLimit)

      let canonRoot: string
      try {
        canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(opts?.signal)
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          const gitAvailable = await probeGitVersion(nodeId, opts?.signal)
          return { gitAvailable, entries: [] }
        }
        throw error
      }

      const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
      const env = deps.envFor(nodeId, canonRoot)
      await assertExistingSegmentsContained(env, nodeId, canonRoot, normRel, shape, opts?.signal)

      const repo = await detectRepoForCanonicalRoot(nodeId, canonRoot, shape, env, opts?.signal)
      if (!repo.gitAvailable || repo.repoRoot === undefined) {
        return { gitAvailable: repo.gitAvailable, entries: [] }
      }

      const absTarget = joinCanonicalRootAndRel(canonRoot, normRel, shape)
      const repoRelPath = computeCrossOsPosixRelative(repo.repoRoot, absTarget, shape)
      if (repoRelPath === undefined || repoRelPath === '') {
        throw new HelmxError('path_escape', `path '${normRel}' escapes repository boundary`, 403, {
          nodeId,
          path: normRel,
        })
      }

      const outcome = await execGit(
        env,
        nodeId,
        repo.repoRoot,
        [
          '-c',
          'core.quotepath=false',
          'log',
          '--follow',
          '--name-only',
          `--max-count=${effectiveLimit}`,
          `--format=${GIT_LOG_FORMAT}`,
          '--',
          repoRelPath,
        ],
        { maxStdoutBytes: 2 * 1024 * 1024, signal: opts?.signal },
      )
      if (looksLikeMissingGit(outcome)) {
        return { gitAvailable: false, entries: [] }
      }
      if (outcome.exitCode !== 0) {
        const stderrLower = outcome.stderr.toLowerCase()
        if (
          stderrLower.includes('does not have any commits yet') ||
          stderrLower.includes('unknown revision or path not in the working tree')
        ) {
          return { gitAvailable: true, entries: [] }
        }
        throw new HelmxError(
          'git_error',
          `failed to read Git history for '${normRel}': ${describeGitFailure(outcome)}`,
          500,
          { nodeId, path: normRel },
        )
      }

      const entries: ReadOnlyGitHistoryEntry[] = []
      for (const rawRecord of outcome.stdout.split('\x1e')) {
        const cleaned = rawRecord.replace(/^\r?\n/, '')
        if (cleaned === '') continue
        const parts = cleaned.split('\x1f')
        if (parts.length < 6) continue
        const [rev, shortRev, date, rawTimestamp, author, subject, nameBlock] = parts
        if (!rev || !shortRev) continue
        const unixSec = Number(rawTimestamp)
        const fileLine = (nameBlock ?? '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l !== '')
        let vaultHistPath: string | undefined
        if (fileLine !== undefined) {
          if (repo.isOwnRepo) {
            vaultHistPath = fileLine
          } else {
            const absHist = joinCanonicalRootAndRel(repo.repoRoot, fileLine, shape)
            vaultHistPath = computeCrossOsPosixRelative(canonRoot, absHist, shape)
          }
        }
        entries.push({
          rev,
          shortRev,
          date: date ?? '',
          timestamp: Number.isFinite(unixSec) ? unixSec * 1000 : 0,
          author: author ?? '',
          subject: (subject ?? '').trim(),
          ...(vaultHistPath !== undefined && vaultHistPath !== '' ? { path: vaultHistPath } : {}),
        })
      }
      return { gitAvailable: true, entries }
    },

    async readFileRevision(
      nodeId: string,
      rootPath: string,
      relPath: string,
      rev: string,
      opts?: { maxBytes?: number; signal?: AbortSignal },
    ): Promise<ReadOnlyGitRevisionResult> {
      assertOnline(nodeId, opts?.signal)
      const normRel = normalizeScopedRelPath(relPath)
      if (typeof rev !== 'string' || !STRICT_HEX_SHA_RE.test(rev.trim())) {
        throw new HelmxError(
          'validation_error',
          `invalid Git revision '${String(rev)}': expected a 7-40 character lowercase hex commit SHA`,
          400,
          { nodeId, rev },
        )
      }
      const cleanRev = rev.trim()
      const maxBytes = opts?.maxBytes ?? DEFAULT_REVISION_MAX_BYTES
      if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new HelmxError('validation_error', 'maxBytes must be a non-negative safe integer', 400, { nodeId })
      }

      const canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(opts?.signal)
      const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
      const env = deps.envFor(nodeId, canonRoot)
      await assertExistingSegmentsContained(env, nodeId, canonRoot, normRel, shape, opts?.signal)

      const repo = await detectRepoForCanonicalRoot(nodeId, canonRoot, shape, env, opts?.signal)
      if (!repo.gitAvailable) {
        throw gitUnavailable(nodeId)
      }
      if (repo.repoRoot === undefined) {
        throw new HelmxError('not_found', `directory is not inside a Git repository on node ${nodeId}`, 404, {
          nodeId,
          path: normRel,
        })
      }

      const absTarget = joinCanonicalRootAndRel(canonRoot, normRel, shape)
      const repoRelPath = computeCrossOsPosixRelative(repo.repoRoot, absTarget, shape)
      if (repoRelPath === undefined || repoRelPath === '') {
        throw new HelmxError('path_escape', `path '${normRel}' escapes repository boundary`, 403, {
          nodeId,
          path: normRel,
        })
      }

      let targetRepoRelPath = repoRelPath
      let outcome = await execGit(env, nodeId, repo.repoRoot, ['-c', 'core.quotepath=false', 'show', `${cleanRev}:${targetRepoRelPath}`], {
        maxStdoutBytes: maxBytes,
        signal: opts?.signal,
      })

      // If the file was renamed after `cleanRev`, follow its rename history to locate its path at `cleanRev`.
      if (
        !outcome.exceededMaxBytes &&
        !looksLikeMissingGit(outcome) &&
        outcome.exitCode !== 0 &&
        (outcome.stderr.includes('does not exist in') || outcome.stderr.includes('exists on disk, but not in'))
      ) {
        const followLog = await execGit(
          env,
          nodeId,
          repo.repoRoot,
          ['-c', 'core.quotepath=false', 'log', '--follow', '--name-only', '--format=%x1e%H%x1f', '--', repoRelPath],
          { maxStdoutBytes: 2 * 1024 * 1024, signal: opts?.signal },
        )
        if (followLog.exitCode === 0) {
          for (const rec of followLog.stdout.split('\x1e')) {
            const sepIdx = rec.indexOf('\x1f')
            if (sepIdx === -1) continue
            const recRev = rec.slice(0, sepIdx).trim()
            if (recRev === cleanRev || recRev.startsWith(cleanRev)) {
              const histPath = rec
                .slice(sepIdx + 1)
                .split(/\r?\n/)
                .map((l) => l.trim())
                .find((l) => l !== '')
              if (histPath !== undefined && histPath !== targetRepoRelPath) {
                targetRepoRelPath = histPath
                outcome = await execGit(
                  env,
                  nodeId,
                  repo.repoRoot,
                  ['-c', 'core.quotepath=false', 'show', `${cleanRev}:${targetRepoRelPath}`],
                  { maxStdoutBytes: maxBytes, signal: opts?.signal },
                )
              }
              break
            }
          }
        }
      }

      if (outcome.exceededMaxBytes) {
        throw new HelmxError(
          'payload_too_large',
          `revision '${cleanRev}' of '${normRel}' exceeds maxBytes limit (${maxBytes} bytes)`,
          413,
          { nodeId, path: normRel, rev: cleanRev, maxBytes },
        )
      }
      if (looksLikeMissingGit(outcome)) {
        throw gitUnavailable(nodeId)
      }
      if (outcome.exitCode !== 0) {
        const stderr = outcome.stderr
        if (
          stderr.includes('does not exist in') ||
          stderr.includes('exists on disk, but not in') ||
          stderr.includes('invalid object name') ||
          stderr.includes('bad object') ||
          outcome.exitCode === 128
        ) {
          throw new HelmxError('not_found', `revision '${cleanRev}' for '${normRel}' not found`, 404, {
            nodeId,
            path: normRel,
            rev: cleanRev,
          })
        }
        throw new HelmxError(
          'git_error',
          `failed to read revision '${cleanRev}' of '${normRel}': ${describeGitFailure(outcome)}`,
          500,
          { nodeId, path: normRel, rev: cleanRev },
        )
      }

      return {
        rev: cleanRev,
        path: normRel,
        content: outcome.stdout,
      }
    },

    async initRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitInitResult> {
      assertOnline(nodeId, signal)
      const canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(signal)
      const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
      const env = deps.envFor(nodeId, canonRoot)

      const info = await detectRepoForCanonicalRoot(nodeId, canonRoot, shape, env, signal)
      if (!info.gitAvailable) {
        throw gitUnavailable(nodeId)
      }
      if (!info.canInitGit) {
        throw new HelmxError(
          'git_already_initialized',
          `directory is already inside a Git repository${info.repoRoot ? ` (${info.repoRoot})` : ''}`,
          409,
          { nodeId, ...(info.repoRoot !== undefined ? { repoRoot: info.repoRoot } : {}) },
        )
      }

      const outcome = await execGit(env, nodeId, canonRoot, ['init'], { signal })
      if (looksLikeMissingGit(outcome)) {
        throw gitUnavailable(nodeId)
      }
      if (outcome.exitCode !== 0) {
        throw new HelmxError(
          'git_error',
          `failed to initialize Git repository in '${canonRoot}': ${describeGitFailure(outcome)}`,
          500,
          { nodeId, rootPath: canonRoot },
        )
      }
      return {
        initialized: true,
        repoRoot: canonRoot,
      }
    },

    async commitPaths(
      nodeId: string,
      rootPath: string,
      relPaths: ReadonlyArray<string>,
      message: string,
      opts?: ReadOnlyGitCommitPathsOptions,
    ): Promise<ReadOnlyGitCommitPathsResult> {
      assertOnline(nodeId, opts?.signal)
      if (!Array.isArray(relPaths) || relPaths.length === 0) {
        throw new HelmxError('validation_error', 'commitPaths requires at least one relative path', 400, { nodeId })
      }
      const normPaths: string[] = []
      const seenPaths = new Set<string>()
      for (const rawRel of relPaths) {
        const normRel = normalizeScopedRelPath(rawRel)
        if (normRel === '.git' || normRel.startsWith('.git/')) {
          throw new HelmxError('path_escape', `cannot commit internal .git path '${normRel}'`, 403, {
            nodeId,
            path: normRel,
          })
        }
        if (!seenPaths.has(normRel)) {
          seenPaths.add(normRel)
          normPaths.push(normRel)
        }
      }
      if (typeof message !== 'string' || message.trim() === '' || message.includes('\u0000') || message.length > 4096) {
        throw new HelmxError('validation_error', 'commit message must be a non-empty string without NUL bytes (at most 4096 chars)', 400, {
          nodeId,
        })
      }
      const cleanMessage = message.trim()
      const authorName = (opts?.authorName ?? 'helmx').trim()
      const authorEmail = (opts?.authorEmail ?? 'helmx@local').trim()
      if (
        authorName === '' ||
        authorEmail === '' ||
        /[\u0000-\u001f\u007f]/.test(authorName) ||
        /[\u0000-\u001f\u007f]/.test(authorEmail)
      ) {
        throw new HelmxError('validation_error', 'authorName and authorEmail must be non-empty strings without control characters', 400, {
          nodeId,
        })
      }

      const canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(opts?.signal)
      return deps.withTargetLock(
        { nodeId, path: canonRoot },
        async () => {
          assertOnline(nodeId, opts?.signal)
          const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
          const env = deps.envFor(nodeId, canonRoot)

          const repo = await detectRepoForCanonicalRoot(nodeId, canonRoot, shape, env, opts?.signal)
          if (!repo.gitAvailable) {
            throw gitUnavailable(nodeId)
          }
          if (!repo.isOwnRepo || repo.repoRoot === undefined) {
            throw new HelmxError(
              'git_not_own_repo',
              `refusing to commit: directory '${canonRoot}' is not its own Git repository root`,
              409,
              { nodeId, rootPath: canonRoot, ...(repo.repoRoot !== undefined ? { repoRoot: repo.repoRoot } : {}) },
            )
          }

          for (const relPath of normPaths) {
            await assertExistingSegmentsContained(env, nodeId, canonRoot, relPath, shape, opts?.signal)
          }

          // Stage ONLY the explicitly validated paths (never repo-wide `git add -A`).
          const addOutcome = await execGit(env, nodeId, canonRoot, ['add', '-A', '--', ...normPaths], {
            signal: opts?.signal,
          })
          if (looksLikeMissingGit(addOutcome)) {
            throw gitUnavailable(nodeId)
          }
          if (addOutcome.exitCode !== 0) {
            throw new HelmxError(
              'git_error',
              `failed to stage paths in '${canonRoot}': ${describeGitFailure(addOutcome)}`,
              500,
              { nodeId, rootPath: canonRoot },
            )
          }

          // Check whether any staged diff exists for the requested paths.
          const diffOutcome = await execGit(env, nodeId, canonRoot, ['diff', '--cached', '--quiet', '--', ...normPaths], {
            signal: opts?.signal,
          })
          if (diffOutcome.exitCode === 0) {
            return { committed: false }
          }
          if (diffOutcome.exitCode !== 1) {
            throw new HelmxError(
              'git_error',
              `failed to inspect staged diff in '${canonRoot}': ${describeGitFailure(diffOutcome)}`,
              500,
              { nodeId, rootPath: canonRoot },
            )
          }

          const commitOutcome = await execGit(
            env,
            nodeId,
            canonRoot,
            ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', cleanMessage],
            { signal: opts?.signal },
          )
          if (looksLikeMissingGit(commitOutcome)) {
            throw gitUnavailable(nodeId)
          }
          if (commitOutcome.exitCode !== 0) {
            const combined = `${commitOutcome.stdout}\n${commitOutcome.stderr}`.toLowerCase()
            if (combined.includes('nothing to commit')) {
              return { committed: false }
            }
            throw new HelmxError(
              'git_error',
              `failed to commit snapshot in '${canonRoot}': ${describeGitFailure(commitOutcome)}`,
              500,
              { nodeId, rootPath: canonRoot },
            )
          }

          const revOutcome = await execGit(env, nodeId, canonRoot, ['rev-parse', 'HEAD'], { signal: opts?.signal })
          const rev = revOutcome.exitCode === 0 ? revOutcome.stdout.trim() : undefined
          return {
            committed: true,
            ...(rev !== undefined && rev !== '' ? { rev } : {}),
          }
        },
        { signal: opts?.signal },
      )
    },
  }
}
