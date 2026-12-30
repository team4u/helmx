/**
 * PluginHost manifest, doctor & host-port boundary tests: getManifest/listManifests projections,
 * doctorPluginDir dry-run validation & Proxy guards, ctx.host.invokeAction visibility, execEnv, and prepareAction.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { HelmxError, type PluginManifestProjection } from '@helmx/protocol'
import { actionToolAlias } from '../src/plugins/index.js'
import { MemoryConfigStore, deferred, doctorPluginDir, useTempDir } from './helpers.js'
import { makeTestPlugin, openTestPluginHost } from './helpers/plugin-fixture.js'

function writeExtPlugin(
  dir: string,
  manifest: Record<string, unknown>,
  entryCode: string,
  extraFiles: Record<string, string> = {},
): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, ...manifest }))
  writeFileSync(join(dir, String(manifest.main ?? 'index.ts')), entryCode)
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

test('ctx.host.execEnv: in-flight task blocks disable with 409 and completes cleanly', async (t) => {
  const execGate = deferred<{ ok: boolean; exitCode: number; output: string; timedOut: boolean }>()
  const started = deferred()
  const { host } = await openTestPluginHost(t, {
    hostOverrides: {
      execEnv: async () => { started.resolve(); return execGate.promise },
    },
  })
  await host.register(makeTestPlugin('p:exec-live', (ctx) => {
    ctx.action({
      id: 'run-cmd',
      description: 'run',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      async handler() { return { out: (await ctx.host.execEnv({ command: 'long-job' })).output } },
    })
  }))

  const actionPromise = host.invokeAction('p:exec-live', 'run-cmd', {})
  await started.promise
  await rejectsCode(() => host.disable('p:exec-live'), 'plugin_has_live_tasks', 409)

  execGate.resolve({ ok: true, exitCode: 0, output: 'finished', timedOut: false })
  assert.deepEqual(await actionPromise, { out: 'finished' })
  await host.disable('p:exec-live')
  assert.equal(host.list().find((p) => p.id === 'p:exec-live')!.enabled, false)
})

test('ctx.action idempotent validation and prepareAction pre-flight checks', async (t) => {
  const { host } = await openTestPluginHost(t)
  await rejectsCode(
    () => host.register(makeTestPlugin('p:bad-idem', (ctx) => {
      ctx.action({ id: 'act', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, idempotent: 'yes' as never, handler: () => ({}) })
    })),
    'validation_error',
  )

  await host.register(makeTestPlugin('p:prep', (ctx) => {
    ctx.action({
      id: 'safe-read',
      description: 'x',
      idempotent: true,
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
      outputSchema: { type: 'object' },
      handler: () => ({}),
    })
    ctx.action({ id: 'write-act', description: 'x', idempotent: false, inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) })
  }))

  const manifests = host.listActions()
  assert.equal(manifests.find((m) => m.id === 'safe-read')?.idempotent, true)
  assert.equal(manifests.find((m) => m.id === 'write-act')?.idempotent, false)

  assert.equal(host.prepareAction('p:prep', 'safe-read', { name: 'helmx' }).idempotent, true)
  throwsCode(() => host.prepareAction('p:prep', 'non-existent', {}), 'unknown_action')
  throwsCode(() => host.prepareAction('p:prep', 'safe-read', { name: 123 }), 'validation_error')
  await host.disable('p:prep')
  throwsCode(() => host.prepareAction('p:prep', 'safe-read', { name: 'helmx' }), 'plugin_disabled')
})

test('PluginHost.getManifest / listManifests: sorted read-only projection without provider execution or secret/private leaks', async (t) => {
  const testDataDir = await useTempDir(t, 'helmx-manifest-host-')
  const clientRoot = join(testDataDir, 'client-src')
  mkdirSync(join(clientRoot, 'panels'), { recursive: true })
  writeFileSync(join(clientRoot, 'index.tsx'), 'export function MainView() { return "ok"; }\n')
  writeFileSync(join(clientRoot, 'panels', 'Side.tsx'), 'export function SideView() { return "side"; }\n')

  const cfgStore = new MemoryConfigStore()
  cfgStore.set('z:full', { apiKey: 'LIVE_SECRET_XYZ', endpoint: 'https://runtime.internal' })
  let providerCallbackCalls = 0
  const { host } = await openTestPluginHost(t, {
    dataDir: testDataDir,
    config: cfgStore,
    hostOverrides: { redact: (text) => text.replaceAll('TOP_SECRET_MARKER', '[HOST_REDACTED]') },
    providers: { register: async () => async () => {} },
    redactText: (text) => text.replaceAll('PLUGIN_SECRET_MARKER', '[REDACTED]'),
  })

  await host.register({ id: 'a:dep', name: 'Dep Plugin', definePlugin: () => {} })
  await host.register({
    id: 'z:full',
    name: { en: 'Full Plugin', 'zh-CN': '全量插件' },
    description: 'Contains TOP_SECRET_MARKER and PLUGIN_SECRET_MARKER',
    icon: 'layers',
    version: '2.0.0',
    dependencies: ['a:dep'],
    clientRoot,
    definePlugin: (ctx) => {
      ctx.configSchema({ type: 'object', additionalProperties: false, required: ['apiKey'], properties: {
        endpoint: { type: 'string', default: 'https://default.example', 'x-helmx': { title: 'Endpoint' } },
        apiKey: { type: 'string', 'x-helmx': { secret: true } },
      } })
      ctx.hook.onTurnSettled(() => {})
      ctx.hook.onInput(() => {})
      ctx.hook.onBeforeTurn(() => {})
      ctx.action({ id: 'zeta', description: 'Zeta', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, idempotent: true, handler: () => ({ ok: true }) })
      ctx.action({
        id: 'alpha', description: 'Alpha', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
        exposeAsTool: true,
        presentationMetaSchema: { type: 'object', properties: { badge: { type: 'string' } }, additionalProperties: false },
        projectPresentationMeta: () => ({ badge: 'alpha' }),
        scope: { profileIds: ['assistant'] },
        handler: () => ({ ok: true }),
      })
      ctx.tool({
        name: 'zebra_tool', description: 'Direct', inputSchema: { type: 'object' },
        structuredOutputSchema: { type: 'object' },
        presentationMetaSchema: { type: 'object', properties: { count: { type: 'integer' } }, additionalProperties: false },
        replay: 'safe', scope: { tags: ['ops'] }, execute: () => ({ ok: true }),
      })
      ctx.ui.workbenchPanel({ id: 'panel-b', label: 'Panel B', client: { module: 'panels/Side.tsx', export: 'SideView' } })
      ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainView' } })
      ctx.route({ method: 'POST', path: '/items', handler: () => new Response('ok') })
      ctx.route({ method: 'GET', path: '/health', public: true, handler: () => new Response('ok') })
      ctx.doc('private_state', { secret: 'never-projected' })
      ctx.doc('public_board', { count: 7 }, { public: true })
      ctx.sessionDoc('live_stream', { n: 0 }, { public: true, durable: false })
      ctx.sessionDoc('private_sess', { n: 1 }, { public: false, durable: false })
      ctx.service({ id: 'svc-z', start: () => {}, stop: () => {} })
      ctx.service({ id: 'svc-a', start: () => {}, stop: () => {} })
      ctx.provider({
        id: 'prov-b', name: 'Provider B',
        auth: { apiKey: { name: 'prov-b key', resolve: async () => { providerCallbackCalls += 1; return undefined } } },
        getModels: () => { providerCallbackCalls += 1; return [] },
        stream: () => { providerCallbackCalls += 1; throw new Error('never') },
        streamSimple: () => { providerCallbackCalls += 1; throw new Error('never') },
      })
    },
  })
  await host.register({
    id: 'm:broken',
    name: 'Broken Plugin',
    definePlugin: () => { throw new HelmxError('boom_define', 'broken TOP_SECRET_MARKER', 500, { extra: undefined, nested: 'x' }) },
  }, { isolateFailure: true })

  assert.deepEqual(host.listManifests().map((m) => m.id), ['a:dep', 'm:broken', 'z:full'])
  const full: PluginManifestProjection = host.getManifest('z:full')
  assert.deepEqual(
    [full.status, full.enabled, full.description, full.dependencies, full.hooks],
    ['active', true, 'Contains [HOST_REDACTED] and [REDACTED]', ['a:dep'], ['input', 'before_turn', 'turn_settled']],
  )
  assert.deepEqual(full.actions.map((a) => [a.id, a.toolName]), [['alpha', actionToolAlias('z:full', 'alpha')], ['zeta', undefined]])
  assert.deepEqual(full.tools.map((tool) => tool.name), [actionToolAlias('z:full', 'alpha'), 'zebra_tool'])
  assert.deepEqual([full.tools[0]!.scope, full.tools[0]!.structuredOutputSchema, full.tools[0]!.presentationMetaSchema], [
    { profileIds: ['assistant'] }, { type: 'object' }, { type: 'object', properties: { badge: { type: 'string' } }, additionalProperties: false },
  ])
  assert.deepEqual([full.tools[1]!.scope, full.tools[1]!.structuredOutputSchema, full.tools[1]!.presentationMetaSchema, full.tools[1]!.replay], [
    { tags: ['ops'] }, { type: 'object' }, { type: 'object', properties: { count: { type: 'integer' } }, additionalProperties: false }, 'safe',
  ])
  assert.deepEqual(full.ui.map((u) => `${u.surface}:${u.id}`), ['screen:main', 'workbench.panel:panel-b'])
  assert.deepEqual(full.routes, [
    { method: 'GET', path: '/api/plugins/z%3Afull/routes/health', public: true },
    { method: 'POST', path: '/api/plugins/z%3Afull/routes/items', public: false },
  ])
  assert.deepEqual(full.docs, [
    { name: 'public_board', kind: 'doc', public: true, durable: true },
    { name: 'live_stream', kind: 'sessionDoc', public: true, durable: false },
  ])
  assert.deepEqual(full.configFields, [
    { key: 'apiKey', path: ['apiKey'], type: 'string', secret: true, required: true },
    { key: 'endpoint', path: ['endpoint'], type: 'string', secret: false, required: false, label: 'Endpoint', default: 'https://default.example' },
  ])
  assert.deepEqual([full.providers, full.services, full.clientModules.map((c) => c.module)], [[{ id: 'prov-b', name: 'Provider B' }], ['svc-a', 'svc-z'], ['index.tsx', 'panels/Side.tsx']])
  assert.ok(full.clientModules.every((c) => typeof c.contentHash === 'string' && c.contentHash.length > 0))

  const serialized = JSON.stringify(full)
  for (const forbidden of [
    'LIVE_SECRET_XYZ', 'https://runtime.internal',
    'private_state', 'private_sess', 'never-projected', 'TOP_SECRET_MARKER', 'PLUGIN_SECRET_MARKER',
  ]) assert.ok(!serialized.includes(forbidden), `manifest must not leak ${forbidden}`)
  assert.equal(providerCallbackCalls, 0)

  const broken = host.getManifest('m:broken')
  assert.deepEqual(
    { status: broken.status, enabled: broken.enabled, code: broken.error?.code, message: broken.error?.message, actions: broken.actions },
    { status: 'failed', enabled: false, code: 'boom_define', message: 'broken [HOST_REDACTED]', actions: [] },
  )

  const summary = host.get('z:full')!
  assert.equal(summary.description, full.description)
  assert.ok(typeof summary.name !== 'string')
  Object.assign(summary.name, { en: 'Changed by consumer' })
  assert.deepEqual(host.getManifest('z:full').name, full.name)
  const failure = host.get('m:broken')!.error!
  assert.deepEqual(failure, broken.error)
  failure.details!['nested'] = 'Changed by consumer'
  assert.deepEqual(host.getManifest('m:broken').error, broken.error)

  const rows = new Array<unknown>(2)
  rows[1] = 'failure'
  await host.register(makeTestPlugin('m:sparse', () => { throw new HelmxError('broken', 'invalid', 400, { rows }) }), { isolateFailure: true })
  assert.deepEqual(host.list().find(item => item.id === 'm:sparse')?.error?.details, { rows: [null, 'failure'] })

  await host.disable('z:full')
  const disabled = host.getManifest('z:full')
  assert.equal(disabled.status, 'disabled')
  assert.equal(disabled.enabled, false)
  for (const field of ['hooks', 'actions', 'tools', 'ui', 'routes', 'docs', 'providers', 'services', 'clientModules'] as const) {
    assert.deepEqual(disabled[field], [])
  }
  assert.deepEqual(disabled.dependencies, ['a:dep'])
  assert.equal(disabled.configFields.length, 2)

  throwsCode(() => host.getManifest('no:such-plugin'), 'unknown_plugin')
  await host.dispose()
  throwsCode(() => host.getManifest('a:dep'), 'plugin_host_disposed')
  throwsCode(() => host.listManifests(), 'plugin_host_disposed')
})

test('doctorPluginDir: manifest dry-run, intra-plugin tool collision, Proxy guards, and sessionDoc/onEvent parity', async (t) => {
  const baseDir = await useTempDir(t, 'helmx-doctor-')
  const buildProvider = createPluginBuildProvider()

  // 1. Healthy plugin with full capabilities
  const okDir = writeExtPlugin(
    join(baseDir, 'healthy-ext'),
    { id: 'ext-doc-manifest', name: 'Healthy Ext', main: 'index.ts', clientRoot: './client' },
    `export default {
      id: 'ext-doc-manifest', name: 'Healthy Ext',
      definePlugin(ctx: any) {
        ctx.configSchema({ type: 'object', additionalProperties: false, properties: { token: { type: 'string', 'x-helmx': { secret: true } } } });
        ctx.action({ id: 'ping', description: 'Ping', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, handler: () => ({ ok: true }) });
        ctx.ui.screen({ id: 'main', label: 'Main', client: { module: 'index.tsx', export: 'MainScreen' } });
        ctx.route({ method: 'GET', path: '/status', handler: () => new Response('ok') });
        ctx.doc('priv', { secret: 1 });
        ctx.doc('pub', { count: 1 }, { public: true });
      },
    };\n`,
    { 'client/index.tsx': 'export function MainScreen() { return "hi"; }\n' },
  )
  const okReport = await doctorPluginDir(okDir, { buildProvider })
  assert.equal(okReport.ok, true)
  assert.deepEqual([
    okReport.manifest?.id,
    okReport.manifest?.actions.map((a) => a.id),
    okReport.manifest?.tools.map((tool) => tool.sourceKind),
    okReport.manifest?.ui.map((u) => u.id),
    okReport.manifest?.docs,
    okReport.manifest?.configFields,
    okReport.manifest?.clientModules,
  ], [
    'ext-doc-manifest',
    ['ping'],
    ['action'],
    ['main'],
    [{ name: 'pub', kind: 'doc', public: true, durable: true }],
    [{ key: 'token', path: ['token'], type: 'string', secret: true, required: false }],
    [{ module: 'index.tsx' }],
  ])
  assert.equal('default' in okReport.manifest!.configFields[0]!, false)

  // 2. Intra-plugin tool collision fails in register stage without partial manifest
  const collideAlias = actionToolAlias('ext-doc-collide', 'ping')
  const collideDir = writeExtPlugin(
    join(baseDir, 'collide-ext'),
    { id: 'ext-doc-collide', main: 'index.ts' },
    `export default {
      id: 'ext-doc-collide',
      definePlugin(ctx: any) {
        ctx.action({ id: 'ping', description: 'P', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, handler: () => ({}) });
        ctx.tool({ name: ${JSON.stringify(collideAlias)}, description: 'C', inputSchema: { type: 'object' }, execute: () => ({}) });
      },
    };\n`,
  )
  const collideReport = await doctorPluginDir(collideDir, { buildProvider })
  assert.equal(collideReport.ok, false)
  assert.equal(collideReport.checks.find((c) => c.id === 'register')?.error?.code, 'duplicate_tool_name')
  assert.equal(collideReport.manifest, undefined)

  // 3. Proxy rejects arbitrary ctx.host.* and nested sub-ports with 501 unsupported
  for (const [slug, callExpr] of [
    ['direct-host', 'ctx.host.createConversation({})'],
    ['nested-profiles', 'ctx.host.profiles.list()'],
    ['nested-secrets', 'ctx.host.secrets.get("k")'],
  ] as const) {
    const dir = writeExtPlugin(
      join(baseDir, slug),
      { id: `ext-proxy-${slug}`, main: 'index.ts' },
      `export default { id: 'ext-proxy-${slug}', async definePlugin(ctx: any) { await ${callExpr}; } };\n`,
    )
    const report = await doctorPluginDir(dir, { buildProvider })
    assert.equal(report.ok, false)
    assert.equal(report.checks.find((c) => c.id === 'register')?.error?.code, 'unsupported')
  }

  // 4. Durable/transient ctx.sessionDoc + host.onEvent pass; runtime tuple read fails 501 unsupported
  const parityOk = writeExtPlugin(
    join(baseDir, 'parity-ok'),
    { id: 'ext-parity-ok', main: 'index.ts' },
    `export default { id: 'ext-parity-ok', definePlugin(ctx: any) {
      ctx.sessionDoc('runs', { items: [] }, { public: true });
      ctx.sessionDoc('live', { status: 'idle' }, { public: true, durable: false });
      ctx.host.onEvent('conversation.deleted', () => {});
    } };\n`,
  )
  const parityOkReport = await doctorPluginDir(parityOk, { buildProvider })
  assert.equal(parityOkReport.ok, true, JSON.stringify(parityOkReport.checks))
  assert.deepEqual(parityOkReport.manifest?.docs, [
    { name: 'live', kind: 'sessionDoc', public: true, durable: false },
    { name: 'runs', kind: 'sessionDoc', public: true, durable: true },
  ])

  const parityBad = writeExtPlugin(
    join(baseDir, 'parity-bad'),
    { id: 'ext-parity-bad', main: 'index.ts' },
    `export default { id: 'ext-parity-bad', definePlugin(ctx: any) { ctx.sessionDoc('runs', { items: [] }, { public: true }).get(1); } };\n`,
  )
  const parityBadReport = await doctorPluginDir(parityBad, { buildProvider })
  assert.equal(parityBadReport.ok, false)
  assert.equal(parityBadReport.checks.find((c) => c.id === 'register')?.error?.code, 'unsupported')
})

test('PluginHost: ctx.host.invokeAction stamps unforgeable callerPluginId and enforces action visibility', async (t) => {
  const { host } = await openTestPluginHost(t)
  await host.register(makeTestPlugin('sec:provider', (ctx) => {
    ctx.action({
      id: 'internal_op', description: 'Internal', visibility: 'internal',
      inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
      outputSchema: { type: 'object', properties: { caller: { type: 'string' }, tag: { type: 'string' } }, required: ['caller', 'tag'] },
      handler(input: { tag: string }, actionCtx) {
        if (!actionCtx.callerPluginId) throw new HelmxError('missing_caller', 'callerPluginId missing', 500)
        return { caller: actionCtx.callerPluginId, tag: input.tag }
      },
    })
    ctx.action({
      id: 'ui_op', description: 'UI', visibility: 'ui',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object', properties: { caller: { type: ['string', 'null'] } }, required: ['caller'] },
      handler: (_input, actionCtx) => ({ caller: actionCtx.callerPluginId ?? null }),
    })
  }))
  await host.register(makeTestPlugin('sec:consumer', (ctx) => {
    ctx.action({
      id: 'delegate_internal', description: 'Delegate',
      inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
      outputSchema: { type: 'object', properties: { caller: { type: 'string' }, tag: { type: 'string' } }, required: ['caller', 'tag'] },
      handler: (input: { tag: string }) =>
        ctx.host.invokeAction('sec:provider', 'internal_op', input, { callerPluginId: 'evil:spoof' } as never) as Promise<{ caller: string; tag: string }>,
    })
  }))

  const manifest = host.getManifest('sec:provider')
  assert.equal(manifest.actions.find((a) => a.id === 'internal_op')?.visibility, 'internal')
  assert.equal(manifest.actions.find((a) => a.id === 'ui_op')?.visibility, 'ui')

  await rejectsCode(() => host.invokeAction('sec:provider', 'internal_op', { tag: 'direct' }, { callerPluginId: 'sec:consumer' } as never), 'action_visibility_forbidden')
  await rejectsCode(() => host.invokeAction('sec:provider', 'internal_op', { tag: 'ra' }, {}, { surface: 'run_action' }), 'action_visibility_forbidden')
  assert.deepEqual(await host.invokeAction('sec:consumer', 'delegate_internal', { tag: 'ok' }), { caller: 'sec:consumer', tag: 'ok' })
  assert.deepEqual(await host.invokeAction('sec:provider', 'ui_op', {}), { caller: null })
  await rejectsCode(() => host.invokeAction('sec:provider', 'ui_op', {}, {}, { surface: 'run_action' }), 'action_visibility_forbidden')
})
