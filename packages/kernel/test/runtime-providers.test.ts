import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { createModels, type Provider } from '@earendil-works/pi-ai'
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { ModelRegistry } from '../src/runtime/index.js'
import { createFileModelsStore } from '../src/runtime/models-store.js'
import { CredentialService, ProviderService } from '@helmx/platform'
import { SecretStash, ensureDataDir } from '../src/services/index.js'
import { JsonConfigFile } from '@helmx/env-io'
import { HelmxError } from '@helmx/protocol'
import { assertRejectsCode, deferred, makeFauxModels, useTempDir, waitFor } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

test('externally injected model catalog retains caller ownership across reloads', async (t) => {
  const models = createModels()
  models.setProvider(fauxProvider({ models: [{ id: 'fixture-external' }] }).provider)
  const kernel = await openTestRuntime(t, { models, autoResume: false, prefix: 'helmx-external-providers-' })
  const initial = (await kernel.models.listModels()).models
  await kernel.credentials.set('deepseek', 'fixture-unused')
  await kernel.models.reloadModels()
  assert.deepEqual((await kernel.models.listModels()).models, initial)
  assert.deepEqual(kernel.models.listModelProviders().map((provider) => provider.id), ['faux'])
})

test('full provider startup load, hot reload on key add/remove, and read failures without fallback', async (t) => {
  const dataDir = useTempDir(t, 'helmx-provider-registry-')
  const previousEnv = process.env['DEEPSEEK_API_KEY']
  delete process.env['DEEPSEEK_API_KEY']
  t.onTestFinished(() => {
    if (previousEnv === undefined) delete process.env['DEEPSEEK_API_KEY']
    else process.env['DEEPSEEK_API_KEY'] = previousEnv
  })
  const credentials = new CredentialService(dataDir)
  await credentials.set('deepseek', 'fixture-deepseek-startup')
  const kernel = await openTestRuntime(t, { dir: dataDir, useFaux: false, autoResume: false })

  assert.equal(kernel.models.listModelProviders().length, builtinProviders().length)
  const entries = () => kernel.models.listModels().then((c) => c.models.filter((e) => e.provider === 'deepseek'))
  const initial = await entries()
  assert.ok(initial.length > 0 && initial.every((e) => e.available), 'non-OpenAI/Anthropic keys load at startup')

  await credentials.delete('deepseek')
  await kernel.models.reloadModels()
  assert.ok((await entries()).every((e) => !e.available), 'deleted API key must not reuse stale cache')

  await credentials.set('deepseek', 'fixture-deepseek-reloaded')
  await kernel.models.reloadModels()
  assert.ok((await entries()).every((e) => e.available), 'adding built-in key needs no providers.json entry')

  const path = join(dataDir, 'credentials.json')
  const validStore = await readFile(path, 'utf8')
  try {
    await writeFile(path, '{invalid-json')
    await assert.rejects(() => kernel.models.reloadModels(), /JSON|parse|illegal/)
    assert.ok((await entries()).every((e) => e.available), 'read failures must not corrupt cached availability')
  } finally {
    await writeFile(path, validStore)
  }
})

test('runtime provider registration: catalog/ownership/conflict/idempotent unregister/events', async (t) => {
  const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false, prefix: 'helmx-runtime-register-' })
  const events: Array<{ type: string; payload: unknown }> = []
  kernel.events.subscribe((frame) => {
    const event = frame.event as { type: string; payload?: unknown }
    if (event.type === 'models.changed') events.push({ type: event.type, payload: event.payload })
  })

  const faux = fauxProvider({ provider: 'plugin-fx', models: [{ id: 'fx-model' }] })
  const unregister = await kernel.models.registerRuntimeProvider(faux.provider, 'builtin:demo')
  const fxModels = async () =>
    (await kernel.models.listModels()).models.filter((e) => e.provider === 'plugin-fx').map((e) => e.modelId)

  assert.deepEqual(await fxModels(), ['fx-model'])
  assert.equal(kernel.models.listModelProviders().find((p) => p.id === 'plugin-fx')?.pluginId, 'builtin:demo')
  assert.ok(events.some((event) => event.type === 'models.changed'), 'emits models.changed after registration')

  // Conflict rejection: other owner / built-in / duplicate id in providers.json (even disabled) -> 409.
  const other = fauxProvider({ provider: 'plugin-fx', models: [{ id: 'other' }] })
  await assertRejectsCode(
    () => kernel.models.registerRuntimeProvider(other.provider, 'builtin:other'),
    'runtime_provider_conflict',
    409,
  )
  await assertRejectsCode(
    () => kernel.models.registerRuntimeProvider(fauxProvider({ provider: 'deepseek', models: [{ id: 'x' }] }).provider),
    'runtime_provider_conflict',
    409,
  )
  await new ProviderService(kernel.dataDir).save([
    { id: 'gw-x', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1', models: ['m'], enabled: false },
  ])
  await assertRejectsCode(
    () => kernel.models.registerRuntimeProvider(fauxProvider({ provider: 'gw-x', models: [{ id: 'x' }] }).provider),
    'runtime_provider_conflict',
    409,
  )
  assert.deepEqual(await fxModels(), ['fx-model'])

  await kernel.models.reloadModels()
  assert.ok(kernel.models.listModelProviders().some((p) => p.id === 'plugin-fx'))

  events.length = 0
  await unregister()
  await unregister()
  assert.equal(kernel.models.listModelProviders().find((p) => p.id === 'plugin-fx'), undefined)
  assert.ok(events.some((event) => event.type === 'models.changed'), 'emits models.changed after unregistration')
})

test('runtime provider in-flight stream counter and teardown preflight (409 when busy)', async (t) => {
  const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false, prefix: 'helmx-runtime-busy-' })
  const faux = fauxProvider({ provider: 'plugin-busy', models: [{ id: 'busy-model' }] })
  const unregister = await kernel.models.registerRuntimeProvider(faux.provider, 'builtin:busy')
  kernel.models.assertRuntimeProvidersIdle('builtin:busy')

  const started = deferred<void>()
  const response = deferred<ReturnType<typeof fauxAssistantMessage>>()
  faux.setResponses([async () => { started.resolve(); return response.promise }])
  await kernel.conversations.updateConversation(1, { model: 'plugin-busy/busy-model' })
  await kernel.conversations.submitInput(1, 'test in-flight model request')
  await started.promise
  try {
    assert.throws(() => kernel.models.assertRuntimeProvidersIdle('builtin:busy'), { code: 'plugin_has_live_tasks' })
    await assert.rejects(unregister(), { code: 'plugin_has_live_tasks' })
    assert.ok(kernel.models.listModelProviders().some((p) => p.id === 'plugin-busy'))
  } finally {
    response.resolve(fauxAssistantMessage('done'))
    await kernel.conversations.waitForIdle(1)
  }

  kernel.models.assertRuntimeProvidersIdle('builtin:busy')
  await unregister()
  const replacement = fauxProvider({ provider: 'plugin-busy', models: [{ id: 'replacement' }] })
  const unregisterReplacement = await kernel.models.registerRuntimeProvider(replacement.provider, 'builtin:busy')
  await unregister()
  assert.deepEqual(
    (await kernel.models.listModels()).models.filter((e) => e.provider === 'plugin-busy').map((e) => e.modelId),
    ['replacement'],
  )
  await unregisterReplacement()
})

test('disabling plugin rejects new model refreshes once service stop starts', async (t) => {
  const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false, prefix: 'helmx-runtime-provider-stop-' })
  const stopping = deferred<void>()
  const stopGate = deferred<void>()
  let disabling: Promise<void> | undefined
  try {
    await kernel.plugins.register({
      id: 'test:provider-stop',
      definePlugin(ctx) {
        ctx.provider(fauxProvider({ provider: 'stopping-provider', models: [{ id: 'fixture' }] }).provider)
        ctx.service({ id: 'fixture', start() {}, async stop() { stopping.resolve(); await stopGate.promise } })
      },
    })
    await kernel.start()
    disabling = kernel.plugins.disable('test:provider-stop')
    await stopping.promise
    await assert.rejects(kernel.models.refreshModels({ providers: ['stopping-provider'] }), { code: 'plugin_disabled' })
    stopGate.resolve()
    await disabling
    assert.ok(!kernel.models.listModelProviders().some((p) => p.id === 'stopping-provider'))
  } finally {
    stopGate.resolve()
    await disabling?.catch(() => {})
  }
})

test('refreshModels: target filtering, error sanitization, models.changed event, and catalog snapshot', async (t) => {
  const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false, prefix: 'helmx-runtime-refresh-' })
  const events: Array<Record<string, unknown>> = []
  kernel.events.subscribe((frame) => {
    const event = frame.event as { type: string; payload?: unknown }
    if (event.type === 'models.changed') events.push(event.payload as Record<string, unknown>)
  })

  const full = await kernel.models.refreshModels()
  assert.equal(full.aborted, false)
  assert.deepEqual(full.providers, [])
  assert.ok(Array.isArray(full.models) && full.providerCatalog.some((p) => p.id === 'radius'))
  assert.deepEqual(events.at(-1), { providers: [] })

  const scoped = await kernel.models.refreshModels({ providers: ['radius'] })
  assert.deepEqual(scoped.providers, ['radius'])
  assert.deepEqual(events.at(-1), { providers: ['radius'] })
  await assert.rejects(kernel.models.refreshModels({ providers: ['fixture-missing-provider'] }), {
    code: 'model_provider_not_found',
  })
  await assert.rejects(kernel.models.refreshModels({ providers: ['openai'] }), { code: 'model_provider_static' })

  const failing: Provider = {
    ...fauxProvider({ provider: 'plugin-fail', models: [{ id: 'fail-model' }] }).provider,
    refreshModels: async () => {
      throw new Error('gateway exploded')
    },
  }
  await kernel.models.registerRuntimeProvider(failing, 'builtin:failing')
  const withError = await kernel.models.refreshModels({ providers: ['plugin-fail'] })
  assert.equal(withError.errors['plugin-fail'], 'gateway exploded')
  assert.equal(withError.aborted, false)
})

test('corrupted models-store.json fails reloadModels and startup explicitly', async (t) => {
  const dataDir = useTempDir(t, 'helmx-runtime-corrupt-store-')
  const kernel = await openRuntime(dataDir, { useFaux: false, autoResume: false })
  let closed = false
  t.onTestFinished(async () => {
    if (!closed) await kernel.close().catch(() => {})
  })
  await writeFile(join(dataDir, 'models-store.json'), '{invalid-json')
  await assertRejectsCode(() => kernel.models.reloadModels(), 'models_store_corrupted')
  await kernel.close()
  closed = true
  await assertRejectsCode(() => openRuntime(dataDir, { useFaux: false, autoResume: false }), 'models_store_corrupted')
})

test('provider unregister preserves registration when rebuild fails; retries once store is repaired', async (t) => {
  const kernel = await openTestRuntime(t, {
    useFaux: false,
    autoResume: false,
    prefix: 'helmx-runtime-unregister-retry-',
  })
  const faux = fauxProvider({ provider: 'plugin-retry', models: [{ id: 'retry-model' }] })
  const unregister = await kernel.models.registerRuntimeProvider(faux.provider, 'test:retry')
  await writeFile(join(kernel.dataDir, 'models-store.json'), '{invalid')
  await assert.rejects(unregister(), { code: 'models_store_corrupted' })
  assert.equal(kernel.models.listModelProviders().find((p) => p.id === 'plugin-retry')?.pluginId, 'test:retry')
  await writeFile(join(kernel.dataDir, 'models-store.json'), '{}')
  await unregister()
  assert.ok(!kernel.models.listModelProviders().some((p) => p.id === 'plugin-retry'))
})

test('externally injected model catalog rejects runtime registration and refresh explicitly', async (t) => {
  const models = createModels()
  models.setProvider(fauxProvider({ models: [{ id: 'fixture-external' }] }).provider)
  const kernel = await openTestRuntime(t, { models, autoResume: false, prefix: 'helmx-external-unsupported-' })
  const faux = fauxProvider({ provider: 'plugin-x', models: [{ id: 'x' }] })
  await assertRejectsCode(() => kernel.models.registerRuntimeProvider(faux.provider), 'runtime_provider_unsupported')
  await assertRejectsCode(() => kernel.models.refreshModels(), 'runtime_provider_unsupported')
})

test('during provider unregister rebuild window: new streams reject with runtime_provider_retiring', async (t) => {
  const dataDir = useTempDir(t, 'helmx-provider-retiring-')
  await ensureDataDir(dataDir)
  const providersSvc = new ProviderService(dataDir)
  const credentialsSvc = new CredentialService(dataDir)
  const configSvc = new JsonConfigFile(join(dataDir, 'config.json'))
  let listCalls = 0
  const listGate = deferred()
  const gatedProviders = Object.create(providersSvc) as ProviderService
  ;(gatedProviders as unknown as { list: () => ReturnType<ProviderService['list']> }).list = async () => {
    listCalls += 1
    if (listCalls >= 2) await listGate.promise
    return providersSvc.list()
  }
  ;(gatedProviders as unknown as { get: ProviderService['get'] }).get = (id) => providersSvc.get(id)

  let current = createModels()
  const published: string[] = []
  const registry = new ModelRegistry(
    {
      modelSource: {
        listProviderConfigs: () => gatedProviders.list(),
        getProviderConfig: (id) => gatedProviders.get(id),
        listApiKeys: () => credentialsSvc.listAll(),
      },
      defaultsStore: configSvc,
      stash: new SecretStash(),
      modelsStore: createFileModelsStore(dataDir),
      setModels: (m) => { current = m as typeof current },
      externalModels: false,
      events: { publish: (type) => { published.push(type) } },
      pluginHost: () => undefined,
      alignAllConversations: async () => {},
    },
    createModels(),
    {},
  )
  const { faux } = makeFauxModels({ provider: 'retire-p', models: [{ id: 'm1' }] })
  const unregister = await registry.registerRuntimeProvider(faux.provider, 'test:retire')
  assert.ok(published.includes('models.changed'))

  const unregistering = unregister()
  await waitFor(() => listCalls >= 2, { timeoutMs: 10_000, intervalMs: 10 })
  assert.equal(listCalls, 2)

  const wrapped = current.getProvider('retire-p')
  assert.ok(wrapped, 'provider remains addressable in old catalog during window')
  assert.throws(
    () => (wrapped as unknown as { stream: () => void }).stream(),
    (err: unknown) => err instanceof HelmxError && err.code === 'runtime_provider_retiring' && err.status === 409,
  )

  listGate.resolve()
  await unregistering
  assert.ok(!registry.listModelProviders().some((p) => p.id === 'retire-p'))
})
