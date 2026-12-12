/**
 * Platform port boundary: narrow consumer ports (`src/platform-ports.ts`), mandatory `platform` &
 * `execution` factories, write-guard matrix (closed -> 503, unbound -> 500, queued lock/queue close races),
 * and single-check guard consultation across all real platform write entries.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { HelmxError, type ProviderConfig } from '@helmx/protocol'
import { createPlatform } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'
import { JsonConfigFile, withFileLock } from '@helmx/env-io'
import { verifyBearerToken } from '@helmx/hub-http'
import { deferred } from '@helmx/test-kit'
import { assertRejectedWriteLeavesDirUnchanged, snapshotFiles } from '@helmx/test-kit/node'
import { KernelRuntime } from '../src/runtime/index.js'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { bootstrapKernelRuntime } from '../src/runtime/runtime-bootstrap.js'
import type { PlatformHostPorts, PlatformServices } from '../src/platform-ports.js'
import { useTempDir } from './helpers.js'
import { openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'

const GATEWAY: ProviderConfig = {
  id: 'gw-fixture',
  protocol: 'openai',
  baseUrl: 'https://gw.example/v1',
  models: ['m1'],
  enabled: true,
}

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
  'nodeCredentials.issueToken',
  'nodeCredentials.removeToken',
  'accounts.setup',
  'accounts.login',
  'skills.saveCustomSkill',
  'skills.deleteCustomSkill',
  'skills.ensureSkill',
  'skills.reconcileManagedOwners',
] as const

function facadeOf(services: PlatformServices) {
  return { ...services, providers: services.gateways, credentials: services.providerKeys }
}

function platformWriteEntries(
  facade: ReturnType<typeof facadeOf>,
  services: Pick<PlatformServices, 'pluginSecrets' | 'nodeCredentials' | 'accounts'>,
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
    ['nodeCredentials.issueToken', () => services.nodeCredentials.issueToken('late-node', () => undefined)],
    [
      'nodeCredentials.removeToken',
      () =>
        services.nodeCredentials.removeToken('late-node', {
          beforeRelease: () => undefined,
          afterRelease: () => undefined,
        }),
    ],
    ['accounts.setup', () => facade.accounts.setup('late-account-pw')],
    ['accounts.login', () => facade.accounts.login('late-account-pw')],
    ['skills.saveCustomSkill', () => facade.skills.saveCustomSkill('late-skill', { skillMd: '---\nname: late\n---\nbody\n' })],
    ['skills.deleteCustomSkill', () => facade.skills.deleteCustomSkill('late-skill')],
    [
      'skills.ensureSkill',
      () =>
        facade.skills.ensureSkill({
          id: 'late-managed',
          skillMd: '---\nname: late-managed\nmanagedByPlugin: test:plugin\n---\nbody\n',
          references: { 'guide.md': '# guide\n' },
        }),
    ],
    ['skills.reconcileManagedOwners', () => facade.skills.reconcileManagedOwners(['test:plugin'])],
  ]
}

const isHelmx = (code: string, status: number) => (err: unknown) =>
  err instanceof HelmxError && err.code === code && err.status === status

describe('platform ports', () => {
  it('open() without a platform factory fails explicitly with platform_unavailable (no storage)', async (t) => {
    const root = useTempDir(t, 'helmx-platform-missing-')
    const dataDir = join(root, 'data')
    const openWithoutPlatform = KernelRuntime.open as unknown as (
      options: Omit<Parameters<typeof KernelRuntime.open>[0], 'platform'>,
    ) => Promise<KernelRuntime>
    await assert.rejects(
      () => openWithoutPlatform({ execution: createEnvFabric, dataDir, cwd: root, autoResume: false }),
      isHelmx('platform_unavailable', 501),
    )
    assert.equal(existsSync(dataDir), false)
  })

  it('open() without an EnvFabric factory fails explicitly with env_fabric_unavailable', async (t) => {
    const root = useTempDir(t, 'helmx-envfabric-missing-')
    const dataDir = join(root, 'data')
    const openWithoutExecution = KernelRuntime.open as unknown as (
      options: Omit<Parameters<typeof KernelRuntime.open>[0], 'execution'>,
    ) => Promise<KernelRuntime>
    await assert.rejects(
      () => openWithoutExecution({ platform: createPlatform, dataDir, cwd: root, autoResume: false }),
      isHelmx('env_fabric_unavailable', 501),
    )
    assert.equal(existsSync(dataDir), false)
  })

  it('factory result without nodeCredentials fails boot with platform_unavailable', async (t) => {
    const root = useTempDir(t, 'helmx-platform-node-creds-missing-')
    const dataDir = join(root, 'data')
    await assert.rejects(
      () =>
        openRuntime(dataDir, {
          useFaux: false,
          cwd: root,
          autoResume: false,
          platform: (host) => ({ ...createPlatform(host), nodeCredentials: undefined as never }),
        }),
      isHelmx('platform_unavailable', 501),
    )
  })

  it('factory services reach runtime as narrow ports; closed state rejects writes cleanly', async (t) => {
    const root = useTempDir(t, 'helmx-platform-ports-')
    const dataDir = join(root, 'data')
    const hosts: PlatformHostPorts[] = []
    const built: PlatformServices[] = []
    const kernel = await openRuntime(dataDir, {
      useFaux: false,
      cwd: root,
      autoResume: false,
      platform: (host) => {
        hosts.push(host)
        const services = createPlatform(host)
        built.push(services)
        return services
      },
    })
    try {
      assert.equal(hosts.length, 1)
      assert.equal(hosts[0]!.dataDir, dataDir)
      assert.deepEqual([...hosts[0]!.externalSkillRoots], [])
      assert.equal('platform' in kernel, false, 'no runtime-wide platform lookup surface is exposed')
      assert.equal(kernel.profiles, built[0]!.profiles)
      assert.equal(kernel.templates, built[0]!.templates)
      assert.equal(kernel.skills, built[0]!.skills)
      assert.ok((await kernel.skills.list()).some((s) => s.id === 'helmx-cli' && s.managedByPlugin === 'core:host'))
      assert.equal(kernel.credentials, built[0]!.providerKeys)
      assert.equal(kernel.providers, built[0]!.gateways)

      const assistant = await kernel.profiles.get('assistant')
      assert.ok(assistant && assistant.managedByPlugin === 'core:profiles')

      await kernel.providers.save([GATEWAY])
      await kernel.credentials.set(GATEWAY.id, 'sk-gw-fixture')
      await kernel.models.reloadModels()
      assert.ok(kernel.models.listModelProviders().some((p) => p.id === GATEWAY.id))
      assert.equal(kernel.models.apiKeyCache[GATEWAY.id], 'sk-gw-fixture')

      const off = kernel.onEvent('profile.changed', () => undefined)
      const seqBefore = kernel.events.seq
      assert.equal((await kernel.profiles.save({ id: 'ports-role', name: 'Ports' })).id, 'ports-role')
      assert.ok(kernel.events.seq > seqBefore)
      off()

      assert.ok(kernel.processTokens instanceof ProcessTokenAuthority)
      assert.match(kernel.processToken ?? '', /^[0-9a-f]{64}$/)

      assert.equal(kernel.auth, built[0]!.accounts)
      const { token: userToken } = await kernel.auth.setup('ports-account-pw')
      assert.deepEqual(await verifyBearerToken(kernel, userToken), { kind: 'user' })
      assert.equal(await kernel.auth.verifyToken(kernel.processToken ?? ''), false)
      assert.deepEqual(await verifyBearerToken(kernel, kernel.processToken ?? ''), { kind: 'process' })

      assert.deepEqual(await kernel.auth.status(), { configured: true })
      const fastToken = randomBytes(32).toString('hex')
      const config = new JsonConfigFile(join(dataDir, 'config.json'))
      const auth = (await config.get())['auth'] as {
        passwordSalt: string
        passwordHash: string
        tokens: Record<string, { digest: string; createdAt: string }>
      }
      await config.update({
        auth: {
          ...auth,
          tokens: {
            ...auth.tokens,
            't-fast': {
              digest: createHash('sha256').update(fastToken, 'utf8').digest('hex'),
              createdAt: new Date().toISOString(),
            },
          },
        },
      })
      assert.equal(await kernel.auth.verifyToken(fastToken), true)
      assert.deepEqual(await verifyBearerToken(kernel, fastToken), { kind: 'user' })
    } finally {
      await kernel.close()
    }

    const entries = platformWriteEntries(facadeOf(built[0]!), built[0]!)
    assert.deepEqual(entries.map(([name]) => name), PLATFORM_WRITE_ENTRY_NAMES)
    for (const [entry, write] of entries) {
      await assertRejectedWriteLeavesDirUnchanged(dataDir, write, isHelmx('runtime_closed', 503), `closed ${entry}`)
    }
    assert.deepEqual(await kernel.credentials.listAll(), { [GATEWAY.id]: 'sk-gw-fixture' })
  })

  it('unbound state: inside awaited factory barrier, every write entry fails closed with 500', async (t) => {
    const root = useTempDir(t, 'helmx-platform-prebind-')
    const dataDir = join(root, 'data')
    const report: {
      directGuardError: unknown
      directRedactionError: unknown
      entries: Array<{ entry: string; error: unknown; before: Record<string, string>; after: Record<string, string> }>
    } = { directGuardError: undefined, directRedactionError: undefined, entries: [] }

    const kernel = await openTestRuntime(t, {
      dir: dataDir,
      useFaux: false,
      cwd: root,
      autoResume: false,
      platform: async (host) => {
        const services = createPlatform(host)
        try { host.assertWritable() } catch (error) { report.directGuardError = error }
        try { host.addRedaction('unbound-probe-secret') } catch (error) { report.directRedactionError = error }
        for (const [entry, write] of platformWriteEntries(facadeOf(services), services)) {
          const before = await snapshotFiles(host.dataDir)
          const error = await write().then(() => new Error('write succeeded while unbound'), (err: unknown) => err)
          report.entries.push({ entry, error, before, after: await snapshotFiles(host.dataDir) })
        }
        return services
      },
    })

    assert.ok(isHelmx('internal_error', 500)(report.directGuardError))
    assert.ok(isHelmx('internal_error', 500)(report.directRedactionError))
    assert.deepEqual(report.entries.map((e) => e.entry), PLATFORM_WRITE_ENTRY_NAMES)
    for (const { entry, error, before, after } of report.entries) {
      assert.ok(isHelmx('internal_error', 500)(error), `${entry}: ${String(error)}`)
      assert.deepEqual(after, before, `${entry}: must leave disk unchanged`)
      assert.ok(
        Object.keys(after).every(
          (f) =>
            !/^(providers|credentials|templates|config)\.json$/.test(f) &&
            !f.startsWith('profiles/') &&
            !f.startsWith('skills/'),
        ),
        `${entry}: unexpected catalog files ${Object.keys(after).join(', ')}`,
      )
    }

    const issued = await kernel.nodes.issueNodeToken('port-node')
    assert.match(issued.token, /^port-node:[A-Za-z0-9_-]{32}$/)
    assert.equal(kernel.stash.redact(`leak ${issued.token}`), 'leak [REDACTED]')
    assert.equal(kernel.stash.redact(`leak ${issued.token.slice('port-node:'.length)}`), 'leak [REDACTED]')
    const persisted = (await new JsonConfigFile(join(dataDir, 'config.json')).get())['nodes'] as Record<string, string>
    assert.deepEqual(Object.keys(persisted), ['port-node'])
    assert.match(persisted['port-node']!, /^[0-9a-f]{64}$/)
    assert.ok(!JSON.stringify(persisted).includes(issued.token))

    const files = Object.keys(await snapshotFiles(dataDir))
    assert.ok(
      !files.includes('providers.json') && !files.includes('credentials.json') && !files.includes('templates.json'),
    )
    assert.ok(!files.includes('profiles/late-role/profile.json'))
    assert.ok(!files.includes('skills/late-skill/SKILL.md') && !files.includes('skills/late-managed/SKILL.md'))
    assert.ok(files.includes('profiles/assistant/profile.json'))
    assert.ok(files.includes('skills/helmx-cli/SKILL.md'))
  })

  it('closed race: write queued behind file lock re-checks guard under lock and never lands after close', async (t) => {
    const root = useTempDir(t, 'helmx-platform-close-race-')
    const dataDir = join(root, 'data')
    const kernel = await openTestRuntime(t, { dir: dataDir, useFaux: false, cwd: root, autoResume: false })
    const lockHeld = deferred<void>()
    const release = deferred<void>()
    const holding = withFileLock(join(dataDir, 'credentials.json'), async () => {
      lockHeld.resolve()
      await release.promise
    })
    await lockHeld.promise
    const pending = kernel.credentials.set('raced-provider', 'sk-raced')
    await kernel.close()
    const before = await snapshotFiles(dataDir)
    release.resolve()
    await holding
    await assert.rejects(pending, isHelmx('runtime_closed', 503))
    assert.deepEqual(await snapshotFiles(dataDir), before)
    assert.equal(existsSync(join(dataDir, 'credentials.json')), false)
  })

  it('closed race on instance queues (providers/templates): rejects on queue turn after close()', async (t) => {
    const root = useTempDir(t, 'helmx-platform-close-race-queue-')
    const dataDir = join(root, 'data')
    const kernel = await openTestRuntime(t, { dir: dataDir, useFaux: false, cwd: root, autoResume: false })
    const pending = [
      kernel.providers
        .save([GATEWAY])
        .then(() => new Error('providers.save landed after close'), (err: unknown) => err),
      kernel.templates
        .save('late', { label: 'Late', prompt: 'p' })
        .then(() => new Error('templates.save landed after close'), (err: unknown) => err),
    ]
    await kernel.close()
    const before = await snapshotFiles(dataDir)
    for (const outcome of pending) assert.ok(isHelmx('runtime_closed', 503)(await outcome))
    assert.deepEqual(await snapshotFiles(dataDir), before)
    assert.equal(existsSync(join(dataDir, 'providers.json')), false)
    assert.equal(existsSync(join(dataDir, 'templates.json')), false)
  })

  it('bound host guard is consulted exactly once by every default store write entry', async (t) => {
    const root = useTempDir(t, 'helmx-platform-bootstrap-')
    const dataDir = join(root, 'data')
    const boot = await bootstrapKernelRuntime({ platform: createPlatform, execution: createEnvFabric, dataDir, cwd: root })
    t.onTestFinished(async () => {
      await boot.harness.close(BACKGROUND_CONTEXT)
      await boot.store.close()
      await boot.database.close()
    })
    let guardCalls = 0
    boot.bindPlatformHost(
      () => undefined,
      () => {
        guardCalls += 1
        throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
      () => () => {},
    )
    const before = await snapshotFiles(dataDir)
    const entries = platformWriteEntries(facadeOf(boot.platform), boot.platform)
    for (const [entry, write] of entries) {
      await assert.rejects(write, isHelmx('runtime_closed', 503), `${entry}: must consult the bound guard`)
    }
    assert.equal(guardCalls, entries.length)
    assert.deepEqual(await snapshotFiles(dataDir), before)
  })
})
