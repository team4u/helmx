/**
 * Node.js test helpers (`@helmx/test-kit/node`).
 * Provides temp dir auto-cleanup, host-managed env stripping, AssertionError-level error code
 * assertions, polling utilities, and cross-platform (Windows Git Bash) path/shell portability helpers.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import process from 'node:process'

export { waitFor, waitFor as waitForCondition } from './index.js'
export type { WaitForOptions } from './index.js'

/** Test context that supports registering `after` cleanup callbacks (compatible with node:test `TestContext`). */
export interface CleanupRegistrar {
  after: (fn: () => void | Promise<void>, options?: { timeout?: number }) => void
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
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    removeDirSync(dir)
  })
  return dir
}

/** Create an isolated temp dir asynchronously. */
export async function makeTempDir(prefix = 'helmx-test-'): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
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
 * Create an isolated temp dir and register ONE after hook that awaits `close()` before removing it.
 *
 * Why one hook and why close first: Windows refuses to unlink files an open SQLite/fs.watch handle
 * still holds (EBUSY / EPERM), and node:test runs `after` hooks in registration order but skips the
 * remaining hooks as soon as one fails. Registering `rm` before `close` therefore leaks every handle
 * the closable owns on Windows and keeps the test process alive forever (silent suite hang).
 */
export async function registerClosableTempDir(
  t: CleanupRegistrar,
  prefix: string,
  close: () => Promise<void>,
): Promise<string> {
  const dir = await makeTempDir(prefix)
  t.after(
    async () => {
      try {
        await close()
      } finally {
        await cleanupDir(dir)
      }
    },
    { timeout: 60_000 },
  )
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

/** Assert an async operation rejects with an error matching the given code (and optional HTTP status) via `node:assert/strict`. */
export async function assertRejectsCode(
  fn: () => Promise<unknown>,
  code: string,
  status?: number,
): Promise<unknown> {
  let caught: unknown
  await assert.rejects(
    fn,
    (error: unknown) => {
      caught = error
      const actual =
        error !== null && typeof error === 'object'
          ? (error as { code?: unknown; status?: unknown; message?: unknown })
          : undefined
      assert.equal(
        actual?.code,
        code,
        `expected error code ${code}, got ${String(actual?.code)} (${String(actual?.message ?? error)})`,
      )
      if (status !== undefined) {
        assert.equal(actual?.status, status, `expected error status ${status}, got ${String(actual?.status)}`)
      }
      return true
    },
    `expected rejection with error code ${code}`,
  )
  return caught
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
