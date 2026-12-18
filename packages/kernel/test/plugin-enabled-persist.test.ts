/** Default-disabled plugin registration, enable/disable state persistence, dual-failure diagnostics, and `liveTasks` keep-alive gate. */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { JsonConfigFile } from '@helmx/env-io'
import { CredentialService } from '@helmx/platform'
import { HelmxPluginConfigStore } from '../src/runtime/plugin-config-store.js'
import type { PluginSecretStore } from '../src/platform-ports.js'
import type { PluginDefinition } from '@helmx/protocol'
import type { PluginConfigStore } from '../src/plugins/index.js'
import { useTempDir } from './helpers.js'
import {
  changedPayloadsOf,
  createTestPluginHost,
  makeInput,
  openTestPluginHost,
  rejectsCode,
  throwsCode,
} from './helpers/plugin-fixture.js'

class MemoryToggleStore implements PluginConfigStore {
  enabled = new Map<string, boolean>()
  configs = new Map<string, Record<string, unknown>>()
  failSetEnabled: Error | undefined
  get(pluginId: string): Record<string, unknown> { return { ...(this.configs.get(pluginId) ?? {}) } }
  set(pluginId: string, value: Record<string, unknown>): void { this.configs.set(pluginId, { ...value }) }
  getEnabled(pluginId: string): boolean | undefined { return this.enabled.get(pluginId) }
  async setEnabled(pluginId: string, on: boolean): Promise<void> {
    if (this.failSetEnabled) throw this.failSetEnabled
    this.enabled.set(pluginId, on)
  }
}

function servicePlugin(id: string, opts: { onStart?: () => void; onStop?: () => void; liveTasks?: () => string[] } = {}): PluginDefinition {
  return {
    id,
    definePlugin: (ctx) => {
      ctx.configSchema({ type: 'object', additionalProperties: false, properties: { endpoint: { type: 'string', 'x-helmx': { title: 'Endpoint' } } } })
      ctx.ui.sidebarItem({ id: 'nav', label: 'Navigation' })
      ctx.hook.onInput(() => ({ action: 'continue' as const }))
      ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) })
      void ctx.host.manageConversation(7)
      ctx.service({
        id: 'daemon',
        start: () => opts.onStart?.(),
        stop: () => opts.onStop?.(),
        ...(opts.liveTasks ? { liveTasks: opts.liveTasks } : {}),
      })
    },
  }
}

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

  await host.register({
    id: 'builtin:herdr',
    definePlugin: (ctx) => {
      ctx.configSchema({ type: 'object', additionalProperties: false, required: ['endpoint'], properties: { endpoint: { type: 'string', 'x-helmx': { title: 'Endpoint' } } } })
      ctx.ui.sidebarItem({ id: 'nav', label: 'Navigation' })
      configSeenInDefine = ctx.getConfig()
      ctx.service({ id: 'daemon', start: () => { started.push('start') }, stop: () => { started.push('stop') } })
    },
  }, { enabled: false })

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

  const h1 = createTestPluginHost({ dataDir, config: store }).host
  t.onTestFinished(() => h1.dispose())
  await h1.register(servicePlugin('builtin:herdr'), { enabled: false })
  await h1.enable('builtin:herdr')
  assert.equal(store.enabled.get('builtin:herdr'), true)

  const h2 = createTestPluginHost({ dataDir, config: store }).host
  t.onTestFinished(() => h2.dispose())
  const started2: string[] = []
  await h2.register(servicePlugin('builtin:herdr', { onStart: () => started2.push('start') }), { enabled: false })
  assert.equal(h2.get('builtin:herdr')!.enabled, true)
  assert.deepEqual(started2, ['start'])

  await h2.disable('builtin:herdr')
  const h3 = createTestPluginHost({ dataDir, config: store }).host
  t.onTestFinished(() => h3.dispose())
  const started3: string[] = []
  await h3.register(servicePlugin('builtin:herdr', { onStart: () => started3.push('start') }))
  assert.equal(h3.get('builtin:herdr')!.enabled, false)
  assert.deepEqual(started3, [])

  await h3.register(servicePlugin('p:fresh'))
  assert.equal(h3.get('p:fresh')!.enabled, true)
  assert.equal(store.enabled.has('p:fresh'), false)

  const bare = createTestPluginHost({ dataDir }).host
  t.onTestFinished(() => bare.dispose())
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

test('disable/enable persistence and dual-failure diagnostics emit honest frames and allow clean recovery', async (t) => {
  // Disable persistence failure
  const s1 = new MemoryToggleStore()
  s1.failSetEnabled = new Error('read-only disk')
  const { host: h1, eventPayloads: p1 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: s1 })
  await h1.register(servicePlugin('builtin:herdr'))
  const before1 = changedPayloadsOf(p1).length
  const err1 = await rejectsCode(() => h1.disable('builtin:herdr'), 'plugin_enabled_persist_failed', 500, /read-only disk/)
  assert.doesNotThrow(() => JSON.stringify(err1.details))
  assert.equal(h1.get('builtin:herdr')!.enabled, false)
  assert.deepEqual(h1.listUi(), [])
  const c1 = changedPayloadsOf(p1)
  assert.equal(c1.length, before1 + 1)
  assert.equal(c1.at(-1)!.plugin.enabled, false)
  assert.deepEqual(c1.at(-1)!.ui, [])

  // Disable dual failure (stop + persist)
  const s2 = new MemoryToggleStore()
  s2.failSetEnabled = new Error('disk full')
  const { host: h2, eventPayloads: p2 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: s2 })
  await h2.register(servicePlugin('builtin:herdr', { onStop: () => { throw new Error('svc crashed') } }))
  const before2 = changedPayloadsOf(p2).length
  const err2 = await rejectsCode(() => h2.disable('builtin:herdr'), 'plugin_service_stop_failed')
  const d2 = err2.details as { stopErrors: Array<{ serviceId: string; error: { message: string } }> }
  assert.deepEqual(d2.stopErrors.map((e) => [e.serviceId, e.error.message]), [['daemon', 'svc crashed']])
  assert.match(JSON.stringify(err2.details), /disk full/)
  assert.equal(h2.get('builtin:herdr')!.enabled, false)
  assert.equal(changedPayloadsOf(p2).length, before2 + 1)

  // Enable persistence failure rolls back, emits failed frame, and recovers on retry
  const s3 = new MemoryToggleStore()
  const { host: h3, eventPayloads: p3 } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: s3 })
  await h3.register(servicePlugin('builtin:herdr'), { enabled: false })
  s3.failSetEnabled = new Error('network disconnected')
  const before3 = changedPayloadsOf(p3).length
  const err3 = await rejectsCode(() => h3.enable('builtin:herdr'), 'plugin_enabled_persist_failed', undefined, /network disconnected/)
  assert.doesNotThrow(() => JSON.stringify(err3.details))
  const failed = h3.get('builtin:herdr')!
  assert.equal(failed.enabled, false)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error?.stage, 'enable')
  assert.match(failed.error?.message ?? '', /network disconnected/)
  const c3 = changedPayloadsOf(p3)
  assert.equal(c3.length, before3 + 1)
  assert.equal(c3.at(-1)!.plugin.enabled, false)
  assert.equal((c3.at(-1)!.plugin as { status?: string; error?: { stage?: string } }).status, 'failed')
  assert.equal((c3.at(-1)!.plugin as { error?: { stage?: string } }).error?.stage, 'enable')
  assert.deepEqual(c3.at(-1)!.ui, [])

  s3.failSetEnabled = undefined
  await h3.enable('builtin:herdr')
  const recovered = h3.get('builtin:herdr')!
  assert.equal(recovered.enabled, true)
  assert.equal(recovered.status, 'active')
  assert.equal(recovered.error, undefined)
  assert.equal(s3.enabled.get('builtin:herdr'), true)
})

test('liveTasks gate: blocks disable/unregister until drained, rejects throws/invalid output, validates spec, skips unstarted', async (t) => {
  const store = new MemoryToggleStore()
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-toggle-', config: store })
  const panes = new Set<string>(['win-1'])
  await host.register(servicePlugin('builtin:herdr', { liveTasks: () => [...panes].map((p) => `pane:${p}`) }))

  const e1 = await rejectsCode(() => host.disable('builtin:herdr'), 'plugin_has_live_tasks', 409)
  assert.deepEqual((e1.details as { activeTasks: string[] }).activeTasks, ['pane:win-1'])
  assert.equal(host.get('builtin:herdr')!.enabled, true)
  assert.equal(store.enabled.has('builtin:herdr'), false)
  const e2 = await rejectsCode(() => host.unregister('builtin:herdr'), 'plugin_has_live_tasks', 409)
  assert.deepEqual((e2.details as { activeTasks: string[] }).activeTasks, ['pane:win-1'])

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
    hBadRet.register({
      id: 'p:bad',
      definePlugin: (ctx) => { ctx.service({ id: 'svc', start: () => {}, stop: () => {}, liveTasks: 'not-a-fn' as unknown as () => string[] }) },
    }),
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
