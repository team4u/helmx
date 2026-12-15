/**
 * Single source of truth for cold-start slow test weights shared by:
 * - `vitest.config.ts` (`SlowFirstSequencer` starts heavy files at t=0 to eliminate barrier tails)
 * - `scripts/test-suites.mjs` (`--shard=k/n` LPT greedy balancing across parallel CI runners)
 *
 * Weights reflect relative wall-clock cost across Linux + Windows CI runs (higher = slower).
 * Unlisted files receive default weight `1` in shard balancing and priority `0` in sequencing.
 */

/** @type {ReadonlyMap<string, number>} */
export const COLD_SLOW_TEST_PRIORITY = new Map([
  // Top slow `dom` files
  ['packages/plugins/test/terminal-client.test.tsx', 100],
  ['packages/web/test/conversation-drawer-nav.test.tsx', 95],
  ['packages/web/test/conversation-right-stage-desktop.test.tsx', 94],
  ['packages/web/test/helmx-store-shortcuts-e2e.test.tsx', 93],
  ['packages/web/test/agent-standby.test.tsx', 92],
  ['packages/web/test/template-slot-composer.test.tsx', 91],
  ['packages/web/test/conversation-window-keepalive.test.tsx', 90],
  ['packages/web/test/notes-client-editor.test.tsx', 89],
  ['packages/web/test/notes-client-interactions.test.tsx', 88],
  ['packages/plugins/test/workflow-library-screen.test.ts', 87],

  // Top slow `node` / integration files (Linux + Windows CI empirical p50/p90)
  ['packages/plugins/test/acp-provider.integration.test.ts', 125],
  ['packages/plugins/test/swarm-worktree.integration.test.ts', 120],
  ['packages/plugins/test/terminal-core.test.ts', 115],
  ['packages/kernel/test/tools.test.ts', 110],
  ['packages/hub/test/worktree-inspect.integration.test.ts', 108],
  ['packages/plugins/test/notes-plugin.test.ts', 105],
  ['packages/kernel/test/context-usage.test.ts', 102],
  ['packages/kernel/test/timeline-events.test.ts', 100],
  ['packages/hub/test/worktree-runtime.integration.test.ts', 98],
  ['packages/hub/test/node-auto-upgrade.test.ts', 96],
  ['packages/hub/test/terminal-e2e.integration.test.ts', 95],
  ['packages/plugins/test/swarm-routing.integration.test.ts', 94],
  ['packages/plugins/test/subagent-workflow-tools.test.ts', 93],
  ['packages/hub/test/env-app.integration.test.ts', 92],
  ['packages/payload/test/payload.test.ts', 91],
  ['packages/cli/test/scripts/check-changed.test.ts', 90],
  ['packages/plugins/test/workflow-standalone.test.ts', 89],
  ['packages/plugins/test/plugin-client.test.ts', 88],
  ['packages/cli/test/scripts/release-script.test.ts', 87],
  ['packages/plugins/test/swarm-lifecycle.integration.test.ts', 86],
  ['packages/hub/test/core.integration.test.ts', 85],
  ['packages/kernel/test/env-fabric.test.ts', 84],
  ['packages/payload/test/update-handoff.test.ts', 83],
  ['packages/cli/test/scripts/cli-plugin-sdk-types.test.ts', 82],
  ['packages/cli/test/scripts/build-runner-test-suites.test.ts', 81],
  ['packages/plugins/test/native-worktree-cleanup.test.ts', 80],
  ['packages/plugins/test/worktree-process-usage.test.ts', 79],
  ['packages/plugins/test/native-worktree-allocation.test.ts', 78],
  ['packages/kernel/test/guarded-mutation.test.ts', 77],
  ['packages/plugins/test/omnibox-search.test.ts', 76],
  ['packages/plugins/test/plan-plugin.integration.test.ts', 75],
  ['packages/kernel/test/runtime.test.ts', 74],
  ['packages/hub/test/subagent-depth.test.ts', 73],
  ['packages/cli/test/cli-scaffold-app.test.ts', 72],
  ['packages/cli/test/cli-plugin-dx.test.ts', 71],
]);

/**
 * Parse a `k/n` shard specifier (`1 <= index <= count`, both positive integers).
 * @param {string} raw
 * @returns {{ index: number, count: number }}
 */
export function parseShardSpec(raw) {
  const match = /^(\d+)\/(\d+)$/.exec(raw);
  if (!match) {
    throw new RangeError(`invalid --shard value (expected <index>/<count>, e.g. 1/3): ${raw}`);
  }
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(count) || count < 1 || index < 1 || index > count) {
    throw new RangeError(`invalid --shard bounds (require 1 <= index <= count): ${raw}`);
  }
  return { index, count };
}

/**
 * Deterministic, disjoint, complete LPT (Longest Processing Time first) shard partition.
 *
 * Guarantees:
 * - Union across `index = 1..count` equals `files` with zero overlap and zero omission;
 * - Heavy files (listed in `weights`) are spread evenly across shards rather than clustered;
 * - Output is sorted lexicographically for stable logs and Vitest argument ordering.
 *
 * @param {readonly string[]} files
 * @param {{ index: number, count: number }} shard
 * @param {ReadonlyMap<string, number>} [weights]
 * @returns {string[]}
 */
export function selectShardFiles(files, shard, weights = COLD_SLOW_TEST_PRIORITY) {
  const { index, count } = shard;
  if (!Number.isInteger(count) || count < 1 || !Number.isInteger(index) || index < 1 || index > count) {
    throw new RangeError(`invalid shard bounds: ${index}/${count}`);
  }
  if (files.length < count) {
    throw new RangeError(`--shard count (${count}) exceeds matched test file count (${files.length})`);
  }
  if (count === 1) return [...files].sort();

  // Scale known heavy files relative to default weight=1 so LPT balances both heavy outliers and file counts.
  const weightOf = (file) => {
    const prio = weights.get(file);
    return prio === undefined ? 1 : Math.max(2, Math.round(prio / 10));
  };

  const ranked = [...files].sort((a, b) => {
    const diff = weightOf(b) - weightOf(a);
    return diff !== 0 ? diff : a < b ? -1 : a > b ? 1 : 0;
  });

  /** @type {Array<{ load: number, files: string[] }>} */
  const buckets = Array.from({ length: count }, () => ({ load: 0, files: [] }));
  for (const file of ranked) {
    let best = 0;
    for (let i = 1; i < count; i += 1) {
      if (buckets[i].load < buckets[best].load) {
        best = i;
      }
    }
    buckets[best].files.push(file);
    buckets[best].load += weightOf(file);
  }

  return buckets[index - 1].files.sort();
}
