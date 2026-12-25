/**
 * Node.js test helpers (`@helmx/test-kit/node`).
 * Provides temp dir auto-cleanup, host-managed env stripping, AssertionError-level error code
 * assertions, polling utilities, cross-platform (Windows Git Bash) path/shell portability helpers,
 * and POSIX tmux test server cleanup.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import process from 'node:process'
import { sleep } from './index.js'

export { assertRejectsCode, waitFor, waitFor as waitForCondition } from './index.js'
export type { WaitForOptions } from './index.js'

/** Test context that supports registering `onTestFinished` cleanup callbacks (Vitest `TestContext`). */
export interface CleanupRegistrar {
  onTestFinished: (fn: () => void | Promise<void>) => void
}

/**
 * Windows releases directory handles lazily: after `git` creates/pokes files, Defender or the
 * indexer can hold the directory itself for several seconds on slow CI runners, and handles of
 * just-closed SQLite connections / fs watchers are released asynchronously there as well, so a
 * plain `rmSync` / `rm` hits a transient EPERM/EBUSY (POSIX unlinks open files instead). Node's
 * own `maxRetries` is not honoured on that final rmdir in practice, so `removeDirSync` and
 * `cleanupDir` share one retry loop with linear backoff (200ms·k, ≈11s budget at 10 retries) that
 * rides it out; a genuinely leaked handle still exhausts the retries and fails. POSIX deletes
 * succeed on the first attempt, so the loop is disabled there.
 */
const RM_RETRY_ATTEMPTS = process.platform === 'win32' ? 10 : 0
const RM_RETRY_BASE_DELAY_MS = 200
const RM_RETRYABLE = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EMFILE', 'ENFILE'])

/** Blocking sleep for sync contexts (`Atomics.wait` on a shared buffer; never keeps the loop alive). */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Create an isolated temp dir synchronously and clean it up recursively when the test context
 * finishes. Compared to manual try/finally, this avoids leaking temp dirs on error paths.
 */
export function useTempDir(t: CleanupRegistrar, prefix = 'helmx-test-'): string {
  // Real-path spelling for the same reason as `makeTempDir` (Windows 8.3 short names vs product-reported paths).
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  t.onTestFinished(() => {
    removeDirSync(dir)
  })
  return dir
}

/**
 * Create an isolated temp dir asynchronously, returned in its real-path spelling.
 *
 * `os.tmpdir()` can hand out a Windows 8.3 short-name path (`C:\Users\RUNNER~1\...`) while product code
 * echoes the long name back via `realpath`; a fixture path that keeps the short spelling then fails
 * path-equality checks. `realpath` also resolves symlinks, so the returned dir always matches what
 * the product reports.
 */
export async function makeTempDir(prefix = 'helmx-test-'): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)))
}

/** Remove a directory recursively (ignores missing paths; Windows transient EPERM/EBUSY retry). */
export async function cleanupDir(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= RM_RETRY_ATTEMPTS || code === undefined || !RM_RETRYABLE.has(code)) throw error
      await new Promise((resolve) => setTimeout(resolve, RM_RETRY_BASE_DELAY_MS * (attempt + 1)))
    }
  }
}

/** Remove a directory recursively (synchronous; ignores missing paths; Windows transient EPERM/EBUSY retry). */
export function removeDirSync(dir: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= RM_RETRY_ATTEMPTS || code === undefined || !RM_RETRYABLE.has(code)) {
        if (RM_RETRY_ATTEMPTS === 0) throw error
        // Diagnose persistent Windows locks honestly instead of a bare EPERM: what is still on disk?
        const wrapped = new Error(
          `removeDirSync(${dir}) failed after ${attempt + 1} attempt(s) with ${code}; leftover entries: ${JSON.stringify(readdirSafe(dir).slice(0, 20))}`,
          { cause: error },
        )
        ;(wrapped as NodeJS.ErrnoException).code = code
        throw wrapped
      }
      sleepSync(RM_RETRY_BASE_DELAY_MS * (attempt + 1))
    }
  }
}

/** Best-effort listing for diagnostics only (missing dir -> []). */
function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// Cross-platform path / shell portability helpers (Windows Git Bash / 8.3 names / separators)
//
// Why these exist: tests on Windows run under Git Bash (MSYS) with `os.tmpdir()` spelled with the
// 8.3 short name (`C:\Users\RUNNER~1\...`) while git emits long-name forward-slash paths
// (`C:/Users/runneradmin/...`) and `pwd` prints the MSYS drive view (`/c/Users/...`). Comparing any
// two of those spellings with `===` / `String.includes` fails even though they denote the same
// directory. These helpers normalize on purpose instead of making tests platform-conditional.
// ---------------------------------------------------------------------------

/** True when the current host implements process-occupancy scanning (Linux `/proc` only, by design). */
export const PROCESS_SCAN_SUPPORTED = process.platform === 'linux'

/**
 * Canonical spelling for path equality: `realpathSync.native` (resolves Windows 8.3 short names to
 * long names and symlinks), separators unified to `/`, case-folded on Windows (NTFS is
 * case-insensitive). Both inputs must exist (callers compare directories/files they just created);
 * a missing path yields `undefined` so the caller asserts instead of leaking ENOENT.
 */
export function canonicalPathForCompare(p: string): string | undefined {
  let real: string
  try {
    real = realpathSync.native(p)
  } catch {
    return undefined
  }
  const unified = real.replaceAll('\\', '/')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

/** True when both existing paths denote the same directory (see `canonicalPathForCompare`). */
export function sameFileSystemPath(a: string, b: string): boolean {
  const left = canonicalPathForCompare(a)
  const right = canonicalPathForCompare(b)
  return left !== undefined && left === right
}

/** Assert two existing paths denote the same directory (see `sameFileSystemPath`). */
export function assertSameDir(actual: string, expected: string, message?: string): void {
  assert.ok(
    sameFileSystemPath(actual, expected),
    message ?? `expected ${actual} and ${expected} to be the same directory`,
  )
}

/**
 * Assert `worktreePath` lives inside `<parentDir>/.helmx-worktrees` — the allocator's documented
 * sibling placement. Compares real parent directories so git's long-name forward-slash output and
 * `os.tmpdir()`'s short-name backslash spelling both pass; never accepts a nested
 * `.helmx-worktrees/.helmx-worktrees` (the direct parent must be exactly that directory).
 */
export function assertSiblingWorktreeDir(parentDir: string, worktreePath: string, message?: string): void {
  assertSameDir(
    dirname(worktreePath),
    join(parentDir, '.helmx-worktrees'),
    message ?? `worktree should live directly under ${join(parentDir, '.helmx-worktrees')}: ${worktreePath}`,
  )
}

/**
 * Normalize a shell `pwd` output for comparison with a native path: on Windows Git Bash `pwd`
 * prints `/c/Users/...` (MSYS drive view), mapped here to `C:\Users\...`; elsewhere the raw value is
 * returned unchanged. Expects an absolute path. (Pure lexical mapping; mirrors
 * `normalizeTargetPath(.., 'win32')` from `@helmx/protocol` but stays dependency-free because
 * `@helmx/test-kit` only allows type-only cross-package imports.)
 */
export function nativePathFromShellOutput(pwd: string): string {
  const trimmed = pwd.trim()
  if (process.platform !== 'win32') return trimmed
  return msysDriveViewToNative(trimmed)
}

/** `/<drive>/<tail>` (MSYS drive view) -> `<DRIVE>:\<tail>`; any other shape is returned with separators unified. */
export function msysDriveViewToNative(pwd: string): string {
  const match = /^\/([A-Za-z])(?:\/(.*))?$/.exec(pwd)
  if (!match) return pwd.replaceAll('\\', '/')
  // Group 2 excludes the leading '/' (so `C:` + `\` + tail yields exactly one separator).
  const tail = (match[2] ?? '').replaceAll('\\', '/')
  return `${match[1]!.toUpperCase()}:\\${tail.replaceAll('/', '\\')}`
}

/**
 * Spell a native absolute path the way Git Bash (MSYS `sh`) accepts it as a bare word: POSIX
 * separators and a `/c/...` drive view, so `test -f <path>` inside `sh -c '...'` works
 * (backslashes are escape characters there and would otherwise be eaten). POSIX hosts get the
 * single-quoted native path.
 */
export function shellQuotedFilePath(p: string): string {
  const posix = process.platform === 'win32' ? msysPath(p) : p
  return `'${posix.replaceAll("'", "'\\''")}'`
}

/** MSYS drive view (`C:\x` -> `/c/x`); only meaningful on Windows. */
function msysPath(p: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(p)
  if (!match) return p.replaceAll('\\', '/')
  return `/${match[1]!.toLowerCase()}/${match[2]!.replaceAll('\\', '/')}`
}
/**
 * Spell a native path for a git config *value* that git will execute through `sh -c`
 * (diff drivers / textconv): git passes the value verbatim to the shell, where a backslash is an
 * escape character (`C:\Users\...` becomes `C:Users...`). Git for Windows accepts forward slashes
 * everywhere, so always emit them there; POSIX paths are returned unchanged.
 */
export function gitConfigExecutablePath(p: string): string {
  return process.platform === 'win32' ? p.replaceAll('\\', '/') : p
}

/**
 * Canonical real path in git's own spelling (forward slashes, long names): for fixtures that
 * hand-write managed-worktree records, so their `path` matches the allocator's output
 * (`git worktree list` long names on Windows) instead of `os.tmpdir()`'s 8.3 short-name spelling.
 * The path must already exist.
 */
export function gitCanonicalPath(p: string): string {
  return realpathSync.native(p).replaceAll('\\', '/')
}

/**
 * Cleanup-worktree input typed for the platform: on Linux the process scan is authoritative so no
 * override is passed; on non-Linux the product fails closed with `worktree_usage_unverifiable`
 * and the documented user exit is `allowUnverifiedUsage: true`. Tests must assert the explicit
 * rejection first and only then continue with this input (never a silent bypass).
 */
export function cleanupAllowingUnverifiedUsage(input: Record<string, unknown>): Record<string, unknown> {
  return PROCESS_SCAN_SUPPORTED ? input : { ...input, allowUnverifiedUsage: true }
}

/**
 * Assert a cleanup attempt fails closed with the product's explicit non-Linux verdict
 * (`501 worktree_usage_unverifiable`, cause `path_usage_not_supported`): the process-occupancy scan is
 * Linux `/proc` only by design, so no fallback/mock may turn this into success.
 */
export async function assertCleanupPlatformRejected(fn: () => Promise<unknown>): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    const actual = err as { code?: unknown; status?: unknown; details?: { cause?: unknown } } | null
    assert.equal(actual?.code, 'worktree_usage_unverifiable', `非 Linux 平台：进程占用扫描不支持，cleanup 必须显式拒绝（实得 ${String(actual?.code)}）`)
    assert.equal(actual?.status, 501)
    assert.match(String(actual?.details?.cause ?? ''), /path_usage_not_supported/)
    return true
  })
}

/**
 * Real-user cleanup path across platforms: on Linux run `cleanup(input)` as-is (scan authoritative);
 * elsewhere first assert the explicit fail-closed rejection, then return the input carrying
 * `allowUnverifiedUsage: true` so the caller can continue and verify the real removal outcome.
 */
export async function cleanupFailClosedThenProceed(
  cleanup: (input: Record<string, unknown>) => Promise<unknown>,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (PROCESS_SCAN_SUPPORTED) return input
  await assertCleanupPlatformRejected(() => cleanup(input))
  return cleanupAllowingUnverifiedUsage(input)
}

/**
 * Create an isolated temp dir and register ONE cleanup hook that awaits `close()` before removing it.
 *
 * Why one hook and why close first: Windows refuses to unlink files an open SQLite/fs.watch handle
 * still holds (EBUSY / EPERM). Keeping `close()` and `cleanupDir(dir)` inside a single
 * `onTestFinished` callback guarantees handles are released before removal even when `close()` throws.
 */
export async function registerClosableTempDir(
  t: CleanupRegistrar,
  prefix: string,
  close: () => Promise<void>,
): Promise<string> {
  const dir = await makeTempDir(prefix)
  t.onTestFinished(async () => {
    try {
      await close()
    } finally {
      await cleanupDir(dir)
    }
  })
  return dir
}

/**
 * Decide whether a child process exit was a forced kill (`SIGKILL`).
 *
 * POSIX reports the signal (`signal === 'SIGKILL'`, or `code === 137` for self-kill). Windows has no
 * POSIX signals: `child.kill('SIGKILL')` / `process.kill(pid, 'SIGKILL')` map to `TerminateProcess`
 * and the `exit` event reports `code === 1, signal === null`, which is indistinguishable from a
 * genuine crash. On Windows the caller must therefore pass the evidence it holds:
 * `killedByParent` (the parent issued the kill) or `readySeen` (the child printed its pre-kill ready
 * marker and had no code left to run but the kill). Without evidence a `code === 1` exit is NOT
 * accepted as a forced kill.
 */
export function isForcedKillExit(
  exit: { code: number | null; signal: NodeJS.Signals | null },
  evidence: { killedByParent?: boolean; readySeen?: boolean } = {},
): boolean {
  if (exit.signal === 'SIGKILL' || exit.code === 137) return true
  if (process.platform !== 'win32') return false
  return exit.code === 1 && (evidence.killedByParent === true || evidence.readySeen === true)
}

const HOST_MANAGED_HELMX_ENV_UPPER: ReadonlySet<string> = new Set(
  [
    'HELMX_ENV',
    'HELMX_HUB_URL',
    'HELMX_CONVERSATION_ID',
    'HELMX_CWD',
    'HELMX_DATA_DIR',
    'HELMX_NODE_ID',
    'HELMX_EXECUTION_SCOPE',
    'HELMX_TOKEN',
    'HELMX_NODE_INSTANCE_ID',
    'HELMX_NODE_CONTROL_ENDPOINT',
    'HELMX_NODE_PENDING_ACTIVATION',
    'HELMX_VERSION_OVERRIDE',
  ].map((name) => name.toUpperCase()),
)

/** Canonical uppercase list of host-managed Helmx env vars to strip. */
export const HOST_MANAGED_HELMX_ENV_NAMES: readonly string[] = [...HOST_MANAGED_HELMX_ENV_UPPER]

/**
 * Return a copy of the environment with host-managed `HELMX_*` variables stripped
 * (case-insensitively) and the test-specified `overrides` merged in. Does not mutate `process.env`.
 */
export function sanitizedHostEnv(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (HOST_MANAGED_HELMX_ENV_UPPER.has(key.toUpperCase())) delete env[key]
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
  return env
}

/**
 * Byte-exact snapshot of every file under a directory (relative POSIX path -> base64 bytes), used to prove
 * rejected writes never touched disk. Missing directories snapshot as `{}`; comparison is a deepEqual away.
 */
export async function snapshotFiles(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        out[relative(root, full).split(sep).join('/')] = (await readFile(full)).toString('base64')
      }
    }
  }
  await walk(root)
  return out
}

/**
 * Run one rejected write and prove it never touched disk: the data directory snapshot taken immediately
 * before the attempt must be byte-identical afterwards (per-entry, so each write path is proven on its own).
 */
export async function assertRejectedWriteLeavesDirUnchanged(
  dir: string,
  run: () => Promise<unknown>,
  expect: (err: unknown) => boolean,
  label: string,
): Promise<void> {
  const before = await snapshotFiles(dir)
  await assert.rejects(run, (err: unknown) => {
    assert.ok(expect(err), `${label}: unexpected error ${String(err)}`)
    return true
  })
  assert.deepEqual(await snapshotFiles(dir), before, `${label}: rejected write must leave the directory byte-identical`)
}

// ---------------------------------------------------------------------------
// POSIX tmux test server cleanup
//
// Why this exists: terminal tests start real `tmux -L <name>` servers on random owner sockets. tmux
// (3.5a on Linux) does not unlink its socket file when the server exits (`kill-server` and
// `exit-empty` self-exit alike), so "stop the server" alone strands one dead socket file per run in
// the tmux socket directory, and `tmux kill-server` is a no-op once the server is already gone.
// ---------------------------------------------------------------------------

/** `tmux -L <name>` socket path under the same rule tmux applies: `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/<name>` (POSIX). */
export function tmuxTestSocketPath(socketName: string): string {
  return join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`, socketName)
}

const TMUX_KILL_TIMEOUT_MS = 10_000
const TMUX_PROBE_TIMEOUT_MS = 1_000
const TMUX_PROBE_LISTENING_RETRIES = 5
const TMUX_PROBE_RETRY_DELAY_MS = 200

type SocketProbe =
  | { state: 'listening' }
  | { state: 'closing' }
  | { state: 'refused' }
  | { state: 'absent' }
  | { state: 'unknown'; error: Error }

/**
 * Bounded connect probe against a Unix socket path. `refused` (ECONNREFUSED) proves nothing listens
 * behind an existing socket file; `absent` (ENOENT) means the file is gone; `closing` (ECONNRESET) is a
 * listener that queued the connection and then shut down without serving it, so the server is still
 * exiting; anything else, including a probe timeout, is `unknown`. The probe socket is destroyed before
 * resolving on every path.
 */
function probeUnixSocket(path: string, timeoutMs: number): Promise<SocketProbe> {
  return new Promise((resolve) => {
    const socket = createConnection(path)
    let timer: NodeJS.Timeout | undefined
    let settled = false
    const finish = (probe: SocketProbe): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(probe)
    }
    timer = setTimeout(() => finish({ state: 'unknown', error: new Error(`connect probe timed out after ${timeoutMs}ms`) }), timeoutMs)
    socket.on('connect', () => finish({ state: 'listening' }))
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') finish({ state: 'refused' })
      else if (error.code === 'ENOENT') finish({ state: 'absent' })
      else if (error.code === 'ECONNRESET') finish({ state: 'closing' })
      else finish({ state: 'unknown', error })
    })
  })
}

/**
 * Stop the tmux server a test started on `tmux -L <socketName>` and remove its leftover socket file.
 *
 * `socketName` must be the exact single basename the test passed to `tmux -L`, so this can only ever
 * touch a socket the test itself created. Order: `tmux kill-server` with a timeout, then a bounded
 * connect probe decides what the leftover file is. Only a confirmed dead socket (ECONNREFUSED) is
 * unlinked; ENOENT is idempotent; a server that still listens, is still closing, or an unknown state
 * throws and keeps the socket so a live server is never made unreachable. POSIX only.
 *
 * @returns `'removed'` when a dead socket file was unlinked, `'absent'` when there was nothing to remove.
 */
export async function cleanupTestTmuxServer(socketName: string): Promise<'removed' | 'absent'> {
  assert.ok(
    typeof socketName === 'string' && socketName.length > 0 && !socketName.includes('\0') && !socketName.includes('\\')
      && socketName !== '.' && socketName !== '..' && basename(socketName) === socketName,
    `cleanupTestTmuxServer expects a single socket basename as passed to tmux -L, got ${JSON.stringify(socketName)}`,
  )
  if (process.platform === 'win32') throw new Error('cleanupTestTmuxServer is POSIX-only; Windows terminal tests use psmux')
  const socketPath = tmuxTestSocketPath(socketName)
  const stat = lstatSync(socketPath, { throwIfNoEntry: false })
  if (stat === undefined) return 'absent'
  if (!stat.isSocket()) throw new Error(`${socketPath} exists but is not a socket; refusing to remove it`)
  const kill = spawnSync('tmux', ['-L', socketName, 'kill-server'], { encoding: 'utf8', timeout: TMUX_KILL_TIMEOUT_MS })
  const killDiagnosis = `tmux kill-server status=${kill.status} signal=${kill.signal ?? 'none'}${kill.error === undefined ? '' : ` error=${kill.error.message}`} stderr=${kill.stderr?.trim() || '(empty)'}`
  for (let attempt = 0; ; attempt += 1) {
    const probe = await probeUnixSocket(socketPath, TMUX_PROBE_TIMEOUT_MS)
    if (probe.state === 'absent') return 'absent'
    if (probe.state === 'refused') {
      const current = lstatSync(socketPath, { throwIfNoEntry: false })
      if (current === undefined) return 'absent'
      if (!current.isSocket() || current.dev !== stat.dev || current.ino !== stat.ino) {
        throw new Error(`${socketPath} changed during cleanup; socket kept`)
      }
      try {
        unlinkSync(socketPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
        throw error
      }
      return 'removed'
    }
    if ((probe.state === 'listening' || probe.state === 'closing') && attempt < TMUX_PROBE_LISTENING_RETRIES) {
      await sleep(TMUX_PROBE_RETRY_DELAY_MS)
      continue
    }
    const state = probe.state === 'unknown' ? `unknown (${probe.error.message})` : probe.state
    throw new Error(
      `test tmux server on ${socketPath} is still ${state} after kill-server (${killDiagnosis}); socket kept`,
      { cause: probe.state === 'unknown' ? probe.error : kill.error },
    )
  }
}

/**
 * Stop several test tmux servers. One failing socket never skips the others, and all failures are
 * reported afterwards as one `AggregateError`, so a caller's `finally` can still clean up around it.
 */
export async function cleanupTestTmuxServers(socketNames: Iterable<string>): Promise<void> {
  const results = await Promise.allSettled([...socketNames].map((name) => cleanupTestTmuxServer(name)))
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason as unknown] : []))
  if (errors.length > 0) throw new AggregateError(errors, `${errors.length} test tmux server cleanup(s) failed`)
}
