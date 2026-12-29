import { pendingTestFiles, recordTestCasPass } from './test-cas.mjs';
import { acquireFlight, tryAcquireFlight, withFlight } from './singleflight.mjs';

/** Run unclaimed files in one Vitest invocation before waiting for overlapping work.
 * No test lease is held while waiting for a peer. Failure or cancellation leaves
 * the missing entries for the next contender to execute. */
export async function runTestFlights(plan, files, run, signal) {
  if (!files.length) return 0;
  const { casRoot } = plan;
  const index = { casRoot, key: 'test-index', signal };
  const keys = new Map();
  for (const unit of plan.missedUnits) {
    for (const file of unit.files) keys.set(file, `test:${unit.fingerprint}:${file}:${unit.entries[file]}`);
  }
  let pending = files;
  while (pending.length) {
    const releases = [];
    const owned = [];
    const blocked = [];
    try {
      // Keep the first batch intact even when many agents start simultaneously.
      await withFlight(index, () => {
        for (const file of pendingTestFiles(plan, pending)) {
          const release = tryAcquireFlight({ casRoot, key: keys.get(file), signal });
          if (release) {
            releases.push(release);
            owned.push(file);
          } else blocked.push(file);
        }
      });
      if (owned.length) {
        const code = await run(owned);
        if (code) return code;
        await withFlight(index, () => recordTestCasPass(plan, owned));
      }
    } finally {
      for (const release of releases) release();
    }
    if (blocked.length && !owned.length) {
      const release = await acquireFlight({ casRoot, key: keys.get(blocked[0]), signal });
      release();
    }
    pending = blocked;
  }
  return 0;
}
