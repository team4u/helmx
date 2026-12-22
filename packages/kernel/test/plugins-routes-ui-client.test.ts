/**
 * PluginHost routes, UI specs & client bundle cache tests: relative HTTP routes, serializable UI specs,
 * client compile epoch guards, clientHashes precompile/reload lifecycle, and HTTP client.mjs ?hash= caching.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { createHubHandler, type KernelHttpTarget } from '@helmx/hub-http'
import { AccountService } from '@helmx/platform'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { createPluginManagementFor, deferred } from './helpers.js'
import { changedPayloadsOf, makeTestPlugin, openTestPluginHost, rejectsCode } from './helpers/plugin-fixture.js'

function writeFiles(root: string, files: Record<string, string>): string {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return root
}

const screenPlugin = (id: string, clientRoot: string, exp = 'Main'): PluginDefinition =>
  makeTestPlugin(id, (ctx) => { ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: exp } }) }, { clientRoot })

test('routing declaration relative path: host prepends plugin namespace and rejects invalid paths', async (t) => {
  const { host } = await openTestPluginHost(t)
  for (const [id, method, path, pub] of [
    ['triggers', 'POST', '/hook', true],
    ['builtin:webhook', 'GET', '/cb', false],
    ['p:params', 'GET', '/webhook/:id', false],
  ] as const) {
    await host.register(makeTestPlugin(id, (ctx) => { ctx.route({ method, path, ...(pub ? { public: true } : {}), handler: () => new Response('ok') }) }))
  }
  const routes = host.listRoutes()
  assert.equal(routes[0]!.path, '/api/plugins/triggers/routes/hook')
  assert.equal(routes[0]!.public, true)
  assert.ok(routes.some((r) => r.pluginId === 'builtin:webhook' && r.path === '/api/plugins/builtin%3Awebhook/routes/cb'))
  assert.ok(routes.some((r) => r.pluginId === 'p:params' && r.path === '/api/plugins/p%3Aparams/routes/webhook/:id'))

  for (const [i, path] of ['/api/conversations', '/api/plugins/p%3Aevil2/routes/x', '/../x', '/%2E%2E/x', '/a?b=1', '/a#frag', '//x', '/x/', '/'].entries()) {
    await rejectsCode(() => host.register(makeTestPlugin(`p:bad-${i}`, (ctx) => { ctx.route({ method: 'GET', path, handler: () => new Response('x') }) })), 'invalid_route_path')
  }
})

test('UI ten functions collect serializable specs across all surfaces and reject non-serializable specs', async (t) => {
  const { host, dataDir } = await openTestPluginHost(t)
  const uiClientRoot = writeFiles(join(dataDir, 'p-ui-client'), { 'index.tsx': 'export function Graph() { return null; }\n', 'detail.tsx': 'export function Detail() { return null; }\n' })
  const client = { module: 'index.tsx', export: 'Graph' }
  const detailClient = { module: 'detail.tsx', export: 'Detail' }

  await host.register(makeTestPlugin('p:ui', (ctx) => {
    ctx.action({ id: 'search', description: 'search', idempotent: true, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ items: [] }) })
    ctx.ui.sidebarItem({ id: 'home', label: 'person assist', target: 'conversation:1' })
    ctx.ui.screen({ id: 'graph', label: 'recall graph', client })
    ctx.ui.timelineRenderer({ id: 'report', kinds: ['worker.report'] })
    ctx.ui.markdownCodeBlock({ id: 'fence', languages: ['mermaid'], client })
    ctx.ui.toolView({ id: 'term', toolNames: ['bash'], detailClient })
    ctx.ui.composerCompleter({ id: 'at', label: 'Mention', trigger: '@', source: { kind: 'action', actionId: 'search' } })
    ctx.ui.workbenchPanel({ id: 'panel', label: 'artifact' })
    ctx.ui.command({ id: 'cmd', title: 'run inspection', actionPluginId: 'builtin:superagent', actionId: 'patrol' })
    ctx.ui.settingsPanel({ id: 'set', label: 'settings' })
    ctx.ui.slot({ id: 'badge', target: 'p:ui/header', client })
  }, { clientRoot: uiClientRoot }))

  const ui = host.listUi()
  assert.equal(ui.length, 10)
  const surfaces = new Set(ui.map((u) => u.surface))
  for (const s of ['sidebar.item', 'screen', 'timeline.renderer', 'markdown.codeBlock', 'tool.view', 'composer.completer', 'workbench.panel', 'commandPalette', 'settings.panel', 'plugin.slot']) {
    assert.ok(surfaces.has(s), `missing ${s}`)
  }
  assert.deepEqual(ui.find((u) => u.surface === 'sidebar.item')!.spec, { id: 'home', label: 'person assist', target: 'conversation:1' })

  assert.deepEqual(ui.find((u) => u.surface === 'tool.view')!.spec, { id: 'term', toolNames: ['bash'], detailClient })
  assert.ok(host.list().find((plugin) => plugin.id === 'p:ui')?.clientHashes?.['detail.tsx'])
  await rejectsCode(host.register(makeTestPlugin('p:detail-bad', (ctx) => {
    ctx.ui.toolView({ id: 'term', toolNames: ['bash'], detailClient: { module: '../detail.tsx', export: 'Detail' } })
  }, { clientRoot: uiClientRoot })), 'invalid_client_module')
  await rejectsCode(host.register(makeTestPlugin('p:wrong-detail-surface', (ctx) => {
    ctx.ui.screen({ id: 'graph', label: 'Graph', detailClient } as never)
  }, { clientRoot: uiClientRoot })), 'invalid_ui_spec')

  await rejectsCode(
    host.register(makeTestPlugin('p:ui-bad', (ctx) => { ctx.ui.screen({ id: 'fn', label: 'x', client: { module: 'index.tsx', export: 'X' }, cb: () => 1 } as never) })),
    'invalid_ui_spec',
  )
})

test('in-flight client module compile regression: unregister then re-register same ID rejects stale artifact', async (t) => {
  const compileStarted = deferred<void>()
  const compileFinish = deferred<void>()
  t.onTestFinished(() => compileFinish.resolve())

  const { host, dataDir } = await openTestPluginHost(t, {
    buildProvider: {
      compileClientModule: async () => { compileStarted.resolve(); await compileFinish.promise; return { code: `console.log('compiled')`, contentHash: 'hash-v1', exports: [] } },
      transformBackendTs: () => { throw new HelmxError('not_supported', 'stub', 501) },
    },
  })
  const clientDir = join(dataDir, 'client-src')
  mkdirSync(clientDir, { recursive: true })
  const def = makeTestPlugin('p:client-race', () => {}, { clientRoot: clientDir })

  await host.register(def)
  const compiling = host.getClientModule('p:client-race', 'index.tsx')
  await compileStarted.promise
  await host.unregister('p:client-race')
  await host.register(def)
  compileFinish.resolve()
  await rejectsCode(compiling, 'plugin_client_unavailable')
})

test('clientHashes: precompile/enable/disable/unregister, failure rollback, deactivating window & hot reload', async (t) => {
  const { host, dataDir, eventPayloads } = await openTestPluginHost(t)
  const lastChanged = () => changedPayloadsOf(eventPayloads).at(-1)?.plugin as { id: string; enabled: boolean; clientHashes?: Record<string, string> } | undefined

  // 1. No-client plugin carries no clientHashes; multi-client plugin populates on enable, clears on disable/unregister.
  await host.register(makeTestPlugin('p:no-client-ui', (ctx) => { ctx.ui.sidebarItem({ id: 'home', label: 'Home', target: 'conversation:1' }) }))
  assert.equal(host.get('p:no-client-ui')?.clientHashes, undefined)
  assert.equal(host.list().find((p) => p.id === 'p:no-client-ui')?.clientHashes, undefined)
  assert.equal(lastChanged()?.clientHashes, undefined)

  const clientRoot = writeFiles(join(dataDir, 'hashes-client'), {
    'index.tsx': 'export function MainScreen() { return "v1"; }\nexport function SideWidget() { return "w1"; }\n',
    'panels/Extra.tsx': 'export function ExtraPanel() { return "e1"; }\n',
  })
  await host.register(makeTestPlugin('p:multi-client', (ctx) => {
    ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } })
    ctx.ui.slot({ id: 'widget', target: 'p:multi-client/side', client: { module: 'index.tsx', export: 'SideWidget' } })
    ctx.ui.workbenchPanel({ id: 'extra', label: 'Extra', client: { module: 'panels/Extra.tsx', export: 'ExtraPanel' } })
  }, { clientRoot }), { enabled: false })
  assert.equal(host.get('p:multi-client')?.clientHashes, undefined)
  assert.equal(lastChanged()?.clientHashes, undefined)

  await host.enable('p:multi-client')
  const mainV1 = await host.getClientModule('p:multi-client', 'index.tsx')
  const extraCompiled = await host.getClientModule('p:multi-client', 'panels/Extra.tsx')
  const expectedHashes = { 'index.tsx': mainV1.contentHash, 'panels/Extra.tsx': extraCompiled.contentHash }
  assert.deepEqual(host.get('p:multi-client')?.clientHashes, expectedHashes)
  assert.deepEqual(host.list().find((p) => p.id === 'p:multi-client')?.clientHashes, expectedHashes)
  assert.deepEqual(lastChanged()?.clientHashes, expectedHashes)

  await host.disable('p:multi-client')
  assert.equal(host.get('p:multi-client')?.clientHashes, undefined)
  assert.equal(host.list().find((p) => p.id === 'p:multi-client')?.clientHashes, undefined)
  assert.equal(lastChanged()?.clientHashes, undefined)

  writeFileSync(join(clientRoot, 'index.tsx'), 'export function MainScreen() { return "v2-updated"; }\nexport function SideWidget() { return "w2"; }\n')
  await host.enable('p:multi-client')
  const mainV2 = await host.getClientModule('p:multi-client', 'index.tsx')
  assert.notEqual(mainV2.contentHash, mainV1.contentHash)
  assert.deepEqual(host.get('p:multi-client')?.clientHashes, { 'index.tsx': mainV2.contentHash, 'panels/Extra.tsx': extraCompiled.contentHash })

  await host.unregister('p:multi-client')
  assert.equal(lastChanged()?.id, 'p:multi-client')
  assert.equal(lastChanged()?.enabled, false)
  assert.equal(lastChanged()?.clientHashes, undefined)

  // 2. Precompile failures: strict reject, isolated degraded status, edit-while-disabled rollback.
  const brokenRoot = writeFiles(join(dataDir, 'broken-client'), { 'index.tsx': 'export const Broken = (((\n' })
  await rejectsCode(host.register(screenPlugin('p:broken-strict', brokenRoot, 'Broken')), 'client_compile_failed')
  assert.equal(host.get('p:broken-strict'), undefined)

  await host.register(screenPlugin('ext-broken-isolated', brokenRoot, 'Broken'), { isolateFailure: true })
  const isolated = host.get('ext-broken-isolated')
  assert.equal(isolated?.enabled, false)
  assert.equal(isolated?.status, 'failed')
  assert.equal(isolated?.error?.code, 'client_compile_failed')
  assert.equal(isolated?.clientHashes, undefined)

  const toggleRoot = writeFiles(join(dataDir, 'toggle-client'), { 'index.tsx': 'export function Ok() { return null; }\n' })
  await host.register(screenPlugin('ext-toggle-broken', toggleRoot, 'Ok'), { enabled: false })
  writeFileSync(join(toggleRoot, 'index.tsx'), 'export const Bad = (((\n')
  await rejectsCode(host.enable('ext-toggle-broken'), 'client_compile_failed')
  const rolledBack = host.get('ext-toggle-broken')
  assert.equal(rolledBack?.enabled, false)
  assert.equal(rolledBack?.status, 'failed')
  assert.equal(rolledBack?.clientHashes, undefined)

  // 3. Deactivating window must not leak active status, clientHashes, actions, or UI.
  const deactRoot = writeFiles(join(dataDir, 'deactivating-client'), { 'index.tsx': 'export function Main() { return "ok"; }\n' })
  const stopEntered = deferred<void>()
  const stopRelease = deferred<void>()
  t.onTestFinished(() => stopRelease.resolve())
  await host.register(makeTestPlugin('p:deactivating-window', (ctx) => {
    ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'Main' } })
    ctx.action({ id: 'ping', description: 'ping', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, handler: () => ({ ok: true }) })
    ctx.service({ id: 'svc', start() {}, async stop() { stopEntered.resolve(); await stopRelease.promise } })
  }, { clientRoot: deactRoot }))
  assert.equal(host.get('p:deactivating-window')?.status, 'active')
  assert.ok(host.get('p:deactivating-window')?.clientHashes?.['index.tsx'])
  assert.deepEqual(host.get('p:deactivating-window')?.actions, ['ping'])

  const disabling = host.disable('p:deactivating-window')
  await stopEntered.promise
  const mid = host.get('p:deactivating-window')!
  assert.notEqual(mid.status, 'active')
  assert.equal(mid.clientHashes, undefined)
  assert.deepEqual(mid.actions, [])
  assert.deepEqual(host.listUi().filter((u) => u.pluginId === 'p:deactivating-window'), [])
  stopRelease.resolve()
  await disabling
  assert.equal(host.get('p:deactivating-window')?.status, 'disabled')
  assert.equal(host.get('p:deactivating-window')?.clientHashes, undefined)

  // 4. Hot reload recompiles and emits updated clientHashes immediately.
  const management = createPluginManagementFor(host, dataDir)
  const pluginDir = writeFiles(join(dataDir, 'installed-plugins', 'ext-hash-reload'), {
    'plugin.json': JSON.stringify({ id: 'ext-hash-reload', main: 'index.mjs', clientRoot: './client' }),
    'index.mjs': `export default { id: 'ext-hash-reload', name: 'Ext Hash Reload', definePlugin(ctx) { ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } }) } }\n`,
    'client/index.tsx': 'export function MainScreen() { return "rel-v1"; }\n',
  })
  assert.ok((await management.rescan()).registered.includes('ext-hash-reload'))
  assert.equal(host.get('ext-hash-reload')?.clientHashes, undefined)

  await host.enable('ext-hash-reload')
  const hashV1 = host.get('ext-hash-reload')?.clientHashes?.['index.tsx']
  assert.ok(hashV1 && hashV1 === (await host.getClientModule('ext-hash-reload', 'index.tsx')).contentHash)

  writeFileSync(join(pluginDir, 'client', 'index.tsx'), 'export function MainScreen() { return "rel-v2"; }\n')
  eventPayloads.length = 0
  const reloaded = await management.reload('ext-hash-reload')
  assert.equal(reloaded.wasEnabled, true)
  const hashV2 = reloaded.summary.clientHashes?.['index.tsx']
  assert.ok(hashV2 && hashV2 !== hashV1)
  assert.deepEqual(host.get('ext-hash-reload')?.clientHashes, { 'index.tsx': hashV2 })
  assert.deepEqual(host.list().find((p) => p.id === 'ext-hash-reload')?.clientHashes, { 'index.tsx': hashV2 })
  const changed = changedPayloadsOf(eventPayloads).map((e) => e.plugin as { id: string; enabled: boolean; clientHashes?: Record<string, string> })
  assert.ok(changed.some((p) => p.id === 'ext-hash-reload' && p.enabled && p.clientHashes?.['index.tsx'] === hashV2))
})

test('HTTP client.mjs main module ?hash=: immutable cache on match, 304 on ETag, 409 client_module_stale on mismatch, no-cache without hash', async (t) => {
  const { host: httpHost, dataDir } = await openTestPluginHost(t)
  const clientRoot = writeFiles(join(dataDir, 'http-client-hash'), { 'index.tsx': 'export function Screen() { return "immutable-ok"; }\n' })
  await httpHost.register(screenPlugin('p:http-hash', clientRoot, 'Screen'))
  const expectedHash = httpHost.get('p:http-hash')?.clientHashes?.['index.tsx']!
  assert.ok(expectedHash.length > 0)

  const handler = createHubHandler({
    dataDir, auth: new AccountService(dataDir), processTokens: new ProcessTokenAuthority(dataDir),
    events: { response: () => new Response(null, { status: 204 }) }, plugins: httpHost,
  } as unknown as KernelHttpTarget)
  const setup = await handler(new Request('http://127.0.0.1:3202/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'pw-client-hash-test' }) }))
  assert.equal(setup.status, 200)
  const token = ((await setup.json()) as { token: string }).token
  const callClient = (query: string, opts?: { method?: string; headers?: Record<string, string> }) =>
    handler(new Request(`http://127.0.0.1:3202/api/plugins/p%3Ahttp-hash/client.mjs?${query}`, { method: opts?.method ?? 'GET', headers: { authorization: `Bearer ${token}`, ...(opts?.headers ?? {}) } }))

  const immutable = 'private, max-age=31536000, immutable'
  const hashedQuery = `module=index.tsx&hash=${encodeURIComponent(expectedHash)}`
  for (const [query, opts, status, cc, bodyMatch] of [
    ['module=index.tsx', undefined, 200, 'private, no-cache'],
    ['module=index.tsx', { headers: { 'if-none-match': `"${expectedHash}"` } }, 304, 'private, no-cache'],
    [hashedQuery, undefined, 200, immutable, /immutable-ok/],
    [hashedQuery, { method: 'HEAD' }, 200, immutable],
    [hashedQuery, { headers: { 'if-none-match': `"${expectedHash}"` } }, 304, immutable],
  ] as ReadonlyArray<readonly [string, { method?: string; headers?: Record<string, string> } | undefined, number, string, RegExp?]>) {
    const res = await callClient(query, opts)
    assert.equal(res.status, status)
    assert.equal(res.headers.get('cache-control'), cc)
    if (status === 200 || query === hashedQuery) assert.equal(res.headers.get('etag'), `"${expectedHash}"`)
    if (status === 200 && opts?.method !== 'HEAD') assert.equal(res.headers.get('x-helmx-client-hash'), expectedHash)
    if (bodyMatch) assert.match(await res.text(), bodyMatch)
  }

  for (const staleQuery of ['module=index.tsx&hash=stale-hash-000', 'module=index.tsx&hash=']) {
    const res = await callClient(staleQuery, { headers: { 'if-none-match': '"stale-hash-000"' } })
    assert.equal(res.status, 409)
    assert.notEqual(res.headers.get('cache-control'), immutable)
    const body = (await res.json()) as { error?: { code?: string; details?: { currentHash?: string } } }
    assert.equal(body.error?.code, 'client_module_stale')
    assert.equal(body.error?.details?.currentHash, expectedHash)
  }
  await rejectsCode(httpHost.getClientModule('p:http-hash', 'index.tsx', { hash: 'stale-hash-000' }), 'client_module_stale', 409)
})
