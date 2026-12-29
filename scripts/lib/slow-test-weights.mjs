/**
 * Single source of truth for cold-start slow test weights shared by:
 * - `vitest.config.ts` (`SlowFirstSequencer` starts heavy files at t=0 to eliminate barrier tails)
 * - `scripts/test-suites.mjs` (`--shard=k/n` LPT greedy balancing across parallel CI runners)
 *
 * From Vitest file timings in CI run 52267810494. Keep max(Windows, 2 × Ubuntu) >= 10 s,
 * rounded to seconds. Scaling Ubuntu by 2 keeps its outliers visible while favoring
 * Windows, where the sum of file durations was 2.65 times higher.
 * Use one ranking on every host so local shard selection matches CI. Short / new files
 * share a coarse cost for balancing but keep priority zero in the cold sequencer.
 */
export const DEFAULT_TEST_WEIGHT = 2;

/** @type {ReadonlyMap<string, number>} */
export const COLD_SLOW_TEST_PRIORITY = new Map([
  ['packages/cli/test/cli-plugin-dx.test.ts', 67],
  ['packages/plugins/test/acp-provider.integration.test.ts', 62],
  ['packages/hub/test/worktree-inspect.integration.test.ts', 55],
  ['packages/plugins/test/swarm-worktree.integration.test.ts', 46],
  ['packages/cli/test/cli-scaffold-app.test.ts', 42],
  ['packages/hub/test/env-app.integration.test.ts', 37],
  ['packages/web/test/conversation-right-stage-desktop.test.tsx', 35],
  ['packages/hub/test/worktree-runtime.integration.test.ts', 26],
  ['packages/web/test/notes-client-editor.test.tsx', 26],
  ['packages/plugins/test/workflow-library-screen.test.ts', 25],
  ['packages/web/test/conversation-window-keepalive.test.tsx', 25],
  ['packages/platform/test/platform.test.ts', 24],
  ['packages/plugins/test/collaboration-dispatch-target.integration.test.ts', 24],
  ['packages/plugins/test/collaboration.integration.test.ts', 24],
  ['packages/plugins/test/terminal-client.test.tsx', 24],
  ['packages/web/test/notes-client-interactions.test.tsx', 24],
  ['packages/plugins/test/acp-swarm-mcp.integration.test.ts', 22],
  ['packages/web/test/projects-screen.test.tsx', 22],
  ['packages/hub/test/terminal-e2e.integration.test.ts', 21],
  ['packages/hub/test/models-filter.test.ts', 20],
  ['packages/plugins/test/plan-plugin.integration.test.ts', 20],
  ['packages/plugins/test/workflow-date-rules-client.test.ts', 20],
  ['packages/web/test/omnibox-modal.test.tsx', 20],
  ['packages/cli/test/scripts/cli-plugin-sdk-types.test.ts', 19],
  ['packages/hub/test/core.integration.test.ts', 18],
  ['packages/plugins/test/swarm-lifecycle.integration.test.ts', 18],
  ['packages/kernel/test/spawn-reattach-replay.integration.test.ts', 17],
  ['packages/cli/test/scripts/build-runner-build-verify.test.ts', 16],
  ['packages/hub/test/plugin-dx-loop.test.ts', 16],
  ['packages/web/test/assistant-activity.test.tsx', 16],
  ['packages/web/test/conversation-drawer-nav.test.tsx', 16],
  ['packages/web/test/helmx-store-shortcuts-e2e.test.tsx', 16],
  ['packages/web/test/right-stage-draft-guard.test.tsx', 16],
  ['packages/web/test/template-slot-composer.test.tsx', 16],
  ['packages/cli/test/scripts/release-script.test.ts', 15],
  ['packages/hub/test/runtime-boundaries.test.ts', 15],
  ['packages/plugins/test/notes-plugin.test.ts', 15],
  ['packages/plugins/test/subagent-workflow-tools.test.ts', 15],
  ['packages/plugins/test/swarm-routing.integration.test.ts', 15],
  ['packages/web/test/mobile-bottom-nav.test.tsx', 15],
  ['packages/cli/test/scripts/check-changed.test.ts', 14],
  ['packages/kernel/test/restart-graceful-recovery.integration.test.ts', 14],
  ['packages/plugins/test/btw-plugin.integration.test.ts', 14],
  ['packages/plugins/test/workflow-service-core.test.ts', 14],
  ['packages/plugins/test/worktree-attach-current.integration.test.ts', 14],
  ['packages/cli/test/cli-auth-credentials.test.ts', 13],
  ['packages/hub/test/action-discovery.integration.test.ts', 13],
  ['packages/kernel/test/timeline-events.test.ts', 13],
  ['packages/payload/test/payload.test.ts', 13],
  ['packages/web/test/agent-standby.test.tsx', 13],
  ['packages/env-io/test/json-config-file.test.ts', 12],
  ['packages/kernel/test/tools.test.ts', 12],
  ['packages/plugins/test/native-worktree-allocation.test.ts', 12],
  ['packages/plugins/test/swarm-recovery.integration.test.ts', 12],
  ['packages/plugins/test/swarm-worktree-recovery.integration.test.ts', 12],
  ['packages/plugins/test/swarm.test.ts', 12],
  ['packages/ui/test/markdown-editor.test.tsx', 12],
  ['packages/web/test/notes-client-multidoc.test.tsx', 12],
  ['packages/web/test/overview-rendering.test.ts', 12],
  ['packages/web/test/workspace-file-preview.test.tsx', 12],
  ['packages/hub/test/control-channel.test.ts', 11],
  ['packages/plugins/test/projects-store.integration.test.ts', 11],
  ['packages/plugins/test/tiers-plugin.test.ts', 11],
  ['packages/plugins/test/workflow.test.ts', 11],
  ['packages/web/test/agent-standby-commands.test.tsx', 11],
  ['packages/web/test/memory-client-interactions.test.ts', 11],
  ['packages/web/test/mobile-drawer.test.tsx', 11],
  ['packages/plugins/test/terminal-core.test.ts', 10],
  ['packages/plugins/test/workflow-sources.integration.test.ts', 10],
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

  const weightOf = (file) => weights.get(file) ?? DEFAULT_TEST_WEIGHT;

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
