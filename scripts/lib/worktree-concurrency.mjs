/**
 * Deadlock-free multi-worktree concurrency coordinator (`<git-common-dir>/helmx-cache/active-runners/`).
 *
 * Why non-blocking PID leases instead of blocking `flock`:
 * - Meta-tests (`build-runner-test-suites.test.ts`, `check-changed.test.ts`) spawn nested
 *   `test-suites.mjs` subprocesses inside an already-running suite. A blocking global semaphore
 *   would deterministically deadlock when outer workers hold all slots and wait on a nested runner.
 * - Each active top-level runner registers a small PID-stamped lease file (`<kind>-<pid>.json`)
 *   and removes it on exit. Dead PIDs (e.g. after `SIGKILL`) are pruned automatically via
 *   `process.kill(pid, 0)` and stale TTLs.
 * - If a runner's parent PID (`process.ppid`) or any ancestor is already registered, it is treated
 *   as a nested runner and does NOT double-count against sibling worktrees (zero extra env vars
 *   injected, keeping `HELMX_*`-free test invariants intact).
 * - When `N >= 2` sibling worktrees are simultaneously active on the same repository, each runner
 *   smoothly scales its default worker budget down to `max(minBudget, floor(baseBudget / N))`,
 *   preventing L3/SMT/RAM thrashing without ever blocking or starving any worktree.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveSharedCacheRoot } from './shared-cas.mjs';

const STALE_LEASE_MS = 30 * 60 * 1000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another UID; ESRCH means it is gone.
    return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM');
  }
}

/**
 * Pure budget scaling rule for `activePeers` concurrent worktree runners.
 * @param {number} baseBudget
 * @param {number} activePeers
 * @param {number} [minBudget]
 * @returns {number}
 */
export function scaleBudgetForActivePeers(baseBudget, activePeers, minBudget = 2) {
  const safeBase = Math.max(1, Math.floor(baseBudget));
  const safePeers = Math.max(1, Math.floor(activePeers));
  if (safePeers <= 1) return safeBase;
  const floor = Math.min(safeBase, Math.max(1, Math.floor(minBudget)));
  return Math.max(floor, Math.floor(safeBase / safePeers));
}

/**
 * Register this runner in `<git-common-dir>/helmx-cache/active-runners/`, count live sibling
 * worktree runners of the same `kind`, and return the scaled budget plus an idempotent `release()`.
 *
 * @param {{
 *   repoRoot: string,
 *   kind: 'test-suites' | 'typecheck',
 *   baseBudget: number,
 *   minBudget?: number,
 *   explicitOverride?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   cacheRoot?: string | null,
 *   pid?: number,
 *   ppid?: number,
 *   isAlive?: (pid: number) => boolean,
 * }} opts
 * @returns {{ budget: number, activePeers: number, nested: boolean, release: () => void }}
 */
export function acquireWorktreeRunnerBudget(opts) {
  const {
    repoRoot,
    kind,
    baseBudget,
    minBudget = 2,
    explicitOverride = false,
    env = process.env,
    pid = process.pid,
    ppid = process.ppid,
    isAlive = isPidAlive,
  } = opts;

  const resolvedCacheRoot = opts.cacheRoot !== undefined ? opts.cacheRoot : resolveSharedCacheRoot(repoRoot, env);
  if (!resolvedCacheRoot) {
    return { budget: Math.max(1, Math.floor(baseBudget)), activePeers: 1, nested: false, release: () => {} };
  }

  const runnersDir = path.join(resolvedCacheRoot, 'active-runners');
  try {
    mkdirSync(runnersDir, { recursive: true });
  } catch {
    return { budget: Math.max(1, Math.floor(baseBudget)), activePeers: 1, nested: false, release: () => {} };
  }

  const now = Date.now();
  const prefix = `${kind}-`;
  /** @type {Set<number>} */
  const livePids = new Set();
  /** @type {Map<number, number>} */
  const parentByPid = new Map();

  let entries = [];
  try {
    entries = readdirSync(runnersDir, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.startsWith(prefix) || !ent.name.endsWith('.json')) continue;
    const full = path.join(runnersDir, ent.name);
    let parsed = null;
    let mtimeMs = now;
    try {
      mtimeMs = statSync(full).mtimeMs;
      parsed = JSON.parse(readFileSync(full, 'utf8'));
    } catch {
      try {
        rmSync(full, { force: true });
      } catch {
        // Ignore race
      }
      continue;
    }
    const entryPid = Number(parsed?.pid);
    const entryPpid = Number(parsed?.ppid);
    if (!Number.isInteger(entryPid) || entryPid <= 0 || now - mtimeMs > STALE_LEASE_MS || !isAlive(entryPid)) {
      try {
        rmSync(full, { force: true });
      } catch {
        // Ignore race
      }
      continue;
    }
    livePids.add(entryPid);
    if (Number.isInteger(entryPpid) && entryPpid > 0) {
      parentByPid.set(entryPid, entryPpid);
    }
  }

  // Detect nested runner (e.g., meta-tests spawning test-suites.mjs inside a shard worker):
  // if our immediate parent PID (or an ancestor recorded in lease metadata) is already an active
  // runner, avoid registering a duplicate peer lease.
  let nested = false;
  if (ppid > 0 && livePids.has(ppid)) {
    nested = true;
  } else {
    // Also check if another active runner owns our exact process tree via `repoRoot` match on a
    // direct parent chain (covers `test-suites -> shard-worker -> child test-suites` where
    // `shard-worker` is in between). On Linux `/proc/<pid>/stat` gives exact parent PIDs in <0.1ms.
    let walkPid = ppid;
    for (let depth = 0; depth < 6 && walkPid > 1; depth += 1) {
      if (livePids.has(walkPid)) {
        nested = true;
        break;
      }
      if (parentByPid.has(walkPid)) {
        walkPid = parentByPid.get(walkPid) ?? 0;
        continue;
      }
      if (process.platform === 'linux') {
        try {
          const statText = readFileSync(`/proc/${walkPid}/stat`, 'utf8');
          const rparen = statText.lastIndexOf(')');
          if (rparen !== -1) {
            const fields = statText.slice(rparen + 2).trim().split(/\s+/);
            const nextPpid = Number(fields[1]);
            if (Number.isInteger(nextPpid) && nextPpid > 1 && nextPpid !== walkPid) {
              walkPid = nextPpid;
              continue;
            }
          }
        } catch {
          // Stop walking if /proc entry is unavailable
        }
      }
      break;
    }
  }

  const leasePath = path.join(runnersDir, `${prefix}${pid}.json`);
  let released = false;
  if (!nested) {
    try {
      writeFileSync(
        leasePath,
        `${JSON.stringify({ pid, ppid, kind, repoRoot: path.resolve(repoRoot), startedAt: now })}\n`,
        'utf8',
      );
      livePids.add(pid);
    } catch {
      // Non-fatal if cache dir is read-only
    }
  }

  const activePeers = Math.max(1, livePids.size);
  const budget = explicitOverride
    ? Math.max(1, Math.floor(baseBudget))
    : nested
      ? Math.min(Math.max(1, Math.floor(baseBudget)), Math.max(1, minBudget))
      : scaleBudgetForActivePeers(baseBudget, activePeers, minBudget);

  const release = () => {
    if (released || nested) return;
    released = true;
    try {
      rmSync(leasePath, { force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  return { budget, activePeers, nested, release };
}
