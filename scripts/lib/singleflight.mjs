/** Repository-local exclusion. The callback must check its CAS entry under the lease:
 * only the artifact, never the disappearance of a lease, proves success. */
import { hash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Linux keeps a zombie PID visible to kill(0) and may reuse it after reaping.
function processStart(pid) {
  if (process.platform !== 'linux') return '0';
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? 'dead' : fields[19];
  } catch {
    return '0';
  }
}
export const processBirth = processStart(process.pid);

export function ownerAlive(pid, birth) {
  try {
    process.kill(pid, 0);
    const actual = processStart(pid);
    return actual === '0' || (actual !== 'dead' && (birth === '0' || birth === actual));
  } catch (error) {
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function removeOwner(dir, owner) {
  // Concurrent reapers may only unlink the exact owner they observed. A successor's
  // nonempty directory cannot be removed, even if the name has since been reused. Windows reports a
  // concurrent release's delete-pending file or directory as EPERM instead of ENOENT.
  try {
    if (owner) unlinkSync(join(dir, owner));
    rmdirSync(dir);
  } catch (error) {
    if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) return;
    if (error.code === 'EPERM' && vanishing(error.syscall === 'unlink' ? join(dir, owner ?? '') : dir)) return;
    throw error;
  }
}

// Windows keeps a directory that a concurrent release is still deleting in "delete pending" state: opening it
// fails with EPERM until the last handle closes, instead of ENOENT. Callers treat such a flight as still
// occupied and retry on their own backoff; a persistent EPERM is reported as the error it is.
function vanishing(dir) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!existsSync(dir)) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return false;
}

function occupied(dir) {
  let owner;
  try {
    [owner] = readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (error.code === 'EPERM' && vanishing(dir)) return true;
    throw error;
  }
  if (owner) {
    const [pid, birth] = owner.split('-');
    if (!/^[1-9]\d*$/.test(pid) || !/^\d+$/.test(birth)) throw new Error(`Invalid flight owner in ${dir}`);
    if (ownerAlive(Number(pid), birth)) return true;
  }
  removeOwner(dir, owner);
  return false;
}

/** Reap abandoned keys even when their input fingerprint is never requested again. */
export function reapFlights(casRoot) {
  if (!casRoot) return;
  const root = join(casRoot, 'flights');
  let names;
  try {
    names = readdirSync(root);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    const dir = join(root, name);
    if (/^[a-f0-9]{64}$/.test(name)) occupied(dir);
    else if (/^\d+-\d+-[0-9a-f-]+$/.test(name)) {
      const [pid, birth] = name.split('-');
      if (!ownerAlive(Number(pid), birth)) occupied(dir);
    }
  }
}

/** @param {{casRoot: string | null, key: string, signal?: AbortSignal}} options
 * @returns {(() => void) | null} null means a peer is still working. */
export function tryAcquireFlight({ casRoot, key, signal }) {
  signal?.throwIfAborted();
  if (!casRoot) return () => {};
  const root = join(casRoot, 'flights');
  const dir = join(root, hash('sha256', key));
  if (occupied(dir)) return null;
  const owner = `${process.pid}-${processBirth}-${randomUUID()}`;
  const stage = join(root, owner);
  mkdirSync(stage, { recursive: true });
  try {
    // Publish a nonempty directory in one operation. There is no interval during
    // which a crashed writer leaves an ownerless lock blocking another checkout.
    writeFileSync(join(stage, owner), '');
    renameSync(stage, dir);
  } catch (error) {
    removeOwner(stage, owner);
    if (['EEXIST', 'ENOTEMPTY'].includes(error.code)) return null;
    // Windows also answers EPERM while a concurrent release's name lingers in delete-pending state after the
    // directory stopped being observable. Such waiters retry on their own backoff; a persistent EPERM is reported.
    if (error.code === 'EPERM' && (occupied(dir) || vanishing(dir))) return null;
    throw error;
  }
  return () => removeOwner(dir, owner);
}

/** @param {import('./singleflight.mjs').FlightOptions} options */
export async function acquireFlight(options) {
  let release;
  let backoff = 10;
  const start = performance.now();
  while (!(release = tryAcquireFlight(options))) {
    if (performance.now() - start > (options.waitMs ?? 30 * 60_000)) {
      const dir = join(options.casRoot, 'flights', hash('sha256', options.key));
      const owner = readdirSync(dir, { recursive: false })[0];
      throw new Error(`Timed out after ${Math.round(performance.now() - start)}ms waiting for ${options.key} (${owner})`);
    }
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
