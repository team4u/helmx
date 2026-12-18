/** Deterministic plugin lifecycle race tests: enable persistence window, getEnabled errors, in-lock config RMW, TOCTOU disable/unregister gates, startup barrier, and hook activation gates. */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { JsonConfigFile } from '@helmx/env-io'
import { CredentialService } from '@helmx/platform'
import { HelmxPluginConfigStore } from '../src/runtime/plugin-config-store.js'
import { HelmxError, type PluginDefinition } from '@helmx/protocol'
import type { PluginConfigStore } from '../src/plugins/index.js'
import { pluginDataDirName } from '../src/plugins/plugin-dir-name.js'
import { deferred, useTempDir } from './helpers.js'
import { makeInput, makeTestPlugin, openTestPluginHost, rejectsCode } from './helpers/plugin-fixture.js'

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
const inputPayload = (id = 'e1') => makeInput({ input: { id, text: 'x', origin: 'human', whenBusy: 'steer', createdAt: 1 } })
const spawnPayload = (prompt = 'run task') => ({ parentConversationId: 1, prompt })

class GatedStore implements PluginConfigStore {
  enabled = new Map<string, boolean>()
  configs = new Map<string, Record<string, unknown>>()
  onSetEnabled: (pluginId: string, enabled: boolean) => Promise<void> | void = () => {}
  get(pluginId: string) { return { ...(this.configs.get(pluginId) ?? {}) } }
  set(pluginId: string, value: Record<string, unknown>) { this.configs.set(pluginId, { ...value }) }
  getEnabled(pluginId: string) { return this.enabled.get(pluginId) }
  async setEnabled(pluginId: string, on: boolean) { await this.onSetEnabled(pluginId, on); this.enabled.set(pluginId, on) }
}

class InterposingConfigFile extends JsonConfigFile {
  interpose: (() => Promise<void>) | undefined
  override updateBy(mutate: (current: Record<string, unknown>) => Record<string, unknown>): Promise<Record<string, unknown>> {
    const fn = this.interpose
    if (fn) { this.interpose = undefined; return fn().then(() => super.updateBy(mutate)) }
    return super.updateBy(mutate)
  }
}

function racePlugin(id: string, marks: string[]): PluginDefinition {
  return makeTestPlugin(id, (ctx) => {
    ctx.configSchema({ type: 'object', additionalProperties: false, properties: { endpoint: { type: 'string', 'x-helmx': { title: 'Endpoint' } } } })
    ctx.ui.sidebarItem({ id: 'nav', label: 'Navigation' })
    ctx.hook.onInput(() => { marks.push('hook-ran'); return { action: 'continue' } })
    ctx.action({ id: 'ping', description: 'probe', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) })
    void ctx.host.manageConversation(7)
    ctx.service({ id: 'daemon', start: () => { marks.push('svc-start') }, stop: () => { marks.push('svc-stop') } })
  })
}

async function openInterposingStore(dataDir: string, credSub = 'cred') {
  const credDir = join(dataDir, credSub)
  mkdirSync(credDir, { recursive: true })
  const configPath = join(dataDir, 'config.json')
  const cfg = new InterposingConfigFile(configPath)
  const store = new HelmxPluginConfigStore({ config: cfg, secrets: new CredentialService(credDir) })
  await store.load()
  const readJson = () => JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>
  return { cfg, store, configPath, credDir, readJson }
}

test('enable persistence window hides capabilities until commit, and rolls back cleanly on persistence failure', async (t) => {
  const store = new GatedStore()
  const { host, events } = await openTestPluginHost(t, { prefix: 'helmx-plugin-races-', config: store })
  const marks: string[] = []
  await host.register(racePlugin('builtin:herdr', marks), { enabled: false })

  // 1. Pending window stays unavailable until setEnabled resolves
  const entered1 = deferred<void>()
  const release1 = deferred<void>()
  store.onSetEnabled = () => { entered1.resolve(); return release1.promise }
  const enabling1 = host.enable('builtin:herdr')
  await entered1.promise
  try {
    assert.deepEqual(marks, ['svc-start'])
    await rejectsCode(() => host.invokeAction('builtin:herdr', 'ping', {}), 'plugin_disabled')
    marks.length = 0
    assert.equal((await host.runHook('input', inputPayload())).action, 'continue')
    assert.deepEqual(marks, [])
    assert.deepEqual(host.listUi(), [])
    assert.equal(host.get('builtin:herdr')!.enabled, false)
  } finally {
    release1.resolve()
    await enabling1
  }
  assert.deepEqual(await host.invokeAction('builtin:herdr', 'ping', {}), { ok: true })
  marks.length = 0
  assert.equal((await host.runHook('input', inputPayload())).action, 'transform')
  assert.deepEqual(marks, ['hook-ran'])
  assert.equal(host.listUi().length, 1)
  assert.equal(host.get('builtin:herdr')!.enabled, true)
  assert.equal(store.enabled.get('builtin:herdr'), true)

  // 2. Failure during persistence window rolls back cleanly with zero active tasks and retries cleanly
  await host.disable('builtin:herdr')
  store.enabled.delete('builtin:herdr')
  marks.splice(0)
  events.splice(0)
  const entered2 = deferred<void>()
  const gate2 = deferred<void>()
  store.onSetEnabled = () => { entered2.resolve(); return gate2.promise }
  const enabling2 = host.enable('builtin:herdr')
  await entered2.promise
  await rejectsCode(() => host.invokeAction('builtin:herdr', 'ping', {}), 'plugin_disabled')
  assert.deepEqual(host.listUi(), [])
  gate2.reject(new Error('network disconnected'))
  await rejectsCode(() => enabling2, 'plugin_enabled_persist_failed', undefined, /network disconnected/)

  assert.equal(host.get('builtin:herdr')!.enabled, false)
  assert.ok((marks as string[]).includes('svc-stop'))
  assert.ok(events.includes('release:builtin:herdr:7'))
  assert.equal((host.getConfigSchema('builtin:herdr')['properties'] as Record<string, { type: string }>).endpoint?.type, 'string')
  assert.deepEqual(host.listUi(), [])
  assert.equal(host.activeTaskCount('builtin:herdr'), 0)
  assert.equal(store.enabled.has('builtin:herdr'), false)

  store.onSetEnabled = () => {}
  await host.enable('builtin:herdr')
  assert.equal(host.get('builtin:herdr')!.enabled, true)
  assert.equal(store.enabled.get('builtin:herdr'), true)
})

test('getEnabled errors and non-boolean returns reject with zero leftovers and preserve diagnostics', async (t) => {
  const cases: Array<{ id: string; getEnabled: () => unknown; code: string; status?: number; msg?: RegExp }> = [
    { id: 'p:boom', getEnabled: () => { throw new HelmxError('io_broken', 'store read crash', 500) }, code: 'io_broken', status: 500 },
    { id: 'p:boom2', getEnabled: () => { throw new Error('underlying I/O timeout') }, code: 'plugin_registration_failed', msg: /underlying I\/O timeout/ },
    { id: 'p:lie', getEnabled: () => 'false', code: 'plugin_enabled_state_invalid', status: 500 },
  ]
  for (const c of cases) {
    const { host, dataDir, events } = await openTestPluginHost(t, {
      prefix: 'helmx-plugin-races-',
      config: { get: () => ({}), set() {}, getEnabled: c.getEnabled as () => boolean | undefined, setEnabled() {} },
    })
    await rejectsCode(() => host.register(racePlugin(c.id, [])), c.code, c.status, c.msg)
    assert.equal(host.list().length, 0)
    assert.equal(existsSync(join(dataDir, 'plugins', pluginDataDirName(c.id))), false)
    assert.deepEqual(events.filter((e) => e.startsWith('manage:')), [])
    assert.equal((await host.runHook('input', inputPayload())).action, 'continue')
  }

  const { host: ok } = await openTestPluginHost(t, { prefix: 'helmx-plugin-races-' })
  await ok.register(racePlugin('p:healthy', []), { enabled: false })
  assert.equal(ok.get('p:healthy')!.enabled, false)
})

test('HelmxPluginConfigStore in-lock RMW preserves concurrent writes and rejects corrupt fields without rebuild', async (t) => {
  // 1. setEnabled preserves intervening auth/model update
  const s1 = await openInterposingStore(await useTempDir(t, 'helmx-races-cfg1-'))
  const other1 = new JsonConfigFile(s1.configPath)
  await other1.update({ auth: { passwordHash: 'h0' }, model: 'faux/1' })
  s1.cfg.interpose = async () => { await other1.update({ auth: { passwordHash: 'h1' }, model: 'faux/2' }) }
  await s1.store.setEnabled('builtin:herdr', false)
  assert.deepEqual(s1.readJson()['pluginEnabled'], { 'builtin:herdr': false })
  assert.deepEqual(s1.readJson()['auth'], { passwordHash: 'h1' })
  assert.equal(s1.readJson()['model'], 'faux/2')
  assert.equal(s1.store.getEnabled('builtin:herdr'), false)

  // 2. Two stores concurrently updating different pluginEnabled keys preserve both
  const sA = await openInterposingStore(await useTempDir(t, 'helmx-races-cfg2-'))
  const sB = new HelmxPluginConfigStore({ config: new JsonConfigFile(sA.configPath), secrets: new CredentialService(sA.credDir) })
  await sB.load()
  sA.cfg.interpose = async () => { await sB.setEnabled('p:b', false) }
  await sA.store.setEnabled('p:a', true)
  assert.deepEqual(sA.readJson()['pluginEnabled'], { 'p:a': true, 'p:b': false })
  assert.equal(sA.store.getEnabled('p:a'), true)
  assert.equal(sB.getEnabled('p:b'), false)

  // 3. store.set preserves intervening theme and other plugin config
  const s3 = await openInterposingStore(await useTempDir(t, 'helmx-races-cfg3-'))
  const other3 = new JsonConfigFile(s3.configPath)
  await other3.update({ plugins: { 'p:other': { keep: 1 } }, theme: 'dark' })
  await s3.store.load()
  s3.cfg.interpose = async () => { await other3.update({ theme: 'light' }) }
  await s3.store.set('p:mine', { retries: 2 }, { type: 'object', additionalProperties: false, properties: { retries: { type: 'number' } } })
  assert.equal(s3.readJson()['theme'], 'light')
  assert.deepEqual(s3.readJson()['plugins'], { 'p:other': { keep: 1 }, 'p:mine': { retries: 2 } })
  assert.deepEqual(s3.store.get('p:mine'), { retries: 2 })
  assert.deepEqual(s3.store.get('p:other'), { keep: 1 })

  // 4. Corrupt pluginEnabled / plugins fields throw config_corrupt without rebuilding or mutating cache
  const s4 = await openInterposingStore(await useTempDir(t, 'helmx-races-cfg4-'))
  for (const bad of [{ pluginEnabled: { ghost: 'yes' } }, { pluginEnabled: 'nope' }]) {
    writeFileSync(s4.configPath, JSON.stringify(bad), 'utf8')
    await rejectsCode(() => s4.store.setEnabled('p:x', true), 'config_corrupt')
    assert.deepEqual(s4.readJson()['pluginEnabled'], bad.pluginEnabled)
    assert.equal(s4.store.getEnabled('p:x'), undefined)
  }
  writeFileSync(s4.configPath, JSON.stringify({ plugins: 'corrupt' }), 'utf8')
  await rejectsCode(() => s4.store.set('p:x', { retries: 1 }, { type: 'object', additionalProperties: false, properties: { retries: { type: 'number' } } }), 'config_corrupt')
  assert.equal(s4.readJson()['plugins'], 'corrupt')
})

test('concurrent host.setConfig writes serialize without clobbering, materializing defaults, or overwriting plain config on secret patch', async (t) => {
  const dataDir = await useTempDir(t, 'helmx-races-setcfg-')
  const { cfg, store, configPath, readJson } = await openInterposingStore(dataDir, 'cred-concurrent')
  const { host } = await openTestPluginHost(t, { dataDir, config: store })
  await host.register(makeTestPlugin('p:concurrent-cfg', (ctx) => {
    ctx.configSchema({ type: 'object', additionalProperties: false, properties: {
      mode: { type: 'string', default: 'auto' },
      retries: { type: 'number', default: 3 },
      endpoint: { type: 'string' },
      apiKey: { type: 'string', 'x-helmx': { secret: true } },
    } })
  }), { enabled: true })

  const entered = deferred<void>()
  const release = deferred<void>()
  cfg.interpose = async () => { entered.resolve(); await release.promise }

  const w1 = host.setConfig('p:concurrent-cfg', { endpoint: 'https://plugin.local' })
  await entered.promise
  const w2 = host.setConfig('p:concurrent-cfg', { retries: 7, apiKey: 'secret-from-http' })
  release.resolve()
  await Promise.all([w1, w2])

  const saved = (readJson()['plugins'] as Record<string, Record<string, unknown>>)['p:concurrent-cfg']!
  assert.deepEqual(saved, { endpoint: 'https://plugin.local', retries: 7 })
  assert.equal('mode' in saved, false)
  assert.equal('apiKey' in saved, false)
  assert.deepEqual(host.getConfigSources('p:concurrent-cfg'), { mode: 'default', retries: 'configured', endpoint: 'configured', apiKey: 'configured' })
  assert.deepEqual(host.getConfig('p:concurrent-cfg'), { mode: 'auto', retries: 7, endpoint: 'https://plugin.local', apiKey: 'secret-from-http' })

  // Secret-only patch preserves external plain edits on disk
  await new JsonConfigFile(configPath).updateBy((cur) => ({
    ...cur,
    plugins: { ...(cur['plugins'] as Record<string, Record<string, unknown>>), 'p:concurrent-cfg': { endpoint: 'https://external-edit.local', retries: 9 } },
  }))
  await host.setConfig('p:concurrent-cfg', { apiKey: 'rotated-secret' })
  assert.deepEqual((readJson()['plugins'] as Record<string, Record<string, unknown>>)['p:concurrent-cfg'], {
    endpoint: 'https://external-edit.local',
    retries: 9,
  })
})

test('disable gate TOCTOU catches live task mid-inUse; plugin_in_use keeps plugin serving and ignores skipInUse', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-plugin-races-' })
  let releaseInUse!: () => void
  let inUsePending = true
  const actionGate = deferred<void>()
  await host.register(makeTestPlugin('p:toctou', (ctx) => {
    ctx.service({
      id: 'svc',
      start() {},
      stop() {},
      inUse: () => (!inUsePending ? [] : new Promise<void>((r) => { releaseInUse = () => { inUsePending = false; r() } }).then(() => [])),
    })
    ctx.action({ id: 'hang', description: 'hang', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, handler: () => actionGate.promise.then(() => ({ ok: true })) })
  }), { enabled: true })

  const disabling = host.disable('p:toctou')
  await tick()
  const invoking = host.invokeAction('p:toctou', 'hang', {})
  await tick()
  assert.ok(host.activeTaskCount('p:toctou') >= 1)
  releaseInUse()
  await rejectsCode(() => disabling, 'plugin_has_live_tasks', 409)
  assert.equal(host.get('p:toctou')?.enabled, true)
  actionGate.resolve()
  await invoking
  await host.disable('p:toctou')
  assert.equal(host.get('p:toctou')?.enabled, false)

  // plugin_in_use rejection keeps serving; skipInUse does not bypass disable
  await host.register(makeTestPlugin('p:inuse', (ctx) => {
    ctx.service({ id: 'svc', start() {}, stop() {}, inUse: () => [{ kind: 'job', id: 'j1', label: 'busy' }] })
    ctx.action({ id: 'ping', description: 'ping', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', properties: { pong: { type: 'boolean' } }, required: ['pong'], additionalProperties: false }, handler: () => ({ pong: true }) })
  }), { enabled: true })
  await rejectsCode(() => host.disable('p:inuse'), 'plugin_in_use', 409)
  assert.equal(host.get('p:inuse')?.enabled, true)
  assert.deepEqual(await host.invokeAction('p:inuse', 'ping', {}), { pong: true })
  await rejectsCode(() => host.disable('p:inuse', { skipInUse: true } as { force?: boolean }), 'plugin_in_use', 409)
  await host.disable('p:inuse', { force: true })
  assert.equal(host.get('p:inuse')?.enabled, false)
})

test('startup barrier RW gate serializes concurrent register/disable/stop and retries after start failure', async (t) => {
  // 1. Concurrent register(enabled) during barrier starts its service
  const { host: h1 } = await openTestPluginHost(t, { prefix: 'helmx-races-bar-', deferServices: true })
  const m1: string[] = []
  const g1 = deferred<void>()
  await h1.register(makeTestPlugin('p:a', (ctx) => { ctx.service({ id: 'a', prepare: () => g1.promise, start: () => { m1.push('a-start') }, stop: () => { m1.push('a-stop') } }) }))
  const s1 = h1.start()
  await tick()
  const regB = h1.register(makeTestPlugin('p:b', (ctx) => { ctx.service({ id: 'b', start: () => { m1.push('b-start') }, stop: () => { m1.push('b-stop') } }) }))
  g1.resolve()
  await Promise.all([s1, regB])
  assert.deepEqual(m1, ['a-start', 'b-start'])
  assert.equal(h1.get('p:b')?.enabled, true)

  // 2. Concurrent disable and stop() during barrier wait for barrier before stopping
  for (const op of ['disable', 'stop'] as const) {
    const { host } = await openTestPluginHost(t, { prefix: 'helmx-races-bar-', deferServices: true })
    const m: string[] = []
    const g = deferred<void>()
    await host.register(makeTestPlugin('p:target', (ctx) => { ctx.service({ id: 's', prepare: () => g.promise, start: () => { m.push('start') }, stop: () => { m.push('stop') } }) }))
    const starting = host.start()
    await tick()
    const concurrent = op === 'disable' ? host.disable('p:target') : host.stop()
    g.resolve()
    await Promise.all([starting, concurrent])
    assert.deepEqual(m, ['start', 'stop'])
    if (op === 'disable') assert.equal(host.get('p:target')?.enabled, false)
  }

  // 3. start() single-flight failure clears cached rejection for retry
  const { host: hRetry } = await openTestPluginHost(t, { prefix: 'helmx-races-bar-', deferServices: true })
  const mR: string[] = []
  let failOnce = true
  await hRetry.register(makeTestPlugin('p:retry', (ctx) => {
    ctx.service({
      id: 'svc',
      start: () => { if (failOnce) { failOnce = false; throw new Error('first startup failed') } mR.push('start') },
      stop: () => { mR.push('stop') },
    })
  }))
  await assert.rejects(hRetry.start(), /first startup failed/)
  await hRetry.start()
  assert.deepEqual(mR, ['start'])
  await hRetry.stop()
  assert.deepEqual(mR, ['start', 'stop'])
})

test('hook gate: failed-while-enabled skips hooks, in-flight hooks keep live-task guard, deactivating excludes hooks', async (t) => {
  // Part A: failed-while-enabled skips regular + around hooks without affecting active peer, then recovers
  const { host: h1 } = await openTestPluginHost(t, { prefix: 'helmx-races-hook-' })
  const marks: string[] = []
  await h1.register(makeTestPlugin('p:base'))
  for (const [id, tag, deps] of [['p:dep', 'dep', ['p:base']], ['p:other', 'other', undefined]] as const) {
    await h1.register(makeTestPlugin(id, (ctx) => {
      ctx.hook.onInput((p) => { marks.push(`${tag}:input:${p.input.id}`); return { action: 'transform', value: { ...p, input: { ...p.input, text: `${p.input.text}+${tag}` } } } })
      ctx.hook.onAgentSpawn(async (req, next) => { marks.push(`${tag}:spawn-before:${req.prompt}`); await next({ ...req, prompt: `${req.prompt}+${tag}` }); marks.push(`${tag}:spawn-after`) })
    }, deps ? { dependencies: [...deps] } : {}))
  }
  const activeIn = await h1.runHook('input', inputPayload('t1'))
  assert.equal((activeIn as { value: { input: { text: string } } }).value.input.text, 'x+dep+other')
  assert.deepEqual(await h1.runHookAround('agent_spawn', spawnPayload('s1'), async (r) => ({ finalPrompt: r.prompt })), { finalPrompt: 's1+dep+other' })

  await h1.disable('p:base', { force: true })
  assert.deepEqual([h1.get('p:dep')?.enabled, h1.get('p:dep')?.status, h1.get('p:dep')?.error?.code], [true, 'failed', 'plugin_dependency_not_enabled'])
  marks.length = 0
  assert.equal(((await h1.runHook('input', inputPayload('t2'))) as { value: { input: { text: string } } }).value.input.text, 'x+other')
  assert.deepEqual(marks, ['other:input:t2'])
  marks.length = 0
  assert.deepEqual(await h1.runHookAround('agent_spawn', spawnPayload('s2'), async (r) => ({ finalPrompt: r.prompt })), { finalPrompt: 's2+other' })
  assert.deepEqual(marks, ['other:spawn-before:s2', 'other:spawn-after'])
  assert.equal(h1.activeTaskCount('p:dep'), 0)

  await h1.disable('p:dep')
  await h1.enable('p:base')
  await h1.enable('p:dep')
  marks.length = 0
  assert.equal(((await h1.runHook('input', inputPayload('t3'))) as { value: { input: { text: string } } }).value.input.text, 'x+other+dep')
  assert.deepEqual(await h1.runHookAround('agent_spawn', spawnPayload('s3'), async (r) => ({ finalPrompt: r.prompt })), { finalPrompt: 's3+other+dep' })
  assert.ok(marks.includes('dep:input:t3') && marks.includes('dep:spawn-before:s3+other') && marks.includes('dep:spawn-after'))

  // Part B: in-flight hooks keep live-task guard after dep failure; deactivating excludes hooks
  const { host: h2 } = await openTestPluginHost(t, { prefix: 'helmx-races-hook2-' })
  const inEntered = deferred<void>(), inRelease = deferred<void>()
  const spEntered = deferred<void>(), spRelease = deferred<void>()
  const stEntered = deferred<void>(), stRelease = deferred<void>()
  let holdHooks = true, holdStop = false
  const ran: string[] = []
  await h2.register(makeTestPlugin('p:base'))
  await h2.register(makeTestPlugin('p:dep', (ctx) => {
    ctx.hook.onInput(async (p) => { ran.push(`input:${p.input.id}`); if (holdHooks) { inEntered.resolve(); await inRelease.promise } return { action: 'continue' } })
    ctx.hook.onAgentSpawn(async (r, next) => { ran.push(`spawn:${r.prompt}`); if (holdHooks) { spEntered.resolve(); await spRelease.promise } await next(r) })
    ctx.service({ id: 'svc', start() {}, stop: async () => { if (holdStop) { stEntered.resolve(); await stRelease.promise } } })
  }, { dependencies: ['p:base'] }))

  const flIn = h2.runHook('input', inputPayload('inflight-1'))
  const flSp = h2.runHookAround('agent_spawn', spawnPayload('inflight-s1'), async (r) => ({ prompt: r.prompt }))
  await Promise.all([inEntered.promise, spEntered.promise])
  assert.equal(h2.activeTaskCount('p:dep'), 2)

  await h2.disable('p:base', { force: true })
  assert.equal(h2.get('p:dep')?.status, 'failed')
  assert.equal(h2.activeTaskCount('p:dep'), 2)
  await rejectsCode(() => h2.disable('p:dep', { force: true }), 'plugin_has_live_tasks', 409)
  assert.deepEqual(await h2.runHook('input', inputPayload('after-fail')), { action: 'continue' })
  assert.deepEqual(await h2.runHookAround('agent_spawn', spawnPayload('after-fail-s'), async (r) => ({ fallback: r.prompt })), { fallback: 'after-fail-s' })
  assert.deepEqual(ran, ['input:inflight-1', 'spawn:inflight-s1'])

  inRelease.resolve(); spRelease.resolve()
  await flIn
  assert.deepEqual(await flSp, { prompt: 'inflight-s1' })
  assert.equal(h2.activeTaskCount('p:dep'), 0)

  holdHooks = false
  await h2.disable('p:dep'); await h2.enable('p:base'); await h2.enable('p:dep')
  ran.length = 0; holdStop = true
  const disabling = h2.disable('p:dep')
  await stEntered.promise
  try {
    assert.deepEqual(await h2.runHook('input', inputPayload('mid-deactivate')), { action: 'continue' })
    assert.deepEqual(await h2.runHookAround('agent_spawn', spawnPayload('mid-deactivate-s'), async (r) => ({ ok: r.prompt })), { ok: 'mid-deactivate-s' })
    assert.deepEqual(ran, [])
    assert.equal(h2.activeTaskCount('p:dep'), 0)
  } finally {
    stRelease.resolve()
    await disabling
  }
})

test('unregister rejects plugin_in_use, catches TOCTOU live tasks, never forces liveTasks, and rollbackIsolatedPlugin flips phase synchronously', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-races-unreg-' })
  const hookEntered = deferred<void>(), hookRelease = deferred<void>()
  await host.register(makeTestPlugin('p:managed', (ctx) => {
    ctx.service({ id: 'res', inUse: () => [{ kind: 'lease', id: 'l-1', label: 'active lease' }], start() {}, stop() {} })
  }))
  await host.register(makeTestPlugin('p:busy', (ctx) => {
    ctx.hook.onInput(async () => { hookEntered.resolve(); await hookRelease.promise; return { action: 'continue' } })
  }))

  await rejectsCode(() => host.unregister('p:managed'), 'plugin_in_use', 409)
  assert.ok(host.get('p:managed'))

  const probeEntered = deferred<void>(), probeRelease = deferred<void>(), actionGate = deferred<void>()
  await host.register(makeTestPlugin('p:race-unreg', (ctx) => {
    ctx.action({ id: 'hold', description: 'hold', inputSchema: { type: 'object', additionalProperties: false }, outputSchema: { type: 'object', additionalProperties: false }, handler: async () => { await actionGate.promise; return {} } })
    ctx.service({ id: 'async-in-use', inUse: async () => { probeEntered.resolve(); await probeRelease.promise; return [] }, start() {}, stop() {} })
  }))
  const unregPromise = host.unregister('p:race-unreg')
  await probeEntered.promise
  const midAction = host.invokeAction('p:race-unreg', 'hold', {})
  probeRelease.resolve()
  await rejectsCode(() => unregPromise, 'plugin_has_live_tasks', 409)
  assert.ok(host.get('p:race-unreg'))
  actionGate.resolve(); await midAction

  const inflightHook = host.runHook('input', inputPayload('unreg-live'))
  await hookEntered.promise
  await rejectsCode(() => host.unregister('p:busy', { force: true }), 'plugin_has_live_tasks', 409)
  hookRelease.resolve(); await inflightHook

  await host.unregister('p:managed', { force: true })
  assert.equal(host.get('p:managed'), undefined)

  // rollbackIsolatedPlugin flips phase to deactivating synchronously before awaiting teardown stop
  const stopEntered = deferred<void>(), stopRelease = deferred<void>()
  const hookCalls: string[] = []
  let runHookDuringStop: Promise<unknown> | undefined
  const regP = host.register(makeTestPlugin('ext:iso-rb', (ctx) => {
    ctx.hook.onInput((p) => { hookCalls.push(p.input.id); return { action: 'continue' } })
    ctx.service({ id: 'svc-1', start() {}, stop: async () => { stopEntered.resolve(); runHookDuringStop = host.runHook('input', inputPayload('during-rollback')); await stopRelease.promise } })
    ctx.service({ id: 'svc-2', start() { throw new Error('svc-2 boom') }, stop() {} })
  }), { enabled: true, isolateFailure: true })
  try {
    await stopEntered.promise
    assert.ok(runHookDuringStop)
    await runHookDuringStop
    assert.deepEqual(hookCalls, [])
    stopRelease.resolve()
    await regP
    assert.equal(host.get('ext:iso-rb')?.status, 'failed')
  } finally {
    stopRelease.resolve()
  }
})
