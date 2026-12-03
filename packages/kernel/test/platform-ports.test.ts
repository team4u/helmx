/**
 * Platform port boundary: the kernel consumes platform catalogs (profiles / templates / model gateways /
 * credentials) exclusively through consumer-side narrow ports (`src/platform-ports.ts`), requires an
 * injected factory (explicit `platform_unavailable`, never a kernel-constructed default), binds the
 * factory's event publish + writability guard to the assembled runtime core, and keeps managed process
 * tokens with the kernel-owned authority. No runtime-wide platform lookup surface is exposed.
 *
 * Write guard matrix (every real platform write entry: gateway save/delete, provider key set/delete,
 * plugin secret set/delete, default Profile bootstrap, catalog saves): closed -> `503 runtime_closed`,
 * fatal storage -> the recorded fatal error (see context-and-fatal-storage.test.ts), unbound (the
 * factory invoked writes before the kernel bound its guard) -> `501 platform_unavailable`. Each entry is
 * proven on its own with a before/after byte snapshot of the data directory.
 *
 * Determinism: platform write methods consult the host guard synchronously as their first statement
 * (before any `await`), so invoking them inside the factory — before it returns and before the runtime
 * binds its guard — fixes the unbound outcome at invocation time; the test awaits the already-rejected
 * promises afterwards without any timing/polling dependence.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { HelmxError, type ProviderConfig } from '@helmx/protocol'
import { createPlatform } from '@helmx/platform'
import { KernelRuntime } from '../src/runtime/index.js'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { bootstrapKernelRuntime } from '../src/runtime/runtime-bootstrap.js'
import type { PlatformHostPorts, PlatformServices } from '../src/platform-ports.js'
import { makeTempDir, cleanupDir } from './helpers.js'
import { assertRejectedWriteLeavesDirUnchanged, snapshotFiles } from '@helmx/test-kit/node'

const GATEWAY: ProviderConfig = { id: 'gw-fixture', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }

const PLATFORM_WRITE_ENTRY_NAMES = [
  'providers.save',
  'providers.delete',
  'credentials.set',
  'credentials.delete',
  'pluginSecrets.setPluginSecret',
  'pluginSecrets.deletePluginSecret',
  'pluginSecrets.deletePluginSecrets',
  'profiles.ensureDefault',
  'profiles.save',
  'templates.save',
] as const

/** Kernel facade view over factory-built services (the runtime exposes gateways/providerKeys as providers/credentials). */
function facadeOf(services: PlatformServices) {
  return { ...services, providers: services.gateways, credentials: services.providerKeys }
}

/** Every real platform write entry in `PLATFORM_WRITE_ENTRY_NAMES` order. */
function platformWriteEntries(
  facade: ReturnType<typeof facadeOf>,
  services: Pick<PlatformServices, 'pluginSecrets'>,
): Array<(typeof PLATFORM_WRITE_ENTRY_NAMES)[number] extends infer N ? [N, () => Promise<unknown>] : never> {
  const lateGateway: ProviderConfig = { ...GATEWAY, id: 'late-gw' }
  return [
    ['providers.save', () => facade.providers.save([lateGateway])],
    ['providers.delete', () => facade.providers.delete(GATEWAY.id)],
    ['credentials.set', () => facade.credentials.set('late-provider', 'sk-late')],
    ['credentials.delete', () => facade.credentials.delete(GATEWAY.id)],
    ['pluginSecrets.setPluginSecret', () => services.pluginSecrets.setPluginSecret('test:plugin', 'k', 'v')],
    ['pluginSecrets.deletePluginSecret', () => services.pluginSecrets.deletePluginSecret('test:plugin', 'k')],
    ['pluginSecrets.deletePluginSecrets', () => services.pluginSecrets.deletePluginSecrets('test:plugin')],
    ['profiles.ensureDefault', () => facade.profiles.ensureDefault()],
    ['profiles.save', () => facade.profiles.save({ id: 'late-role', name: 'Late' })],
    ['templates.save', () => facade.templates.save('late', { label: 'Late', prompt: 'p' })],
  ]
}

const isHelmx = (code: string, status: number) => (err: unknown) =>
  err instanceof HelmxError && err.code === code && err.status === status

describe('platform ports', { timeout: 60_000 }, () => {
  it('open() without a platform factory fails explicitly with platform_unavailable and touches no storage', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-missing-')
    const dataDir = join(root, 'data')
    try {
      // Simulate a caller without compile-time checking (plain JS embedding): the factory is mandatory at runtime too.
      const openWithoutPlatform = KernelRuntime.open as unknown as (
        options: Omit<Parameters<typeof KernelRuntime.open>[0], 'platform'>,
      ) => Promise<KernelRuntime>
      await assert.rejects(() => openWithoutPlatform({ dataDir, cwd: root, autoResume: false }), isHelmx('platform_unavailable', 501))
      assert.equal(existsSync(dataDir), false, 'the missing-factory rejection must happen before any storage is created')
    } finally {
      await cleanupDir(root)
    }
  })

  it('factory-built services reach the runtime as narrow consumer ports (no lookup surface); closed state rejects every write entry with 503 and leaves disk byte-identical', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-ports-')
    const dataDir = join(root, 'data')
    const hosts: PlatformHostPorts[] = []
    const built: PlatformServices[] = []
    const factory = (host: PlatformHostPorts): PlatformServices => {
      hosts.push(host)
      const services = createPlatform(host)
      built.push(services)
      return services
    }
    const kernel = await KernelRuntime.open({ platform: factory, dataDir, cwd: root, autoResume: false })
    try {
      assert.equal(hosts.length, 1, 'the factory is invoked exactly once per boot')
      assert.equal(hosts[0]!.dataDir, dataDir, 'the kernel hands its resolved data directory to the platform factory')
      assert.equal('platform' in kernel, false, 'no runtime-wide platform lookup surface is exposed')
      // The kernel-hosted adapters (HTTP routes / core:* actions) see the catalog ports; the session runtime
      // consumers are typed as ProfileReader / ModelSource only.
      assert.equal(kernel.profiles, built[0]!.profiles)
      assert.equal(kernel.templates, built[0]!.templates)
      assert.equal(kernel.credentials, built[0]!.providerKeys)
      assert.equal(kernel.providers, built[0]!.gateways)

      // Startup bootstrapped the resident default Profile through the reader port (assistant stays default).
      const assistant = await kernel.profiles.get('assistant')
      assert.ok(assistant, 'ensureDefault must run through the injected Profile store at boot')
      assert.equal(assistant.managedByPlugin, 'core:profiles')

      // Model catalog data source: gateway manifest + API keys flow from the platform into ModelRegistry rebuilds.
      await kernel.providers.save([GATEWAY])
      await kernel.credentials.set(GATEWAY.id, 'sk-gw-fixture')
      await kernel.models.reloadModels()
      assert.ok(kernel.models.listModelProviders().some((provider) => provider.id === GATEWAY.id), 'reload must read providers from the platform model source')
      assert.equal(kernel.models.apiKeyCache[GATEWAY.id], 'sk-gw-fixture', 'API keys are warmed from the platform model source')

      // Catalog change events published by platform services reach the kernel event bus (single delivery boundary).
      const off = kernel.onEvent('profile.changed', () => undefined)
      const seqBefore = kernel.events.seq
      const saved = await kernel.profiles.save({ id: 'ports-role', name: 'Ports' })
      assert.equal(saved.id, 'ports-role')
      assert.ok(kernel.events.seq > seqBefore, 'profile.changed must be published through the bound kernel EventHub')
      off()

      // Managed process tokens come from the kernel-owned authority, never from a platform service.
      assert.ok(kernel.processTokens instanceof ProcessTokenAuthority)
      assert.match(kernel.processToken ?? '', /^[0-9a-f]{64}$/)
    } finally {
      await kernel.close()
    }
    // Closed state (stable instance): every platform write entry rejects before touching disk; each entry
    // is proven on its own with a before/after byte snapshot of the data directory.
    const entries = platformWriteEntries(facadeOf(built[0]!), built[0]!)
    assert.deepEqual(entries.map(([name]) => name), PLATFORM_WRITE_ENTRY_NAMES)
    for (const [entry, write] of entries) {
      await assertRejectedWriteLeavesDirUnchanged(dataDir, write, isHelmx('runtime_closed', 503), `closed ${entry}`)
    }
    // Reads stay available while closed; only mutations are gated.
    assert.deepEqual(await kernel.credentials.listAll(), { [GATEWAY.id]: 'sk-gw-fixture' })
    await cleanupDir(root)
  })

  it('unbound state: writes invoked by the factory before it returns (guard not yet bound) fail closed with 501 platform_unavailable and never reach disk', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-prebind-')
    const dataDir = join(root, 'data')
    // Recorded synchronously inside the factory: the direct host guard call plus every write entry's
    // rejection (platform write methods consult the guard as their first statement, before any await).
    let directGuardError: unknown
    let attempted = 0
    const unbound: Array<Promise<[string, unknown]>> = []
    const kernel = await KernelRuntime.open({
      platform: (host) => {
        const services = createPlatform(host)
        try {
          host.assertWritable()
        } catch (error) {
          directGuardError = error
        }
        for (const [entry, write] of platformWriteEntries(facadeOf(services), services)) {
          attempted += 1
          unbound.push(write().then(
            () => [entry, new Error('write succeeded while unbound')] as [string, unknown],
            (error: unknown) => [entry, error] as [string, unknown],
          ))
        }
        return services
      },
      dataDir,
      cwd: root,
      autoResume: false,
    })
    try {
      // The direct call is rejected synchronously while unbound (no dependence on when the promise settles).
      assert.ok(isHelmx('platform_unavailable', 501)(directGuardError), `direct host.assertWritable() before binding: ${String(directGuardError)}`)
      assert.equal(attempted, PLATFORM_WRITE_ENTRY_NAMES.length, 'every write entry was invoked before the factory returned')
      const results = await Promise.all(unbound)
      assert.deepEqual(results.map(([name]) => name), PLATFORM_WRITE_ENTRY_NAMES)
      for (const [entry, error] of results) {
        assert.ok(isHelmx('platform_unavailable', 501)(error), `${entry}: expected 501 platform_unavailable while unbound, got ${String(error)}`)
      }
      // None of the unbound writes materialized: only the post-bind default Profile bootstrap exists on disk.
      const files = Object.keys(await snapshotFiles(dataDir))
      assert.ok(!files.includes('providers.json'), 'unbound gateway write must not create providers.json')
      assert.ok(!files.includes('credentials.json'), 'unbound credential/plugin-secret writes must not create credentials.json')
      assert.ok(!files.includes('templates.json'), 'unbound template write must not create templates.json')
      assert.ok(files.includes('profiles/assistant/profile.json'), 'the post-bind default Profile bootstrap still runs')
      assert.ok(!files.includes('profiles/late-role/profile.json'), 'unbound catalog save must not create the profile')
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })

  it('the bound host guard is consulted exactly once by every default store write entry before anything lands on disk', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-bootstrap-')
    const dataDir = join(root, 'data')
    const boot = await bootstrapKernelRuntime({ platform: createPlatform, dataDir, cwd: root })
    try {
      const services = boot.platform
      let guardCalls = 0
      boot.bindPlatformHost(() => undefined, () => {
        guardCalls += 1
        throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      })
      const before = await snapshotFiles(dataDir)
      const entries = platformWriteEntries(facadeOf(services), services)
      for (const [entry, write] of entries) {
        await assert.rejects(write, isHelmx('runtime_closed', 503), `${entry}: must consult the bound guard`)
      }
      assert.equal(guardCalls, entries.length, 'each write entry consults the guard exactly once and aborts before any file change')
      assert.deepEqual(await snapshotFiles(dataDir), before, 'no store wrote anything while the guard rejected')
    } finally {
      await boot.harness.close(BACKGROUND_CONTEXT)
      await boot.store.close()
      await boot.database.close()
      await cleanupDir(root)
    }
  })
})
