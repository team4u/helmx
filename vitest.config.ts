import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'
import { defineConfig } from 'vitest/config'
import { resolveTestConcurrency } from './scripts/lib/test-concurrency.mjs'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const nodeBridgeUrl = pathToFileURL(path.join(rootDir, 'scripts/lib/vitest-node-bridge.mjs')).href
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

function helmxNodeCompatPlugin() {
  return {
    name: 'helmx-vitest-node-compat',
    enforce: 'post' as const,
    transform(code: string, id: string) {
      const normalized = id.replace(/\\/g, '/')
      if (normalized.includes('/node_modules/')) return null
      if (normalized.endsWith('/scripts/vitest-setup.mjs') || normalized.endsWith('/scripts/lib/vitest-node-bridge.mjs')) {
        return null
      }
      const next = transformNodeCompat(code, normalized)
      return next === null ? null : { code: next, map: null }
    },
  }
}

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

const sharedEsbuild = {
  jsx: 'automatic' as const,
}

const sharedProjectTestConfig = {
  testTimeout: 60_000,
  hookTimeout: 60_000,
  setupFiles: [path.join(rootDir, 'scripts/vitest-setup.mjs')],
  pool: 'forks' as const,
  // Externalize prebuilt @helmx/protocol so vite-node and native Node external plugins share one HelmxError singleton.
  server: {
    deps: {
      external: [/^@helmx\/protocol(\/.*)?$/, /[/\\]packages[/\\]protocol[/\\]dist[/\\]/],
    },
  },
}

const sharedPlugins = [helmxNodeCompatPlugin()]

export default defineConfig({
  plugins: sharedPlugins,
  esbuild: sharedEsbuild,
  resolve: sharedResolve,
  test: {
    ...sharedProjectTestConfig,
    teardownTimeout: 60_000,
    passWithNoTests: false,
    maxWorkers,
    poolOptions: {
      forks: {
        execArgv: [
          '--max-old-space-size=1536',
          '--experimental-import-meta-resolve',
          `--import=${nodeBridgeUrl}`,
        ],
      },
    },
    projects: [
      {
        plugins: sharedPlugins,
        esbuild: sharedEsbuild,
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
        plugins: sharedPlugins,
        esbuild: sharedEsbuild,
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
        plugins: sharedPlugins,
        esbuild: sharedEsbuild,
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
