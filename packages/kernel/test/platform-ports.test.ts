/**
 * Platform port boundary: the kernel consumes platform catalogs (profiles / templates / skills / model gateways /
 * credentials) and the single-user account policy exclusively through consumer-side narrow ports
 * (`src/platform-ports.ts`), requires an injected factory (explicit `platform_unavailable`, never a
 * kernel-constructed default), binds the factory's event publish + writability guard to the assembled runtime
 * core, and keeps managed process tokens with the kernel-owned authority (never aggregated into the account
 * port; the HTTP bearer gate classifies them itself). No runtime-wide platform lookup surface is exposed.
 *
 * Write guard matrix (every real platform write entry: gateway save/delete, provider key set/delete,
 * plugin secret set/delete, default Profile bootstrap, catalog saves, custom / managed skill sync, node token issue/remove, account setup/login): closed -> `503 runtime_closed`,
 * fatal storage -> the recorded fatal error (see context-and-fatal-storage.test.ts), unbound (a host write
 * before the kernel bound its guard: assembly ordering error) -> `500 internal_error` (a missing factory is
 * the distinct `501 platform_unavailable`). Each entry is proven on its own with a before/after byte snapshot
 * of the data directory. Queued writes re-check the guard under the queue / file lock, so a kernel that turns
 * closed/fatal while a write waits never lands it (deterministic lock barriers + deferreds).
 *
 * Determinism: `KernelRuntimeOptions.platform` may be async and is awaited before any runtime assembly, so
 * an async factory is a hard barrier — every write attempted inside it runs and settles while the guard is
 * provably unbound (500 internal_error), and each attempt is byte-snapshotted on its own. Queued writes that
 * passed the pre-check re-check the guard under the queue/file lock, so a close() during the wait never lands.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { HelmxError, type ProviderConfig } from '@helmx/protocol'
import { createPlatform } from '@helmx/platform'
import { KernelRuntime } from '../src/runtime/index.js'
import { verifyBearerToken } from '@helmx/hub-http'
import { ProcessTokenAuthority } from '../src/shared/process-token-authority.js'
import { bootstrapKernelRuntime } from '../src/runtime/runtime-bootstrap.js'
import type { PlatformHostPorts, PlatformServices } from '../src/platform-ports.js'
import { makeTempDir, cleanupDir } from './helpers.js'
import { assertRejectedWriteLeavesDirUnchanged, snapshotFiles } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import { JsonConfigFile, withFileLock } from '@helmx/env-io'
import { createEnvFabric } from '@helmx/envfabric'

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
  'nodeCredentials.issueToken',
  'nodeCredentials.removeToken',
  'accounts.setup',
  'accounts.login',
  'skills.saveCustomSkill',
  'skills.deleteCustomSkill',
  'skills.ensureSkill',
  'skills.reconcileManagedOwners',
] as const

/** Kernel facade view over factory-built services (the runtime exposes gateways/providerKeys as providers/credentials). */
function facadeOf(services: PlatformServices) {
  return { ...services, providers: services.gateways, credentials: services.providerKeys }
}

/** Every real platform write entry in `PLATFORM_WRITE_ENTRY_NAMES` order. */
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
    ['nodeCredentials.removeToken', () => services.nodeCredentials.removeToken('late-node', { beforeRelease: () => undefined, afterRelease: () => undefined })],
    ['accounts.setup', () => facade.accounts.setup('late-account-pw')],
    ['accounts.login', () => facade.accounts.login('late-account-pw')],
    ['skills.saveCustomSkill', () => facade.skills.saveCustomSkill('late-skill', { skillMd: '---\nname: late\n---\nbody\n' })],
    ['skills.deleteCustomSkill', () => facade.skills.deleteCustomSkill('late-skill')],
    ['skills.ensureSkill', () =>
      facade.skills.ensureSkill({
        id: 'late-managed',
        skillMd: '---\nname: late-managed\nmanagedByPlugin: test:plugin\n---\nbody\n',
        references: { 'guide.md': '# guide\n' },
      })],
    ['skills.reconcileManagedOwners', () => facade.skills.reconcileManagedOwners(['test:plugin'])],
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
      await assert.rejects(
        () => openWithoutPlatform({ execution: createEnvFabric, dataDir, cwd: root, autoResume: false }),
        isHelmx('platform_unavailable', 501),
      )
      assert.equal(existsSync(dataDir), false, 'the missing-factory rejection must happen before any storage is created')
    } finally {
      await cleanupDir(root)
    }
  })

  it('open() without an EnvFabric factory fails explicitly with env_fabric_unavailable and touches no storage', { timeout: 60_000 }, async () => {
    // Same discipline as the platform factory: the kernel never constructs an EnvFabric itself (no local-only
    // default), so a missing `execution` factory is a composition error reported before any storage is created.
    const root = await makeTempDir('helmx-envfabric-missing-')
    const dataDir = join(root, 'data')
    try {
      const openWithoutExecution = KernelRuntime.open as unknown as (
        options: Omit<Parameters<typeof KernelRuntime.open>[0], 'execution'>,
      ) => Promise<KernelRuntime>
      await assert.rejects(
        () => openWithoutExecution({ platform: createPlatform, dataDir, cwd: root, autoResume: false }),
        isHelmx('env_fabric_unavailable', 501),
      )
      assert.equal(existsSync(dataDir), false, 'the missing-factory rejection must happen before any storage is created')
    } finally {
      await cleanupDir(root)
    }
  })

  it('a factory result without a node credential port fails the boot explicitly with platform_unavailable (node authentication never falls back to a local token table or an accept-all stub)', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-node-credentials-missing-')
    const dataDir = join(root, 'data')
    try {
      // Simulate a caller without compile-time checking: the digest table behind the EnvFabric authenticator is mandatory at runtime too.
      await assert.rejects(
        () =>
          KernelRuntime.open({
            execution: createEnvFabric,
            platform: (host) => ({ ...createPlatform(host), nodeCredentials: undefined as never }),
            dataDir,
            cwd: root,
            autoResume: false,
          }),
        isHelmx('platform_unavailable', 501),
      )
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
    const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: factory, dataDir, cwd: root, autoResume: false })
    try {
      assert.equal(hosts.length, 1, 'the factory is invoked exactly once per boot')
      assert.equal(hosts[0]!.dataDir, dataDir, 'the kernel hands its resolved data directory to the platform factory')
      assert.deepEqual(
        [...hosts[0]!.externalSkillRoots],
        [],
        'an omitted externalSkillRoots reaches the factory as [] (the kernel carries no ~/.agents/skills policy)',
      )
      assert.equal('platform' in kernel, false, 'no runtime-wide platform lookup surface is exposed')
      // The kernel-hosted adapters (HTTP routes / core:* actions) see the catalog ports; the session runtime
      // consumers are typed as ProfileReader / SkillReader / ModelSource only.
      assert.equal(kernel.profiles, built[0]!.profiles)
      assert.equal(kernel.templates, built[0]!.templates)
      assert.equal(kernel.skills, built[0]!.skills, 'core:* managed skills bootstrap through the factory-built skill store')
      assert.ok(
        (await kernel.skills.list()).some((skill) => skill.id === 'helmx-cli' && skill.managedByPlugin === 'core:host'),
        'startup bootstraps the core:* manuals through the injected skill store',
      )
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

      // The single-user account policy is the platform service (never a kernel-constructed one), reached through
      // the HTTP bearer gate and the public auth routes as a narrow port; `config.json` is shared with the kernel's
      // JsonConfigFile writers through one mechanism (same locks, same write generation).
      assert.equal(kernel.auth, built[0]!.accounts)
      const { token: userToken } = await kernel.auth.setup('ports-account-pw')
      assert.deepEqual(await verifyBearerToken(kernel, userToken), { kind: 'user' })
      assert.equal(await kernel.auth.verifyToken(kernel.processToken ?? ''), false, 'managed process tokens never verify through the account port')
      assert.deepEqual(await verifyBearerToken(kernel, kernel.processToken ?? ''), { kind: 'process' })

      // A foreign `JsonConfigFile` write of the shared `auth` key (CLI / test helper path) is observed on the very
      // next bearer check without any explicit port call or runtime listener: the write advances the shared
      // generation the account snapshot validates against.
      assert.deepEqual(await kernel.auth.status(), { configured: true })
      const fastToken = randomBytes(32).toString('hex')
      const config = new JsonConfigFile(join(dataDir, 'config.json'))
      const current = await config.get()
      const auth = current['auth'] as { passwordSalt: string; passwordHash: string; tokens: Record<string, { digest: string; createdAt: string }> }
      await config.update({
        auth: { ...auth, tokens: { ...auth.tokens, 't-fast': { digest: createHash('sha256').update(fastToken, 'utf8').digest('hex'), createdAt: new Date().toISOString() } } },
      })
      assert.equal(await kernel.auth.verifyToken(fastToken), true, 'a token written through JsonConfigFile is recognized immediately (snapshot stale by generation)')
      assert.deepEqual(await verifyBearerToken(kernel, fastToken), { kind: 'user' })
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

  it('unbound state: inside the awaited factory barrier, host.assertWritable() and every real write entry fail closed with 500 internal_error and leave disk byte-identical', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-prebind-')
    const dataDir = join(root, 'data')
    // The kernel awaits an async factory before assembling or binding anything, so everything recorded here
    // happens synchronously-ordered inside the provably unbound window (no fire-and-forget, no timing).
    const report: {
      directGuardError: unknown
      directRedactionError: unknown
      entries: Array<{ entry: string; error: unknown; before: Record<string, string>; after: Record<string, string> }>
    } = { directGuardError: undefined, directRedactionError: undefined, entries: [] }
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: async (host) => {
        const services = createPlatform(host)
        try {
          host.assertWritable()
        } catch (error) {
          report.directGuardError = error
        }
        // Plaintext redaction registration is bound together with the guard: an unbound request is the same
        // assembly ordering error (never silently skipped, which would leak a minted secret into outputs).
        try {
          host.addRedaction('unbound-probe-secret')
        } catch (error) {
          report.directRedactionError = error
        }
        for (const [entry, write] of platformWriteEntries(facadeOf(services), services)) {
          const before = await snapshotFiles(host.dataDir)
          const error = await write().then(
            () => new Error('write succeeded while unbound'),
            (err: unknown) => err,
          )
          report.entries.push({ entry, error, before, after: await snapshotFiles(host.dataDir) })
        }
        return services
      },
      dataDir,
      cwd: root,
      autoResume: false,
    })
    try {
      assert.ok(isHelmx('internal_error', 500)(report.directGuardError), `direct host.assertWritable() before binding: ${String(report.directGuardError)}`)
      assert.ok(isHelmx('internal_error', 500)(report.directRedactionError), `direct host.addRedaction() before binding: ${String(report.directRedactionError)}`)
      assert.deepEqual(report.entries.map((e) => e.entry), PLATFORM_WRITE_ENTRY_NAMES, 'every write entry ran inside the unbound window')
      for (const { entry, error, before, after } of report.entries) {
        assert.ok(isHelmx('internal_error', 500)(error), `${entry}: expected 500 internal_error while unbound, got ${String(error)}`)
        assert.deepEqual(after, before, `${entry}: unbound write must leave the data directory byte-identical`)
        // Only kernel boot artifacts (SQLite) exist at this point; no platform catalog file may be present
        // (config.json included: the node credential table must not be created while unbound).
        assert.ok(
          Object.keys(after).every(
            (file) => !/^(providers|credentials|templates|config)\.json$/.test(file) && !file.startsWith('profiles/') && !file.startsWith('skills/'),
          ),
          `${entry}: no platform catalog file may exist while unbound (found ${Object.keys(after).join(', ')})`,
        )
      }
      // After binding, the platform mints node join tokens through the real port and the plaintext reaches the
      // kernel's global redaction (the kernel itself never generates or persists node credentials).
      const issued = await kernel.nodes.issueNodeToken('port-node')
      assert.match(issued.token, /^port-node:[A-Za-z0-9_-]{32}$/)
      assert.equal(kernel.stash.redact(`leak ${issued.token}`), 'leak [REDACTED]', 'minted node token plaintext must be redacted by the kernel stash')
      assert.equal(kernel.stash.redact(`leak ${issued.token.slice('port-node:'.length)}`), 'leak [REDACTED]', 'minted node secret must be redacted by the kernel stash')
      const persisted = (await new JsonConfigFile(join(dataDir, 'config.json')).get())['nodes'] as Record<string, string>
      assert.deepEqual(Object.keys(persisted), ['port-node'], 'only the registered node lands in config.json.nodes')
      assert.match(persisted['port-node']!, /^[0-9a-f]{64}$/, 'config.json.nodes persists the sha256 digest, never the plaintext token')
      assert.ok(!JSON.stringify(persisted).includes(issued.token), 'plaintext token must never be persisted')
      // After the barrier the kernel bound the real guard and bootstrapped normally: none of the unbound
      // attempts left a trace, while the post-bind default Profile bootstrap did land.
      const files = Object.keys(await snapshotFiles(dataDir))
      assert.ok(!files.includes('providers.json') && !files.includes('credentials.json') && !files.includes('templates.json'), 'unbound writes must not create catalog files')
      assert.ok(!files.includes('profiles/late-role/profile.json'), 'unbound catalog save must not create the profile')
      assert.ok(!files.includes('skills/late-skill/SKILL.md') && !files.includes('skills/late-managed/SKILL.md'), 'unbound skill writes must not create skill bundles')
      assert.ok(files.includes('profiles/assistant/profile.json'), 'the post-bind default Profile bootstrap runs')
      assert.ok(files.includes('skills/helmx-cli/SKILL.md'), 'the post-bind core:* managed skill bootstrap runs')
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })

  it('closed race: a write that passed the pre-check while queued behind the file lock re-checks the guard under the lock and never lands after close()', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-close-race-')
    const dataDir = join(root, 'data')
    const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: root, autoResume: false })
    try {
      // Hold the credentials.json in-process lock from the test: the queued write cannot reach disk until released.
      const lockHeld = deferred<void>()
      const release = deferred<void>()
      const holding = withFileLock(join(dataDir, 'credentials.json'), async () => {
        lockHeld.resolve()
        await release.promise
      })
      await lockHeld.promise
      const pending = kernel.credentials.set('raced-provider', 'sk-raced')
      // Kernel turns closed while the write is still waiting for the lock.
      await kernel.close()
      const before = await snapshotFiles(dataDir)
      release.resolve()
      await holding
      await assert.rejects(pending, isHelmx('runtime_closed', 503), 'the under-lock re-check must reject the queued write')
      assert.deepEqual(await snapshotFiles(dataDir), before, 'a write queued before close must not land on disk')
      assert.equal(existsSync(join(dataDir, 'credentials.json')), false)
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })

  it('closed race on instance queues (providers/templates): writes that passed the pre-check reject on their queue turn once close() flipped the state, and nothing lands', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-close-race-queue-')
    const dataDir = join(root, 'data')
    const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir, cwd: root, autoResume: false })
    try {
      // Pre-checks pass synchronously while open; both callbacks run on their queue turn afterwards.
      const pending = [
        kernel.providers.save([GATEWAY]).then(
          () => new Error('providers.save landed after close'),
          (error: unknown) => error,
        ),
        kernel.templates.save('late', { label: 'Late', prompt: 'p' }).then(
          () => new Error('templates.save landed after close'),
          (error: unknown) => error,
        ),
      ]
      // close() flips the kernel to closed synchronously, before the queued callbacks get their turn.
      await kernel.close()
      const before = await snapshotFiles(dataDir)
      for (const outcome of pending) {
        assert.ok(isHelmx('runtime_closed', 503)(await outcome), 'the queue-turn re-check must reject the queued write')
      }
      assert.deepEqual(await snapshotFiles(dataDir), before, 'queued writes must not land after close()')
      assert.equal(existsSync(join(dataDir, 'providers.json')), false)
      assert.equal(existsSync(join(dataDir, 'templates.json')), false)
    } finally {
      await kernel.close()
      await cleanupDir(root)
    }
  })

  it('the bound host guard is consulted exactly once by every default store write entry before anything lands on disk', { timeout: 60_000 }, async () => {
    const root = await makeTempDir('helmx-platform-bootstrap-')
    const dataDir = join(root, 'data')
    const boot = await bootstrapKernelRuntime({ platform: createPlatform, execution: createEnvFabric, dataDir, cwd: root })
    try {
      const services = boot.platform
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
