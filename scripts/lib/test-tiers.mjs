/**
 * Single source of truth for test-tier partitioning across `scripts/test-suites.mjs`
 * and `scripts/lib/workspace-meta.mjs`.
 *
 * SUITES entries are either a package directory name (covering that package's top-level
 * `test/` files) or a `packages/`-relative path such as `cli/test/launcher` (a tier
 * override for a process-level test subdirectory living inside an otherwise unit-tier
 * package). A package entry never descends into subdirectories, so each subdirectory's
 * files belong to exactly one suite via its path entry.
 *
 * Tier changes must also be mirrored in AGENTS.md §5.
 */

/** @type {readonly ['.test.ts', '.test.tsx']} */
export const TEST_SUFFIXES = Object.freeze(['.test.ts', '.test.tsx']);

/** @type {Readonly<{ unit: readonly string[], integration: readonly string[] }>} */
export const SUITES = Object.freeze({
  unit: Object.freeze(['protocol', 'env-io', 'platform', 'test-kit', 'cli', 'web', 'ui', 'plugin-client']),
  integration: Object.freeze([
    'plugin-build',
    'envfabric',
    'kernel',
    'hub-http',
    'plugins',
    'hub',
    'node',
    'payload',
    'cli/test/launcher',
    'cli/test/scripts',
    'env-io/test/update',
  ]),
});

/** @type {readonly string[]} */
export const ALL_SUITE_ENTRIES = Object.freeze([...SUITES.unit, ...SUITES.integration]);

/**
 * Derived map of package dir (or `packages/`-relative tier-override path) -> tier name.
 * Derived directly from `SUITES` so tier metadata cannot drift between scripts.
 * @type {Readonly<Record<string, 'unit' | 'integration'>>}
 */
export const PACKAGE_TIERS = Object.freeze(
  Object.fromEntries([
    ...SUITES.unit.map((entry) => [entry, /** @type {'unit'} */ ('unit')]),
    ...SUITES.integration.map((entry) => [entry, /** @type {'integration'} */ ('integration')]),
  ]),
);

export const ISOLATED_FILES = [
  'packages/node/test/node-cli-sigint.test.ts',
  'packages/test-kit/test/cleanup-test-tmux.test.ts',
  'packages/test-kit/test/test-kit.test.ts',
];
