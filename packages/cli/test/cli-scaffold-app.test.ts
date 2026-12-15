/**
 * Tests for `plugins init --template app` scaffolding (unit tier, real 4-stage `doctorPluginDir`).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import { createPluginDoctorHost } from '@helmx/kernel'
import { createPluginBuildProvider, doctorPluginDir } from '@helmx/plugin-build'
import { SCAFFOLD_CLIENT_APP_TSX, SCAFFOLD_CLIENT_INDEX_TSX } from '../src/commands/scaffold-templates.js'
import { assertMatches, assertNotMatches, openOfflineCli } from './helpers/cli-harness.js'

function collectSharedPackageImports(sourceText: string, pkgName: '@helmx/ui' | '@helmx/plugin-client') {
  const sf = ts.createSourceFile('client.tsx', sourceText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX)
  const rootValues: string[] = []
  const disallowedSubpaths: string[] = []
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    if (spec.startsWith(`${pkgName}/`)) { disallowedSubpaths.push(spec); continue }
    if (spec !== pkgName || stmt.importClause?.isTypeOnly) continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) if (!el.isTypeOnly) rootValues.push((el.propertyName ?? el.name).text)
    }
  }
  return { rootValues, disallowedSubpaths }
}

const EMOJI_PATTERN = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}\u{2B00}-\u{2BFF}]/u

test('plugins init --template app: files, content contracts, shared export parity, zero Emoji, and invalid template rejection', async (t) => {
  const { json, run } = openOfflineCli(t, { prefix: 'helmx-cli-app-' })
  const body = await json<{ pluginId: string; dir: string; template: string; files: string[]; nextSteps: string[] }>(['plugins', 'init', 'desk-app', '--template', 'app'])
  assert.deepEqual([body.pluginId, body.template], ['desk-app', 'app'])
  for (const f of ['plugin.json', 'index.ts', 'tsconfig.json', 'client/index.tsx', 'README.md']) assert.ok(body.files.includes(f))
  assert.ok(!body.files.includes('client/styles.css'))
  assert.ok(body.nextSteps.some((s) => s.startsWith('helmx plugins doctor ')))
  assert.ok(body.nextSteps.some((s) => s.startsWith('helmx plugins install ') && s.includes('--enable')))

  const bad = await run(['plugins', 'init', 'bad-tpl-app', '--template', 'webapp', '--json'])
  assert.notEqual(bad.code, 0)
  assertMatches(bad.err, ['minimal', 'full', 'app'])

  const { dir } = body
  const manifest = JSON.parse(await fsp.readFile(path.join(dir, 'plugin.json'), 'utf8')) as { id: string; name: string; main: string; clientRoot: string }
  assert.deepEqual([manifest.id, manifest.name, manifest.main, manifest.clientRoot], ['desk-app', 'desk-app App', 'index.ts', './client'])

  const index = await fsp.readFile(path.join(dir, 'index.ts'), 'utf8')
  assertMatches(index, [
    'ctx.doc<', '{ public: true }', '.flush()', "id: 'add_item'", "id: 'set_done'",
    'inputSchema', 'outputSchema', 'exposeAsTool: true', 'ctx.ui.screen(',
    "client: { module: 'index.tsx', export: 'MainScreen' }", 'ctx.ui.sidebarItem(', "target: 'screen:desk-app/main'",
  ])

  const client = await fsp.readFile(path.join(dir, 'client', 'index.tsx'), 'utf8')
  assertMatches(client, [
    'Screen', 'ScreenToolbar', 'SearchBox', 'Tabs', 'TabCount', 'List', 'ListRow', 'DetailDrawer',
    'LoadingState', 'EmptyState', 'KvGrid', 'Checkbox', 'Button', 'Field', 'Input', 'StatusLight',
    'usePluginDoc', 'usePluginAction', 'usePluginContext', 'useScreenDrawer', 'export function MainScreen', "'items'",
  ])
  assertNotMatches(client, ['variant="default"', 'DataTable', /\b(font-medium|text-subtle|text-xs)\b/, "import './styles.css'", /\bapp-(form|input|done|col-check)\b/])
  await assert.rejects(fsp.access(path.join(dir, 'client', 'styles.css')))

  assertMatches(SCAFFOLD_CLIENT_INDEX_TSX, ['LoadingState', 'Card', 'KvGrid', 'List', 'ListRow', 'Button', 'usePluginAction', 'usePluginDoc', 'density="compact"'])
  assertNotMatches(SCAFFOLD_CLIENT_INDEX_TSX, ['className="loading-state"', 'DataTable', 'variant="default"'])

  // Shared package exports parity
  const allowedUi = new Set<string>(UI_SHARED_EXPORTS)
  const allowedPc = new Set<string>(PLUGIN_CLIENT_SHARED_EXPORTS)
  for (const src of [SCAFFOLD_CLIENT_INDEX_TSX, SCAFFOLD_CLIENT_APP_TSX]) {
    for (const [pkg, allowed] of [['@helmx/ui', allowedUi], ['@helmx/plugin-client', allowedPc]] as const) {
      const imp = collectSharedPackageImports(src, pkg)
      assert.deepEqual(imp.disallowedSubpaths, [])
      assert.ok(imp.rootValues.length > 0)
      for (const sym of imp.rootValues) assert.ok(allowed.has(sym), `missing ${sym} in ${pkg}`)
    }
  }

  // Zero-Emoji invariant
  const clientEntries = await fsp.readdir(path.join(dir, 'client'))
  for (const rel of ['plugin.json', 'index.ts', 'README.md', ...clientEntries.map((e) => `client/${e}`)]) {
    assert.ok(!EMOJI_PATTERN.test(await fsp.readFile(path.join(dir, rel), 'utf8')), `Emoji in ${rel}`)
  }
})

test('plugins init --template app & full: real 4-stage doctorPluginDir passes with expected screens', async (t) => {
  const { json } = openOfflineCli(t, { prefix: 'helmx-cli-app-' })
  const buildProvider = createPluginBuildProvider()
  const runDoctor = (dir: string) => doctorPluginDir(dir, { buildProvider, createDoctorHost: (d) => createPluginDoctorHost(d, buildProvider) })

  const app = await json<{ dir: string }>(['plugins', 'init', 'eval-app', '--template', 'app'])
  const appReport = await runDoctor(app.dir)
  assert.ok(appReport.ok, JSON.stringify(appReport.checks))
  assert.deepEqual(appReport.checks.map((c) => c.id), ['manifest', 'backend', 'register', 'client'])
  assert.deepEqual(appReport.screens, ['main'])

  const full = await json<{ dir: string }>(['plugins', 'init', 'panel-only', '--template', 'full'])
  const fullReport = await runDoctor(full.dir)
  assert.ok(fullReport.ok)
  assert.deepEqual(fullReport.screens, [])
})
