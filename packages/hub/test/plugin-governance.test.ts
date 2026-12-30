/**
 * 插件治理、故障隔离、配置分层与内置插件契约投影专项测试。
 */
import { assembleHub } from '../src/app.js'
import { writeTree, writeExternalPlugin, writeRawPlugin } from './helpers/plugin-files.js'
import { JsonConfigFile, withFileLock } from '@helmx/env-io'
import { deferred } from '@helmx/test-kit'
import { setImmediate } from 'node:timers/promises'
import { createHubHandler } from '@helmx/hub-http'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { HelmxPluginConfigStore, createPluginHostBackendFixture } from '@helmx/kernel/testing'
import { CredentialService } from '@helmx/platform'
import { createPluginBuildProvider, createPluginManagement } from '@helmx/plugin-build'
import { HelmxError, s, type ConversationSummary, type PluginDefinition, type PluginSummary, type Profile } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  MemoryDocStore,
  createFastTestUserToken,
  createHubTestApp,
  hubTestClient,
  makeConversationSummary,
  makeFauxProvider,
  managementOf,
  useTempDir,
} from './helpers/hub-test-env.js'

const makeConversation = (id: number, model = '') => makeConversationSummary({ id, model })

function makeHostFixture(dataDir: string) {
  const payloads: Array<{ type: string; payload: unknown }> = []
  const backend = {
    ...createPluginHostBackendFixture(),
    profileStore: new Map<string, Profile>(),
    conversationStore: [makeConversation(1)] as ConversationSummary[],
    profiles: { list: async () => [...backend.profileStore.values()], get: async (id: string) => backend.profileStore.get(id) },
    listConversations: () => [...backend.conversationStore],
    emitEvent: (type: string, payload: unknown) => { payloads.push({ type, payload }) },
  } as PluginHostBackend & { profileStore: Map<string, Profile>; conversationStore: ConversationSummary[] }
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs: new MemoryDocStore(),
    providers: { register: async () => async () => {}, assertIdle: () => {} },
  })
  return { host, payloads, backend, close: () => host.dispose() }
}

async function rejectsCode(promise: Promise<unknown>, code: string, status?: number): Promise<HelmxError> {
  let caught!: HelmxError
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof HelmxError && err.code === code)
    if (status !== undefined) assert.equal(err.status, status)
    caught = err
    return true
  })
  return caught
}

const hubOptions = (dataDir: string) => ({
  dataDir, cwd: dataDir, externalSkillRoots: [], providers: [makeFauxProvider().provider], model: 'faux/faux-1',
})

function pluginManager(dataDir: string, plugins: PluginHost) {
  const setRole = (role: 'Admin' | 'Editor') => writeTree(join(dataDir, 'resource-access'), {
    'policy.json': JSON.stringify({ version: 1, groups: [], subjects: [{ id: 'agent:1', groups: [], grants: [
      { scope: { provider: 'core:plugins', kind: 'catalog', id: 'all' }, role },
    ] }] }),
  })
  return {
    grant: () => setRole('Admin'), revoke: () => setRole('Editor'),
    invoke: (action: string, input: object) => plugins.invokeAction('core:plugins', action, input, { conversationId: 1 }, { surface: 'run_action' }),
  }
}

test('配置写入等待配置或凭据文件锁期间撤销 manage，磁盘与镜像均不变', async t => {
  const dataDir = useTempDir(t, 'helmx-config-policy-')
  const id = 'config-policy'
  const app = await assembleHub(hubOptions(dataDir), [])
  t.onTestFinished(() => app.close())
  const { plugins } = app.kernel
  await plugins.register({ id, definePlugin(ctx) {
    ctx.configSchema(s.object({ count: s.integer(), key: s.optional(s.string({ 'x-helmx': { secret: true } })) }))
  } })
  const actor = pluginManager(dataDir, plugins)
  const original = { count: 1, key: 'original' }
  await plugins.setConfig(id, original)
  for (const [file, values] of [['config.json', { count: 2 }], ['credentials.json', { key: 'changed' }], ['credentials.json', { key: null }]] as const) {
    actor.grant()
    const path = join(dataDir, file)
    const before = readFileSync(path)
    let pending!: Promise<unknown>
    await withFileLock(path, async () => {
      pending = actor.invoke('config_set', { id, values })
      // Drain the host and store promise queues while the file remains locked.
      await setImmediate()
      actor.revoke()
    })
    await rejectsCode(pending, 'resource_forbidden', 403)
    assert.deepEqual(readFileSync(path), before)
    assert.deepEqual(plugins.getConfig(id), original)
  }
})

test('启停排队、占用检查及启动期间撤权均阻止治理提交', async t => {
  const dataDir = useTempDir(t, 'helmx-toggle-policy-')
  const id = 'toggle-policy'
  const app = await assembleHub(hubOptions(dataDir), [])
  t.onTestFinished(() => app.close())
  const { plugins } = app.kernel
  const actor = pluginManager(dataDir, plugins)
  const stopping = deferred<void>(), release = deferred<void>()
  let starts = 0, stops = 0
  let revokeOnStart = false, holdStop = false
  await plugins.register({ id, definePlugin(ctx) {
    ctx.service({ id: 'worker',
      start() { starts++; if (revokeOnStart) actor.revoke() },
      async stop() { stops++; if (holdStop) { stopping.resolve(); await release.promise } },
      async inUse() { actor.revoke(); return [] },
    })
  } })
  actor.grant()
  await rejectsCode(actor.invoke('disable', { id }), 'resource_forbidden', 403)
  assert.equal(stops, 0)
  assert.equal(plugins.get(id)?.enabled, true)

  holdStop = true
  const disabling = plugins.disable(id, { force: true })
  await stopping.promise
  actor.grant()
  const queued = actor.invoke('enable', { id })
  actor.revoke()
  release.resolve()
  await disabling
  await rejectsCode(queued, 'resource_forbidden', 403)
  assert.equal(starts, 1)
  actor.grant()
  revokeOnStart = true
  await rejectsCode(actor.invoke('enable', { id }), 'resource_forbidden', 403)
  assert.equal(stops, 2)
  assert.equal(plugins.get(id)?.status, 'disabled')
  const persisted = () => JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).pluginEnabled[id]
  assert.equal(persisted(), false)

  actor.grant()
  revokeOnStart = false
  const enabling = plugins.enable(id)
  const forced = actor.invoke('disable', { id, force: true })
  actor.revoke()
  await enabling
  await rejectsCode(forced, 'resource_forbidden', 403)
  assert.equal(stops, 2)
  assert.equal(plugins.get(id)?.enabled, true)
  assert.equal(persisted(), true)
})

test('外部包预检期间撤权阻止安装、替换、热重载和排队卸载，保留旧实例与安装记录', async t => {
  const dataDir = useTempDir(t, 'helmx-package-policy-')
  const id = 'package-policy'
  const source = (version: string, dir = 'src') => writeExternalPlugin(join(dataDir, dir), id,
    `export default { id: '${id}', version: '${version}', definePlugin() {} }`, version)
  let afterDoctor: (() => void) | undefined
  const app = await assembleHub({ ...hubOptions(dataDir), pluginManagementProvider: options => createPluginManagement({
    ...options, host: { ...options.host, createDoctorHost(dir) {
      const host = options.host.createDoctorHost(dir)
      return { ...host, async register(...args) { await host.register(...args); afterDoctor?.() } }
    } },
  }) }, [])
  t.onTestFinished(() => app.close())
  const { plugins } = app.kernel
  const manager = managementOf(app.kernel)
  const actor = pluginManager(dataDir, plugins)
  const path = source('1.0.0')
  actor.grant()
  afterDoctor = actor.revoke
  await rejectsCode(actor.invoke('install', { source: path }), 'resource_forbidden', 403)
  assert.equal(existsSync(join(dataDir, 'installed-plugins', id)), false)
  assert.equal(plugins.get(id), undefined)
  assert.equal(manager.getRecord(id), undefined)

  actor.grant()
  afterDoctor = undefined
  await actor.invoke('install', { source: path, enable: true })
  const record = manager.getRecord(id)!
  const entry = join(record.installPath, 'index.mjs')
  const before = readFileSync(entry)
  source('2.0.0')
  const sameContent = source('1.0.0', 'alternate')
  for (const [action, input] of [
    ['install', { source: path }], ['update', { id }], ['update', { id, source: sameContent }], ['reload', { id }],
  ] as const) {
    actor.grant()
    let removal: Promise<unknown> | undefined
    afterDoctor = () => {
      if (action === 'update') removal = actor.invoke('remove', { id })
      actor.revoke()
    }
    await rejectsCode(actor.invoke(action, input), 'resource_forbidden', 403)
    if (action === 'update') {
      assert.ok(removal)
      await rejectsCode(removal, 'resource_forbidden', 403)
    }
    assert.deepEqual(readFileSync(entry), before)
    assert.deepEqual(manager.getRecord(id), record)
    assert.partialDeepStrictEqual(plugins.get(id), { enabled: true, version: '1.0.0' })
  }
})

test('重扫切换到宿主队列后仍复核原主体，撤权不留下注册或故障占位', async t => {
  const dataDir = useTempDir(t, 'helmx-rescan-policy-')
  const id = 'rescan-policy'
  const runOnHost = AsyncLocalStorage.snapshot()
  let onRegister: (() => void) | undefined
  const app = await assembleHub({ ...hubOptions(dataDir), pluginManagementProvider: options => createPluginManagement({
    ...options, host: { ...options.host, register(...args) {
      onRegister?.()
      return runOnHost(() => options.host.register(...args))
    } },
  }) }, [])
  t.onTestFinished(() => app.close())
  const { plugins } = app.kernel
  const actor = pluginManager(dataDir, plugins)
  writeExternalPlugin(join(dataDir, 'installed-plugins'), id, `export default { id: '${id}', definePlugin() {} }`)
  actor.grant()
  onRegister = actor.revoke
  await rejectsCode(actor.invoke('rescan', {}), 'resource_forbidden', 403)
  assert.deepEqual(plugins.list(), [])
  assert.equal(existsSync(join(dataDir, 'plugins', id)), false)
})

test('配置和外部清单不能改写必需标记，HTTP 和动作不能停用或卸载必需插件', async t => {
  const id = 'builtin:critical'
  const factory = () => ({ id, definePlugin() {} })
  const dataDir = useTempDir(t, 'helmx-required-')
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    pluginEnabled: { [id]: false, extra: true }, plugins: { [id]: { required: false }, extra: { required: true } },
  }))
  writeRawPlugin(join(dataDir, 'installed-plugins'), 'extra', { id: 'extra', main: 'index.mjs', required: true }, {
    'index.mjs': `export default { id: 'extra', definePlugin() {} }`,
  })
  const marker = join(dataDir, 'incompatible-entry-ran')
  const sdk = { min: 2, max: 2 }
  writeTree(join(dataDir, 'installed-plugins', 'future-package'), {
    'package.json': JSON.stringify({ helmx: { id: 'future', main: 'index.mjs', sdk, required: true } }),
    'index.mjs': `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\nexport default { id: 'future', definePlugin() {} }`,
  })
  const app = await assembleHub(hubOptions(dataDir), [factory], new Map([[factory, id]]))
  try {
    const { plugins } = app.kernel
    const { call } = hubTestClient(createHubHandler(app.kernel), 'http://127.0.0.1:3202', await createFastTestUserToken(dataDir))
    const list = await call<PluginSummary[]>('GET', '/api/plugins')
    assert.deepEqual(list.body.filter(plugin => plugin.required).map(plugin => plugin.id), [id])
    assert.partialDeepStrictEqual(plugins.get('future'), { enabled: false, status: 'failed',
      error: { code: 'plugin_sdk_incompatible', details: { hostSdkVersion: 1, sdk, source: 'package.json#helmx' } } })
    const management = managementOf(app.kernel)
    const { plugins: rescanned } = await management.rescan()
    assert.deepEqual(rescanned.filter(plugin => plugin.status === 'failed').map(plugin => plugin.id), ['future'])
    const report = await management.doctor({ id: 'future' })
    assert.deepEqual(report.checks.map(c => c.error?.code), ['plugin_sdk_incompatible'])
    assert.equal(existsSync(marker), false)
    assert.equal(plugins.get('extra')?.status, 'active')
    await plugins.disable('extra')
    for (const [action, args] of [['disable', {}], ['disable', { force: true }], ['remove', {}]] as const) {
      const result = await call('POST', `/api/plugins/${encodeURIComponent(id)}/${action}`, args)
      assert.equal(result.status, 409, result.raw)
      assert.partialDeepStrictEqual(result.body, { error: { code: 'plugin_required' } })
      await rejectsCode(plugins.invokeAction('core:plugins', action, { id, ...args }), 'plugin_required', 409)
    }
    await rejectsCode(plugins.setConfig(id, { required: false }), 'validation_error', 400)
    assert.partialDeepStrictEqual(plugins.get(id), { required: true, enabled: true, status: 'active' })
  } finally { await app.close() }
})

test('Hub 对缺失、工厂异常和定义异常的必需插件给出注册诊断并中断启动', async t => {
  const pluginId = 'builtin:critical'
  const dataDir = useTempDir(t, 'helmx-required-register-')
  const options = hubOptions(dataDir)
  const broken = () => { throw new Error('missing assets') }
  const required = new Map([[broken, pluginId]])
  const missing = await rejectsCode(assembleHub(options, [], required), 'required_plugin_missing', 500)
  assert.deepEqual(missing.details, { pluginId, stage: 'register' })
  const failed = await rejectsCode(assembleHub(options, [broken], required), 'required_plugin_failed', 500)
  assert.match(failed.message, /builtin:critical.*registration.*missing assets/)
  const wrong = () => ({ id: 'builtin:other', definePlugin() {} })
  const mismatch = await rejectsCode(assembleHub(options, [wrong], new Map([[wrong, pluginId]])), 'required_plugin_failed', 500)
  assert.match(mismatch.message, /builtin:critical.*builtin:other/)
  const factory = () => ({ id: pluginId, definePlugin() { throw new HelmxError('invalid_data', 'bad data') } })
  const error = await rejectsCode(assembleHub(options, [factory], new Map([[factory, pluginId]])), 'required_plugin_failed', 500)
  assert.match(error.message, /builtin:critical.*define.*bad data/)
})

test.for(['prepare', 'start', 'reconcile'] as const)('必需插件 %s 失败时 Hub 不就绪并释放已启动的服务', async (stage, t) => {
  const dataDir = useTempDir(t, 'helmx-required-stage-')
  const id = 'builtin:critical'
  const trace: string[] = []
  const factory = (): PluginDefinition => ({ id, definePlugin(ctx) {
    ctx.service({ id: 'worker', start() { trace.push('start') }, stop() { trace.push('stop') } })
    ctx.service({ id: 'guard', start() {}, stop() {}, [stage]() { throw new HelmxError('invalid_data', 'bad data') } })
  } })
  const app = await assembleHub({ ...hubOptions(dataDir), autoStart: false }, [factory], new Map([[factory, id]]))
  try {
    const error = await rejectsCode(app.kernel.start(), 'required_plugin_failed', 500)
    assert.partialDeepStrictEqual(error.details, { pluginId: id, stage, cause: { code: 'invalid_data', message: 'bad data' } })
    assert.equal(app.kernel.started, false)
  } finally { await app.close() }
  assert.deepEqual(trace, stage === 'prepare' ? [] : ['start', 'stop'])
})

test('必需插件自动启动失败后仍执行清理，清理异常不能覆盖启动诊断', async t => {
  const id = 'builtin:critical'
  const diagnostics: string[] = []
  const factory = (): PluginDefinition => ({ id, definePlugin(ctx) {
    ctx.service({ id: 'worker', start() {}, reconcile() { throw new Error('invalid state') }, stop() { throw new Error('stop failed') } })
  } })
  const error = await rejectsCode(assembleHub({
    ...hubOptions(useTempDir(t, 'helmx-required-close-')), onDiagnostic: event => diagnostics.push(event.message),
  }, [factory], new Map([[factory, id]])), 'required_plugin_failed', 500)
  assert.match(error.message, /builtin:critical.*reconcile.*invalid state/)
  assert.ok(diagnostics.some(message => message.includes('pluginHost.dispose')))
})

test('createHelmx 外部插件混合故障隔离、reload/enable 自愈恢复与 builtin:triggers 占用预检', async (t) => {
  const dataDir = join(useTempDir(t, 'helmx-gov-app-'), 'hub')
  const pluginsDir = join(dataDir, 'installed-plugins')

  const PING = (id: string) => `export default { id: '${id}', name: '${id}', async definePlugin(ctx) { ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } }, handler: () => ({ ok: true }) }) } }\n`
  writeExternalPlugin(pluginsDir, 'good-plugin', PING('good-plugin'))
  writeTree(pluginsDir, {
    'bad-json/plugin.json': '{ broken !!',
    'missing-entry/plugin.json': JSON.stringify({ sdk: { min: 1, max: 1 }, main: 'ghost.mjs' }),
    'fix-me/plugin.json': '{ broken',
  })
  writeExternalPlugin(pluginsDir, 'bad-define', "export default { id: 'bad-define', name: 'crash', definePlugin() { throw new Error('define phase crash') } }\n")

  const healDir = writeExternalPlugin(pluginsDir, 'self-heal', `import { existsSync } from 'node:fs'\nexport default { id: 'self-heal', name: 'self-heal', async definePlugin(ctx) { if (existsSync(new URL('./broken.flag', import.meta.url))) throw new Error('not ready'); ctx.action({ id: 'ping', description: 'p', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } }, handler: () => ({ ok: true }) }) } }\n`)
  writeFileSync(join(healDir, 'broken.flag'), '1')

  const svcFailDir = writeExternalPlugin(pluginsDir, 'svc-fail', `import { existsSync } from 'node:fs'\nexport default { id: 'svc-fail', name: 'svc-fail', async definePlugin(ctx) { ctx.service({ id: 'daemon', start() { if (existsSync(new URL('./fail.flag', import.meta.url))) throw new Error('not ready') }, stop() {} }) } }\n`)
  writeFileSync(join(svcFailDir, 'fail.flag'), '1')
  const configPath = join(dataDir, 'config.json')
  writeFileSync(configPath, JSON.stringify({ pluginEnabled: { 'svc-fail': true, 'builtin:projects': false } }))

  const { app, kernel } = await createHubTestApp({ dataDir, cwd: dataDir })
  try {
    const list = kernel.plugins.list()
    assert.ok(list.some((p) => p.id === 'builtin:mentions' && p.enabled))
    assert.partialDeepStrictEqual(kernel.plugins.get('builtin:projects'), { required: true, enabled: true, status: 'active' })
    await rejectsCode(kernel.plugins.disable('builtin:projects', { force: true }), 'plugin_required', 409)
    await kernel.plugins.enable('good-plugin')
    assert.deepEqual(await kernel.plugins.invokeAction('good-plugin', 'ping', {}), { ok: true })

    assert.equal(list.find((p) => p.id === 'bad-json')?.error?.code, 'plugin_manifest_invalid')
    assert.equal(list.find((p) => p.id === 'missing-entry')?.error?.code, 'plugin_entry_missing')
    const badDef = list.find((p) => p.id === 'bad-define')!
    assert.deepEqual([badDef.status, badDef.error?.stage, badDef.hooks, badDef.actions, badDef.tools], ['failed', 'define', [], [], []])

    await rejectsCode(kernel.plugins.enable('fix-me'), 'plugin_load_failed', 409)
    writeExternalPlugin(pluginsDir, 'fix-me', PING('fix-me'))
    const reloaded = await managementOf(kernel).reload('fix-me')
    assert.deepEqual([reloaded.summary.status, reloaded.summary.error], ['disabled', undefined])
    await kernel.plugins.enable('fix-me')
    assert.deepEqual(await kernel.plugins.invokeAction('fix-me', 'ping', {}), { ok: true })

    assert.equal(list.find((p) => p.id === 'self-heal')?.error?.stage, 'define')
    rmSync(join(healDir, 'broken.flag'))
    await kernel.plugins.enable('self-heal')
    const healed = kernel.plugins.list().find((p) => p.id === 'self-heal')!
    assert.deepEqual([healed.status, healed.error], ['active', undefined])
    assert.deepEqual(await kernel.plugins.invokeAction('self-heal', 'ping', {}), { ok: true })

    const svcFailed = list.find((p) => p.id === 'svc-fail')!
    assert.deepEqual([svcFailed.status, svcFailed.error?.stage], ['failed', 'enable'])
    assert.equal((JSON.parse(readFileSync(configPath, 'utf8')) as { pluginEnabled: Record<string, boolean> }).pluginEnabled['svc-fail'], true)
    rmSync(join(svcFailDir, 'fail.flag'))
    await kernel.plugins.enable('svc-fail')
    assert.equal(kernel.plugins.list().find((p) => p.id === 'svc-fail')?.status, 'active')

    const TRIGGERS = 'builtin:triggers'
    await kernel.plugins.enable(TRIGGERS)
    await kernel.plugins.disable(TRIGGERS)
    await kernel.plugins.enable(TRIGGERS)
    await kernel.plugins.invokeAction(TRIGGERS, 'cron_create', { id: 'daily', schedule: '0 9 * * *', text: 'morning report' })
    await kernel.plugins.invokeAction(TRIGGERS, 'cron_create', { id: 'off', schedule: '0 9 * * *', text: 'x', enabled: false })
    await kernel.plugins.invokeAction(TRIGGERS, 'webhook_create', { id: 'hook1', secret: 'whsec_gov' })
    const inUseErr = await rejectsCode(kernel.plugins.disable(TRIGGERS), 'plugin_in_use', 409)
    assert.deepEqual(((inUseErr.details as { usages: Array<{ kind: string; id: string }> }).usages).map((u) => `${u.kind}:${u.id}`).sort(), ['cron_job:daily', 'webhook_endpoint:hook1'])
    await kernel.plugins.disable(TRIGGERS, { force: true })
    assert.equal(kernel.plugins.list().find((p) => p.id === TRIGGERS)?.enabled, false)
  } finally { await app.close().catch(() => {}) }
})

test('PluginHost 治理：内置严格抛错、手动启用失败、inUse/引用探针/liveTasks 门禁与三态语义', async (t) => {
  const f = makeHostFixture(useTempDir(t, 'helmx-gov-host-'))
  t.onTestFinished(() => f.close())

  await rejectsCode(f.host.register({ id: 'builtin:broken', definePlugin() { throw new Error('defect') } }), 'plugin_registration_failed')
  assert.equal(f.host.list().some((p) => p.id === 'builtin:broken'), false)

  let shouldFail = true
  await f.host.register({ id: 'ext:manual', definePlugin: (ctx) => { ctx.service({ id: 'svc', start() { if (shouldFail) throw new Error('fail') }, stop() {} }) } }, { enabled: false, isolateFailure: true })
  await rejectsCode(f.host.enable('ext:manual'), 'plugin_service_start_failed', 500)
  assert.equal(f.host.list().find((p) => p.id === 'ext:manual')?.status, 'failed')
  shouldFail = false
  await f.host.enable('ext:manual')
  assert.equal(f.host.list().find((p) => p.id === 'ext:manual')?.status, 'active')

  let jobs = [{ id: 'j1', schedule: '0 * * * *' }]
  await f.host.register({ id: 'ext:scheduler', definePlugin: (ctx) => { ctx.service({ id: 'sched', start() {}, stop() {}, inUse: () => jobs.map((j) => ({ kind: 'cron_job', id: j.id, label: `cron job "${j.id}" (${j.schedule})` })) }) } })
  const schedErr = await rejectsCode(f.host.disable('ext:scheduler'), 'plugin_in_use', 409)
  assert.deepEqual((schedErr.details as { usages: unknown }).usages, [{ kind: 'cron_job', id: 'j1', label: 'cron job "j1" (0 * * * *)' }])
  await f.host.disable('ext:scheduler', { force: true })
  await f.host.enable('ext:scheduler')
  jobs = []
  await f.host.disable('ext:scheduler')

  for (const [idx, bad] of (['throw', 'not-array', 'missing-label'] as const).entries()) {
    const id = `ext:bad-inuse-${idx}`
    await f.host.register({ id, definePlugin: (ctx) => { ctx.service({ id: 'svc', start() {}, stop() {}, inUse: () => { if (bad === 'throw') throw new Error('crash'); return (bad === 'not-array' ? 'nope' : [{ kind: 'x', id: 'y' }]) as never } }) } })
    assert.equal(((await rejectsCode(f.host.disable(id), 'plugin_in_use_check_failed', 500)).details as { serviceId: string }).serviceId, 'svc')
  }

  const livePanes = new Set(['win-1'])
  await f.host.register({
    id: 'ext:runtime',
    definePlugin: (ctx) => {
      ctx.provider({ id: 'prov-a', name: 'Prov A', auth: { apiKey: { name: 'k', resolve: async () => undefined } }, getModels: () => [], stream: () => { throw new Error('no') }, streamSimple: () => { throw new Error('no') } } as never)
      ctx.service({ id: 'svc', start() {}, stop() {}, liveTasks: () => [...livePanes].map((p) => `pane:${p}`) })
    },
  })
  await rejectsCode(f.host.disable('ext:runtime', { force: true }), 'plugin_has_live_tasks', 409)
  livePanes.clear()
  f.backend.profileStore.set('writer', { id: 'writer', name: 'writer', model: 'prov-a/some-model' })
  f.backend.conversationStore.push(makeConversation(9, 'prov-a/another'))
  const refErr = await rejectsCode(f.host.disable('ext:runtime'), 'plugin_in_use', 409)
  assert.deepEqual(((refErr.details as { usages: Array<{ kind: string; id: string }> }).usages).map((u) => `${u.kind}:${u.id}`).sort(), ['conversation_model:9', 'profile_model:writer'])
  await f.host.disable('ext:runtime', { force: true })

  await f.host.register({ id: 'ext:dead', definePlugin() { throw new Error('hang') } }, { isolateFailure: true })
  assert.equal(f.host.list().find((p) => p.id === 'ext:dead')?.status, 'failed')
  await f.host.unregister('ext:dead')
  await f.host.register({ id: 'ext:dead', definePlugin: () => {} }, { enabled: false, isolateFailure: true })
  const revived = f.host.list().find((p) => p.id === 'ext:dead')!
  assert.deepEqual([revived.status, revived.error], ['disabled', undefined])
})

test('Hook 隔离契约：turn_settled 隔离单插件抛错/坏返回，before_turn fail-closed，handled 短路', async (t) => {
  const f1 = makeHostFixture(useTempDir(t, 'helmx-gov-hook1-'))
  t.onTestFinished(() => f1.close())
  const seen: Array<{ outcome: string; error?: string }> = []
  await f1.host.register({ id: 'broken-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => { throw new Error('boom') }, { priority: 10 }) } })
  await f1.host.register({ id: 'bad-action-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => ({ action: 'block', reason: 'nope' }) as never, { priority: 5 }) } })
  await f1.host.register({ id: 'transform-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled((p) => ({ action: 'transform', value: { ...p, error: 'transformed-note' } }), { priority: 3 }) } })
  await f1.host.register({ id: 'break-transform', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => ({ action: 'transform', value: { broken: true } as never }), { priority: 2 }) } })
  await f1.host.register({ id: 'good-settler', definePlugin: (ctx) => { ctx.hook.onTurnSettled((p) => { seen.push({ outcome: p.outcome, error: p.error }); return { action: 'continue' } }) } })
  await f1.host.register({ id: 'strict:before', definePlugin: (ctx) => { ctx.hook.onBeforeTurn(() => { throw new Error('before_turn crash') }) } })

  await rejectsCode(f1.host.runHook('before_turn', { conversation: makeConversation(1), inputs: [], tools: [], sections: [], messages: [] }), 'hook_execution_failed', 500)
  const settled = await f1.host.runHook('turn_settled', { conversation: makeConversation(1), inputs: [], outcome: 'failed', settledAt: 100 })
  assert.equal(settled.action, 'transform')
  assert.deepEqual(seen, [{ outcome: 'failed', error: 'transformed-note' }])
  assert.equal(f1.payloads.filter((e) => e.type === 'notification').length, 3)

  const f2 = makeHostFixture(useTempDir(t, 'helmx-gov-hook2-'))
  t.onTestFinished(() => f2.close())
  let downstream = false
  await f2.host.register({ id: 'handled:settle', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => ({ action: 'handled', result: { settled: true } }), { priority: 10 }) } })
  await f2.host.register({ id: 'after:settle', definePlugin: (ctx) => { ctx.hook.onTurnSettled(() => { downstream = true; return { action: 'continue' } }) } })
  assert.deepEqual(await f2.host.runHook('turn_settled', { conversation: makeConversation(1), inputs: [], outcome: 'completed', settledAt: 1 }), { action: 'handled', result: { settled: true } })
  assert.equal(downstream, false)
  await rejectsCode(f2.host.runHook('turn_settled', { conversation: makeConversation(1), inputs: [], outcome: 'weird' as never, settledAt: 1 }), 'invalid_hook_result')
})

test('插件配置分层：磁盘不固化 default、sources 三态溯源、null 重置删除磁盘与机密桶、required 与未知字段校验', async (t) => {
  const dataDir = useTempDir(t, 'helmx-gov-cfg-')
  const credDir = join(dataDir, 'cred')
  mkdirSync(credDir, { recursive: true })
  const store = new HelmxPluginConfigStore({ config: new JsonConfigFile(join(dataDir, 'config.json')), secrets: new CredentialService(credDir) })
  await store.load()
  const base = makeHostFixture(dataDir)
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: base.backend, docs: new MemoryDocStore(), config: store })
  t.onTestFinished(async () => { await host.dispose(); await base.close() })

  await host.register({
    id: 'ext:cfg',
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        timeout: s.integer({ default: 5000 }),
        network: s.optional(s.object({
          url: s.string({ format: 'uri', 'x-helmx': { widget: 'url', placeholder: { en: 'URL', 'zh-CN': '网址' } } }),
          attempts: s.integer({ default: 3, minimum: 1 }),
          enabled: s.optional(s.boolean()),
        })),
        ui: s.object({ theme: s.string(), zoom: s.number({ default: 1 }) }, { default: { theme: 'system' } }),
        flags: s.optional(s.record(s.boolean())),
        tasks: s.optional(s.array(s.object({ name: s.string() }))),
        apiKey: s.optional(s.string({ 'x-helmx': { secret: true } })),
      }))
    },
  })
  assert.deepEqual(host.getConfig('ext:cfg'), { timeout: 5000, ui: { theme: 'system', zoom: 1 } })
  assert.deepEqual(host.getConfigSources('ext:cfg'), {
    timeout: 'default', network: { url: 'unset', attempts: 'unset', enabled: 'unset' },
    ui: { theme: 'default', zoom: 'default' }, flags: 'unset', tasks: 'unset', apiKey: 'unset',
  })
  const catalog = host.listConfigCatalog().find((entry) => entry.pluginId === 'ext:cfg')!
  assert.deepEqual(catalog.fields.find((field) => field.key === 'network.url'), {
    key: 'network.url', path: ['network', 'url'], type: 'string', secret: false, required: true, format: 'uri',
    metadata: { widget: 'url', placeholder: { en: 'URL', 'zh-CN': '网址' } },
  })
  assert.deepEqual(catalog.fields.find((field) => field.key === 'apiKey'), {
    key: 'apiKey', path: ['apiKey'], type: 'string', secret: true, required: false,
  })
  await rejectsCode(host.setConfig('ext:cfg', { network: { attempts: 1 }, apiKey: 'discarded' }), 'validation_error', 400)
  assert.equal(host.getConfig('ext:cfg').apiKey, undefined)

  await host.setConfig('ext:cfg', {
    timeout: 8000, apiKey: 'sk-123', network: { url: 'https://example.test', enabled: true },
    flags: { keep: true, old: true }, tasks: [{ name: 'one' }, { name: 'two' }], ui: { theme: 'light' },
  })
  await Promise.all([
    host.setConfig('ext:cfg', { network: { attempts: 5 }, flags: { keep: false } }),
    host.setConfig('ext:cfg', { network: { enabled: false }, tasks: [{ name: 'new' }] }),
  ])
  const readConfigFile = () => (JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')) as { plugins?: Record<string, unknown> }).plugins?.['ext:cfg']
  const persisted = {
    timeout: 8000, network: { url: 'https://example.test', enabled: false, attempts: 5 },
    flags: { keep: false }, tasks: [{ name: 'new' }], ui: { theme: 'light' },
  }
  assert.deepEqual(readConfigFile(), persisted)
  assert.deepEqual(host.getConfig('ext:cfg'), { ...persisted, ui: { theme: 'light', zoom: 1 }, apiKey: 'sk-123' })
  assert.deepEqual(host.getConfigSources('ext:cfg').network, { url: 'configured', enabled: 'configured', attempts: 'configured' })
  for (const bad of [
    { network: { url: null } }, { network: { hostname: 'unknown' } },
    { tasks: [{ name: 'x', ignored: true }] }, { flags: { keep: null } }, { unknown: null },
    JSON.parse('{"flags":{"__proto__":true}}'), JSON.parse('{"tasks":[{"name":"x","constructor":1}]}'),
  ]) {
    await rejectsCode(host.setConfig('ext:cfg', bad), 'validation_error', 400)
    assert.deepEqual(readConfigFile(), persisted)
  }

  await host.setConfig('ext:cfg', {
    timeout: null, apiKey: null, network: { attempts: null }, ui: { theme: null }, flags: null, tasks: null,
  })
  assert.deepEqual(host.getConfig('ext:cfg'), { timeout: 5000, network: { url: 'https://example.test', attempts: 3, enabled: false }, ui: { theme: 'system', zoom: 1 } })
  assert.deepEqual(host.getConfigSources('ext:cfg').network, { url: 'configured', enabled: 'configured', attempts: 'default' })
  assert.deepEqual(readConfigFile(), { network: { url: 'https://example.test', enabled: false } })
  await host.setConfig('ext:cfg', { network: null })
  assert.deepEqual(host.getConfig('ext:cfg'), { timeout: 5000, ui: { theme: 'system', zoom: 1 } })
  assert.equal(readConfigFile(), undefined)
  assert.equal((JSON.parse(readFileSync(join(credDir, 'credentials.json'), 'utf8')) as { pluginSecrets?: Record<string, unknown> }).pluginSecrets?.['ext:cfg'], undefined)
  assert.deepEqual(host.getConfig('ext:unknown'), {})

  const reqSchema = { type: 'object', additionalProperties: false, required: ['token'], properties: { token: { type: 'string' }, optional: { type: 'string' } } }
  await rejectsCode(store.set('ext:req', {}, reqSchema), 'validation_error', 400)
  await store.set('ext:req', { token: 't1' }, reqSchema)
  assert.equal(store.get('ext:req').token, 't1')
  await host.register({ id: 'ext:enum-cfg', definePlugin(ctx) {
    ctx.configSchema(s.object({
      mode: s.string({ default: 'safe', oneOf: [s.literal('safe', { title: 'Safe' }), s.literal('fast', { title: 'Fast' })] }),
    }))
  } })
  await host.setConfig('ext:enum-cfg', { mode: 'fast' })
  assert.deepEqual(host.getConfig('ext:enum-cfg'), { mode: 'fast' })
  await rejectsCode(host.setConfig('ext:enum-cfg', { mode: 'unknown' }), 'validation_error', 400)

  for (const bad of [{ token: null }, { nope: 'x' }, { token: 42 }]) await rejectsCode(store.set('ext:req', bad, reqSchema), 'validation_error', 400)
})

test('每个内置插件的动态目标、宿主保护入口、独立工具和公开文档都经过资源接入审查', async t => {
  const dataDir = useTempDir(t, 'helmx-access-catalog-')
  const { app, kernel: { plugins } } = await createHubTestApp({ dataDir, cwd: dataDir })
  t.onTestFinished(() => app.close())
  await plugins.enable('builtin:privacy')
  // The capability baseline already locks names and routes. Here a missing resource
  // binding must have an explicit explanation, including for default-off plugins.
  type Review = { host?: string; collection?: string; dynamic?: string; local?: string; tools?: string; docs?: string }
  const reviewed: Record<string, Review> = {
    acp: { collection: 'list', docs: 'acp_runtime acp_turns agents status' },
    btw: { host: 'ask dismiss join keep stop turns', docs: 'btw' },
    changes: { dynamic: 'inspect_workspace inspect_workspace_file' },
    collaboration: {
      host: 'brief_assistant discussion_source publish_reply suggest_discussion',
      collection: 'activity artifacts effects handoff_candidates messages relations topics waits', docs: 'revision scope-directory',
    },
    'context-receipt': { host: 'get history', docs: 'receipt' },
    'follow-up': { host: 'generate' },
    magpie: { docs: 'meta' },
    memory: { collection: 'dream_status search', tools: 'update_memory' },
    mentions: { collection: 'list_artifacts list_conversations list_mentionable list_workspace_files' },
    mermaid: {},
    notes: { host: 'add_vault remove_vault', collection: 'complete_notes search vaults', docs: 'meta' },
    openui: { host: 'present', local: 'validate_spec' },
    plan: { host: 'get handoff handoff_draft set_mode toggle update_draft', tools: 'plan_propose plan_save', docs: 'plan plan-badges' },
    'port-forward': { collection: 'list', docs: 'activity rules runtime' },
    privacy: {},
    projects: { dynamic: 'create', collection: 'complete_projects list', docs: 'directory membership query-revision' },
    'skill-kits': {},
    steps: { host: 'clear dismiss get', tools: 'update_steps', docs: 'steps' },
    swarm: { collection: 'complete_board_members list_groups', docs: 'board-badges board-state index' },
    terminal: { collection: 'complete_terminals list mark_read presets_list prune_exited recent_workspaces', docs: 'preferences presets sessions summary' },
    tiers: { docs: 'meta' },
    title: { host: 'generate' },
    'token-speed': { docs: 'speed' },
    triggers: { collection: 'cron_list run_summaries webhook_list', docs: 'crons_revision webhooks_revision' },
    visual: { local: 'present validate' },
    workflow: {
      dynamic: 'preset_save run run_graph save subagent', collection: 'child_links complete_workflows list mark_read preset_list resume_failed runs task_page',
      tools: 'SubagentWorkflow subagent', docs: 'run-activity run-badges runs runs-signal task-scope',
    },
    worktree: { dynamic: 'worktree_attach_current worktree_detach_current', collection: 'list_worktrees' },
  }
  const actions = plugins.listActions().filter(a => a.pluginId.startsWith('builtin:'))
  const manifests = plugins.listManifests()
  assert.deepEqual(manifests.map(m => m.id).sort(), Object.keys(reviewed).map(id => `builtin:${id}`).sort())
  assert.deepEqual(actions.filter(a => a.stable).map(a => `${a.pluginId}.${a.id}`).sort(), ['builtin:notes.read_text', 'builtin:notes.save'])
  for (const m of manifests) {
    assert.equal(m.status, 'active', m.id)
    const { host, collection, dynamic, local, tools, docs } = reviewed[m.id.slice('builtin:'.length)]!
    const unbound = actions.filter(a => a.pluginId === m.id && !a.resource).map(a => a.id).sort()
    assert.deepEqual(unbound, [host, collection, dynamic, local].flatMap(ids => ids?.split(' ') ?? []).sort(), m.id)
    assert.equal(m.docs.map(d => d.name).sort().join(' '), docs ?? '', m.id)
    assert.equal(m.tools.filter(t => t.sourceKind !== 'action').map(t => t.name).sort().join(' '), tools ?? '', m.id)
  }
  assert.equal(actions.length, 218)
})

test('createHelmx 全部内置插件的只读契约投影完整暴露 presentationMetaSchema', async (t) => {
  const dataDir = useTempDir(t, 'helmx-hub-manifests-')
  const { app, kernel } = await createHubTestApp({ dataDir, cwd: dataDir })
  try {
    assert.deepEqual(kernel.plugins.list().filter(p => p.required).map(p => p.id), ['builtin:projects'])
    const all = kernel.plugins.listManifests()
    assert.equal(all.length, 27)
    assert.deepEqual(all.filter(m => m.status !== 'active').map(m => [m.id, m.status]), [['builtin:privacy', 'disabled']])
    assert.ok(all.every(m => m.id.startsWith('builtin:')))
    const get = (id: string) => kernel.plugins.getManifest(id)
    const docFlags = (id: string, name: string) => { const d = get(id).docs.find((x) => x.name === name); return d ? [d.durable, d.public] : undefined }
    const act = (id: string, aid: string) => get(id).actions.find((a) => a.id === aid)
    const uiSpec = (id: string, surface: string, specId?: string) => get(id).ui.find((u) => u.surface === surface && (specId === undefined || u.spec.id === specId))?.spec

    assert.ok(['subagent', 'SubagentWorkflow'].every((n) => get('builtin:workflow').tools.some((x) => x.name === n && x.presentationMetaSchema !== undefined)))

    const swarm = get('builtin:swarm')
    assert.ok(swarm.tools.length === 10 && swarm.tools.every((x) => x.sourceKind === 'action' && x.presentationMetaSchema !== undefined))
    assert.equal(act('builtin:swarm', 'complete_board_members')?.visibility, 'public')

    assert.ok(get('builtin:worktree').tools.some((x) => x.name === 'cleanup_worktree' && x.sourceKind === 'action' && x.qualifiedId === 'builtin:worktree.cleanup_worktree' && x.presentationMetaSchema !== undefined))
    assert.deepEqual([act('builtin:worktree', 'cleanup_worktree')?.toolName, act('builtin:worktree', 'acquire_worktree')?.visibility, act('builtin:worktree', 'release_worktree_hold')?.visibility], ['cleanup_worktree', 'internal', 'internal'])

    assert.deepEqual([act('builtin:tiers', 'replace')?.visibility, get('builtin:tiers').tools.length], ['public', 0])
    assert.deepEqual([act('builtin:title', 'generate')?.exposeToPrompt, uiSpec('builtin:title', 'commandPalette')?.slash], [false, 'title'])
    const followUp = act('builtin:follow-up', 'generate')
    assert.deepEqual([followUp?.visibility, followUp?.exposeToPrompt, followUp?.readOnly, get('builtin:follow-up').tools.length], ['public', false, true, 0])
    assert.deepEqual(uiSpec('builtin:follow-up', 'plugin.slot')?.client, { module: 'client.tsx', export: 'FollowUpSuggestions' })

    assert.ok(['plan_save', 'plan_propose'].every((n) => get('builtin:plan').tools.some((x) => x.name === n && x.presentationMetaSchema !== undefined)))
    for (const aid of ['toggle', 'set_mode', 'get']) assert.equal(act('builtin:plan', aid)?.exposeToPrompt, false)
    const handoff = act('builtin:plan', 'handoff')
    assert.deepEqual([handoff?.visibility, handoff?.exposeToPrompt, handoff?.idempotent, handoff?.cli?.command], ['public', false, false, ['plan', 'handoff']])
    // `/handoff` binds the side-effect-free draft action: without the plugin client the host fallback never creates a conversation.
    const handoffDraft = act('builtin:plan', 'handoff_draft')
    assert.deepEqual([handoffDraft?.visibility, handoffDraft?.exposeToPrompt, handoffDraft?.idempotent, handoffDraft?.cli?.command], ['public', false, true, undefined])
    assert.equal(uiSpec('builtin:plan', 'commandPalette', 'toggle-plan')?.slash, 'plan')
    const hCmd = uiSpec('builtin:plan', 'commandPalette', 'handoff')
    assert.deepEqual([hCmd?.slash, hCmd?.acceptsArgs, hCmd?.argField, hCmd?.actionId, hCmd?.requiresClient, uiSpec('builtin:plan', 'workbench.panel')?.id], ['handoff', true, 'args', 'handoff_draft', true, 'plan'])

    assert.ok(get('builtin:steps').tools.some((x) => x.name === 'update_steps' && x.presentationMetaSchema !== undefined))
    assert.deepEqual([act('builtin:steps', 'get')?.exposeToPrompt, act('builtin:steps', 'clear')?.exposeToPrompt, act('builtin:steps', 'dismiss')?.visibility], [false, false, 'public'])
    assert.deepEqual([uiSpec('builtin:steps', 'plugin.slot')?.target, uiSpec('builtin:steps', 'tool.view')?.id, uiSpec('builtin:steps', 'tool.view')?.placement], ['builtin:composer/dock', 'steps-tool-row', 'log'])

    assert.deepEqual(['bindings', 'rules', 'runtime'].map(name => docFlags('builtin:port-forward', name)), [undefined, [false, true], [false, true]])
    assert.ok(get('builtin:port-forward').actions.every((a) => a.exposeToPrompt === false))
    // Port forwarding keeps one screen entry plus the Nodes-center detail section; its summary settings panel duplicated "Open view".
    assert.deepEqual([uiSpec('builtin:port-forward', 'screen')?.id, uiSpec('builtin:port-forward', 'sidebar.item')?.id, uiSpec('builtin:port-forward', 'settings.panel'), uiSpec('builtin:port-forward', 'plugin.slot')?.target], ['main', 'port-forward-manager', undefined, 'builtin:node/detail-section'])

    const changes = get('builtin:changes')
    assert.deepEqual([uiSpec('builtin:changes', 'sidebar.item'), uiSpec('builtin:changes', 'screen')?.id, uiSpec('builtin:changes', 'workbench.panel')?.id, changes.ui.filter((u) => u.surface === 'plugin.slot').length], [undefined, 'inspector', 'changes', 4])
    assert.deepEqual([act('builtin:changes', 'inspect_workspace')?.idempotent, act('builtin:changes', 'inspect_workspace_file')?.idempotent], [true, true])

    const work = get('builtin:collaboration')
    assert.equal(uiSpec(changes.id, 'plugin.slot', 'report-changes')?.target, `${work.id}/result-changes`)
    assert.deepEqual(docFlags(work.id, 'revision'), [false, true])
    assert.ok(work.actions.every(a => a.visibility === 'public'))
    for (const action of ['suggest_discussion', 'send']) {
      assert.ok(work.tools.some(tool => tool.name === `collaboration_${action}` && tool.presentationMetaSchema !== undefined))
      assert.equal(uiSpec(work.id, 'tool.view', action === 'suggest_discussion' ? 'discussion' : action)?.actionId, action)
    }
    const projects = get('builtin:projects')
    assert.deepEqual(docFlags(projects.id, 'directory'), [false, true])
    assert.deepEqual(docFlags(projects.id, 'membership'), [true, true])
    assert.deepEqual(uiSpec(projects.id, 'workbench.panel')?.visibleFor, { sessionDoc: 'membership', membershipField: 'projectId' })
    assert.equal(uiSpec(projects.id, 'screen')?.id, 'projects')
    assert.equal(uiSpec(projects.id, 'plugin.slot', 'project-reference-preview')?.target, 'builtin:preview/reference')
    assert.ok(projects.actions.every(a => a.visibility === 'public'))
    assert.equal(uiSpec('builtin:memory', 'plugin.slot', 'project-memory-section')?.target, 'builtin:projects/memory')

    const notes = get('builtin:notes')
    assert.deepEqual([docFlags('builtin:notes', 'meta'), docFlags('builtin:notes', 'sources'), notes.tools.length], [[false, true], undefined, 0])
    assert.deepEqual(notes.actions.map((a) => a.id).sort(), ['add_vault', 'capture_conversation', 'complete_notes', 'create', 'create_folder', 'delete', 'delete_asset', 'delete_folder', 'download_asset', 'edit', 'grep', 'history', 'import', 'import_asset', 'index', 'init_git', 'list_assets', 'read', 'read_text', 'remove_vault', 'rename', 'rename_folder', 'revision', 'save', 'search', 'update_vault', 'vaults', 'watch'])
    assert.ok(notes.actions.every((a) => a.visibility === 'public' && a.exposeToPrompt === false && a.cli?.command?.[0] === 'notes'))
    for (const id of ['read_text', 'grep']) assert.equal(act('builtin:notes', id)?.readOnly, true)
    for (const id of ['vaults', 'complete_notes', 'index', 'search', 'read', 'history', 'revision', 'list_assets', 'watch']) assert.equal(act('builtin:notes', id)?.idempotent, true)
    for (const id of ['add_vault', 'update_vault', 'remove_vault', 'create', 'save', 'delete', 'capture_conversation', 'init_git', 'import', 'import_asset', 'delete_asset', 'download_asset']) assert.equal(act('builtin:notes', id)?.idempotent, false)
    assert.deepEqual([uiSpec('builtin:notes', 'screen')?.id, uiSpec('builtin:notes', 'composer.completer')?.id, notes.ui.filter((u) => u.surface === 'sidebar.item').length], ['library', 'note-references', 2])
    assert.deepEqual(notes.ui.filter((u) => u.surface === 'plugin.slot').map((u) => [u.spec.id, u.spec.target]), [
      ['notes-answer-actions', 'builtin:conversation/answer-actions'], ['notes-capture-menu-item', 'builtin:conversation/header'], ['notes-picker', 'builtin:notes/picker'],
      ['notes-preview-save-button', 'builtin:preview/toolbar'], ['notes-profile-picker', 'builtin:profile/resource-picker'], ['notes-reference-preview', 'builtin:preview/reference'],
    ])
    assert.deepEqual(notes.ui.filter((u) => u.surface === 'commandPalette').map((u) => u.spec.id), ['ask-ai-note', 'capture-conversation', 'create-note', 'edit-note', 'new-note', 'note-history', 'open-assistant', 'open-library', 'view-all-notes', 'view-inbox'])
    const capCmd = uiSpec('builtin:notes', 'commandPalette', 'capture-conversation')
    assert.deepEqual([capCmd?.slash, capCmd?.acceptsArgs, capCmd?.argField, capCmd?.actionId, notes.configFields?.map((f) => f.key)], ['capture', true, 'hint', 'capture_conversation', ['vaultDir', 'vaultNodeId']])

    const receipt = get('builtin:context-receipt')
    assert.deepEqual([receipt.tools.length, docFlags('builtin:context-receipt', 'receipt'), receipt.actions.map((a) => a.id).sort(), uiSpec('builtin:context-receipt', 'plugin.slot')?.target], [0, [false, true], ['get', 'history'], 'builtin:composer/status'])
    assert.ok(receipt.actions.every((a) => a.visibility === 'public' && a.exposeToPrompt === false && a.idempotent === true))

    const btw = get('builtin:btw')
    assert.deepEqual([btw.tools.length, docFlags('builtin:btw', 'btw'), btw.actions.map((a) => a.id).sort()], [0, [false, true], ['ask', 'dismiss', 'join', 'keep', 'stop', 'turns']])
    assert.ok(btw.actions.every((a) => a.visibility === 'public' && a.exposeToPrompt === false && a.cli?.command?.[0] === 'btw'))
    const btwCmd = uiSpec('builtin:btw', 'commandPalette')
    assert.deepEqual([btwCmd?.slash, btwCmd?.acceptsArgs, btwCmd?.argField, btwCmd?.actionId, uiSpec('builtin:btw', 'plugin.slot')?.target, uiSpec('builtin:btw', 'timeline.renderer')?.id], ['btw', true, 'question', 'ask', 'builtin:composer/dock', 'btw-join-report'])

    const term = get('builtin:terminal')
    assert.deepEqual([term.tools.length, docFlags('builtin:terminal', 'identity'), docFlags('builtin:terminal', 'sessions'), docFlags('builtin:terminal', 'presets'), docFlags('builtin:terminal', 'preferences'), docFlags('builtin:terminal', 'summary')], [0, undefined, [true, true], [true, true], [true, true], [false, true]])
    assert.deepEqual(term.actions.map((a) => a.id).sort(), ['clear', 'close', 'complete_terminals', 'create', 'duplicate', 'list', 'list_workspace_files', 'mark_read', 'preferences_get', 'preferences_save', 'preset_delete', 'preset_models', 'preset_save', 'presets_list', 'probe_node', 'prune_exited', 'read', 'recent_workspaces', 'redraw', 'rename', 'resize', 'restart', 'resync', 'send', 'upload_attachment', 'wait'])
    assert.ok(term.actions.every((a) => a.visibility === 'public' && a.exposeToPrompt === false && a.cli?.command?.[0] === 'terminal'))
    for (const id of ['list', 'probe_node', 'read', 'wait', 'presets_list', 'preset_models', 'list_workspace_files', 'mark_read', 'complete_terminals', 'preferences_get', 'recent_workspaces']) assert.equal(act('builtin:terminal', id)?.idempotent, true)
    for (const id of ['create', 'duplicate', 'send', 'restart', 'rename', 'close', 'preset_save', 'preset_delete', 'preferences_save', 'redraw', 'resize', 'resync', 'upload_attachment']) assert.equal(act('builtin:terminal', id)?.idempotent, false)
    assert.deepEqual([uiSpec('builtin:terminal', 'sidebar.item')?.id, uiSpec('builtin:terminal', 'screen')?.id, uiSpec('builtin:terminal', 'workbench.panel')?.id, uiSpec('builtin:terminal', 'plugin.slot')?.target, uiSpec('builtin:terminal', 'settings.panel')?.id, uiSpec('builtin:terminal', 'composer.completer')?.id], ['terminal', 'workspace', 'terminal', 'builtin:node/detail-section', 'terminal-settings', 'terminal-references'])
    assert.deepEqual(term.ui.filter((u) => u.surface === 'commandPalette').map((u) => u.spec.id), ['clear-terminal', 'new-terminal', 'next-attention-terminal', 'open-macros', 'search-terminal', 'toggle-sendbox'])
  } finally { await app.close() }
})
