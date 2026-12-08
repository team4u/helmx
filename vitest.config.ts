import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { resolveTestConcurrency } from './scripts/lib/test-concurrency.mjs'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const maxWorkers = resolveTestConcurrency(process.env.TEST_CONCURRENCY, os.availableParallelism())
const forceIsolate = process.env.VITEST_FORCE_ISOLATE === '1'

const ISOLATED_FILES = [
  'packages/node/test/node-cli-sigint.test.ts',
  'packages/test-kit/test/test-kit.test.ts',
]

// Backend Node test living under packages/web/test/ (uses @helmx/platform + @helmx/kernel; must run without DOM).
const NODE_ONLY_WEB_FILES = [
  'packages/web/test/profile-binding.test.ts',
]

const DOM_PLUGINS_TS_FILES = [
  'packages/plugins/test/json-render-dsl.test.ts',
  'packages/plugins/test/json-render-schema-form.test.ts',
  'packages/plugins/test/plugin-client-dom.test.ts',
  'packages/plugins/test/swarm-workbench-guards.test.ts',
  'packages/plugins/test/workflow-background-report.test.ts',
  'packages/plugins/test/workflow-client-interactions.test.ts',
  'packages/plugins/test/workflow-client-store.test.ts',
  'packages/plugins/test/workflow-execution-tree.test.ts',
  'packages/plugins/test/workflow-library-screen.test.ts',
  'packages/plugins/test/workflow-run-card.test.ts',
  'packages/plugins/test/workflow-subagent-link.test.ts',
  'packages/plugins/test/workflow-three-zone.test.ts',
  'packages/plugins/test/workflow-worktree-inspect.test.ts',
]

const DOM_GLOBS = [
  'packages/ui/test/**/*.test.{ts,tsx}',
  'packages/web/test/**/*.test.{ts,tsx}',
  'packages/plugin-client/test/**/*.test.{ts,tsx}',
  'packages/plugins/test/**/*.test.tsx',
  ...DOM_PLUGINS_TS_FILES,
]

const NODE_EXCLUDE_DOM_GLOBS = [
  'packages/ui/test/**/*.test.{ts,tsx}',
  'packages/web/test/!(profile-binding).test.{ts,tsx}',
  'packages/web/test/*/**/*.test.{ts,tsx}',
  'packages/plugin-client/test/**/*.test.{ts,tsx}',
  'packages/plugins/test/**/*.test.tsx',
  ...DOM_PLUGINS_TS_FILES,
]

const sharedResolve = {
  alias: [
    { find: /^@helmx\/kernel$/, replacement: path.join(rootDir, 'packages/kernel/src/index.ts') },
    { find: /^@helmx\/kernel\/testing$/, replacement: path.join(rootDir, 'packages/kernel/src/testing.ts') },
    { find: /^@helmx\/platform$/, replacement: path.join(rootDir, 'packages/platform/src/index.ts') },
    { find: /^@helmx\/platform\/testing$/, replacement: path.join(rootDir, 'packages/platform/src/testing.ts') },
    { find: /^@helmx\/plugins$/, replacement: path.join(rootDir, 'packages/plugins/src/index.ts') },
    { find: /^@helmx\/plugins\/(.*)$/, replacement: path.join(rootDir, 'packages/plugins/src/$1') },
  ],
}

const sharedProjectTestConfig = {
  testTimeout: 60_000,
  hookTimeout: 60_000,
  setupFiles: [path.join(rootDir, 'scripts/vitest-setup.mjs')],
  pool: 'forks' as const,
}

export default defineConfig({
  resolve: sharedResolve,
  test: {
    ...sharedProjectTestConfig,
    teardownTimeout: 60_000,
    passWithNoTests: false,
    maxWorkers,
    poolOptions: {
      forks: {
        execArgv: ['--max-old-space-size=1536'],
      },
    },
    projects: [
      {
        resolve: sharedResolve,
        test: {
          ...sharedProjectTestConfig,
          name: 'isolated',
          environment: 'node',
          include: ISOLATED_FILES,
          isolate: true,
        },
      },
      {
        resolve: sharedResolve,
        test: {
          ...sharedProjectTestConfig,
          name: 'dom',
          environment: 'node',
          include: DOM_GLOBS,
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_FILES, ...NODE_ONLY_WEB_FILES],
          isolate: forceIsolate,
        },
      },
      {
        resolve: sharedResolve,
        test: {
          ...sharedProjectTestConfig,
          name: 'node',
          environment: 'node',
          include: ['packages/*/test/**/*.test.ts', '.helmx/test-scratch/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_FILES, ...NODE_EXCLUDE_DOM_GLOBS],
          isolate: true,
        },
      },
    ],
  },
})
