import { isHelmxError, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises'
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

const GATEWAY: ProviderConfig = { id: 'gw-fixture', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }

const PLATFORM_WRITE_ENTRY_NAMES = [
  'providers.save', 'providers.delete', 'credentials.set', 'credentials.delete',
  'pluginSecrets.setPluginSecret', 'pluginSecrets.deletePluginSecret', 'pluginSecrets.deletePluginSecrets',
  'profiles.ensureDefault', 'profiles.save', 'templates.save',
  'nodeCredentials.issueToken', 'nodeCredentials.removeToken', 'accounts.setup', 'accounts.login',
  'skills.saveCustomSkill', 'skills.deleteCustomSkill', 'skills.ensureSkill', 'skills.reconcileManagedOwners',
] as const

const facadeOf = (s: PlatformServices) => ({ ...s, providers: s.gateways, credentials: s.providerKeys })

function platformWriteEntries(facade: ReturnType<typeof facadeOf>, s: Pick<PlatformServices, 'pluginSecrets' | 'nodeCredentials' | 'accounts'>): Array<[string, () => Promise<unknown>]> {
  return [
    ['providers.save', () => facade.providers.save([{ ...GATEWAY, id: 'late-gw' }])],
    ['providers.delete', () => facade.providers.delete(GATEWAY.id)],
    ['credentials.set', () => facade.credentials.set('late-provider', 'sk-late')],
    ['credentials.delete', () => facade.credentials.delete(GATEWAY.id)],
    ['pluginSecrets.setPluginSecret', () => s.pluginSecrets.setPluginSecret('test:plugin', 'k', 'v')],
    ['pluginSecrets.deletePluginSecret', () => s.pluginSecrets.deletePluginSecret('test:plugin', 'k')],
    ['pluginSecrets.deletePluginSecrets', () => s.pluginSecrets.deletePluginSecrets('test:plugin')],
    ['profiles.ensureDefault', () => facade.profiles.ensureDefault()],
    ['profiles.save', () => facade.profiles.save({ id: 'late-role', name: 'Late' })],
    ['templates.save', () => facade.templates.save('late', { label: 'Late', prompt: 'p' })],
    ['nodeCredentials.issueToken', () => s.nodeCredentials.issueToken('late-node', () => undefined)],
    ['nodeCredentials.removeToken', () => s.nodeCredentials.removeToken('late-node', { beforeRelease: () => undefined, afterRelease: () => undefined })],
    ['accounts.setup', () => facade.accounts.setup('late-account-pw')],
    ['accounts.login', () => facade.accounts.login('late-account-pw')],
    ['skills.saveCustomSkill', () => facade.skills.saveCustomSkill('late-skill', { skillMd: '---\nname: late\n---\nbody\n' })],
    ['skills.deleteCustomSkill', () => facade.skills.deleteCustomSkill('late-skill')],
    ['skills.ensureSkill', () => facade.skills.ensureSkill({ id: 'late-managed', skillMd: '---\nname: late-managed\nmanagedByPlugin: test:plugin\n---\nbody\n', references: { 'guide.md': '# guide\n' } })],
    ['skills.reconcileManagedOwners', () => facade.skills.reconcileManagedOwners(['test:plugin'])],
  ]
}

describe('platform ports', () => {
  it('mandatory platform/execution factories and nodeCredentials fail fast with 501 without creating storage', async (t) => {
    const root = useTempDir(t, 'helmx-platform-missing-')
    const openUntyped = KernelRuntime.open as unknown as (opts: Record<string, unknown>) => Promise<KernelRuntime>

    const d1 = join(root, 'no-plat')
    await assert.rejects(() => openUntyped({ execution: createEnvFabric, dataDir: d1, cwd: root, autoResume: false }), isHelmxError('platform_unavailable', 501))
    assert.equal(existsSync(d1), false)

    const d2 = join(root, 'no-exec')
    await assert.rejects(() => openUntyped({ platform: createPlatform, dataDir: d2, cwd: root, autoResume: false }), isHelmxError('env_fabric_unavailable', 501))
    assert.equal(existsSync(d2), false)

    await assert.rejects(
      () => openRuntime(join(root, 'no-creds'), { useFaux: false, cwd: root, autoResume: false, platform: (h) => ({ ...createPlatform(h), nodeCredentials: undefined as never }) }),
      isHelmxError('platform_unavailable', 501),
    )
  })

  it('narrow ports, auth/processToken verification, closed-state 18-entry matrix, and unbound barrier 500', async (t) => {
    const root = useTempDir(t, 'helmx-platform-ports-')
    const dataDir = join(root, 'data')
    const hosts: PlatformHostPorts[] = []
    const built: PlatformServices[] = []
    const kernel = await openRuntime(dataDir, {
      useFaux: false, cwd: root, autoResume: false,
      platform: (host) => { hosts.push(host); const s = createPlatform(host); built.push(s); return s },
    })
    try {
      assert.equal(hosts.length, 1)
      assert.equal(hosts[0]!.dataDir, dataDir)
      assert.deepEqual([...hosts[0]!.externalSkillRoots], [])
      assert.equal('platform' in kernel, false)
      assert.equal(kernel.profiles, built[0]!.profiles)
      assert.equal(kernel.templates, built[0]!.templates)
      assert.equal(kernel.skills, built[0]!.skills)
      assert.equal(kernel.credentials, built[0]!.providerKeys)
      assert.equal(kernel.providers, built[0]!.gateways)
      assert.equal(kernel.auth, built[0]!.accounts)
      assert.ok((await kernel.skills.list()).some((s) => s.id === 'helmx-cli' && s.managedByPlugin === 'core:host'))
      assert.equal((await kernel.profiles.get('assistant'))?.managedByPlugin, 'core:profiles')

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
      const { token: userToken } = await kernel.auth.setup('ports-account-pw')
      assert.deepEqual(await verifyBearerToken(kernel, userToken), { kind: 'user' })
      assert.equal(await kernel.auth.verifyToken(kernel.processToken ?? ''), false)
      assert.deepEqual(await verifyBearerToken(kernel, kernel.processToken ?? ''), { kind: 'process' })
      assert.deepEqual(await kernel.auth.status(), { configured: true })

      const fastToken = randomBytes(32).toString('hex')
      const config = new JsonConfigFile(join(dataDir, 'config.json'))
      const auth = (await config.get())['auth'] as { passwordSalt: string; passwordHash: string; tokens: Record<string, { digest: string; createdAt: string }> }
      await config.update({ auth: { ...auth, tokens: { ...auth.tokens, 't-fast': { digest: createHash('sha256').update(fastToken, 'utf8').digest('hex'), createdAt: new Date().toISOString() } } } })
      assert.equal(await kernel.auth.verifyToken(fastToken), true)
      assert.deepEqual(await verifyBearerToken(kernel, fastToken), { kind: 'user' })
    } finally {
      await kernel.close()
    }

    const entries = platformWriteEntries(facadeOf(built[0]!), built[0]!)
    assert.deepEqual(entries.map(([n]) => n), PLATFORM_WRITE_ENTRY_NAMES)
    for (const [entry, write] of entries) {
      await assertRejectedWriteLeavesDirUnchanged(dataDir, write, isHelmxError('runtime_closed', 503), `closed ${entry}`)
    }
    assert.deepEqual(await kernel.credentials.listAll(), { [GATEWAY.id]: 'sk-gw-fixture' })

    // Unbound state inside awaited factory barrier -> 500 for every write entry
    const preDir = join(root, 'prebind-data')
    const report: { directGuardError: unknown; directRedactionError: unknown; entries: Array<{ entry: string; error: unknown; before: Record<string, string>; after: Record<string, string> }> } = {
      directGuardError: undefined, directRedactionError: undefined, entries: [],
    }
    const k2 = await openTestRuntime(t, {
      dir: preDir, useFaux: false, cwd: root, autoResume: false,
      platform: async (host) => {
        const services = createPlatform(host)
        try { host.assertWritable() } catch (e) { report.directGuardError = e }
        try { host.addRedaction('unbound-probe-secret') } catch (e) { report.directRedactionError = e }
        for (const [entry, write] of platformWriteEntries(facadeOf(services), services)) {
          const before = await snapshotFiles(host.dataDir)
          const error = await write().then(() => new Error('succeeded while unbound'), (e: unknown) => e)
          report.entries.push({ entry, error, before, after: await snapshotFiles(host.dataDir) })
        }
        return services
      },
    })
    assert.ok(isHelmxError('internal_error', 500)(report.directGuardError))
    assert.ok(isHelmxError('internal_error', 500)(report.directRedactionError))
    for (const { entry, error, before, after } of report.entries) {
      assert.ok(isHelmxError('internal_error', 500)(error), entry)
      assert.deepEqual(after, before, entry)
      assert.ok(Object.keys(after).every((f) => !/^(providers|credentials|templates|config)\.json$/.test(f) && !f.startsWith('profiles/') && !f.startsWith('skills/')))
    }
    const issued = await k2.nodes.issueNodeToken('port-node')
    assert.match(issued.token, /^port-node:[A-Za-z0-9_-]{32}$/)
    assert.equal(k2.stash.redact(`leak ${issued.token}`), 'leak [REDACTED]')
    assert.equal(k2.stash.redact(`leak ${issued.token.slice('port-node:'.length)}`), 'leak [REDACTED]')
    const persisted = (await new JsonConfigFile(join(preDir, 'config.json')).get())['nodes'] as Record<string, string>
    assert.deepEqual(Object.keys(persisted), ['port-node'])
    assert.match(persisted['port-node']!, /^[0-9a-f]{64}$/)
    assert.ok(!JSON.stringify(persisted).includes(issued.token))
    const files = Object.keys(await snapshotFiles(preDir))
    assert.ok(files.includes('profiles/assistant/profile.json') && files.includes('skills/helmx-cli/SKILL.md'))
    assert.ok(!files.includes('providers.json') && !files.includes('credentials.json') && !files.includes('templates.json'))
  })

  it('closing a runtime revokes only its own process tokens, including outstanding handles', async (t) => {
    const a = await openTestRuntime(t)
    const b = await openTestRuntime(t)
    const peer = new ProcessTokenAuthority(a.dataDir)
    const scope = { nodeId: 'local', conversationId: 1, principal: 'plugin:ext:test', allowActions: ['ext:test.read'] }
    const owned = a.processTokens.createProcessToken()
    const restricted = a.processTokens.createScopedProcessToken(scope)
    const sibling = peer.createProcessToken()
    const grant = peer.createScopedProcessToken(scope)
    t.onTestFinished(() => { owned.dispose(); restricted.dispose(); sibling.dispose(); grant.dispose() })
    const tokens = [a.processToken!, owned.token, owned.tokenForScope(scope), restricted.token]
    const kinds = (authority: ProcessTokenAuthority) => tokens.map(token => authority.verify(token).kind)
    const revoked = ['not_process', 'not_process', 'invalid', 'invalid']
    assert.deepEqual(kinds(peer), tokens.map(() => 'process'))
    assert.deepEqual(kinds(b.processTokens), revoked)
    await a.close()
    assert.deepEqual(kinds(peer), revoked)
    assert.deepEqual(kinds(a.processTokens), revoked)
    assert.deepEqual(kinds(new ProcessTokenAuthority(a.dataDir)), revoked)
    assert.equal(await verifyBearerToken(a, sibling.token), null)
    assert.equal(await verifyBearerToken(a, grant.token), null)
    assert.equal(peer.verify(sibling.token).kind, 'process')
    assert.equal(peer.verify(grant.token).kind, 'process')
    assert.equal(b.processTokens.verify(b.processToken!).kind, 'process')
    throwsCode(() => owned.tokenForScope(scope), 'unauthorized', 401)
    throwsCode(() => a.processTokens.createProcessToken(), 'runtime_closed', 503)
    throwsCode(() => a.processTokens.createScopedProcessToken(scope), 'runtime_closed', 503)
  })

  it('reopening a runtime reads account revocations made while the Hub was stopped', async (t) => {
    const dir = useTempDir(t, 'helmx-account-reopen-')
    const a = await openTestRuntime(t, { dir })
    const b = await openTestRuntime(t)
    const { token } = await a.auth.setup('account-reopen-123')
    const other = await b.auth.setup('account-other-123')
    assert.equal(await a.auth.verifyToken(token), true)
    assert.equal(await b.auth.verifyToken(token), false)
    await a.close()
    const config = new JsonConfigFile(join(dir, 'config.json'))
    const data = await config.get()
    await writeFile(config.path, JSON.stringify({ ...data, auth: { ...data['auth'] as object, tokens: {} } }))
    const reopened = await openTestRuntime(t, { dir })
    assert.equal(await reopened.auth.verifyToken(token), false)
    assert.equal(await b.auth.verifyToken(other.token), true)
  })

  it('reopening a retargeted data directory does not reuse the old account cache key', async (t) => {
    const root = useTempDir(t, 'helmx-account-alias-')
    const original = join(root, 'original'), next = join(root, 'next'), alias = join(root, 'current')
    await Promise.all([mkdir(original), mkdir(next)])
    await symlink(original, alias, 'junction')
    const a = await openTestRuntime(t, { dir: alias })
    const { token } = await a.auth.setup('alias-original-123')
    assert.ok(await a.auth.verifyToken(token))
    await a.close()
    await unlink(alias)
    await symlink(next, alias, 'junction')
    const live = await openTestRuntime(t, { dir: original })
    assert.ok(await live.auth.verifyToken(token))
    const b = await openTestRuntime(t, { dir: alias })
    assert.equal(await b.auth.verifyToken(token), false)
    const replacement = await b.auth.setup('alias-next-123')
    assert.equal(await live.auth.verifyToken(replacement.token), false)
    assert.ok(await live.auth.verifyToken(token))
    assert.ok(await b.auth.verifyToken(replacement.token))
  })

  it('closed lock/queue races never land after close, and bound guard is consulted once per write entry', async (t) => {
    const root = useTempDir(t, 'helmx-platform-races-')

    // 1. Queued behind file lock
    const d1 = join(root, 'lock')
    const k1 = await openTestRuntime(t, { dir: d1, useFaux: false, cwd: root, autoResume: false })
    const lockHeld = deferred<void>()
    const release = deferred<void>()
    const holding = withFileLock(join(d1, 'credentials.json'), async () => { lockHeld.resolve(); await release.promise })
    await lockHeld.promise
    const pendingCred = k1.credentials.set('raced-provider', 'sk-raced')
    await k1.close()
    const before1 = await snapshotFiles(d1)
    release.resolve()
    await holding
    await assert.rejects(pendingCred, isHelmxError('runtime_closed', 503))
    assert.deepEqual(await snapshotFiles(d1), before1)
    assert.equal(existsSync(join(d1, 'credentials.json')), false)

    // 2. Instance queues (providers/templates)
    const d2 = join(root, 'queue')
    const k2 = await openTestRuntime(t, { dir: d2, useFaux: false, cwd: root, autoResume: false })
    const pendingQ = [
      k2.providers.save([GATEWAY]).then(() => new Error('landed'), (e: unknown) => e),
      k2.templates.save('late', { label: 'Late', prompt: 'p' }).then(() => new Error('landed'), (e: unknown) => e),
    ]
    await k2.close()
    const before2 = await snapshotFiles(d2)
    for (const outcome of pendingQ) assert.ok(isHelmxError('runtime_closed', 503)(await outcome))
    assert.deepEqual(await snapshotFiles(d2), before2)
    assert.equal(existsSync(join(d2, 'providers.json')), false)
    assert.equal(existsSync(join(d2, 'templates.json')), false)

    // 3. Single-check guard consultation across all 18 write entries
    const d3 = join(root, 'boot')
    const boot = await bootstrapKernelRuntime({ platform: createPlatform, execution: createEnvFabric, dataDir: d3, cwd: root })
    t.onTestFinished(async () => { await boot.harness.close(BACKGROUND_CONTEXT); await boot.store.close(); await boot.database.close() })
    let guardCalls = 0
    boot.bindPlatformHost(() => undefined, () => { guardCalls += 1; throw new HelmxError('runtime_closed', 'closing', 503) }, () => () => {})
    const before3 = await snapshotFiles(d3)
    const entries = platformWriteEntries(facadeOf(boot.platform), boot.platform)
    for (const [entry, write] of entries) await assert.rejects(write, isHelmxError('runtime_closed', 503), entry)
    assert.equal(guardCalls, entries.length)
    assert.deepEqual(await snapshotFiles(d3), before3)
  })
})
