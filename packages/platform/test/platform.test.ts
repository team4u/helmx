/**
 * `@helmx/platform` contract: `createPlatform` assembles the default platform services bound to the
 * kernel-owned data directory and host ports, every service satisfies its kernel-facing port, catalog
 * change events flow through the host publish port, and the host writability guard gates writes.
 */
import assert from 'node:assert/strict'
import { stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { HelmxError, validatePromptTemplate, type ProfileChangedEvent, type ProviderConfig, type TemplatesChangedEvent } from '@helmx/protocol'
import { FileNotFoundError, isPrivateMode } from '@helmx/env-io'
import { cleanupDir, makeTempDir, snapshotFiles } from '@helmx/test-kit/node'
import {
  createPlatform,
  CredentialService,
  ProfileService,
  ProviderService,
  SYSTEM_DEFAULT,
  TemplateService,
  type PlatformHost,
  type PlatformModelSource,
} from '../src/index.js'

type PlatformChangeEvent = ProfileChangedEvent | TemplatesChangedEvent
type Platform = ReturnType<typeof createPlatform>

interface Harness {
  platform: Platform
  published: Array<{ type: string; payload: unknown }>
  writable: boolean
}

function harness(dataDir: string): Harness {
  const published: Array<{ type: string; payload: unknown }> = []
  const state: Harness = { platform: undefined as unknown as Platform, published, writable: true }
  const host: PlatformHost = {
    dataDir,
    publish: (type, payload) => {
      published.push({ type, payload })
      return undefined
    },
    assertWritable: () => {
      if (!state.writable) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
  }
  state.platform = createPlatform(host)
  return state
}

test('createPlatform assembles one service per port, all bound to the kernel data directory', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const { platform } = harness(dataDir)
  assert.ok(platform.profiles instanceof ProfileService)
  assert.ok(platform.templates instanceof TemplateService)
  assert.ok(platform.gateways instanceof ProviderService)
  assert.ok(platform.providerKeys instanceof CredentialService)
  assert.equal(platform.pluginSecrets, platform.providerKeys, 'plugin secrets and provider keys share one credential store instance')
  const modelSource: PlatformModelSource = platform.modelSource
  assert.ok(modelSource, 'the model catalog data source is derived from the gateway manifest and the credential store')
  // Every service writes under the kernel-resolved dataDir only (no probing of HELMX_DATA_DIR or ~/.helmx).
  const profile = await platform.profiles.ensureDefault()
  assert.equal(profile.id, 'assistant')
  assert.equal(profile.managedByPlugin, 'core:profiles')
  assert.equal(await platform.profiles.getSystem('assistant'), SYSTEM_DEFAULT)
  assert.deepEqual(await platform.profiles.list(), [profile])
  const template = await platform.templates.save('summarize', { label: 'Summarize', prompt: 'Summarize the thread' })
  assert.equal(template.id, 'summarize')
  assert.deepEqual(await platform.templates.list(), [template])
  const gateway = await platform.gateways.save([
    { id: 'gw', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true },
  ])
  assert.equal(gateway.length, 1)
  assert.deepEqual(await platform.gateways.get('gw'), gateway[0])
  await platform.providerKeys.set('gw', 'sk-gw')
  assert.deepEqual(await platform.providerKeys.listAll(), { gw: 'sk-gw' })
  assert.ok(await isPrivateMode(join(dataDir, 'credentials.json')), 'credentials.json must be written 0600')
  assert.deepEqual(await modelSource.listProviderConfigs(), gateway)
  assert.deepEqual(await modelSource.listApiKeys(), { gw: 'sk-gw' })
  assert.ok((await stat(join(dataDir, 'profiles', 'assistant', 'profile.json'))).isFile())
})

test('catalog mutations publish change events through the host port and honor the host writability guard', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-events-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const h = harness(dataDir)
  const saved = await h.platform.profiles.save({ id: 'writer', name: 'Writer', system: 'custom system' })
  assert.equal(await h.platform.profiles.getSystem('writer'), 'custom system')
  const template = await h.platform.templates.save('t1', { label: 'T1', prompt: 'p' })
  assert.deepEqual(
    h.published.map((e) => e.type),
    ['profile.changed', 'templates.changed'],
    'each successful mutation publishes exactly one change event after the write lands',
  )
  assert.deepEqual((h.published[0]!.payload as { profile: { id: string } }).profile.id, saved.id)
  assert.deepEqual((h.published[1]!.payload as { template: { id: string } }).template.id, template.id)

  h.writable = false
  await assert.rejects(() => h.platform.profiles.save({ id: 'late', name: 'Late' }), (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed')
  await assert.rejects(() => h.platform.templates.delete('t1'), (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed')
  assert.equal(h.published.length, 2, 'rejected writes never publish')
})

test('every default platform write entry honors the host writability guard before touching disk', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-guard-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const h = harness(dataDir)
  const isClosed = (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed'
  const gateway: ProviderConfig = { id: 'gw', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }

  // Seed through the guarded stores while writable, then lock the host: every write entry must reject.
  await h.platform.gateways.save([gateway])
  await h.platform.providerKeys.set('gw', 'sk-gw')
  await h.platform.pluginSecrets.setPluginSecret('test:plugin', 'token', 's3cret')
  h.writable = false
  const lockedSnapshot = await snapshotFiles(dataDir)
  const rejectsClosed = (fn: () => Promise<unknown>) => assert.rejects(fn, isClosed)
  await rejectsClosed(() => h.platform.gateways.save([{ ...gateway, label: 'renamed' }]))
  await rejectsClosed(() => h.platform.gateways.delete('gw'))
  await rejectsClosed(() => h.platform.providerKeys.set('other', 'sk-other'))
  await rejectsClosed(() => h.platform.providerKeys.delete('gw'))
  await rejectsClosed(() => h.platform.pluginSecrets.setPluginSecret('test:plugin', 'other', 'x'))
  await rejectsClosed(() => h.platform.pluginSecrets.deletePluginSecret('test:plugin', 'token'))
  await rejectsClosed(() => h.platform.pluginSecrets.deletePluginSecrets('test:plugin'))
  // Default Profile bootstrap is a write too: on a fresh directory it must not materialize while locked.
  await rejectsClosed(() => h.platform.profiles.ensureDefault())
  assert.equal(await h.platform.profiles.get('assistant'), undefined, 'locked host must not bootstrap the default Profile')

  // Nothing changed on disk: the seeded state is byte-identical to what the guarded writes produced.
  assert.deepEqual(await h.platform.gateways.list(), [gateway])
  assert.deepEqual(await h.platform.providerKeys.listAll(), { gw: 'sk-gw' })
  assert.deepEqual(await h.platform.pluginSecrets.listPluginSecrets(), { 'test:plugin': { token: 's3cret' } })
  // Reads stay available while locked (only mutations are gated).
  assert.deepEqual(await h.platform.modelSource.listApiKeys(), { gw: 'sk-gw' })
  assert.deepEqual(await snapshotFiles(dataDir), lockedSnapshot, 'every rejected write must leave the data directory byte-identical')

  // Unlocking restores writes (the guard is evaluated per call, never latched).
  h.writable = true
  await h.platform.profiles.ensureDefault()
  assert.ok(await h.platform.profiles.get('assistant'))
})

test('guarded Profile and Template operations keep their honest failure modes behind the ports', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-guards-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const { platform } = harness(dataDir)
  await platform.profiles.ensureDefault()
  // Default profile is protected and plugin-managed profiles cannot be spoofed or deleted.
  await assert.rejects(() => platform.profiles.deleteProfile('assistant'), (err: unknown) => err instanceof HelmxError && err.code === 'profile_default_locked')
  await assert.rejects(
    () => platform.profiles.createProfile({ id: 'spoof', managedByPlugin: 'test:owner' }),
    (err: unknown) => err instanceof HelmxError && err.code === 'profile_managed_by_plugin',
  )
  // Disabled-model preflight is a host hook: rejection happens before anything is persisted.
  await assert.rejects(
    () => platform.profiles.createProfile({ id: 'coder', model: 'faux/off' }, {
      assertModelEnabled: () => {
        throw new HelmxError('model_disabled', 'disabled', 409)
      },
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'model_disabled',
  )
  assert.equal(await platform.profiles.get('coder'), undefined)
  await assert.rejects(() => platform.profiles.getEnriched('missing'), (err: unknown) => err instanceof HelmxError && err.code === 'not_found')
  // Missing API keys and absent template deletions surface explicit not-found errors.
  await assert.rejects(() => platform.providerKeys.delete('absent'), (err: unknown) => err instanceof FileNotFoundError)
  await assert.rejects(() => platform.templates.delete('absent'), (err: unknown) => err instanceof HelmxError && err.code === 'not_found')
  // Template boundary validation is the shared protocol contract; corrupt stores fail loudly instead of resetting.
  assert.throws(() => validatePromptTemplate({ id: 'Bad Id', label: 'x', prompt: 'p' }), /illegal template id/)
  await writeFile(join(dataDir, 'templates.json'), '{ "templates": "nope" }')
  await assert.rejects(() => platform.templates.list(), /templates field must be an array/)
})

test('credential store isolates plugin secrets from provider keys and snapshots buckets without aliasing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-secrets-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const { platform } = harness(dataDir)
  await platform.pluginSecrets.setPluginSecret('test:plugin', 'token', 's3cret')
  await platform.providerKeys.set('gw', 'sk-gw')
  assert.equal(await platform.pluginSecrets.getPluginSecret('test:plugin', 'token'), 's3cret')
  assert.deepEqual(await platform.providerKeys.list(), ['gw'])
  const snapshot = await platform.pluginSecrets.listPluginSecrets()
  assert.deepEqual(snapshot, { 'test:plugin': { token: 's3cret' } })
  snapshot['test:plugin']!['token'] = 'mutated'
  assert.equal(await platform.pluginSecrets.getPluginSecret('test:plugin', 'token'), 's3cret', 'snapshots are copies, never live store state')
  await platform.pluginSecrets.deletePluginSecret('test:plugin', 'token')
  assert.deepEqual(await platform.pluginSecrets.listPluginSecrets(), {})
  assert.deepEqual(await platform.providerKeys.listAll(), { gw: 'sk-gw' }, 'provider keys are untouched by plugin secret operations')
})
