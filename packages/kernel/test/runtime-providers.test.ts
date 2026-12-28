import { isHelmxError } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { createModels, type Provider } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux'
import { CONVERSATION_TOOL_POLICY_CAPABILITY_ID, type ConversationToolPolicyCapability } from '@helmx/protocol'
import { JsonConfigFile } from '@helmx/env-io'
import { CredentialService, ProviderService } from '@helmx/platform'
import { ModelRegistry, type KernelRuntime } from '../src/runtime/index.js'
import { createFileModelsStore } from '../src/runtime/models-store.js'
import { SecretStash, ensureDataDir } from '../src/services/index.js'
import { assertRejectsCode, deferred, makeFauxModels, useTempDir, waitFor } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

const openBare = (t: TestContext, opts: { dir?: string; prefix?: string } = {}) => openTestRuntime(t, { useFaux: false, autoResume: false, ...opts })
const fauxP = (provider: string, id = 'm1') => fauxProvider({ provider, models: [{ id }] })
const collectModelsChanged = (kernel: KernelRuntime) => {
  const payloads: unknown[] = []
  kernel.events.subscribe((f) => { const ev = f.event as { type: string; payload?: unknown }; if (ev.type === 'models.changed') payloads.push(ev.payload) })
  return payloads
}

test('externally injected catalog retains ownership across reloads and rejects runtime registration/refresh', async (t) => {
  const models = createModels()
  models.setProvider(fauxProvider({ models: [{ id: 'fixture-external' }] }).provider)
  const kernel = await openTestRuntime(t, { models, autoResume: false, prefix: 'helmx-external-providers-' })
  const initial = (await kernel.models.listModels()).models
  await kernel.credentials.set('deepseek', 'fixture-unused')
  await kernel.models.reloadModels()
  assert.deepEqual((await kernel.models.listModels()).models, initial)
  assert.deepEqual(kernel.models.listModelProviders().map((p) => p.id), ['faux'])
  await assertRejectsCode(() => kernel.models.registerRuntimeProvider(fauxP('plugin-x', 'x').provider), 'runtime_provider_unsupported')
  await assertRejectsCode(() => kernel.models.refreshModels(), 'runtime_provider_unsupported')
})

test('full provider startup load, hot reload on key add/remove, and read failures without fallback', async (t) => {
  const dataDir = useTempDir(t, 'helmx-provider-registry-')
  const prevEnv = process.env['DEEPSEEK_API_KEY']
  delete process.env['DEEPSEEK_API_KEY']
  t.onTestFinished(() => { if (prevEnv === undefined) delete process.env['DEEPSEEK_API_KEY']; else process.env['DEEPSEEK_API_KEY'] = prevEnv })

  const creds = new CredentialService(dataDir)
  await creds.set('deepseek', 'fixture-deepseek-startup')
  const kernel = await openBare(t, { dir: dataDir })
  assert.equal(kernel.models.listModelProviders().length, builtinProviders().length)

  const entries = () => kernel.models.listModels().then((c) => c.models.filter((e) => e.provider === 'deepseek'))
  assert.ok((await entries()).length > 0 && (await entries()).every((e) => e.available))
  await creds.delete('deepseek'); await kernel.models.reloadModels()
  assert.ok((await entries()).every((e) => !e.available))
  await creds.set('deepseek', 'fixture-deepseek-reloaded'); await kernel.models.reloadModels()
  assert.ok((await entries()).every((e) => e.available))

  const path = join(dataDir, 'credentials.json')
  const validStore = await readFile(path, 'utf8')
  try {
    await writeFile(path, '{invalid-json')
    await assert.rejects(() => kernel.models.reloadModels(), /JSON|parse|illegal/)
    assert.ok((await entries()).every((e) => e.available))
  } finally { await writeFile(path, validStore) }
})

test('saved keys are redacted across hot reload and SDK HTTP errors without privacy protection', async (t) => {
  const dataDir = useTempDir(t, 'helmx-provider-echo-')
  const provider = 'gw-echo'
  const original = 'fixture-provider-echo-original'
  const replacement = 'fixture-provider-echo-replacement'
  const requestStarted = deferred<void>(), finishRequest = deferred<void>()
  const received: (string | undefined)[] = []
  const server = createServer(async (req, res) => {
    req.resume()
    const authorization = req.headers.authorization
    received.push(authorization)
    if (req.method === 'POST' && authorization === `Bearer ${original}`) {
      requestStarted.resolve()
      await finishRequest.promise
    }
    res.writeHead(401, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: `Rejected key ${authorization?.slice(7)}` } }))
  })
  t.onTestFinished(async () => {
    finishRequest.resolve()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  await new ProviderService(dataDir).save([{
    id: provider, protocol: 'openai', enabled: true, models: ['m1'],
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
  }])
  await new CredentialService(dataDir).set(provider, original)
  const diagnostics: unknown[] = []
  const kernel = await openTestRuntime(t, { dir: dataDir, useFaux: false, model: `${provider}/m1`, onDiagnostic: (event) => diagnostics.push(event) })
  assert.notEqual(kernel.plugins.get('builtin:privacy')?.enabled, true)
  assert.equal(kernel.stash.redact(original), '[REDACTED]')
  const events: unknown[] = []
  kernel.events.subscribe(({ event }) => events.push(event))

  await kernel.conversations.submitInput(1, 'trigger provider error')
  try {
    await requestStarted.promise
    const oldCatalog = kernel.models.models
    await kernel.credentials.set(provider, replacement)
    assert.equal(kernel.stash.redact(original), original)
    assert.equal(kernel.stash.redact(replacement), '[REDACTED]')
    await assert.rejects(oldCatalog.getAuth(provider), /Saved API key .* changed/)
    await kernel.models.reloadModels()
  } finally { finishRequest.resolve() }
  await kernel.conversations.waitForIdle(1)
  assert.match(kernel.conversations.getConversation(1).lastError ?? '', /Rejected key \[REDACTED\]/)

  const probe = await kernel.models.testProviderConnection(provider)
  assert.deepEqual([probe.status, probe.message], ['auth_failed', 'HTTP 401: Rejected key [REDACTED]'])
  assert.deepEqual(received, [`Bearer ${original}`, `Bearer ${replacement}`])
  assert.match(JSON.stringify(events), /Rejected key \[REDACTED\]/)
  for (const value of [events, diagnostics, probe, await kernel.conversations.getConversationDetail(1)]) {
    assert.ok([original, replacement].every((key) => !JSON.stringify(value).includes(key)))
  }
  await kernel.credentials.delete(provider)
  assert.equal(kernel.stash.redact(replacement), replacement)
  await kernel.models.reloadModels()
  await kernel.close()
  const database = await readFile(join(dataDir, 'state.sqlite'))
  assert.ok(database.includes('Rejected key [REDACTED]'))
  assert.ok([original, replacement].every((key) => !database.includes(key)))
})

test('new authentication rejects missing or replaced key material and preserves explicit overrides', async (t) => {
  const dataDir = useTempDir(t, 'helmx-provider-key-loss-')
  const creds = new CredentialService(dataDir)
  const saved = 'fixture-deepseek-encrypted'
  await creds.set('deepseek', saved)
  const kernel = await openBare(t, { dir: dataDir })
  const models = kernel.models.models
  const model = models.getModels('deepseek')[0]!
  const path = join(dataDir, 'keys', 'master.key')
  const original = await readFile(path)
  assert.equal((await models.getAuth(model))?.auth.apiKey, saved)
  await rm(path)
  for (const [material, reason] of [[undefined, /master key is missing/i], [Buffer.alloc(32, 0x4b), /does not match the storage domain/i]] as const) {
    if (material) await writeFile(path, material, { mode: 0o600 })
    const env = { DEEPSEEK_API_KEY: 'fixture-ambient-key' }
    await assert.rejects(models.getAuth(model, { env }), reason)
    assert.equal((await models.getAuth(model, { apiKey: 'fixture-explicit-key', env }))?.auth.apiKey, 'fixture-explicit-key')
    const result = await models.streamSimple(model, { messages: [] }, {
      env, transformHeaders: () => { throw new Error('unexpected request dispatch') },
    }).result()
    assert.equal(result.stopReason, 'error')
    assert.match(result.errorMessage ?? '', reason)
  }
  await writeFile(path, original, { mode: 0o600 })
  assert.equal((await models.getAuth(model))?.auth.apiKey, saved)
})

test('runtime provider registration: catalog, ownership, conflicts, idempotent unregister, and events', async (t) => {
  const kernel = await openBare(t, { prefix: 'helmx-runtime-register-' })
  const events = collectModelsChanged(kernel)
  const unregister = await kernel.models.registerRuntimeProvider(fauxP('plugin-fx', 'fx-model').provider, 'builtin:demo')
  const fxModels = async () => (await kernel.models.listModels()).models.filter((e) => e.provider === 'plugin-fx').map((e) => e.modelId)

  assert.deepEqual(await fxModels(), ['fx-model'])
  assert.equal(kernel.models.listModelProviders().find((p) => p.id === 'plugin-fx')?.pluginId, 'builtin:demo')
  assert.ok(events.length > 0)

  await new ProviderService(kernel.dataDir).save([{ id: 'gw-x', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: ['m'], enabled: false }])
  for (const [id, owner] of [['plugin-fx', 'builtin:other'], ['deepseek', undefined], ['gw-x', undefined]] as const) {
    await assertRejectsCode(() => kernel.models.registerRuntimeProvider(fauxP(id, 'x').provider, owner), 'runtime_provider_conflict', 409)
  }
  assert.deepEqual(await fxModels(), ['fx-model'])
  await kernel.models.reloadModels()
  assert.ok(kernel.models.listModelProviders().some((p) => p.id === 'plugin-fx'))

  events.length = 0
  await unregister(); await unregister()
  assert.equal(kernel.models.listModelProviders().find((p) => p.id === 'plugin-fx'), undefined)
  assert.ok(events.length > 0)
})

test('a tool policy that becomes active after admission prevents the actual external provider request', async t => {
  const kernel = await openBare(t)
  const faux = fauxP('external')
  let invoked = false, restricted = false
  faux.setResponses([() => { invoked = true; return fauxAssistantMessage('unexpected') }])
  await kernel.plugins.register(makeTestPlugin('test:late-policy', ctx => {
    ctx.provider(faux.provider, { executionMode: 'agent_turn' })
    ctx.provide<ConversationToolPolicyCapability>(CONVERSATION_TOOL_POLICY_CAPABILITY_ID, {
      appliesTo: id => id === 1 && restricted,
      resolve: () => ({ readOnlyActions: true, allowsTool: () => false }),
    })
    ctx.hook.onBeforeTurn(() => { restricted = true; return { action: 'continue' } })
  }))
  await kernel.conversations.updateConversation(1, { model: 'external/m1' })
  await kernel.conversations.submitInput(1, 'queued before the policy change')
  await kernel.conversations.waitForIdle(1)
  const result = kernel.conversations.getConversation(1)
  assert.ok(result.requiresHostTools && !invoked)
  assert.match(result.lastError ?? '', /requires host-managed tools/)
})

test('runtime provider in-flight stream teardown preflight (409 when busy) and stop-time refresh guard', async (t) => {
  const kernel = await openBare(t, { prefix: 'helmx-runtime-busy-' })
  const faux = fauxP('plugin-busy', 'busy-model')
  const unregister = await kernel.models.registerRuntimeProvider(faux.provider, 'builtin:busy')
  kernel.models.assertRuntimeProvidersIdle('builtin:busy')

  const started = deferred<void>(), response = deferred<ReturnType<typeof fauxAssistantMessage>>()
  faux.setResponses([async () => { started.resolve(); return response.promise }])
  await kernel.conversations.updateConversation(1, { model: 'plugin-busy/busy-model' })
  await kernel.conversations.submitInput(1, 'test in-flight model request')
  await started.promise
  try {
    assert.throws(() => kernel.models.assertRuntimeProvidersIdle('builtin:busy'), { code: 'plugin_has_live_tasks' })
    await assert.rejects(unregister(), { code: 'plugin_has_live_tasks' })
    assert.ok(kernel.models.listModelProviders().some((p) => p.id === 'plugin-busy'))
  } finally { response.resolve(fauxAssistantMessage('done')); await kernel.conversations.waitForIdle(1) }

  kernel.models.assertRuntimeProvidersIdle('builtin:busy')
  await unregister()
  const unregisterReplacement = await kernel.models.registerRuntimeProvider(fauxP('plugin-busy', 'replacement').provider, 'builtin:busy')
  await unregister()
  assert.deepEqual((await kernel.models.listModels()).models.filter((e) => e.provider === 'plugin-busy').map((e) => e.modelId), ['replacement'])
  await unregisterReplacement()

  // Disabling plugin rejects refreshModels once service stop starts.
  const stopping = deferred<void>(), stopGate = deferred<void>()
  let disabling: Promise<void> | undefined
  t.onTestFinished(async () => { stopGate.resolve(); await disabling?.catch(() => {}) })
  await kernel.plugins.register(makeTestPlugin('test:provider-stop', (ctx) => {
    ctx.provider(fauxP('stopping-provider', 'fixture').provider)
    ctx.service({ id: 'fixture', start() {}, async stop() { stopping.resolve(); await stopGate.promise } })
  }))
  await kernel.start()
  disabling = kernel.plugins.disable('test:provider-stop')
  await stopping.promise
  await assert.rejects(kernel.models.refreshModels({ providers: ['stopping-provider'] }), { code: 'plugin_disabled' })
  stopGate.resolve()
  await disabling
  assert.ok(!kernel.models.listModelProviders().some((p) => p.id === 'stopping-provider'))
})

test('refreshModels: target filtering, error reporting, events, and corrupt models-store rollback/startup', async (t) => {
  const dataDir = useTempDir(t, 'helmx-runtime-refresh-')
  const kernel = await openBare(t, { dir: dataDir })
  const events = collectModelsChanged(kernel)

  const full = await kernel.models.refreshModels()
  assert.deepEqual([full.aborted, full.providers, events.at(-1)], [false, [], { providers: [] }])
  assert.ok(Array.isArray(full.models) && full.providerCatalog.some((p) => p.id === 'radius'))

  const scoped = await kernel.models.refreshModels({ providers: ['radius'] })
  assert.deepEqual([scoped.providers, events.at(-1)], [['radius'], { providers: ['radius'] }])
  for (const [provider, code] of [['fixture-missing-provider', 'model_provider_not_found'], ['openai', 'model_provider_static']] as const) {
    await assert.rejects(kernel.models.refreshModels({ providers: [provider] }), { code })
  }

  const failing: Provider = { ...fauxP('plugin-fail', 'fail-model').provider, refreshModels: async () => { throw new Error('gateway exploded') } }
  await kernel.models.registerRuntimeProvider(failing, 'builtin:failing')
  const withErr = await kernel.models.refreshModels({ providers: ['plugin-fail'] })
  assert.deepEqual([withErr.errors['plugin-fail'], withErr.aborted], ['gateway exploded', false])

  // Corrupted models-store.json fails reloadModels/unregister (preserving registration) and startup.
  const unregister = await kernel.models.registerRuntimeProvider(fauxP('plugin-retry', 'retry-model').provider, 'test:retry')
  await writeFile(join(dataDir, 'models-store.json'), '{invalid-json')
  await assertRejectsCode(() => kernel.models.reloadModels(), 'models_store_corrupted')
  await assert.rejects(unregister(), { code: 'models_store_corrupted' })
  assert.equal(kernel.models.listModelProviders().find((p) => p.id === 'plugin-retry')?.pluginId, 'test:retry')
  await writeFile(join(dataDir, 'models-store.json'), '{}')
  await unregister()
  assert.ok(!kernel.models.listModelProviders().some((p) => p.id === 'plugin-retry'))

  await writeFile(join(dataDir, 'models-store.json'), '{invalid-json')
  await kernel.close()
  await assertRejectsCode(() => openRuntime(dataDir, { useFaux: false, autoResume: false }), 'models_store_corrupted')
})

test('a request waiting for authentication cannot open a retired provider, even after its ID is reused', async t => {
  const kernel = await openBare(t)
  for (const reuse of [false, true]) {
    const faux = fauxP('retiring-agent')
    const authenticating = deferred<void>(), release = deferred<void>()
    let called = false
    faux.setResponses([() => { called = true; return fauxAssistantMessage('stale') }])
    const retire = await kernel.models.registerRuntimeProvider(faux.provider, undefined, { executionMode: 'agent_turn' })
    const models = kernel.models.models
    const model = models.getModel('retiring-agent', 'm1')!
    const pending = models.streamSimple(model, { messages: [] }, {
      transformHeaders: async headers => { authenticating.resolve(); await release.promise; return headers },
    }).result()
    await authenticating.promise
    await retire()
    if (reuse) await kernel.models.registerRuntimeProvider(fauxP('retiring-agent').provider)
    release.resolve()
    const message = await pending
    assert.equal(called, false)
    assert.match(message.errorMessage ?? '', /no longer registered/)
  }
})

test('during provider unregister rebuild window: new streams reject with runtime_provider_retiring', async (t) => {
  const dataDir = useTempDir(t, 'helmx-provider-retiring-')
  await ensureDataDir(dataDir)
  const providersSvc = new ProviderService(dataDir), credentialsSvc = new CredentialService(dataDir)
  let listCalls = 0, current = createModels()
  const listGate = deferred(), published: string[] = []
  const registry = new ModelRegistry({
    modelSource: { listProviderConfigs: async () => { if (++listCalls >= 2) await listGate.promise; return providersSvc.list() }, getProviderConfig: (id) => providersSvc.get(id), listApiKeys: () => credentialsSvc.listAll() },
    defaultsStore: new JsonConfigFile(join(dataDir, 'config.json')), stash: new SecretStash(), modelsStore: createFileModelsStore(dataDir),
    setModels: (m) => { current = m as typeof current }, externalModels: false, events: { publish: (type) => { published.push(type) } }, pluginHost: () => undefined, resolveTurnConversationId: () => undefined, alignAllConversations: async () => {},
  }, createModels(), {})

  const unregister = await registry.registerRuntimeProvider(makeFauxModels({ provider: 'retire-p', models: [{ id: 'm1' }] }).faux.provider, 'test:retire')
  assert.ok(published.includes('models.changed'))
  const unregistering = unregister()
  await waitFor(() => listCalls >= 2, { timeoutMs: 10_000, intervalMs: 10 })
  assert.equal(listCalls, 2)
  const wrapped = current.getProvider('retire-p')
  assert.ok(wrapped)
  assert.throws(() => (wrapped as unknown as { stream: () => void }).stream(), isHelmxError('runtime_provider_retiring', 409))
  listGate.resolve()
  await unregistering
  assert.ok(!registry.listModelProviders().some((p) => p.id === 'retire-p'))
})
