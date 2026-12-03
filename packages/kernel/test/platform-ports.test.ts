/**
 * Platform port boundary: the kernel consumes platform catalogs (profiles / templates / model gateways /
 * credentials) exclusively through consumer-side narrow ports (`src/platform-ports.ts`), requires an
 * injected factory (explicit `platform_unavailable`, never a kernel-constructed default), binds the
 * factory's event publish + writability guard to the assembled runtime core, and keeps managed process
 * tokens with the kernel-owned authority. No runtime-wide platform lookup surface is exposed.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError, type ProviderConfig } from '@helmx/protocol'
import { createPlatform } from '@helmx/platform'
import { KernelRuntime } from '../src/runtime/index.js'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import type { PlatformHostPorts, PlatformServices } from '../src/platform-ports.js'
import { makeTempDir, cleanupDir } from './helpers.js'

const GATEWAY: ProviderConfig = { id: 'gw-fixture', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }

describe('platform ports', { timeout: 60_000 }, () => {
  it('open() without a platform factory fails explicitly with platform_unavailable and touches no storage', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-missing-')
    const dataDir = join(root, 'data')
    try {
      // Simulate a caller without compile-time checking (plain JS embedding): the factory is mandatory at runtime too.
      const openWithoutPlatform = KernelRuntime.open as unknown as (
        options: Omit<Parameters<typeof KernelRuntime.open>[0], 'platform'>,
      ) => Promise<KernelRuntime>
      await assert.rejects(
        () => openWithoutPlatform({ dataDir, cwd: root, autoResume: false }),
        (err: unknown) => err instanceof HelmxError && err.code === 'platform_unavailable' && err.status === 501,
      )
      assert.equal(existsSync(dataDir), false, 'the missing-factory rejection must happen before any storage is created')
    } finally {
      await cleanupDir(root)
    }
  })

  it('factory-built services reach the runtime as narrow consumer ports (no lookup surface) and share the kernel event bus + writability guard', { timeout: 60_000 }, async () => {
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

      // Platform writes share the kernel writability guard: closing the kernel rejects catalog writes.
      await kernel.close()
      await assert.rejects(
        () => kernel.profiles.save({ id: 'late-role', name: 'Late' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed',
      )
      await assert.rejects(
        () => kernel.templates.save('late', { label: 'Late', prompt: 'p' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed',
      )
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })
})
