/** Default-disabled plugin registration, enable/disable state persistence, dual-failure diagnostics, and `liveTasks` keep-alive gate. */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { JsonConfigFile } from '@helmx/env-io'
import { CredentialService } from '@helmx/platform'
import { HelmxPluginConfigStore } from '../src/runtime/plugin-config-store.js'
import type { PluginSecretStore } from '../src/platform-ports.js'
import type { PluginDefinition } from '@helmx/protocol'
import { useTempDir } from './helpers.js'
import {
  makeTestPlugin,
  MemoryToggleStore,
  servicePlugin,
  changedPayloadsOf,
  makeInput,
  openTestPluginHost,
} from './helpers/plugin-fixture.js'

test('required registration overrides activation preferences and rejects all disable and removal paths without losing resources', async t => {
  const id = 'builtin:essential'
  const store = new MemoryToggleStore()
  store.enabled.set(id, false)
  const { host, events, eventPayloads } = await openTestPluginHost(t, { config: store })
  const log: string[] = []
  const plugin = servicePlugin(id, { onStart: () => log.push('start'), onStop: () => log.push('stop') })
  const options = { required: true, enabled: false, isolateFailure: true }
  const registering = host.register({ ...plugin, enabledByDefault: false }, options)
  options.required = false
  await registering
  await host.enable(id)
  await host.setConfig(id, { endpoint: 'local' })
  assert.deepEqual(changedPayloadsOf(eventPayloads).map(({ plugin }) => plugin.required), [true, true])
  assert.equal(Object.hasOwn(host.getManifest(id), 'required'), false)
  const manager = host.managementHost()
  for (const operation of [
    () => host.disable(id), () => host.disable(id, { force: true }), () => host.unregister(id),
    () => manager.unregister(id, { force: true, skipInUse: true }), () => manager.purgePluginPersistentData(id),
  ]) await rejectsCode(operation, 'plugin_required', 409, id)
  assert.partialDeepStrictEqual(host.get(id), { required: true, enabled: true, status: 'active', publicConfig: { endpoint: 'local' } })
  assert.deepEqual(await host.invokeAction(id, 'ping', {}), { ok: true })
  assert.deepEqual(log, ['start'])
  assert.equal(store.enabled.get(id), false)
  assert.equal(events.includes(`release:${id}:7`), false)
  await host.stop()
  await host.dispose()
  assert.deepEqual(log, ['start', 'stop'])
  assert.equal(events.filter(event => event === `release:${id}:7`).length, 1)
})

test('eager required plugin startup cannot be isolated and reports the failing service stage', async t => {
  const { host } = await openTestPluginHost(t)
  const id = 'builtin:critical'
  const plugin = servicePlugin(id, { onStart() { throw new Error('bad state') } })
  const error = await rejectsCode(host.register(plugin, { required: true, isolateFailure: true }), 'required_plugin_failed', 500)
  assert.partialDeepStrictEqual(error.details, { pluginId: id, stage: 'start' })
  assert.match(error.message, /builtin:critical.*start.*bad state/)
  assert.equal(host.get(id), undefined)
})

test('definitions, external registration and plugin config cannot confer required status', async t => {
  const store = new MemoryToggleStore()
  const { host } = await openTestPluginHost(t, { config: store })
  const external = makeTestPlugin('external')
  const manager = host.managementHost()
  const forged = { required: true, enabled: true }
  await rejectsCode(host.register(external, forged), 'invalid_plugin_definition', 400)
  await rejectsCode(manager.register(external, forged), 'invalid_plugin_definition', 400)
  await rejectsCode(manager.register(makeTestPlugin('builtin:fake')), 'invalid_plugin_definition', 400)
  const selfDeclared = { ...external, required: true }
  await rejectsCode(manager.register(selfDeclared), 'invalid_plugin_definition', 400)
  await manager.register(external)
  await host.setConfig(external.id, { required: true })
  assert.equal(host.get(external.id)?.required, undefined)
  await host.disable(external.id)
  assert.equal(store.enabled.get(external.id), false)
})

test('enabled:false registration keeps configSchema without starting services, exposing UI, or keeping old ctx', async (t) => {
  const { host, events, eventPayloads } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: new MemoryToggleStore() })
  const started: string[] = []

  await host.register(servicePlugin('builtin:herdr', { onStart: () => started.push('start') }), { enabled: false })
  assert.deepEqual(started, [])
  const summary = host.get('builtin:herdr')!
  assert.equal(summary.enabled, false)
  assert.deepEqual(summary.hooks, [])
  assert.deepEqual(summary.actions, [])
  assert.deepEqual(summary.tools, [])
  assert.deepEqual(host.listUi(), [])
  assert.deepEqual(host.listRoutes(), [])
  await rejectsCode(() => host.invokeAction('builtin:herdr', 'ping', {}), 'plugin_disabled')
  assert.equal((await host.runHook('input', makeInput({ input: { id: 'i1', text: 'x', origin: 'human', createdAt: 1 } }))).action, 'continue')
  assert.equal((host.getConfigSchema('builtin:herdr')['properties'] as Record<string, { type: string }>).endpoint?.type, 'string')
  assert.ok(events.includes('release:builtin:herdr:7'))

  const changed = changedPayloadsOf(eventPayloads)
  assert.equal(changed.length, 1)
  assert.equal(changed[0]!.plugin.id, 'builtin:herdr')
  assert.equal(changed[0]!.plugin.enabled, false)
  assert.deepEqual(changed[0]!.ui, [])

  let stolen!: Parameters<PluginDefinition['definePlugin']>[0]
  await host.register({ id: 'probe:ctx', definePlugin: (ctx) => { stolen = ctx } })
  await host.disable('probe:ctx')
  throwsCode(() => stolen.configSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } }), 'plugin_context_closed')
})

test('setConfig while disabled takes effect on enable; disable clears capabilities while keeping configSchema', async (t) => {
  const store = new MemoryToggleStore()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: store })
  const started: string[] = []
  let configSeenInDefine: Record<string, unknown> | undefined

  await host.register(makeTestPlugin('builtin:herdr', (ctx) => {
    ctx.configSchema({ type: 'object', additionalProperties: false, required: ['endpoint'], properties: { endpoint: { type: 'string', 'x-helmx': { title: 'Endpoint' } } } })
    ctx.ui.sidebarItem({ id: 'nav', label: 'Navigation' })
    configSeenInDefine = ctx.getConfig()
    ctx.service({ id: 'daemon', start: () => { started.push('start') }, stop: () => { started.push('stop') } })
  }), { enabled: false })

  assert.equal((host.getConfigSchema('builtin:herdr')['properties'] as Record<string, { type: string }>).endpoint?.type, 'string')
  await host.setConfig('builtin:herdr', { endpoint: 'unix:///tmp/herdr.sock' })
  assert.equal(store.get('builtin:herdr')['endpoint'], 'unix:///tmp/herdr.sock')

  await host.enable('builtin:herdr')
  assert.deepEqual(started, ['start'])
  assert.equal(configSeenInDefine!['endpoint'], 'unix:///tmp/herdr.sock')
  assert.equal(host.get('builtin:herdr')!.enabled, true)
  assert.equal(host.listUi().length, 1)
  assert.equal(store.enabled.get('builtin:herdr'), true)

  await host.disable('builtin:herdr')
  assert.equal(host.get('builtin:herdr')!.enabled, false)
  assert.deepEqual(host.listUi(), [])
  assert.deepEqual(host.listRoutes(), [])
  assert.equal((host.getConfigSchema('builtin:herdr')['properties'] as Record<string, { type: string }>).endpoint?.type, 'string')
  await host.setConfig('builtin:herdr', { endpoint: 'unix:///tmp/other.sock' })
  assert.equal(store.enabled.get('builtin:herdr'), false)
})

test('toggle state persists across restarts and overrides defaults; unpersisted register writes nothing', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-plugin-toggle-')
  const store = new MemoryToggleStore()

  const id = 'builtin:herdr'
  const start = async (enabled: false | undefined, expected: boolean) => {
    const { host } = await openTestPluginHost(t, { dataDir, config: store })
    const started: string[] = []
    await host.register(servicePlugin(id, { onStart: () => started.push('start') }), { enabled })
    assert.equal(host.get(id)!.enabled, expected)
    assert.deepEqual(started, expected ? ['start'] : [])
    return host
  }
  const h1 = await start(false, false)
  await h1.enable(id)
  assert.equal(store.enabled.get(id), true)
  const h2 = await start(false, true)
  await h2.disable(id)
  const h3 = await start(undefined, false)
  await h3.register(servicePlugin('p:fresh'))
  assert.equal(h3.get('p:fresh')!.enabled, true)
  assert.equal(store.enabled.has('p:fresh'), false)

  const { host: bare } = await openTestPluginHost(t, { dataDir })
  await bare.register(servicePlugin('p:bare'), { enabled: false })
  assert.equal(bare.get('p:bare')!.enabled, false)
  await bare.enable('p:bare')
  await bare.disable('p:bare')
  assert.equal(bare.get('p:bare')!.enabled, false)
})

test('HelmxPluginConfigStore: persists pluginEnabled separately, validates corrupt/non-boolean, and keeps mirror sync on secret failure', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-plugin-toggle-')
  const credDir = join(dataDir, 'cred')
  mkdirSync(credDir, { recursive: true })
  const configPath = join(dataDir, 'config.json')
  const openStore = () => new HelmxPluginConfigStore({ config: new JsonConfigFile(configPath), secrets: new CredentialService(credDir) })

  // Validation error before writing disk
  const s0 = openStore()
  await s0.load()
  await rejectsCode(s0.setEnabled('p:x', 'true' as unknown as boolean), 'validation_error', 400)
  assert.equal(existsSync(configPath), false)
  assert.equal(s0.getEnabled('builtin:herdr'), undefined)

  // Persists pluginEnabled separately from plugins config and survives reload
  await s0.setEnabled('builtin:herdr', false)
  await s0.setEnabled('builtin:mentions', true)
  await s0.set('builtin:herdr', { endpoint: 'unix:///x' }, { type: 'object', additionalProperties: false, properties: { endpoint: { type: 'string' } } })
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  assert.deepEqual(raw['pluginEnabled'], { 'builtin:herdr': false, 'builtin:mentions': true })
  assert.deepEqual(raw['plugins'], { 'builtin:herdr': { endpoint: 'unix:///x' } })

  const s1 = openStore()
  await s1.load()
  assert.equal(s1.getEnabled('builtin:herdr'), false)
  assert.equal(s1.getEnabled('builtin:mentions'), true)
  assert.equal(s1.getEnabled('p:unknown'), undefined)
  assert.equal(s1.get('builtin:herdr')['endpoint'], 'unix:///x')

  // Corrupt pluginEnabled shapes fail explicitly
  for (const bad of [{ pluginEnabled: ['nope'] }, { pluginEnabled: { 'builtin:herdr': 'yes' } }]) {
    writeFileSync(configPath, JSON.stringify(bad), 'utf8')
    await rejectsCode(openStore().load(), 'config_corrupt')
  }

  // Failing secret step never leaves plain mirror behind disk or drops existing secret on failed delete
  const dataDir2 = await useTempDir(t, 'helmx-plugin-toggle-sec-')
  const credDir2 = join(dataDir2, 'cred')
  mkdirSync(credDir2, { recursive: true })
  const credentials = new CredentialService(credDir2)
  let failSecretWrites = true
  const secrets: PluginSecretStore = {
    listPluginSecrets: () => credentials.listPluginSecrets(),
    getPluginSecret: (p, k) => credentials.getPluginSecret(p, k),
    setPluginSecret: async (p, k, v) => { if (failSecretWrites) throw new Error('credentials store offline'); await credentials.setPluginSecret(p, k, v) },
    deletePluginSecret: async (p, k) => { if (failSecretWrites) throw new Error('credentials store offline'); await credentials.deletePluginSecret(p, k) },
    deletePluginSecrets: (p) => credentials.deletePluginSecrets(p),
  }
  const cfgPath2 = join(dataDir2, 'config.json')
  const secStore = new HelmxPluginConfigStore({ config: new JsonConfigFile(cfgPath2), secrets })
  await secStore.load()
  const schema = { type: 'object', additionalProperties: false, properties: { endpoint: { type: 'string' }, apiKey: { type: 'string', 'x-helmx': { secret: true } } } }

  await assert.rejects(secStore.set('p:x', { endpoint: 'https://new.example', apiKey: 'k-1' }, schema), /credentials store offline/)
  assert.equal((JSON.parse(readFileSync(cfgPath2, 'utf8')) as { plugins: Record<string, Record<string, unknown>> }).plugins['p:x']?.endpoint, 'https://new.example')
  assert.equal(secStore.get('p:x').endpoint, 'https://new.example')

  failSecretWrites = false
  await secStore.set('p:x', { endpoint: 'https://new.example', apiKey: 'k-1' }, schema)
  assert.equal(secStore.get('p:x').apiKey, 'k-1')
  failSecretWrites = true
  await assert.rejects(secStore.set('p:x', { apiKey: null }, schema), /credentials store offline/)
  assert.equal(secStore.get('p:x').apiKey, 'k-1')
  failSecretWrites = false
  await secStore.set('p:x', { apiKey: null }, schema)
  assert.equal(secStore.get('p:x').apiKey, undefined)
})

for (const [operation, failure, stopFails, code] of [
  ['disable', 'read-only disk', false, 'plugin_enabled_persist_failed'],
  ['disable', 'disk full', true, 'plugin_service_stop_failed'],
  ['enable', 'network disconnected', false, 'plugin_enabled_persist_failed'],
] as const) {
  test(`${operation} persistence failure (${failure}) reports the actual state and preserves diagnostics`, async t => {
    const id = 'builtin:herdr'
    const config = new MemoryToggleStore()
    const { host, eventPayloads } = await openTestPluginHost(t, { config })
    const fault = new Error(failure)
    if (operation === 'disable') config.failSetEnabled = fault
    await host.register(servicePlugin(id, { onStop() { if (stopFails) throw new Error('svc crashed') } }), { enabled: operation === 'disable' })
    if (operation === 'enable') config.failSetEnabled = fault
    const before = changedPayloadsOf(eventPayloads).length
    const err = await rejectsCode(host[operation](id), code, 500, stopFails ? undefined : failure)
    const changed = changedPayloadsOf(eventPayloads)
    const summary = host.get(id)!
    assert.equal(summary.enabled, false)
    assert.deepEqual(host.listUi(), [])
    assert.equal(changed.length, before + 1)
    assert.deepEqual(changed.at(-1), { type: 'plugin.changed', plugin: summary, ui: [] })
    assert.ok(JSON.stringify(err.details).includes(failure))
    if (stopFails) {
      assert.deepEqual((err.details as { stopErrors: unknown }).stopErrors, [
        { serviceId: 'daemon', error: { name: 'Error', message: 'svc crashed' } },
      ])
    }
    if (operation === 'enable') {
      assert.equal(summary.status, 'failed')
      assert.equal(summary.error?.stage, 'enable')
      assert.ok(summary.error.message.includes(failure))
      config.failSetEnabled = undefined
      await host.enable(id)
      const recovered = host.get(id)!
      assert.deepEqual([recovered.enabled, recovered.status, recovered.error, config.enabled.get(id)], [true, 'active', undefined, true])
    }
  })
}

test('liveTasks gate: blocks disable/unregister until drained, rejects throws/invalid output, validates spec, skips unstarted', async (t) => {
  const store = new MemoryToggleStore()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: store })
  const panes = new Set<string>(['win-1'])
  await host.register(servicePlugin('builtin:herdr', { liveTasks: () => [...panes].map((p) => `pane:${p}`) }))

  for (const method of ['disable', 'unregister'] as const) {
    const error = await rejectsCode(host[method]('builtin:herdr'), 'plugin_has_live_tasks', 409)
    assert.deepEqual(error.details, { pluginId: 'builtin:herdr', activeTasks: ['pane:win-1'] })
    assert.equal(host.get('builtin:herdr')!.enabled, true)
    assert.equal(store.enabled.has('builtin:herdr'), false)
  }

  panes.clear()
  await host.disable('builtin:herdr')
  assert.equal(host.get('builtin:herdr')!.enabled, false)
  assert.equal(store.enabled.get('builtin:herdr'), false)

  // Throws and invalid return types reject 500 plugin_live_tasks_check_failed without mutating state
  const { host: hThrow } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-' })
  await hThrow.register(servicePlugin('builtin:herdr', { liveTasks: () => { throw new Error('tracker callback crashed') } }))
  const eThrow = await rejectsCode(() => hThrow.disable('builtin:herdr'), 'plugin_live_tasks_check_failed', 500)
  assert.deepEqual(
    [(eThrow.details as { serviceId: string; error: { message: string } }).serviceId, (eThrow.details as { error: { message: string } }).error.message],
    ['daemon', 'tracker callback crashed'],
  )
  assert.equal(hThrow.get('builtin:herdr')!.enabled, true)

  const { host: hBadRet } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-' })
  await hBadRet.register(servicePlugin('builtin:herdr', { liveTasks: (() => ['ok', 42]) as unknown as () => string[] }))
  await rejectsCode(() => hBadRet.disable('builtin:herdr'), 'plugin_live_tasks_check_failed')

  // Non-function liveTasks rejects at registration; disabled registration skips liveTasks gate
  await rejectsCode(
    hBadRet.register(makeTestPlugin('p:bad', (ctx) => { ctx.service({ id: 'svc', start: () => {}, stop: () => {}, liveTasks: 'not-a-fn' as unknown as () => string[] }) })),
    'invalid_service_spec',
  )
  assert.equal(hBadRet.get('p:bad'), undefined)

  await hBadRet.register(servicePlugin('p:off', { liveTasks: () => ['ghost'] }), { enabled: false })
  assert.equal(hBadRet.get('p:off')!.enabled, false)
})

test('epoch cycle expiration on disabled register/re-enable and definePlugin throw rollback', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: new MemoryToggleStore() })
  let stolen!: Parameters<PluginDefinition['definePlugin']>[0]
  await host.register({ id: 'builtin:herdr', definePlugin: (ctx) => { stolen = ctx; ctx.configSchema({ type: 'object', additionalProperties: false, properties: { endpoint: { type: 'string' } } }) } }, { enabled: false })
  throwsCode(() => stolen.configSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } }), 'plugin_context_closed')

  await host.enable('builtin:herdr')
  assert.equal(host.get('builtin:herdr')!.enabled, true)
  await host.disable('builtin:herdr')
  throwsCode(
    () => stolen.action({ id: 'x', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({}) }),
    'plugin_context_closed',
  )

  const bad: PluginDefinition = { id: 'p:boom', definePlugin: () => { throw new Error('define crash') } }
  await rejectsCode(() => host.register(bad, { enabled: false }), 'plugin_registration_failed')
  await rejectsCode(() => host.register(bad), 'plugin_registration_failed')
  assert.equal(host.get('p:boom'), undefined)
})
