/**
 * External plugin DX loop CLI tests: doctor, reload, rescan, install/update/remove,
 * init, build (--bundle), types, client --output, SDK types rollback & snapshot fingerprint.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'
import { PLUGIN_CLIENT_SHARED_EXPORTS, UI_SHARED_EXPORTS } from '@helmx/protocol'
import { createPluginDoctorHost } from '@helmx/kernel'
import { createPluginBuildProvider, doctorPluginDir } from '@helmx/plugin-build'
import { SCAFFOLD_CLIENT_APP_TSX, SCAFFOLD_CLIENT_INDEX_TSX } from '../src/commands/scaffold-templates.js'
import {
  assertMatches,
  assertNotMatches,
  makePluginSummary,
  openMockHubCli,
  openOfflineCli,
  useTempDir,
} from './helpers/cli-harness.js'
import { CliError } from '../src/errors.js'
import { writeSdkTypesToDir } from '../src/commands/plugins-types.js'
import { computeInputsFingerprint, verifyBuiltSdkTypesSnapshot } from '../scripts/generate-sdk-types.mjs'

const DOCTOR_REPORT = { dir: '/abs/plugin', pluginId: 'p1', ok: true, checks: [{ id: 'manifest', label: 'x' }] }

async function writeFakeDep(pluginDir: string, name: string, code: string, extraPkg: Record<string, unknown> = {}) {
  const dir = path.join(pluginDir, 'node_modules', name)
  await fsp.mkdir(dir, { recursive: true })
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js', ...extraPkg }))
  await fsp.writeFile(path.join(dir, 'index.js'), code)
}

test('plugins doctor / reload / rescan HTTP endpoints and human failure output', async (t) => {
  let failing = false
  const { hub, json, run, lastHit } = await openMockHubCli(t, {
    'POST /api/plugins/doctor': (body) => {
      if (failing) {
        return {
          body: {
            dir: '/abs/bad', pluginId: 'bad', ok: false,
            checks: [
              { id: 'manifest', label: 'Manifest and entrypoint resolution' },
              { id: 'backend', label: 'Backend module generation import', error: { code: 'plugin_load_failed', message: 'syntax error' } },
            ],
          },
        }
      }
      if ((body as { id?: string }).id !== undefined) {
        assert.deepEqual(body, { id: 'my-pl' })
        return { body: { ...DOCTOR_REPORT, requestedId: 'my-pl' } }
      }
      assert.deepEqual(body, { path: '/abs/plugin' })
      return { body: DOCTOR_REPORT }
    },
    'POST /api/plugins/my%3Apl/reload': () => ({
      body: { pluginId: 'my:pl', wasEnabled: true, generation: 2, summary: makePluginSummary({ id: 'my:pl', actions: ['a'] }) },
    }),
    'POST /api/plugins/rescan': () => ({
      body: { registered: ['new-one'], skipped: 1, plugins: [makePluginSummary({ id: 'new-one', name: 'x', enabled: false })] },
    }),
  })

  for (const [argv, expected] of [
    [['plugins', 'doctor', '--path', '/abs/plugin'], DOCTOR_REPORT],
    [['plugins', 'doctor', '/abs/plugin'], DOCTOR_REPORT],
    [['plugins', 'doctor', 'my-pl'], { ...DOCTOR_REPORT, requestedId: 'my-pl' }],
    [['plugins', 'doctor', '--id', 'my-pl'], { ...DOCTOR_REPORT, requestedId: 'my-pl' }],
  ] as const) {
    assert.deepEqual(await json(argv), expected)
  }
  assert.equal(hub.hits.length, 4)
  assert.deepEqual(hub.hits[0]!.body, { path: '/abs/plugin' })
  assert.deepEqual(hub.hits[3]!.body, { id: 'my-pl' })

  assert.notEqual((await run(['plugins', 'doctor', '--json'])).code, 0)
  assert.notEqual((await run(['plugins', 'doctor', 'my-pl', '--path', '/abs/plugin'])).code, 0)
  assert.equal(hub.hits.length, 4)

  failing = true
  const bad = await run(['plugins', 'doctor', '--path', '/abs/bad'])
  assert.notEqual(bad.code, 0)
  assertMatches(bad.out, ['[ok] manifest', '[!!] backend', 'plugin_load_failed', 'Result: failed checks found'])

  const reloaded = await json<{ pluginId: string; generation: number }>(['plugins', 'reload', 'my:pl'])
  assert.equal(reloaded.pluginId, 'my:pl')
  assert.equal(reloaded.generation, 2)
  assert.equal(lastHit()?.path, '/api/plugins/my%3Apl/reload')

  const rescanned = await json<{ registered: string[] }>(['plugins', 'rescan'])
  assert.deepEqual(rescanned.registered, ['new-one'])
  assert.equal(lastHit()?.path, '/api/plugins/rescan')
})

test('plugins install / update / update --all / remove: sources, confirmation, enableError, client --output', async (t) => {
  const npmSource = 'npm:helmx-plugin-foo@^1.2.0'
  const managedMeta = (id: string, version: string) => ({
    installId: `inst-${id}`, installedVersion: version, installedAt: 1_700_000_000_000,
    source: { kind: 'local' as const, raw: `/src/${id}`, path: `/src/${id}` },
  })
  const seenSources: string[] = []
  let installEnableError = false
  let pluginsList = [
    makePluginSummary({ id: 'builtin:mentions' }),
    makePluginSummary({ id: 'manual-pl' }),
    makePluginSummary({ id: 'pl-up', version: '1.0.0', managed: managedMeta('pl-up', '1.0.0') }),
    makePluginSummary({ id: 'pl-same', version: '1.0.0', managed: managedMeta('pl-same', '1.0.0') }),
    makePluginSummary({ id: 'pl-fail', version: '1.0.0', managed: managedMeta('pl-fail', '1.0.0') }),
  ]

  const { hub, ok, json, fail, run, lastHit } = await openMockHubCli(t, {
    'POST /api/plugins/install': (body) => {
      const { source, enable } = body as { source: string; enable?: boolean }
      seenSources.push(source)
      if (installEnableError) {
        return {
          status: 201,
          body: {
            record: { id: 'inst-1', pluginId: 'my:pl', source: { kind: 'local', raw: source, path: source }, installPath: '/data/plugins/my:pl', version: '1.0.0', installedAt: 1, updatedAt: 1 },
            summary: makePluginSummary({ id: 'my:pl', enabled: false, status: 'disabled' }),
            enableError: { code: 'plugin_enable_failed', message: 'missing config key API_KEY' },
          },
        }
      }
      return {
        status: 201,
        body: {
          record: { id: 'inst-1', pluginId: 'helmx-plugin-foo', source: { kind: 'npm', raw: source, spec: source }, installPath: '/data/plugins/helmx-plugin-foo', version: '1.2.0', installedAt: 1, updatedAt: 1 },
          summary: makePluginSummary({
            id: 'helmx-plugin-foo', enabled: enable === true,
            managed: { installId: 'inst-1', installedVersion: '1.2.0', installedAt: 1, source: { kind: 'npm', raw: source, spec: source } },
          }),
        },
      }
    },
    'POST /api/plugins/my%3Apl/update': (body) => {
      const src = (body as { source?: string }).source
      return {
        body: {
          record: { id: 'inst-1', pluginId: 'my:pl', source: { kind: 'npm', raw: src ?? 'npm:my-pl@^1.2.0', spec: 'my-pl' }, installPath: '/data/plugins/my:pl', version: src ? '2.0.0' : '1.3.0', installedAt: 1, updatedAt: 2 },
          summary: makePluginSummary({ id: 'my:pl' }), changed: true, previousVersion: '1.2.0',
        },
      }
    },
    'GET /api/plugins': () => ({ body: pluginsList }),
    'POST /api/plugins/pl-up/update': () => ({
      body: { record: { id: 'inst-pl-up', pluginId: 'pl-up', source: managedMeta('pl-up', '1.0.0').source, installPath: '/d/pl-up', version: '2.0.0', installedAt: 1, updatedAt: 2 }, summary: makePluginSummary({ id: 'pl-up', version: '2.0.0', managed: managedMeta('pl-up', '2.0.0') }), changed: true, previousVersion: '1.0.0' },
    }),
    'POST /api/plugins/pl-same/update': () => ({
      body: { record: { id: 'inst-pl-same', pluginId: 'pl-same', source: managedMeta('pl-same', '1.0.0').source, installPath: '/d/pl-same', version: '1.0.0', installedAt: 1, updatedAt: 1 }, summary: makePluginSummary({ id: 'pl-same', version: '1.0.0', managed: managedMeta('pl-same', '1.0.0') }), changed: false, previousVersion: '1.0.0' },
    }),
    'POST /api/plugins/pl-fail/update': () => ({ status: 409, body: { error: { code: 'plugin_has_live_tasks', message: 'plugin pl-fail has active tasks' } } }),
    'POST /api/plugins/my%3Apl/remove': () => ({ body: { pluginId: 'my:pl', installPath: '/data/plugins/my:pl', wasEnabled: true, installId: 'inst-2' } }),
    'POST /api/plugins/bad%3Apl/remove': () => ({ status: 404, body: { error: { code: 'plugin_not_managed', message: 'plugin is not a managed installation' } } }),
  })

  // install
  assertMatches((await ok(['plugins', 'install', npmSource, '--enable'])).out, ['helmx-plugin-foo 1.2.0', 'enabled'])
  assert.deepEqual(lastHit()?.body, { source: npmSource, enable: true })
  const instJson = await json<{ record: { id: string }; summary: { managed?: { installId: string } } }>(['plugins', 'install', npmSource])
  assert.deepEqual(lastHit()?.body, { source: npmSource })
  assert.equal(instJson.record.id, 'inst-1')
  assert.equal(instJson.summary.managed?.installId, 'inst-1')

  const hitsBeforeEmpty = hub.hits.length
  const emptySrc = await run(['plugins', 'install', '   '])
  assert.notEqual(emptySrc.code, 0)
  assert.ok(emptySrc.err.includes('source'))
  assert.equal(hub.hits.length, hitsBeforeEmpty)

  // all 4 source kinds
  const allSources = [
    'npm:helmx-plugin-foo@^1.2.0',
    'git:https://github.com/user/helmx-plugin-foo.git@v1.2.0',
    'https://github.com/user/helmx-plugin-foo.git#v1.2.0',
    '/srv/helmx-plugins/foo',
    './relative-plugin',
  ]
  seenSources.length = 0
  for (const src of allSources) await json(['plugins', 'install', src])
  assert.deepEqual(seenSources, allSources)

  // enableError
  installEnableError = true
  const enableFailHuman = await run(['plugins', 'install', '/srv/my-pl', '--enable'])
  assert.equal(enableFailHuman.code, 1)
  assert.ok(enableFailHuman.out.includes('Installed my:pl'))
  assertMatches(enableFailHuman.err, ['plugin_enable_failed', 'missing config key API_KEY'])
  const enableFailJson = await run(['plugins', 'install', '/srv/my-pl', '--enable', '--json'])
  assert.equal(enableFailJson.code, 1)
  assert.equal((JSON.parse(enableFailJson.out) as { enableError?: { code: string } }).enableError?.code, 'plugin_enable_failed')

  // update single + validation guards
  assertMatches((await ok(['plugins', 'update', 'my:pl'])).out, ['my:pl', '1.2.0 -> 1.3.0'])
  assert.equal(lastHit()?.path, '/api/plugins/my%3Apl/update')
  assert.deepEqual(lastHit()?.body, {})
  assert.equal((await json<{ record: { version: string } }>(['plugins', 'update', 'my:pl', '--source', 'npm:my-pl@2.0.0'])).record.version, '2.0.0')
  assert.deepEqual(lastHit()?.body, { source: 'npm:my-pl@2.0.0' })

  const hitsBeforeUpdateGuards = hub.hits.length
  for (const [argv, code] of [
    [['plugins', 'update'], 'missing_id'],
    [['plugins', 'update', 'my:pl', '--all'], 'conflicting_flags'],
    [['plugins', 'update', '--all', '--source', 'npm:x'], 'conflicting_flags'],
    [['plugins', 'update', 'my:pl', '--source', '   '], 'invalid_flag_value'],
  ] as const) {
    await fail(argv, code)
  }
  assert.equal(hub.hits.length, hitsBeforeUpdateGuards)

  // update --all (mixed, all-ok, empty)
  const mixedHuman = await run(['plugins', 'update', '--all'])
  assert.notEqual(mixedHuman.code, 0)
  assertMatches(mixedHuman.out, [
    /\[1\/3\] Updated pl-up: 1\.0\.0 -> 2\.0\.0/,
    /\[2\/3\] Unchanged pl-same \(1\.0\.0\)/,
    /\[3\/3\] Failed pl-fail \(plugin_has_live_tasks\)/,
    /Summary: 1 updated, 1 unchanged, 1 failed \(3 total\)/,
  ])
  const mixedJson = await run(['plugins', 'update', '--all', '--json'])
  assert.notEqual(mixedJson.code, 0)
  const parsedMix = JSON.parse(mixedJson.out) as { total: number; updated: number; unchanged: number; failed: number; results: Array<{ pluginId: string; status: string }> }
  assert.deepEqual([parsedMix.total, parsedMix.updated, parsedMix.unchanged, parsedMix.failed], [3, 1, 1, 1])
  assert.deepEqual(parsedMix.results.map((x) => [x.pluginId, x.status]), [['pl-up', 'updated'], ['pl-same', 'unchanged'], ['pl-fail', 'failed']])

  pluginsList = pluginsList.slice(2, 4)
  assert.equal((await json<{ failed: number }>(['plugins', 'update', '--all'])).failed, 0)

  pluginsList = [makePluginSummary({ id: 'builtin:mentions' })]
  assert.match((await ok(['plugins', 'update', '--all'])).out, /No managed external plugins installed/)
  assert.deepEqual(await json(['plugins', 'update', '--all']), { total: 0, updated: 0, unchanged: 0, failed: 0, results: [] })

  // remove (--json, --yes, non-TTY, TTY deny/confirm, guards, Hub error)
  const remJson = await json<{ pluginId: string; wasEnabled: boolean }>(['plugins', 'remove', 'my:pl'])
  assert.equal(lastHit()?.path, '/api/plugins/my%3Apl/remove')
  assert.deepEqual(remJson, { pluginId: 'my:pl', installPath: '/data/plugins/my:pl', wasEnabled: true, installId: 'inst-2' })
  assertMatches((await ok(['plugins', 'remove', 'my:pl', '--yes'])).out, ['Removed my:pl', '/data/plugins/my:pl'])

  const hitsBeforeGuard = hub.hits.length
  const nonTty = await run(['plugins', 'remove', 'my:pl'], { stdin: { isTTY: false, readAll: async () => '', readLine: async () => '' } })
  assert.notEqual(nonTty.code, 0)
  assert.ok(nonTty.err.includes('--yes') && (nonTty.err.includes('confirmation_required') || nonTty.err.includes('removing')))
  assert.notEqual((await run(['plugins', 'remove'])).code, 0)
  assert.notEqual((await run(['plugins', 'update', 'a', 'b'])).code, 0)
  assert.equal(hub.hits.length, hitsBeforeGuard)

  let sawPrompt = false
  const denied = await run(['plugins', 'remove', 'my:pl'], {
    stdin: { isTTY: true, readAll: async () => 'no', readLine: async (p) => { sawPrompt = p.includes('my:pl'); return 'no' } },
  })
  assert.equal(sawPrompt, true)
  assert.equal(denied.code, 1)
  assert.ok(denied.err.includes('not_confirmed'))

  assert.ok((await ok(['plugins', 'remove', 'my:pl'], { stdin: { isTTY: true, readAll: async () => '', readLine: async () => 'yes' } })).out.includes('Removed my:pl'))
  await fail(['plugins', 'remove', 'bad:pl', '--yes'], 'plugin_not_managed')

  // plugins client --output resolves against ctx.cwd and reports UTF-8 byte count
  const workDir = useTempDir(t, 'helmx-cli-client-cwd-')
  const utf8Code = 'export const msg = "你好，世界";\n'
  const expectedUtf8Bytes = Buffer.byteLength(utf8Code, 'utf8')
  assert.notEqual(expectedUtf8Bytes, utf8Code.length)
  const mockFetch = (async () => new Response(utf8Code, { status: 200, headers: { 'content-type': 'application/javascript', 'x-helmx-client-hash': 'hash-utf8' } })) as unknown as typeof fetch

  assert.equal((await run(['plugins', 'client', 'my:pl', '--output', 'out/bundle.mjs', '--json'], { cwd: workDir, fetch: mockFetch })).code, 1)
  await fsp.mkdir(path.join(workDir, 'out'), { recursive: true })
  const expectedOut = path.join(workDir, 'out', 'bundle.mjs')
  assert.deepEqual(
    await json(['plugins', 'client', 'my:pl', '--output', 'out/bundle.mjs'], { cwd: workDir, fetch: mockFetch }),
    { pluginId: 'my:pl', module: 'client.tsx', contentHash: 'hash-utf8', bytes: expectedUtf8Bytes, outputPath: expectedOut },
  )
  assert.equal(await fsp.readFile(expectedOut, 'utf8'), utf8Code)
})

// Keep scaffold checks together so a fresh source CLI emits the SDK declarations only once.
function runDoctor(dir: string) {
  const buildProvider = createPluginBuildProvider()
  return doctorPluginDir(dir, { buildProvider, createDoctorHost: d => createPluginDoctorHost(d, buildProvider) })
}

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

test('plugins init --template app: files, shared exports, zero Emoji, invalid template rejection and four-stage doctor', async (t) => {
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
    'Screen', 'ScreenToolbar', 'SearchBox', 'Tabs', 'TabCount', 'List', 'ListRow', 'ModalDialog', 'EditorActions',
    'LoadingState', 'EmptyState', 'KvGrid', 'Checkbox', 'Button', 'Field', 'Input', 'StatusLight',
    'usePluginDoc', 'usePluginAction', 'usePluginContext', 'useScreenDialog', 'export function MainScreen', "'items'",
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

  const appReport = await runDoctor(dir)
  assert.ok(appReport.ok, JSON.stringify(appReport.checks))
  assert.deepEqual(appReport.checks.map((c) => c.id), ['manifest', 'backend', 'register', 'client'])
  assert.deepEqual(appReport.screens, ['main'])
})

test('plugins init: full & minimal templates, doctor, HIG primitives, invalid names, non-empty guard, --force, --dir', async (t) => {
  const { dir: dataDir, ok, json, run } = openOfflineCli(t, { prefix: 'helmx-cli-dx-' })

  const body = await json<{ pluginId: string; dir: string; files: string[]; template: string }>(['plugins', 'init', 'my-plugin'])
  assert.equal(body.pluginId, 'my-plugin')
  assert.equal(body.template, 'full')
  assert.equal(body.dir, path.join(dataDir, 'installed-plugins', 'my-plugin'))
  for (const f of ['plugin.json', 'index.ts', 'tsconfig.json', 'client/index.tsx', 'README.md']) assert.ok(body.files.includes(f))

  const manifest = JSON.parse(await fsp.readFile(path.join(body.dir, 'plugin.json'), 'utf8')) as { id: string; main: string; clientRoot: string }
  assert.deepEqual([manifest.id, manifest.main, manifest.clientRoot], ['my-plugin', 'index.ts', './client'])
  assertMatches(await fsp.readFile(path.join(body.dir, 'index.ts'), 'utf8'), [`id: 'my-plugin'`, 'definePlugin', "module: 'index.tsx'"])
  assert.ok((JSON.parse(await fsp.readFile(path.join(body.dir, 'tsconfig.json'), 'utf8')) as { compilerOptions: unknown }).compilerOptions)
  const client = await fsp.readFile(path.join(body.dir, 'client', 'index.tsx'), 'utf8')
  assertMatches(client, [
    'export function SamplePanel', '@helmx/ui', '@helmx/plugin-client', 'usePluginDoc', 'usePluginAction',
    'LoadingState', 'Card', 'KvGrid', 'List', 'ListRow', 'Button', 'density="compact"',
  ])
  assert.ok(!client.includes('className="loading-state"') && !client.includes('DataTable') && !/\b(font-medium|text-subtle|text-xs)\b/.test(client))
  assert.ok(await fsp.stat(path.join(body.dir, 'README.md')))

  // minimal template
  const parent = path.join(dataDir, 'custom-parent')
  const mini = await json<{ dir: string; files: string[]; template: string }>(['plugins', 'init', 'mini-pl', '--template', 'minimal', '--dir', parent])
  assert.equal(mini.dir, path.join(parent, 'mini-pl'))
  assert.equal(mini.template, 'minimal')
  for (const f of ['plugin.json', 'index.ts', 'tsconfig.json', 'README.md']) assert.ok(mini.files.includes(f))
  assert.ok(!mini.files.some((f) => f.startsWith('client/')))
  await assert.rejects(fsp.stat(path.join(mini.dir, 'client')), { code: 'ENOENT' })
  assert.equal((JSON.parse(await fsp.readFile(path.join(mini.dir, 'plugin.json'), 'utf8')) as { clientRoot?: string }).clientRoot, undefined)
  assert.ok((await fsp.readFile(path.join(mini.dir, 'index.ts'), 'utf8')).includes("id: 'ping'"))

  for (const bad of [['plugins', 'init', 'bad-tpl', '--template', 'huge'], ['plugins', 'init', 'builtin:x'], ['plugins', 'init', 'core:x'], ['plugins', 'init', 'bad name']]) {
    assert.notEqual((await run(bad)).code, 0)
  }

  const dup = await run(['plugins', 'init', 'my-plugin'])
  assert.notEqual(dup.code, 0)
  assert.ok(dup.err.includes('non-empty') || dup.err.includes('conflict'))
  assertMatches((await ok(['plugins', 'init', 'my-plugin', '--force'])).out, ['Next steps', 'helmx plugins enable my-plugin'])

  const fullReport = await runDoctor(body.dir)
  assert.ok(fullReport.ok)
  assert.deepEqual(fullReport.screens, [])
})

test('plugins build: prebuilt dist-client, --out/--module, clientDependencies, containment guards, and --bundle standalone', async (t) => {
  const { dir: dataDir, ok, json, fail } = openOfflineCli(t, { prefix: 'helmx-cli-build-' })

  const { dir: pluginDir } = await json<{ dir: string }>(['plugins', 'init', 'built-pl'])
  const b1 = await json<{ pluginId: string; outDir: string; manifest: { version: number; modules: Record<string, { entryFile: string; exports: string[] }> } }>(['plugins', 'build', pluginDir])
  assert.equal(b1.pluginId, 'built-pl')
  assert.equal(b1.outDir, path.join(pluginDir, 'dist-client'))
  assert.equal(b1.manifest.version, 1)
  const entry = b1.manifest.modules['index.tsx']!
  assert.ok(entry.exports.includes('SamplePanel'))
  assert.ok(existsSync(path.join(b1.outDir, entry.entryFile)) && existsSync(path.join(b1.outDir, `${entry.entryFile}.gz`)))

  const future = JSON.stringify({ sdk: { min: 2, max: 3 }, id: 'built-pl', main: 'index.ts', clientRoot: './client' })
  await fsp.writeFile(path.join(pluginDir, 'plugin.json'), future)
  await fail(['plugins', 'build', pluginDir], 'plugin_sdk_incompatible')
  await fail(['plugins', 'build', pluginDir, '--bundle', path.join(dataDir, 'future')], 'plugin_sdk_incompatible')
  await ok(['plugins', 'types', pluginDir])
  assert.equal(await fsp.readFile(path.join(pluginDir, 'plugin.json'), 'utf8'), future)
  assert.ok(existsSync(path.join(b1.outDir, entry.entryFile)))

  // --out + --module + clientDependencies
  await writeFakeDep(pluginDir, 'tiny-cli-dep', 'export const tag = "bundled-dep-tag"\n')
  await fsp.writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'built-pl', main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-cli-dep'] }))
  await fsp.writeFile(path.join(pluginDir, 'client', 'index.tsx'), "import { tag } from 'tiny-cli-dep'\nexport function SamplePanel() { return tag }\n")
  const customOut = path.join(dataDir, 'custom-out')
  assert.ok((await ok(['plugins', 'build', '--dir', pluginDir, '--out', customOut, '--module', 'index.tsx'])).out.includes('Built 1 client module(s) for built-pl'))
  const m2 = JSON.parse(await fsp.readFile(path.join(customOut, 'manifest.json'), 'utf8')) as { modules: Record<string, { entryFile: string }> }
  assert.match(await fsp.readFile(path.join(customOut, m2.modules['index.tsx']!.entryFile), 'utf8'), /bundled-dep-tag/)

  // Lenient manifest policy + blank clientDependencies
  await fsp.writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'built-pl', main: 'index.ts', clientRoot: '', clientDist: 2, clientDependencies: [' tiny-cli-dep ', 'tiny-cli-dep'] }))
  const overrideOut = path.join(dataDir, 'override-out')
  const b2b = await json<{ outDir: string; manifest: { modules: Record<string, { entryFile: string }> } }>(['plugins', 'build', '--dir', pluginDir, '--out', overrideOut])
  assert.equal(b2b.outDir, overrideOut)
  assert.match(await fsp.readFile(path.join(overrideOut, b2b.manifest.modules['index.tsx']!.entryFile), 'utf8'), /bundled-dep-tag/)

  const blankDepsDir = path.join(dataDir, 'blank-deps-pl')
  await fsp.mkdir(blankDepsDir, { recursive: true })
  await fsp.writeFile(path.join(blankDepsDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'blank-deps-pl', clientDependencies: ['   '] }))
  await fail(['plugins', 'build', blankDepsDir, '--out', blankDepsDir], 'invalid_plugin_definition')
  await fail(['plugins', 'build', blankDepsDir], 'invalid_plugin_manifest')

  // Containment & outDir guards
  await fsp.writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'built-pl', main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-cli-dep'] }))
  await fail(['plugins', 'build', path.join(dataDir, 'does-not-exist')], 'client_root_invalid')

  const escDir = path.join(dataDir, 'escape-pl')
  await fsp.mkdir(escDir, { recursive: true })
  await fsp.writeFile(path.join(escDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'escape-pl', clientRoot: '../outside' }))
  await fail(['plugins', 'build', escDir], 'invalid_plugin_definition')

  const linkedPlugin = path.join(dataDir, 'linked-client-pl')
  const outsideClient = path.join(dataDir, 'outside-client')
  await fsp.mkdir(linkedPlugin, { recursive: true })
  await fsp.mkdir(outsideClient, { recursive: true })
  await fsp.writeFile(path.join(linkedPlugin, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'linked-client-pl' }))
  await fsp.writeFile(path.join(outsideClient, 'index.tsx'), 'export const x = 1\n')
  await fsp.symlink(outsideClient, path.join(linkedPlugin, 'client'), 'junction')
  await fail(['plugins', 'build', linkedPlugin], 'invalid_plugin_definition', { match: /clientRoot symlink escapes plugin directory/ })

  const outSym = path.join(dataDir, 'out-symlink')
  await fsp.symlink(customOut, outSym, 'junction')
  for (const badOut of [pluginDir, path.dirname(pluginDir), path.join(pluginDir, 'client'), outSym, path.parse(pluginDir).root]) {
    await fail(['plugins', 'build', pluginDir, '--out', badOut], 'invalid_plugin_definition')
  }

  const fileParent = path.join(dataDir, 'file-parent-pl')
  await fsp.mkdir(fileParent, { recursive: true })
  await fsp.writeFile(path.join(fileParent, 'blocker'), 'not a dir\n')
  await fsp.writeFile(path.join(fileParent, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'file-parent-pl', clientRoot: './blocker/sub' }))
  await fail(['plugins', 'build', fileParent], 'invalid_plugin_definition', { match: /parent is not a directory/ })

  // --bundle standalone build + mutual exclusion + 4-stage doctor failure
  const bundleSrc = path.join(dataDir, 'bundle-demo')
  await fsp.mkdir(path.join(bundleSrc, 'client'), { recursive: true })
  await writeFakeDep(bundleSrc, 'tiny-back-helper', 'export const formatTag = (v) => `standalone:${v}`\n', { type: 'module' })
  await writeFakeDep(bundleSrc, 'tiny-ui-helper', 'export const uiMarker = "standalone-ui-marker"\n', { type: 'module' })
  await fsp.writeFile(path.join(bundleSrc, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'bundle-demo', name: 'Bundle Demo', version: '0.3.0', main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-ui-helper'] }))
  await fsp.writeFile(path.join(bundleSrc, 'package.json'), JSON.stringify({ name: 'bundle-demo', version: '0.3.0', dependencies: { 'tiny-back-helper': '^1.0.0', 'tiny-ui-helper': '^1.0.0' } }))
  await fsp.writeFile(path.join(bundleSrc, 'index.ts'), `import type { PluginDefinition } from '@helmx/protocol'
import { formatTag } from 'tiny-back-helper'
export default {
  id: 'bundle-demo', name: 'Bundle Demo', version: '0.3.0', clientRoot: './client',
  definePlugin(ctx) {
    ctx.action({ id: 'tag', description: 'Format tag', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, outputSchema: { type: 'object', properties: { tagged: { type: 'string' } }, required: ['tagged'], additionalProperties: false }, idempotent: true, handler: (input: { text: string }) => ({ tagged: formatTag(input.text) }) })
    ctx.ui.workbenchPanel({ id: 'demo-panel', label: 'Demo Panel', client: { module: 'index.tsx', export: 'DemoPanel' } })
  },
} satisfies PluginDefinition\n`)
  await fsp.writeFile(path.join(bundleSrc, 'client', 'index.tsx'), "import { uiMarker } from 'tiny-ui-helper'\nexport function DemoPanel() { return uiMarker }\n")

  const bundleOut = path.join(dataDir, 'bundle-out')
  await fail(['plugins', 'build', bundleSrc, '--bundle', bundleOut, '--out', path.join(dataDir, 'x')], 'conflicting_flags')
  await fail(['plugins', 'build', bundleSrc, '--bundle', bundleOut, '--module', 'index.tsx'], 'conflicting_flags')

  const bRes = await json<{ pluginId: string; outDir: string; files: string[]; hasClient: boolean; sizeWarning?: string }>(['plugins', 'build', bundleSrc, '--bundle', bundleOut])
  assert.deepEqual([bRes.pluginId, bRes.outDir, bRes.hasClient, bRes.sizeWarning], ['bundle-demo', bundleOut, true, undefined])
  assert.equal(bRes.files.some((f) => f.endsWith('.gz')), false)
  assert.equal(existsSync(path.join(bundleOut, 'package.json')), false)
  for (const p of ['index.mjs', 'plugin.json', 'dist-client/manifest.json']) assert.equal(existsSync(path.join(bundleOut, p)), true)

  const defBuild = await json<{ outDir: string; manifest: { modules: Record<string, { entryFile: string }> } }>(['plugins', 'build', bundleSrc])
  assert.equal(existsSync(path.join(defBuild.outDir, `${defBuild.manifest.modules['index.tsx']!.entryFile}.gz`)), true)

  const brokenDir = path.join(dataDir, 'broken-export-pl')
  await fsp.mkdir(path.join(brokenDir, 'client'), { recursive: true })
  await fsp.writeFile(path.join(brokenDir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'broken-export-pl', main: 'index.ts', clientRoot: './client' }))
  await fsp.writeFile(path.join(brokenDir, 'index.ts'), "export default { id: 'broken-export-pl', definePlugin(ctx: any) { ctx.ui.workbenchPanel({ id: 'p', label: 'P', client: { module: 'index.tsx', export: 'MissingExport' } }) } }\n")
  await fsp.writeFile(path.join(brokenDir, 'client', 'index.tsx'), 'export function WrongName() { return null }\n')
  const brokenOut = path.join(dataDir, 'broken-out')
  await fail(['plugins', 'build', brokenDir, '--bundle', brokenOut], 'plugin_bundle_doctor_failed')
  assert.equal(existsSync(brokenOut), false)
})

test('plugins types: sync, JSONC tsconfig detection, symlink guards, atomic rollback, and snapshot fingerprint', async (t) => {
  const { dir: dataDir, ok, json, fail } = openOfflineCli(t, { prefix: 'helmx-cli-types-' })
  const pluginDir = path.join(dataDir, 'manual-plugin')
  await fsp.mkdir(path.join(pluginDir, '.helmx', 'types', 'stale-dir'), { recursive: true })
  await fsp.writeFile(path.join(pluginDir, '.helmx', 'types', 'stale-dir', 'old.d.ts'), 'export {}\n')

  const b1 = await json<{ dir: string; typesDir: string; sdkVersion: string; filesWritten: number; tsconfigStatus: string; recommendedCompilerOptions: { paths: Record<string, string[]> } }>(['plugins', 'types', pluginDir])
  assert.equal(b1.sdkVersion, '1')
  assert.equal(b1.dir, pluginDir)
  assert.equal(b1.typesDir, path.join(pluginDir, '.helmx', 'types'))
  assert.ok(b1.filesWritten >= 10)
  assert.equal(b1.tsconfigStatus, 'missing')
  for (const [pkg, target] of [
    ['@helmx/protocol', './.helmx/types/protocol/index.d.ts'],
    ['@helmx/protocol/browser', './.helmx/types/protocol/browser.d.ts'],
    ['@helmx/ui', './.helmx/types/ui/index.d.ts'],
    ['@helmx/plugin-client', './.helmx/types/plugin-client/index.d.ts'],
  ] as const) assert.ok(b1.recommendedCompilerOptions.paths[pkg]?.includes(target))
  for (const rel of ['protocol/index.d.ts', 'protocol/browser.d.ts', 'ui/index.d.ts', 'ui/primitives/EditorActions.d.ts', 'plugin-client/index.d.ts', 'shims/peers.d.ts', 'shims/react.d.ts', 'shims/react-jsx-runtime.d.ts']) {
    assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', rel)))
  }
  assert.equal(existsSync(path.join(pluginDir, '.helmx', 'types', 'stale-dir', 'old.d.ts')), false)
  assert.equal(existsSync(path.join(pluginDir, 'tsconfig.json')), false)

  // tsconfig states: bare, JSONC needs_paths, JSONC configured, invalid unreadable, plain configured
  const bare = '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n'
  await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), bare)
  assertMatches((await ok(['plugins', 'types', '--dir', pluginDir])).out, ['Synced Helmx SDK types', 'tsconfig.json was not modified (status: needs_paths)', '@helmx/protocol'])
  assert.equal(await fsp.readFile(path.join(pluginDir, 'tsconfig.json'), 'utf8'), bare)

  for (const [content, expectedStatus] of [
    ['// user comment\n{\n  /* block comment */ "compilerOptions": { "strict": true, }\n}\n', 'needs_paths'],
    [`// header // path\n{\n  "compilerOptions": {\n    "paths": ${JSON.stringify(b1.recommendedCompilerOptions.paths)},\n  },\n}\n`, 'configured'],
    ['{ not valid jsonc', 'unreadable'],
  ] as const) {
    await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), content)
    assert.equal((await json<{ tsconfigStatus: string }>(['plugins', 'types'], { cwd: pluginDir })).tsconfigStatus, expectedStatus)
    assert.equal(await fsp.readFile(path.join(pluginDir, 'tsconfig.json'), 'utf8'), content)
  }

  const configured = JSON.stringify({ compilerOptions: b1.recommendedCompilerOptions }, null, 2)
  await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), configured)
  assert.ok((await ok(['plugins', 'types', pluginDir])).out.includes('tsconfig.json already configures Helmx SDK paths.'))
  assert.equal(await fsp.readFile(path.join(pluginDir, 'tsconfig.json'), 'utf8'), configured)

  await fail(['plugins', 'types', path.join(dataDir, 'does-not-exist')], 'invalid_target_dir')
  await fail(['plugins', 'types', pluginDir, '--dir', pluginDir], 'conflicting_flags')

  const symPlugin = path.join(dataDir, 'symlink-plugin')
  const outsideTypes = path.join(dataDir, 'outside-types')
  await fsp.mkdir(path.join(symPlugin, '.helmx'), { recursive: true })
  await fsp.mkdir(outsideTypes, { recursive: true })
  await fsp.symlink(outsideTypes, path.join(symPlugin, '.helmx', 'types'), 'junction')
  await fail(['plugins', 'types', symPlugin], 'invalid_target_dir')

  // Atomic swap rollback & double-failure diagnostics
  const rollbackDir = useTempDir(t, 'helmx-sdk-rollback-')
  const typesDir = path.join(rollbackDir, '.helmx', 'types')
  await fsp.mkdir(typesDir, { recursive: true })
  await fsp.writeFile(path.join(typesDir, 'existing.d.ts'), 'export const keep = true\n')

  let n1 = 0
  await assert.rejects(
    () => writeSdkTypesToDir(rollbackDir, { async rename(s, d) { if (++n1 === 2) throw new Error('simulated swap failure'); await fsp.rename(s, d) } }),
    /simulated swap failure/,
  )
  assert.equal(await fsp.readFile(path.join(typesDir, 'existing.d.ts'), 'utf8'), 'export const keep = true\n')
  assert.deepEqual(await fsp.readdir(path.join(rollbackDir, '.helmx')), ['types'])

  let n2 = 0
  await assert.rejects(
    () => writeSdkTypesToDir(rollbackDir, { async rename(s, d) { n2++; if (n2 === 2) throw new Error('swap fail'); if (n2 === 3) throw new Error('restore fail'); await fsp.rename(s, d) } }),
    (err: unknown) => err instanceof CliError && err.code === 'write_failed' && /failed to replace SDK types/.test(err.message) && /swap fail/.test(err.message) && /restore fail/.test(err.message),
  )

  // Snapshot fingerprint content verification
  const repoRoot = useTempDir(t, 'helmx-sdk-fingerprint-')
  const cliPkgRoot = path.join(repoRoot, 'packages', 'cli')
  const scriptPath = path.join(cliPkgRoot, 'scripts', 'generate-sdk-types.mjs')
  const outFile = path.join(cliPkgRoot, 'dist', 'sdk-types-snapshot.js')
  const cacheFile = path.join(repoRoot, 'node_modules', '.cache', 'helmx-build', 'cli-sdk-types-fingerprint.json')
  const genSrc = '// fixture generator\n'
  const payloadMod = 'export const EMBEDDED_SDK_TYPES_PAYLOAD = "abc"\n'
  await fsp.mkdir(path.dirname(outFile), { recursive: true })
  await fsp.mkdir(path.dirname(scriptPath), { recursive: true })
  await fsp.writeFile(path.join(cliPkgRoot, 'package.json'), '{"name":"@helmx/cli","version":"0.0.0"}\n')
  await fsp.writeFile(scriptPath, genSrc)
  const loc = { cliPkgRoot, repoRoot, scriptPath }
  const writeCache = async () => {
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true })
    await fsp.writeFile(cacheFile, `${JSON.stringify({ schemaVersion: 2, fingerprint: computeInputsFingerprint(loc), outputSha256: createHash('sha256').update(payloadMod).digest('hex'), fileCount: 1, payloadBytes: 3 })}\n`)
  }

  await writeCache()
  assert.equal(verifyBuiltSdkTypesSnapshot(loc), null) // missing output
  await fsp.writeFile(outFile, payloadMod)
  await fsp.rm(cacheFile)
  assert.equal(verifyBuiltSdkTypesSnapshot(loc), null) // missing cache

  await writeCache()
  const verified = verifyBuiltSdkTypesSnapshot(loc)
  assert.ok(verified !== null)
  assert.deepEqual(
    { outFile: verified.outFile, fingerprint: verified.fingerprint, fileCount: verified.fileCount, payloadBytes: verified.payloadBytes },
    { outFile, fingerprint: computeInputsFingerprint(loc), fileCount: 1, payloadBytes: 3 },
  )

  await fsp.writeFile(outFile, 'export const EMBEDDED_SDK_TYPES_PAYLOAD = null\n')
  assert.equal(verifyBuiltSdkTypesSnapshot(loc), null) // tampered output

  await fsp.writeFile(outFile, payloadMod)
  await fsp.appendFile(scriptPath, '// edited\n')
  assert.equal(verifyBuiltSdkTypesSnapshot(loc), null) // mutated inputs

  await fsp.writeFile(scriptPath, genSrc)
  await fsp.writeFile(cacheFile, '{ not json')
  assert.equal(verifyBuiltSdkTypesSnapshot(loc), null) // corrupt cache
})
