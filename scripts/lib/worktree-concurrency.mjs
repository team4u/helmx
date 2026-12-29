/** One repository-wide budget for running compilers, builds and Vitest files. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { threadId } from 'node:worker_threads';
import { resolveSharedCacheRoot } from './shared-cas.mjs';
import { ownerAlive, processBirth, tryAcquireFlight } from './singleflight.mjs';
import { resolveTestConcurrency } from './test-concurrency.mjs';

const capacity = resolveTestConcurrency(undefined, availableParallelism());
const current = new AsyncLocalStorage();
const testOwner = `test-${threadId}`;

function parentPids() {
  const parents = new Set();
  let pid = process.ppid;
  while (pid > 1 && !parents.has(pid)) {
    parents.add(pid);
    if (process.platform !== 'linux') break;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    } catch {
      break;
    }
  }
  return parents;
}

function usage(dir, parents, reap = false) {
  let used = 0;
  for (const name of readdirSync(dir)) {
    const [pid, cost, supervisor] = name.split('-', 3).map(Number);
    const birth = name.split('-', 4)[3];
    if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(cost) || cost < 1) continue;
    if (parents && (parents.has(pid) || (pid === process.pid && name.endsWith(`-${testOwner}`)))) {
      return { nested: true, used };
    }
    // Hot waiters only sum weights. Probe owners on entry and periodically during contention.
    if (reap && (!ownerAlive(pid, birth) || (supervisor && !ownerAlive(supervisor, '0')))) {
      rmSync(join(dir, name), { force: true });
      continue;
    }
    used += cost;
  }
  return { nested: false, used };
}

// Wait outside the lock. Recheck and publish the whole weight atomically so
// waiters hold no partial grants and a crash cannot leave a torn record.
async function reserve(root, { weight = 1, limit = capacity, signal = undefined, parents = undefined }) {
  const dir = join(root, 'work-budget');
  const owner = parents ? 'task' : testOwner;
  const supervisor = !parents && threadId === 0 ? process.ppid : 0;
  const token = join(dir, `${process.pid}-${weight}-${supervisor}-${processBirth}-${randomUUID()}-${owner}`);
  mkdirSync(dir, { recursive: true });
  const start = performance.now();
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    if (performance.now() - start > 30 * 60_000) throw new Error(`Timed out waiting for ${weight} execution slots in ${dir}`);
    const { nested, used } = usage(dir, parents, attempt % 64 === 0);
    if (nested) return () => {};
    const unlock = used + weight <= limit && tryAcquireFlight({ casRoot: root, key: 'work-budget' });
    if (unlock) {
      try {
        if (usage(dir).used + weight <= limit) {
          writeFileSync(token, '', { flag: 'wx' });
          return () => rmSync(token, { force: true });
        }
      } finally {
        unlock();
      }
    }
    await delay(5 + Math.random() * 15, undefined, { signal });
  }
}

/** Vitest's DOM threads share the coordinator PID, which is also the parent
 * of the Node forks. Those forks are peers, not nested invocations.
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<() => void>} */
export async function acquireTestBudget(repoRoot, env = process.env) {
  const root = resolveSharedCacheRoot(repoRoot, env);
  const requested = resolveTestConcurrency(env.TEST_CONCURRENCY, availableParallelism());
  return root ? reserve(root, { limit: Math.max(capacity, requested) }) : () => {};
}

/** @template T
 * @param {{repoRoot: string, env?: NodeJS.ProcessEnv, signal?: AbortSignal, weight?: number}} options
 * @param {() => T | Promise<T>} run
 * @returns {Promise<T>} */
export async function withWorkBudget({ repoRoot, env = process.env, signal, weight = 1 }, run) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(weight) || weight < 1) throw new RangeError('weight must be a positive integer');
  const root = resolveSharedCacheRoot(repoRoot, env);
  if (!root || env.CI === 'true' || env.CI === '1' || current.getStore() === root) return run();
  const release = await reserve(root, { weight: Math.min(weight, capacity), signal, parents: parentPids() });
  try {
    signal?.throwIfAborted();
    return await current.run(root, run);
  } finally {
    release();
  }
}
