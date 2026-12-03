/**
 * `@helmx/platform` contract: `createPlatform` assembles the default platform services bound to the
 * kernel-owned data directory and host ports, every service satisfies its kernel-facing port, catalog
 * change events flow through the host publish port, and the host writability guard gates writes.
 */
import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { HelmxError, validatePromptTemplate, type ProfileChangedEvent, type ProviderConfig, type TemplatesChangedEvent } from '@helmx/protocol'
import { FileNotFoundError, isPrivateMode, withFileLock } from '@helmx/env-io'
import { assertRejectedWriteLeavesDirUnchanged, cleanupDir, makeTempDir, snapshotFiles } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import {
  createPlatform,
  CredentialService,
  ProfileService,
  ProviderService,
  SYSTEM_DEFAULT,
  TemplateService,
  type PlatformHost,
  type PlatformModelSource,
  type PlatformWriteOptions,
} from '../src/index.js'

type PlatformChangeEvent = ProfileChangedEvent | TemplatesChangedEvent
type Platform = ReturnType<typeof createPlatform>

interface Harness {
  platform: Platform
  published: Array<{ type: string; payload: unknown }>
}

function harness(dataDir: string): Harness {
  const published: Array<{ type: string; payload: unknown }> = []
  const host: PlatformHost = {
    dataDir,
    publish: (type, payload) => {
      published.push({ type, payload })
      return undefined
    },
    assertWritable: () => undefined,
  }
  return { platform: createPlatform(host), published }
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

test('catalog mutations publish change events through the host port exactly once per successful write', { timeout: 60_000 }, async (t) => {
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
})

/** Every real platform write entry, in a fixed order, through the factory-built services. */
function writeEntries(platform: Platform): Array<[string, () => Promise<unknown>]> {
  const gateway: ProviderConfig = { id: 'gw', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }
  return [
    ['gateways.save', () => platform.gateways.save([gateway])],
    ['gateways.delete', () => platform.gateways.delete('missing')],
    ['providerKeys.set', () => platform.providerKeys.set('gw', 'sk-gw')],
    ['providerKeys.delete', () => platform.providerKeys.delete('missing')],
    ['pluginSecrets.setPluginSecret', () => platform.pluginSecrets.setPluginSecret('test:plugin', 'k', 'v')],
    ['pluginSecrets.deletePluginSecret', () => platform.pluginSecrets.deletePluginSecret('test:plugin', 'k')],
    ['pluginSecrets.deletePluginSecrets', () => platform.pluginSecrets.deletePluginSecrets('test:plugin')],
    ['profiles.ensureDefault', () => platform.profiles.ensureDefault()],
    ['profiles.save', () => platform.profiles.save({ id: 'late', name: 'Late' })],
    ['templates.save', () => platform.templates.save('late', { label: 'Late', prompt: 'p' })],
  ]
}

const isRuntimeClosed = (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed' && err.status === 503

test('every default platform write entry consults the host guard exactly once and rejects before touching disk (per-entry snapshot)', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-guard-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // The host guard rejects from the very first call: nothing can be seeded, so every write entry is proven
  // against an empty directory and must leave it byte-identical.
  let guardCalls = 0
  const platform = createPlatform({
    dataDir,
    publish: () => undefined,
    assertWritable: () => {
      guardCalls += 1
      throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
  })
  const entries = writeEntries(platform)
  for (const [entry, write] of entries) {
    const callsBefore = guardCalls
    await assertRejectedWriteLeavesDirUnchanged(dataDir, write, isRuntimeClosed, entry)
    assert.equal(guardCalls, callsBefore + 1, `${entry}: the guard must be consulted exactly once, before any enqueue/file lock/write`)
  }
  assert.deepEqual(await snapshotFiles(dataDir), {}, 'no write entry may create or change any file while the guard rejects')
})

test('ensureDefault: concurrent bootstrap under the real profile.json lock writes exactly once and consults the guard right before writing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-ensure-default-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  let guardCalls = 0
  const profiles = new ProfileService(dataDir, undefined, {
    assertWritable: () => {
      guardCalls += 1
    },
  })
  const lockPath = join(dataDir, 'profiles', 'assistant', 'profile.json')

  // Hold the profile.json write lock from the test so both bootstrap attempts queue on it deterministically:
  // the first attempt must perform the write, the second must observe the existing profile and write nothing.
  const lockHeld = deferred<void>()
  const release = deferred<void>()
  const holding = withFileLock(lockPath, async () => {
    lockHeld.resolve()
    await release.promise
  })
  await lockHeld.promise
  const first = profiles.ensureDefault()
  const second = profiles.ensureDefault()
  // Both attempts passed the pre-lock guard synchronously (2 calls) and are now queued behind the held lock.
  assert.equal(guardCalls, 2, 'each attempt consults the guard before acquiring the lock')
  assert.equal(await profiles.get('assistant'), undefined, 'nothing is written while the lock is held')
  release.resolve()
  await holding
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(a, b)
  assert.equal(a.id, 'assistant')
  // Exactly one in-lock guard call happened: only the writing attempt re-checks the guard right before writing.
  assert.equal(guardCalls, 3, 'exactly one attempt reaches the in-lock guard check that precedes the write')
  assert.equal((await readFile(join(dataDir, 'profiles', 'assistant', 'SYSTEM.md'), 'utf8')), SYSTEM_DEFAULT)
  assert.ok((await stat(lockPath)).isFile())
})

/**
 * Queued-write races: every write re-checks the host guard under its queue / file lock, right before the
 * atomic write, so a host that turns closed/fatal *after* the pre-check but *before* the lock is acquired
 * never lands on disk. Barriers are deterministic (microtask-ordered instance queues, real file locks, deferreds).
 */
function flipGuard(): { options: PlatformWriteOptions; lock: () => void } {
  let writable = true
  return {
    options: {
      assertWritable: () => {
        if (!writable) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
    lock: () => {
      writable = false
    },
  }
}

test('queued-write race on instance queues (providers/templates): locking the host after the pre-check rejects under the queue and writes nothing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-queue-race-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const gateway: ProviderConfig = { id: 'gw', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }
  for (const [entry, start] of [
    ['gateways.save', (guard: PlatformWriteOptions) => new ProviderService(dataDir, guard).save([gateway])],
    ['gateways.delete', (guard: PlatformWriteOptions) => new ProviderService(dataDir, guard).delete('missing')],
    ['templates.save', (guard: PlatformWriteOptions) => new TemplateService(dataDir, undefined, guard).save('t', { label: 'T', prompt: 'p' })],
    ['templates.delete', (guard: PlatformWriteOptions) => new TemplateService(dataDir, undefined, guard).delete('missing')],
  ] as const) {
    const guard = flipGuard()
    // The pre-check passes synchronously; the queued callback runs in a later microtask, after the flip below.
    // The outcome is captured synchronously so the rejection is never left unhandled.
    const pending = start(guard.options)
    guard.lock()
    const outcome = pending.then(
      () => new Error(`${entry}: write landed after the host locked`),
      (error: unknown) => error,
    )
    const before = await snapshotFiles(dataDir)
    assert.ok(isRuntimeClosed(await outcome), `${entry}: the under-queue re-check must reject the queued write`)
    assert.deepEqual(await snapshotFiles(dataDir), before, `${entry}: a queued write must not land after the host locked`)
  }
  assert.deepEqual(await snapshotFiles(dataDir), {}, 'no queued write may land after the host locked')
})

test('queued-write race on file locks (provider keys, plugin secrets, default Profile): locking the host while the write waits for the lock rejects under the lock and writes nothing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-lock-race-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const lockHeld = deferred<void>()
  const release = deferred<void>()
  // Hold the credentials.json lock (provider keys + plugin secrets) and the profile.json lock (default bootstrap).
  const holdingCredentials = withFileLock(join(dataDir, 'credentials.json'), async () => {
    lockHeld.resolve()
    await release.promise
  })
  const holdingProfile = withFileLock(join(dataDir, 'profiles', 'assistant', 'profile.json'), async () => {
    await release.promise
  })
  await lockHeld.promise
  const guard = flipGuard()
  const credentials = new CredentialService(dataDir, guard.options)
  const profiles = new ProfileService(dataDir, undefined, guard.options)
  const pending = [
    credentials.set('gw', 'sk-gw'),
    credentials.setPluginSecret('test:plugin', 'k', 'v'),
    profiles.ensureDefault(),
  ]
  // Every attempt passed the pre-check while the host was writable and is now waiting for the lock; outcomes
  // are captured synchronously so no rejection is left unhandled while the snapshots are taken.
  guard.lock()
  const outcomes = pending.map((write, index) =>
    write.then(
      () => new Error(`write #${index} landed after the host locked`),
      (error: unknown) => error,
    ),
  )
  const before = await snapshotFiles(dataDir)
  assert.deepEqual(before, {}, 'nothing existed on disk while the writes were queued')
  release.resolve()
  await Promise.all([holdingCredentials, holdingProfile])
  for (const [index, outcome] of outcomes.entries()) {
    assert.ok(isRuntimeClosed(await outcome), `write #${index}: the under-lock re-check must reject the queued write`)
  }
  assert.deepEqual(await snapshotFiles(dataDir), before, 'no write queued before the host locked may land on disk')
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
