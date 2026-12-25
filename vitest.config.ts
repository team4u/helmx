import os from 'node:os'
import { ISOLATED_FILES } from './scripts/lib/test-tiers.mjs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import { COLD_SLOW_TEST_PRIORITY } from './scripts/lib/slow-test-weights.mjs'
import { resolveTestConcurrency } from './scripts/lib/test-concurrency.mjs'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

const maxWorkers = resolveTestConcurrency(process.env.TEST_CONCURRENCY, os.availableParallelism())
const forceIsolate = process.env.VITEST_FORCE_ISOLATE === '1'
// DOM files spend much of their time waiting on timer flushes, so they share worker threads
// alongside the Node fork pool instead of running after it. One worker or forced process
// isolation keeps the single-pool behaviour.
const domPool = forceIsolate || maxWorkers < 2 ? 'forks' : 'threads'
const domThreads = Math.ceil(maxWorkers * 0.625)

// Pure-Node / SSR tests living under packages/{web,ui}/test/ (must run without happy-dom globals).
const NODE_ONLY_FRONTEND_FILES = [
  'packages/web/test/profile-binding.test.ts',
  'packages/web/test/plugin-client-css-ssr.test.ts',
  'packages/ui/test/radix-dialog-ssr.test.ts',
  'packages/ui/test/radix-overlays.test.ts',
]

const DOM_PLUGINS_TS_FILES = [
  'packages/plugins/test/json-render-card-runtime.test.ts',
  'packages/plugins/test/json-render-charts.test.ts',
  'packages/plugins/test/json-render-dsl.test.ts',
  'packages/plugins/test/json-render-normalize.test.ts',
  'packages/plugins/test/json-render-schema-form.test.ts',
  'packages/plugins/test/json-render-shell.test.ts',
  'packages/plugins/test/json-render-stream.test.ts',
  'packages/plugins/test/json-render-workspace.test.ts',
  'packages/plugins/test/plugin-client-dom.test.ts',
  'packages/plugins/test/swarm-single-track.test.ts',
  'packages/plugins/test/swarm-workbench-guards.test.ts',
  'packages/plugins/test/workflow-background-report.test.ts',
  'packages/plugins/test/workflow-client-interactions.test.ts',
  'packages/plugins/test/workflow-client-store.test.ts',
  'packages/plugins/test/workflow-execution-tree.test.ts',
  'packages/plugins/test/workflow-library-screen.test.ts',
  'packages/plugins/test/workflow-date-rules-client.test.ts',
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
  'packages/ui/test/!(radix-dialog-ssr|radix-overlays).test.{ts,tsx}',
  'packages/ui/test/*/**/*.test.{ts,tsx}',
  'packages/web/test/!(profile-binding|plugin-client-css-ssr).test.{ts,tsx}',
  'packages/web/test/*/**/*.test.{ts,tsx}',
  'packages/plugin-client/test/**/*.test.{ts,tsx}',
  'packages/plugins/test/**/*.test.tsx',
  ...DOM_PLUGINS_TS_FILES,
]

class SlowFirstSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files)
    const cache = this.ctx.cache
    return [...sorted].sort((a, b) => {
      const relA = path.relative(this.ctx.config.root, a.moduleId).replace(/\\/g, '/')
      const relB = path.relative(this.ctx.config.root, b.moduleId).replace(/\\/g, '/')
      const stateA = cache.getFileTestResults(`${a.project.name}:${relA}`)
      const stateB = cache.getFileTestResults(`${b.project.name}:${relB}`)
      if (stateA && stateB) return 0
      const prioA = stateA ? 0 : (COLD_SLOW_TEST_PRIORITY.get(relA) ?? 0)
      const prioB = stateB ? 0 : (COLD_SLOW_TEST_PRIORITY.get(relB) ?? 0)
      return prioB - prioA
    })
  }
}

const sharedProjectTestConfig = {
  testTimeout: 60_000,
  hookTimeout: 60_000,
  setupFiles: [path.join(rootDir, 'scripts/vitest-setup.mjs')],
  pool: 'forks' as const,
  server: { deps: { external: [/vitest-native\.mjs$/, /[/\\]packages[/\\][^/\\]+[/\\](?:src|test|dist)[/\\]/] } },
}

export default defineConfig({
  test: {
    ...sharedProjectTestConfig,
    // Root pool-level isolation governs Tinypool's `isolateWorkers` flag in Vitest 3.x:
    // keeping it `false` by default lets files reuse warm workers (recycling cleanly between
    // project groups), while `--force-process-isolation` flips everything back on.
    isolate: forceIsolate,
    teardownTimeout: 60_000,
    passWithNoTests: false,
    maxWorkers,
    sequence: {
      sequencer: SlowFirstSequencer,
    },
    poolOptions: {
      threads: {
        isolate: false,
        maxThreads: domThreads,
        execArgv: ['--experimental-import-meta-resolve'],
      },
      forks: {
        isolate: forceIsolate,
        execArgv: [
          '--max-old-space-size=1536', '--v8-pool-size=1',
          '--experimental-import-meta-resolve',
        ],
      },
    },
    projects: [
      // Each process-isolated file lives in its own project group so Tinypool recycles workers
      // around it even when root `isolate` is false and `TEST_CONCURRENCY=1`.
      ...ISOLATED_FILES.map((file) => ({
        test: {
          ...sharedProjectTestConfig,
          name: `isolated:${path.basename(file, '.test.ts')}`,
          environment: 'node',
          include: [file],
          isolate: true,
          poolOptions: {
            forks: {
              isolate: true,
            },
          },
        },
      })),
      {
        test: {
          ...sharedProjectTestConfig,
          setupFiles: [
            path.join(rootDir, 'scripts/vitest-setup.mjs'),
            path.join(rootDir, 'scripts/vitest-dom-setup.mjs'),
          ],
          name: 'dom',
          pool: domPool,
          environment: 'node',
          include: DOM_GLOBS,
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_FILES, ...NODE_ONLY_FRONTEND_FILES],
          isolate: forceIsolate,
        },
      },
      {
        test: {
          ...sharedProjectTestConfig,
          name: 'node',
          environment: 'node',
          include: ['packages/*/test/**/*.test.ts', '.helmx/test-scratch/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_FILES, ...NODE_EXCLUDE_DOM_GLOBS],
          isolate: forceIsolate,
        },
      },
    ],
  },
})
