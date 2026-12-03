/**
 * Platform port boundary: the kernel consumes platform catalogs (profiles / templates / model
 * gateways / credentials) exclusively through `@helmx/protocol` ports, requires an injected factory
 * (explicit `platform_unavailable`, never a kernel-constructed default), and binds the factory's
 * event publish + writability guard to the assembled runtime core.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HelmxError, type PlatformHostPorts, type PlatformPorts } from '@helmx/protocol'
import { createPlatform } from '@helmx/platform'
import { KernelRuntime } from '../src/runtime/index.js'
import { makeTempDir, cleanupDir } from './helpers.js'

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

  it('runtime exposes the factory-built services through ports and binds event publish + writability guard to the core', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-ports-')
    const dataDir = join(root, 'data')
    const hosts: PlatformHostPorts[] = []
    const factory = (host: PlatformHostPorts): PlatformPorts => {
      hosts.push(host)
      return createPlatform(host)
    }
    const kernel = await KernelRuntime.open({ platform: factory, dataDir, cwd: root, autoResume: false })
    try {
      assert.equal(hosts.length, 1, 'the factory is invoked exactly once per boot')
      assert.equal(hosts[0]!.dataDir, dataDir, 'the kernel hands its resolved data directory to the platform factory')
      assert.equal(kernel.platform.profiles, kernel.profiles, 'runtime facade and port surface are the same platform instances')
      assert.equal(kernel.platform.credentials, kernel.credentials)
      assert.equal(kernel.platform.providers, kernel.providers)
      assert.equal(kernel.platform.templates, kernel.templates)

      // Catalog change events published by platform services reach the kernel event bus (single delivery boundary).
      const off = kernel.onEvent('profile.changed', () => undefined)
      const seqBefore = kernel.events.seq
      const saved = await kernel.profiles.save({ id: 'ports-role', name: 'Ports' })
      assert.equal(saved.id, 'ports-role')
      assert.ok(kernel.events.seq > seqBefore, 'profile.changed must be published through the bound kernel EventHub')
      off()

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
