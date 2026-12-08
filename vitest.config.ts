import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'
import { resolveTestConcurrency } from './scripts/lib/test-concurrency.mjs'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const nodeBridgeUrl = pathToFileURL(path.join(rootDir, 'scripts/lib/vitest-node-bridge.mjs')).href
const maxWorkers = resolveTestConcurrency(process.env.TEST_CONCURRENCY, os.availableParallelism())
const forceIsolate = process.env.VITEST_FORCE_ISOLATE === '1'
const usePrebuiltDist = process.env.VITEST_USE_DIST === '1'

const ISOLATED_FILES = [
  'packages/node/test/node-cli-sigint.test.ts',
  'packages/test-kit/test/test-kit.test.ts',
]

// Pure-Node / SSR tests living under packages/{web,ui}/test/ (must run without happy-dom globals).
const NODE_ONLY_FRONTEND_FILES = [
  'packages/web/test/profile-binding.test.ts',
  'packages/web/test/plugin-client-css-ssr.test.ts',
  'packages/ui/test/radix-dialog-ssr.test.ts',
  'packages/ui/test/radix-overlays.test.ts',
]

const DOM_PLUGINS_TS_FILES = [
  'packages/plugins/test/json-render-dsl.test.ts',
  'packages/plugins/test/json-render-schema-form.test.ts',
  'packages/plugins/test/plugin-client-dom.test.ts',
  'packages/plugins/test/swarm-external-driver.test.ts',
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
  'packages/ui/test/!(radix-dialog-ssr|radix-overlays).test.{ts,tsx}',
  'packages/ui/test/*/**/*.test.{ts,tsx}',
  'packages/web/test/!(profile-binding|plugin-client-css-ssr).test.{ts,tsx}',
  'packages/web/test/*/**/*.test.{ts,tsx}',
  'packages/plugin-client/test/**/*.test.{ts,tsx}',
  'packages/plugins/test/**/*.test.tsx',
  ...DOM_PLUGINS_TS_FILES,
]

// Core compiled library packages externalized to prebuilt `dist/*.js` under `VITEST_USE_DIST=1`.
// Entry-point packages (`hub`, `cli`, `node`) and `plugins` stay in Vite so source-mode
// `import.meta.url` install-mode/shim detection and on-demand plugin client tests keep `.ts` paths.
const BACKEND_DIST_PKGS = [
  'protocol',
  'env-io',
  'envfabric',
  'platform',
  'plugin-build',
  'kernel',
  'hub-http',
] as const
const BACKEND_DIST_PKG_SET = new Set<string>(BACKEND_DIST_PKGS)
const BACKEND_DIST_PKG_PATTERN = new RegExp(`^@helmx/(?:${BACKEND_DIST_PKGS.join('|')})(?:/.*)?$`)
const BACKEND_DIST_PATH_PATTERN = new RegExp(`[/\\\\]packages[/\\\\](?:${BACKEND_DIST_PKGS.join('|')})[/\\\\]dist[/\\\\]`)

const COLD_SLOW_TEST_PRIORITY: ReadonlyMap<string, number> = new Map([
  // Top slow `dom` files (start at t=0 of the dom group so they never create a barrier tail)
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
  // Top slow `node` files
  ['packages/plugins/test/terminal-core.test.ts', 100],
  ['packages/hub/test/terminal-e2e.integration.test.ts', 95],
  ['packages/cli/test/scripts/check-changed.test.ts', 94],
  ['packages/plugins/test/swarm-worktree.integration.test.ts', 93],
  ['packages/plugins/test/plugin-client.test.ts', 92],
  ['packages/payload/test/payload.test.ts', 91],
  ['packages/cli/test/scripts/cli-plugin-sdk-types.test.ts', 90],
  ['packages/hub/test/env-app.integration.test.ts', 89],
  ['packages/hub/test/core.integration.test.ts', 88],
  ['packages/cli/test/cli-scaffold-app.test.ts', 87],
  ['packages/cli/test/scripts/build-runner-test-suites.test.ts', 86],
  ['packages/cli/test/cli-plugin-dx.test.ts', 85],
])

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

/**
 * Rewrite `import.meta.resolve` and non-literal dynamic `import(expr)` via TypeScript AST
 * so `vite-node` delegates native Node.js 24 resolution and external/`blob:` imports cleanly
 * (immune to regex literals, template strings, and comments).
 */
function transformNodeCompat(code: string, id: string): string | null {
  if (!code.includes('import.meta.resolve') && !code.includes('import(')) return null
  const sf = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const edits: Array<{ start: number; end: number; text: string }> = []

  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'resolve' &&
      ts.isMetaProperty(node.expression) &&
      node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
      node.expression.name.text === 'meta'
    ) {
      edits.push({
        start: node.getStart(sf),
        end: node.getEnd(),
        text: '((__s) => globalThis.__helmxMetaResolve(__s, import.meta.url))',
      })
      return
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      const arg = node.arguments[0]!
      if (!ts.isStringLiteral(arg) && !ts.isNoSubstitutionTemplateLiteral(arg)) {
        const argText = arg.getText(sf)
        const transformedArg = transformNodeCompat(argText, id) ?? argText
        edits.push({
          start: node.getStart(sf),
          end: node.getEnd(),
          text: `globalThis.__helmxDynamicImport((${transformedArg}), (__u) => import(__u))`,
        })
        return
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  if (edits.length === 0) return null
  edits.sort((a, b) => b.start - a.start)
  let out = code
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end)
  }
  return out
}

function helmxPrebuiltDistPlugin() {
  const packagesRoot = path.join(rootDir, 'packages')
  const packagesRootPrefix = `${packagesRoot.replace(/\\/g, '/')}/`

  function toPrebuiltDist(absPath: string): string | null {
    const normalized = absPath.replace(/\\/g, '/')
    if (!normalized.startsWith(packagesRootPrefix)) return null
    const rel = normalized.slice(packagesRootPrefix.length)
    const slash1 = rel.indexOf('/')
    if (slash1 <= 0) return null
    const pkg = rel.slice(0, slash1)
    if (!BACKEND_DIST_PKG_SET.has(pkg)) return null
    const rest = rel.slice(slash1 + 1)
    if (!rest.startsWith('src/')) return null
    const inner = rest.slice('src/'.length)
    // Built-in plugin browser clients (packages/plugins/src/<name>/client/**) stay in Vite/TSX.
    if (pkg === 'plugins' && /^[^/]+\/client\//.test(inner)) return null
    if (inner.endsWith('.d.ts') || inner.endsWith('.tsx') || inner.endsWith('.css') || inner.endsWith('.json')) {
      return null
    }
    const jsInner = /\.(?:[cm]?ts|[cm]?js)$/.test(inner)
      ? inner.replace(/\.(?:[cm]?ts|[cm]?js)$/, '.js')
      : `${inner}.js`
    const distAbs = path.join(packagesRoot, pkg, 'dist', jsInner)
    if (existsSync(distAbs)) return distAbs
    if (!/\.(?:[cm]?ts|[cm]?js)$/.test(inner)) {
      const indexAbs = path.join(packagesRoot, pkg, 'dist', inner, 'index.js')
      if (existsSync(indexAbs)) return indexAbs
    }
    return null
  }

  return {
    name: 'helmx-vitest-prebuilt-dist',
    enforce: 'pre' as const,
    resolveId(source: string, importer?: string) {
      if (!importer || source.includes('?') || (!source.startsWith('.') && !path.isAbsolute(source))) return null
      const cleanImporter = importer.split(/[?#]/, 1)[0] ?? importer
      const candidate = path.isAbsolute(source)
        ? source
        : path.resolve(path.dirname(cleanImporter), source)
      const distAbs = toPrebuiltDist(candidate)
      return distAbs === null ? null : { id: distAbs, external: true }
    },
  }
}

function helmxNodeCompatPlugin() {
  return {
    name: 'helmx-vitest-node-compat',
    enforce: 'post' as const,
    transform(code: string, id: string) {
      const normalized = id.replace(/\\/g, '/')
      if (normalized.includes('/node_modules/')) return null
      if (
        normalized.endsWith('/scripts/vitest-setup.mjs') ||
        normalized.endsWith('/scripts/vitest-dom-setup.mjs') ||
        normalized.endsWith('/scripts/lib/vitest-node-bridge.mjs')
      ) {
        return null
      }
      const next = transformNodeCompat(code, normalized)
      return next === null ? null : { code: next, map: null }
    },
  }
}

const sharedResolve = usePrebuiltDist
  ? {
      alias: [
        { find: /^@helmx\/plugins$/, replacement: path.join(rootDir, 'packages/plugins/src/index.ts') },
        { find: /^@helmx\/plugins\/(.*)$/, replacement: path.join(rootDir, 'packages/plugins/src/$1') },
      ],
    }
  : {
      alias: [
        { find: /^@helmx\/kernel$/, replacement: path.join(rootDir, 'packages/kernel/src/index.ts') },
        { find: /^@helmx\/kernel\/testing$/, replacement: path.join(rootDir, 'packages/kernel/src/testing.ts') },
        { find: /^@helmx\/platform$/, replacement: path.join(rootDir, 'packages/platform/src/index.ts') },
        { find: /^@helmx\/platform\/testing$/, replacement: path.join(rootDir, 'packages/platform/src/testing.ts') },
        { find: /^@helmx\/plugins$/, replacement: path.join(rootDir, 'packages/plugins/src/index.ts') },
        { find: /^@helmx\/plugins\/(.*)$/, replacement: path.join(rootDir, 'packages/plugins/src/$1') },
      ],
    }

const sharedEsbuild = {
  jsx: 'automatic' as const,
}

const sharedProjectTestConfig = {
  testTimeout: 60_000,
  hookTimeout: 60_000,
  setupFiles: [path.join(rootDir, 'scripts/vitest-setup.mjs')],
  pool: 'forks' as const,
  // Externalize prebuilt @helmx/protocol (and all compiled backend dist/ under VITEST_USE_DIST=1)
  // so vite-node and native Node external plugins share singletons and reuse V8 compile cache.
  server: {
    deps: {
      external: usePrebuiltDist
        ? [BACKEND_DIST_PKG_PATTERN, BACKEND_DIST_PATH_PATTERN]
        : [/^@helmx\/protocol(\/.*)?$/, /[/\\]packages[/\\]protocol[/\\]dist[/\\]/],
    },
  },
}

const sharedPlugins = usePrebuiltDist
  ? [helmxPrebuiltDistPlugin(), helmxNodeCompatPlugin()]
  : [helmxNodeCompatPlugin()]

export default defineConfig({
  plugins: sharedPlugins,
  esbuild: sharedEsbuild,
  resolve: sharedResolve,
  test: {
    ...sharedProjectTestConfig,
    // Root pool-level isolation governs Tinypool's `isolateWorkers` flag in Vitest 3.x:
    // keeping it `false` by default lets `dom` and `node` reuse 8 warm fork processes (recycling
    // cleanly between project groups), while `--force-process-isolation` flips everything back on.
    isolate: forceIsolate,
    teardownTimeout: 60_000,
    passWithNoTests: false,
    maxWorkers,
    sequence: {
      sequencer: SlowFirstSequencer,
    },
    poolOptions: {
      forks: {
        isolate: forceIsolate,
        execArgv: [
          '--max-old-space-size=1536',
          '--experimental-import-meta-resolve',
          `--import=${nodeBridgeUrl}`,
        ],
      },
    },
    projects: [
      // Each process-isolated file lives in its own project group so Tinypool recycles workers
      // around it even when root `isolate` is false and `TEST_CONCURRENCY=1`.
      ...ISOLATED_FILES.map((file) => ({
        plugins: sharedPlugins,
        esbuild: sharedEsbuild,
        resolve: sharedResolve,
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
        plugins: sharedPlugins,
        esbuild: sharedEsbuild,
        resolve: sharedResolve,
        test: {
          ...sharedProjectTestConfig,
          setupFiles: [
            path.join(rootDir, 'scripts/vitest-setup.mjs'),
            path.join(rootDir, 'scripts/vitest-dom-setup.mjs'),
          ],
          name: 'dom',
          environment: 'node',
          include: DOM_GLOBS,
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_FILES, ...NODE_ONLY_FRONTEND_FILES],
          isolate: forceIsolate,
        },
      },
      {
        plugins: sharedPlugins,
        esbuild: sharedEsbuild,
        resolve: sharedResolve,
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
