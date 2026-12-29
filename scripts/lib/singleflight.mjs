/** Repository-local exclusion. The callback must check its CAS entry under the lease:
 * only the artifact, never the disappearance of a lease, proves success. */
import { hash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function removeOwner(dir, owner) {
  // Concurrent reapers may only unlink the exact owner they observed. A successor's
  // nonempty directory cannot be removed, even if the name has since been reused.
  try {
    if (owner) unlinkSync(join(dir, owner));
    rmdirSync(dir);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function occupied(dir) {
  let owner;
  try {
    [owner] = readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (owner) {
    if (!/^\d+-[a-f0-9-]+$/.test(owner)) throw new Error(`Invalid flight owner in ${dir}`);
    try {
      process.kill(Number(owner.split('-')[0]), 0);
      return true;
    } catch (error) {
      if (error.code === 'EPERM') return true;
      if (error.code !== 'ESRCH') throw error;
    }
  }
  removeOwner(dir, owner);
  return false;
}

/** @param {{casRoot: string | null, key: string, signal?: AbortSignal}} options
 * @returns {(() => void) | null} null means a peer is still working. */
export function tryAcquireFlight({ casRoot, key, signal }) {
  signal?.throwIfAborted();
  if (!casRoot) return () => {};
  const root = join(casRoot, 'flights');
  const dir = join(root, hash('sha256', key));
  if (occupied(dir)) return null;
  const owner = `${process.pid}-${randomUUID()}`;
  const stage = join(root, owner);
  mkdirSync(stage, { recursive: true });
  try {
    // Publish a nonempty directory in one operation. There is no interval during
    // which a crashed writer leaves an ownerless lock blocking another checkout.
    writeFileSync(join(stage, owner), '');
    renameSync(stage, dir);
  } catch (error) {
    removeOwner(stage, owner);
    if (['EEXIST', 'ENOTEMPTY'].includes(error.code) || (error.code === 'EPERM' && occupied(dir))) return null;
    throw error;
  }
  return () => removeOwner(dir, owner);
}

/** @param {import('./singleflight.mjs').FlightOptions} options */
export async function acquireFlight(options) {
  let release;
  let backoff = 10;
  while (!(release = tryAcquireFlight(options))) {
    await delay(backoff, undefined, { signal: options.signal });
    backoff = Math.min(100, backoff * 2);
  }
  return release;
}

/** @template T
 * @param {import('./singleflight.mjs').FlightOptions} options
 * @param {() => T | Promise<T>} run
 * @returns {Promise<T>} */
export async function withFlight(options, run) {
  const release = await acquireFlight(options);
  try {
    options.signal?.throwIfAborted();
    return await run();
  } finally {
    release();
  }
}
