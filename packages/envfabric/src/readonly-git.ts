/**
 * Cross-node read-only Git history + safe opt-in `initRepo`/`commitPaths` primitive
 * (`createReadOnlyGitHistory`), running shell-free argv `git` commands via `ExecutionEnv.exec`.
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

const gitUnavailable = (nodeId: string): HelmxError =>
  new HelmxError('git_unavailable', `Git binary is not available on node ${nodeId}`, 501, { nodeId })

const describeGitFailure = (o: GitExecOutcome): string => o.stderr.trim() || `exit ${String(o.exitCode)}`

function sameCanonical(a: string, b: string, shape: 'posix' | 'win32'): boolean {
  const rules = pathRulesForShape(shape)
  const na = stripNonRootTrailingSep(rules.normalize(a), shape)
  const nb = stripNonRootTrailingSep(rules.normalize(b), shape)
  return shape === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
}

function looksLikeMissingGit(o: GitExecOutcome): boolean {
  if (o.spawnFailed || o.exitCode === 127) return true
  const s = o.stderr.toLowerCase()
  return s.includes('enoent') || s.includes('not recognized') || s.includes('command not found')
}

async function execGit(
  env: ExecutionEnv,
  nodeId: string,
  cwd: string,
  args: readonly string[],
  opts: { maxStdoutBytes?: number; signal?: AbortSignal } = {},
): Promise<GitExecOutcome> {
  if (opts.signal?.aborted) throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
  const internalAbort = new AbortController()
  const signal = opts.signal ? AbortSignal.any([opts.signal, internalAbort.signal]) : internalAbort.signal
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
        if (info.stream === 'stderr') { if (stderr.length < 64 * 1024) stderr += text; return }
        if (opts.maxStdoutBytes !== undefined) {
          stdoutBytes += Buffer.byteLength(text, 'utf8')
          if (stdoutBytes > opts.maxStdoutBytes) { exceededMaxBytes = true; internalAbort.abort(); return }
        }
        stdout += text
      },
    },
    withAbortSignal(signal, BACKGROUND_CONTEXT),
  )

  if (exceededMaxBytes) return { spawnFailed: false, exitCode: null, stdout: '', stderr, exceededMaxBytes: true }
  if (opts.signal?.aborted) throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
  if (!result.ok) {
    if (result.error.code === 'aborted') throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
    if (result.error.code === 'timeout') {
      throw new HelmxError('timeout', `git ${args[0] ?? ''} timed out after ${GIT_EXEC_TIMEOUT_SEC}s on node ${nodeId}`, 504, { nodeId })
    }
    if (result.error.code === 'spawn_error' || result.error.code === 'shell_unavailable') {
      return { spawnFailed: true, exitCode: null, stdout, stderr: stderr || result.error.message, exceededMaxBytes: false }
    }
    throw new HelmxError('git_error', `git execution failed on node ${nodeId}: ${result.error.message}`, 502, { nodeId, code: result.error.code })
  }
  return { spawnFailed: false, exitCode: result.value.exitCode, stdout, stderr, exceededMaxBytes: false }
}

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
  let cursor = canonRoot
  for (const seg of relPath.split('/')) {
    cursor = stripNonRootTrailingSep(rules.join(cursor, seg), shape)
    const infoRes = await env.fileInfo(cursor, ctx)
    if (!infoRes.ok) {
      if (infoRes.error.code === 'not_found' || infoRes.error.code === 'not_directory') return
      if (infoRes.error.code === 'aborted') throw new HelmxError('aborted', 'git history operation cancelled', 499, { nodeId })
      throw new HelmxError('fs_error', infoRes.error.message, 502, { nodeId, path: relPath })
    }
    if (infoRes.value.kind === 'symlink') {
      const canonRes = await env.canonicalPath(cursor, ctx)
      if (!canonRes.ok || !isCanonicalInsideRoot(canonRoot, canonRes.value, shape, false)) {
        throw new HelmxError('path_escape', `path '${relPath}' escapes root boundary`, 403, { nodeId, path: relPath })
      }
    }
  }
}

export function createReadOnlyGitHistory(deps: ReadOnlyGitHistoryHostDeps): HelmxHostReadOnlyGitHistoryApi {
  const assertOnline = (nodeId: string, signal?: AbortSignal): void => {
    if (signal?.aborted) throw new HelmxError('aborted', 'git operation cancelled', 499, { nodeId })
    if (nodeId !== 'local' && !deps.isOnline(nodeId)) throw new HelmxError('node_offline', `node ${nodeId} is offline`, 409, { nodeId })
  }

  const probeGitVersion = async (nodeId: string, signal?: AbortSignal): Promise<boolean> => {
    const cwd = nodeId === 'local' ? process.cwd() : '/'
    const outcome = await execGit(deps.envFor(nodeId, cwd), nodeId, cwd, ['--version'], { signal })
    return !looksLikeMissingGit(outcome) && outcome.exitCode === 0
  }

  const detectRepoForRoot = async (
    nodeId: string,
    canonRoot: string,
    shape: 'posix' | 'win32',
    env: ExecutionEnv,
    signal?: AbortSignal,
  ): Promise<ReadOnlyGitRepoInfo> => {
    const outcome = await execGit(env, nodeId, canonRoot, ['rev-parse', '--show-toplevel'], { signal })
    if (looksLikeMissingGit(outcome)) return { gitAvailable: false, isOwnRepo: false, canInitGit: false }
    if (outcome.exitCode !== 0) {
      const canInit = outcome.stderr.toLowerCase().includes('not a git repository') || outcome.exitCode === 128
      return { gitAvailable: canInit, isOwnRepo: false, canInitGit: canInit }
    }
    const rawRoot = outcome.stdout.trim()
    if (!rawRoot) return { gitAvailable: true, isOwnRepo: false, canInitGit: true }
    const normRes = shape === 'win32' ? normalizeTargetPath(rawRoot, 'win32') : undefined
    const normalizedRoot = normRes?.ok ? normRes.path : pathRulesForShape(shape).normalize(rawRoot)
    const ctx = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
    const canonRepoRes = await env.canonicalPath(normalizedRoot, ctx)
    const repoRoot = stripNonRootTrailingSep(pathRulesForShape(shape).normalize(canonRepoRes.ok ? canonRepoRes.value : normalizedRoot), shape)
    return { gitAvailable: true, repoRoot, isOwnRepo: sameCanonical(repoRoot, canonRoot, shape), canInitGit: false }
  }

  const resolveRepoRelPath = (nodeId: string, repoRoot: string, canonRoot: string, normRel: string, shape: 'posix' | 'win32'): string => {
    const rel = computeCrossOsPosixRelative(repoRoot, joinCanonicalRootAndRel(canonRoot, normRel, shape), shape)
    if (!rel) throw new HelmxError('path_escape', `path '${normRel}' escapes repository boundary`, 403, { nodeId, path: normRel })
    return rel
  }

  return {
    async detectRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitRepoInfo> {
      assertOnline(nodeId, signal)
      let canonRoot: string
      try {
        canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(signal)
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          return { gitAvailable: await probeGitVersion(nodeId, signal), isOwnRepo: false, canInitGit: false }
        }
        throw error
      }
      return detectRepoForRoot(nodeId, canonRoot, resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot), deps.envFor(nodeId, canonRoot), signal)
    },

    async listFileHistory(nodeId: string, rootPath: string, relPath: string, opts?: { limit?: number; signal?: AbortSignal }): Promise<ReadOnlyGitHistoryResult> {
      assertOnline(nodeId, opts?.signal)
      const normRel = normalizeScopedRelPath(relPath)
      const rawLimit = opts?.limit ?? DEFAULT_HISTORY_LIMIT
      if (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1) {
        throw new HelmxError('validation_error', `history limit must be a positive safe integer between 1 and ${MAX_HISTORY_LIMIT}`, 400, { limit: rawLimit })
      }
      let canonRoot: string
      try {
        canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(opts?.signal)
      } catch (error) {
        if (error instanceof HelmxError && error.code === 'not_found') {
          return { gitAvailable: await probeGitVersion(nodeId, opts?.signal), entries: [] }
        }
        throw error
      }
      const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
      const env = deps.envFor(nodeId, canonRoot)
      await assertExistingSegmentsContained(env, nodeId, canonRoot, normRel, shape, opts?.signal)
      const repo = await detectRepoForRoot(nodeId, canonRoot, shape, env, opts?.signal)
      if (!repo.gitAvailable || repo.repoRoot === undefined) return { gitAvailable: repo.gitAvailable, entries: [] }

      const repoRelPath = resolveRepoRelPath(nodeId, repo.repoRoot, canonRoot, normRel, shape)
      const outcome = await execGit(
        env, nodeId, repo.repoRoot,
        ['-c', 'core.quotepath=false', 'log', '--follow', '--name-only', `--max-count=${Math.min(MAX_HISTORY_LIMIT, rawLimit)}`, `--format=${GIT_LOG_FORMAT}`, '--', repoRelPath],
        { maxStdoutBytes: 2 * 1024 * 1024, signal: opts?.signal },
      )
      if (looksLikeMissingGit(outcome)) return { gitAvailable: false, entries: [] }
      if (outcome.exitCode !== 0) {
        const s = outcome.stderr.toLowerCase()
        if (s.includes('does not have any commits yet') || s.includes('unknown revision or path not in the working tree')) {
          return { gitAvailable: true, entries: [] }
        }
        throw new HelmxError('git_error', `failed to read Git history for '${normRel}': ${describeGitFailure(outcome)}`, 500, { nodeId, path: normRel })
      }

      const entries: ReadOnlyGitHistoryEntry[] = []
      for (const rawRecord of outcome.stdout.split('\x1e')) {
        const cleaned = rawRecord.replace(/^\r?\n/, '')
        if (!cleaned) continue
        const parts = cleaned.split('\x1f')
        if (parts.length < 6) continue
        const [rev, shortRev, date, rawTs, author, subject, nameBlock] = parts
        if (!rev || !shortRev) continue
        const unixSec = Number(rawTs)
        const fileLine = (nameBlock ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean)
        const histPath = fileLine === undefined
          ? undefined
          : repo.isOwnRepo
            ? fileLine
            : computeCrossOsPosixRelative(canonRoot, joinCanonicalRootAndRel(repo.repoRoot, fileLine, shape), shape)
        entries.push({
          rev, shortRev, date: date ?? '', timestamp: Number.isFinite(unixSec) ? unixSec * 1000 : 0,
          author: author ?? '', subject: (subject ?? '').trim(),
          ...(histPath ? { path: histPath } : {}),
        })
      }
      return { gitAvailable: true, entries }
    },

    async readFileRevision(nodeId: string, rootPath: string, relPath: string, rev: string, opts?: { maxBytes?: number; signal?: AbortSignal }): Promise<ReadOnlyGitRevisionResult> {
      assertOnline(nodeId, opts?.signal)
      const normRel = normalizeScopedRelPath(relPath)
      const cleanRev = typeof rev === 'string' ? rev.trim() : ''
      if (!STRICT_HEX_SHA_RE.test(cleanRev)) {
        throw new HelmxError('validation_error', `invalid Git revision '${String(rev)}': expected a 7-40 character lowercase hex commit SHA`, 400, { nodeId, rev })
      }
      const maxBytes = opts?.maxBytes ?? DEFAULT_REVISION_MAX_BYTES
      if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new HelmxError('validation_error', 'maxBytes must be a non-negative safe integer', 400, { nodeId })
      }
      const canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(opts?.signal)
      const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
      const env = deps.envFor(nodeId, canonRoot)
      await assertExistingSegmentsContained(env, nodeId, canonRoot, normRel, shape, opts?.signal)
      const repo = await detectRepoForRoot(nodeId, canonRoot, shape, env, opts?.signal)
      if (!repo.gitAvailable) throw gitUnavailable(nodeId)
      if (repo.repoRoot === undefined) throw new HelmxError('not_found', `directory is not inside a Git repository on node ${nodeId}`, 404, { nodeId, path: normRel })

      const repoRelPath = resolveRepoRelPath(nodeId, repo.repoRoot, canonRoot, normRel, shape)
      const showAt = (targetPath: string) => execGit(env, nodeId, repo.repoRoot!, ['-c', 'core.quotepath=false', 'show', `${cleanRev}:${targetPath}`], { maxStdoutBytes: maxBytes, signal: opts?.signal })
      let outcome = await showAt(repoRelPath)

      if (!outcome.exceededMaxBytes && !looksLikeMissingGit(outcome) && outcome.exitCode !== 0 &&
          (outcome.stderr.includes('does not exist in') || outcome.stderr.includes('exists on disk, but not in'))) {
        const followLog = await execGit(env, nodeId, repo.repoRoot, ['-c', 'core.quotepath=false', 'log', '--follow', '--name-only', '--format=%x1e%H%x1f', '--', repoRelPath], { maxStdoutBytes: 2 * 1024 * 1024, signal: opts?.signal })
        if (followLog.exitCode === 0) {
          for (const rec of followLog.stdout.split('\x1e')) {
            const sepIdx = rec.indexOf('\x1f')
            if (sepIdx === -1) continue
            const recRev = rec.slice(0, sepIdx).trim()
            if (recRev === cleanRev || recRev.startsWith(cleanRev)) {
              const histPath = rec.slice(sepIdx + 1).split(/\r?\n/).map((l) => l.trim()).find(Boolean)
              if (histPath && histPath !== repoRelPath) outcome = await showAt(histPath)
              break
            }
          }
        }
      }

      if (outcome.exceededMaxBytes) {
        throw new HelmxError('payload_too_large', `revision '${cleanRev}' of '${normRel}' exceeds maxBytes limit (${maxBytes} bytes)`, 413, { nodeId, path: normRel, rev: cleanRev, maxBytes })
      }
      if (looksLikeMissingGit(outcome)) throw gitUnavailable(nodeId)
      if (outcome.exitCode !== 0) {
        if (/does not exist in|exists on disk, but not in|invalid object name|bad object/.test(outcome.stderr) || outcome.exitCode === 128) {
          throw new HelmxError('not_found', `revision '${cleanRev}' for '${normRel}' not found`, 404, { nodeId, path: normRel, rev: cleanRev })
        }
        throw new HelmxError('git_error', `failed to read revision '${cleanRev}' of '${normRel}': ${describeGitFailure(outcome)}`, 500, { nodeId, path: normRel, rev: cleanRev })
      }
      return { rev: cleanRev, path: normRel, content: outcome.stdout }
    },

    async initRepo(nodeId: string, rootPath: string, signal?: AbortSignal): Promise<ReadOnlyGitInitResult> {
      assertOnline(nodeId, signal)
      const canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(signal)
      const env = deps.envFor(nodeId, canonRoot)
      const info = await detectRepoForRoot(nodeId, canonRoot, resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot), env, signal)
      if (!info.gitAvailable) throw gitUnavailable(nodeId)
      if (!info.canInitGit) {
        throw new HelmxError('git_already_initialized', `directory is already inside a Git repository${info.repoRoot ? ` (${info.repoRoot})` : ''}`, 409, { nodeId, ...(info.repoRoot !== undefined ? { repoRoot: info.repoRoot } : {}) })
      }
      const outcome = await execGit(env, nodeId, canonRoot, ['init'], { signal })
      if (looksLikeMissingGit(outcome)) throw gitUnavailable(nodeId)
      if (outcome.exitCode !== 0) {
        throw new HelmxError('git_error', `failed to initialize Git repository in '${canonRoot}': ${describeGitFailure(outcome)}`, 500, { nodeId, rootPath: canonRoot })
      }
      return { initialized: true, repoRoot: canonRoot }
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
      const normPaths = [...new Set(relPaths.map((raw) => {
        const p = normalizeScopedRelPath(raw)
        if (p === '.git' || p.startsWith('.git/')) {
          throw new HelmxError('path_escape', `cannot commit internal .git path '${p}'`, 403, { nodeId, path: p })
        }
        return p
      }))]
      if (typeof message !== 'string' || message.trim() === '' || message.includes('\u0000') || message.length > 4096) {
        throw new HelmxError('validation_error', 'commit message must be a non-empty string without NUL bytes (at most 4096 chars)', 400, { nodeId })
      }
      const authorName = (opts?.authorName ?? 'helmx').trim()
      const authorEmail = (opts?.authorEmail ?? 'helmx@local').trim()
      if (!authorName || !authorEmail || /[\u0000-\u001f\u007f]/.test(authorName) || /[\u0000-\u001f\u007f]/.test(authorEmail)) {
        throw new HelmxError('validation_error', 'authorName and authorEmail must be non-empty strings without control characters', 400, { nodeId })
      }
      const canonRoot = await deps.scopedFs({ nodeId, rootPath }).canonicalRoot(opts?.signal)
      return deps.withTargetLock({ nodeId, path: canonRoot }, async () => {
        assertOnline(nodeId, opts?.signal)
        const shape = resolveTargetShape(deps.nodePlatformOf(nodeId), canonRoot)
        const env = deps.envFor(nodeId, canonRoot)
        const repo = await detectRepoForRoot(nodeId, canonRoot, shape, env, opts?.signal)
        if (!repo.gitAvailable) throw gitUnavailable(nodeId)
        if (!repo.isOwnRepo || repo.repoRoot === undefined) {
          throw new HelmxError('git_not_own_repo', `refusing to commit: directory '${canonRoot}' is not its own Git repository root`, 409, { nodeId, rootPath: canonRoot, ...(repo.repoRoot !== undefined ? { repoRoot: repo.repoRoot } : {}) })
        }
        for (const relPath of normPaths) await assertExistingSegmentsContained(env, nodeId, canonRoot, relPath, shape, opts?.signal)

        const addOutcome = await execGit(env, nodeId, canonRoot, ['add', '-A', '--', ...normPaths], { signal: opts?.signal })
        if (looksLikeMissingGit(addOutcome)) throw gitUnavailable(nodeId)
        if (addOutcome.exitCode !== 0) {
          throw new HelmxError('git_error', `failed to stage paths in '${canonRoot}': ${describeGitFailure(addOutcome)}`, 500, { nodeId, rootPath: canonRoot })
        }
        const diffOutcome = await execGit(env, nodeId, canonRoot, ['diff', '--cached', '--quiet', '--', ...normPaths], { signal: opts?.signal })
        if (diffOutcome.exitCode === 0) return { committed: false }
        if (diffOutcome.exitCode !== 1) {
          throw new HelmxError('git_error', `failed to inspect staged diff in '${canonRoot}': ${describeGitFailure(diffOutcome)}`, 500, { nodeId, rootPath: canonRoot })
        }
        const commitOutcome = await execGit(
          env, nodeId, canonRoot,
          ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', message.trim()],
          { signal: opts?.signal },
        )
        if (looksLikeMissingGit(commitOutcome)) throw gitUnavailable(nodeId)
        if (commitOutcome.exitCode !== 0) {
          if (`${commitOutcome.stdout}\n${commitOutcome.stderr}`.toLowerCase().includes('nothing to commit')) return { committed: false }
          throw new HelmxError('git_error', `failed to commit snapshot in '${canonRoot}': ${describeGitFailure(commitOutcome)}`, 500, { nodeId, rootPath: canonRoot })
        }
        const revOutcome = await execGit(env, nodeId, canonRoot, ['rev-parse', 'HEAD'], { signal: opts?.signal })
        const rev = revOutcome.exitCode === 0 ? revOutcome.stdout.trim() : undefined
        return { committed: true, ...(rev ? { rev } : {}) }
      }, { signal: opts?.signal })
    },
  }
}
