/**
 * `@helmx/platform` contract: `createPlatform` assembly, change events, host writability guard
 * (entry, queued-write races, lock races, final-write guard), `ensureDefault` concurrent/rollback
 * windows, guarded Profile/Template operations, and credential bucket isolation.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import fsp, { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test, vi } from 'vitest'
import { HelmxError, validatePromptTemplate, type ProviderConfig } from '@helmx/protocol'
import { FileNotFoundError, isPrivateMode, JsonConfigFile } from '@helmx/env-io'
import { assertRejectedWriteLeavesDirUnchanged, snapshotFiles, useTempDir } from '@helmx/test-kit/node'
import { deferred } from '@helmx/test-kit'
import {
  AccountService,
  createPlatform,
  CredentialService,
  NodeTokenService,
  ProfileService,
  ProviderService,
  SkillService,
  SYSTEM_DEFAULT,
  TemplateService,
  type PlatformWriteOptions,
} from '../src/index.js'
import { bootstrapCleanupError } from '../src/profile-service.js'
import { captureError, guardUntilHostCloses, holdFileLocks, isHelmx, makeRedactionTracker } from './helpers/platform-fixtures.js'

const isRuntimeClosed = isHelmx('runtime_closed', 503)
const sha256hex = (t: string) => createHash('sha256').update(t, 'utf8').digest('hex')
const GATEWAY: ProviderConfig = { id: 'gw', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }

function harness(dataDir: string) {
  const published: Array<{ type: string; payload: unknown }> = []
  const platform = createPlatform({
    dataDir, externalSkillRoots: [],
    publish: (type, payload) => { published.push({ type, payload }); return undefined },
    assertWritable: () => undefined,
    addRedaction: () => () => {},
  })
  return { platform, published }
}

test('createPlatform assembles services, persists under dataDir, publishes change events, and isolates secret buckets', async (t) => {
  const dataDir = useTempDir(t, 'helmx-platform-')
  const { platform, published } = harness(dataDir)
  assert.ok(platform.profiles instanceof ProfileService && platform.templates instanceof TemplateService)
  assert.ok(platform.gateways instanceof ProviderService && platform.providerKeys instanceof CredentialService)
  assert.ok(platform.skills instanceof SkillService && platform.accounts instanceof AccountService && platform.nodeCredentials instanceof NodeTokenService)
  assert.equal(platform.pluginSecrets, platform.providerKeys)
  assert.deepEqual(await platform.accounts.status(), { configured: false })
  assert.equal(platform.nodeCredentials.nodeIds().next().done, true)

  const profile = await platform.profiles.ensureDefault()
  assert.deepEqual([profile.id, profile.managedByPlugin], ['assistant', 'core:profiles'])
  assert.equal(await platform.profiles.getSystem('assistant'), SYSTEM_DEFAULT)
  assert.ok((await stat(join(dataDir, 'profiles', 'assistant', 'profile.json'))).isFile())

  const saved = await platform.profiles.save({ id: 'writer', name: 'Writer', system: 'custom system' })
  assert.equal(await platform.profiles.getSystem('writer'), 'custom system')
  const tpl = await platform.templates.save('summarize', { label: 'Summarize', prompt: 'Summarize' })
  assert.deepEqual(published.map((e) => e.type), ['profile.changed', 'templates.changed'])
  assert.equal((published[0]!.payload as { profile: { id: string } }).profile.id, saved.id)
  assert.equal((published[1]!.payload as { template: { id: string } }).template.id, tpl.id)

  const gw = await platform.gateways.save([GATEWAY])
  await platform.providerKeys.set('gw', 'sk-gw')
  assert.ok(await isPrivateMode(join(dataDir, 'credentials.json')))
  assert.deepEqual(await platform.modelSource.listProviderConfigs(), gw)
  assert.deepEqual(await platform.modelSource.listApiKeys(), { gw: 'sk-gw' })

  const skill = await platform.skills.saveCustomSkill('platform-skill', { skillMd: '---\nname: P\ndescription: d\n---\nbody\n' })
  assert.deepEqual(await platform.skills.list(), [skill])

  // Credential bucket isolation & snapshot non-aliasing
  await platform.pluginSecrets.setPluginSecret('test:plugin', 'token', 's3cret')
  assert.equal(await platform.pluginSecrets.getPluginSecret('test:plugin', 'token'), 's3cret')
  const snap = await platform.pluginSecrets.listPluginSecrets()
  snap['test:plugin']!['token'] = 'mutated'
  assert.equal(await platform.pluginSecrets.getPluginSecret('test:plugin', 'token'), 's3cret')
  await platform.pluginSecrets.deletePluginSecret('test:plugin', 'token')
  assert.deepEqual(await platform.pluginSecrets.listPluginSecrets(), {})
  assert.deepEqual(await platform.providerKeys.listAll(), { gw: 'sk-gw' })
})

test('ProfileService persists file pointers and policy independently of execution location', async t => {
  const dir = useTempDir(t, 'helmx-profile-resources-')
  const profiles = new ProfileService(dir)
  const resources = [{ id: 'guide', kind: 'file', name: 'Guide', nodeId: 'remote', path: '/docs/guide.md' }] as const
  const profile = { id: 'reviewer', resources: [...resources], restrictToCwd: true }
  await profiles.createProfile(profile)
  for (const fields of [{ nodeId: 'remote' }, { cwd: '/repo' }, { resources: [{ kind: 'workspace', id: 'repo', name: 'Repo', nodeId: 'local', cwd: '/repo' }] }]) {
    await assert.rejects(profiles.save({ ...profile, ...fields }), /unknown field|resources/)
  }
  for (const fields of [{ nodeId: 'remote' }, { cwd: '/repo' }]) {
    await assert.rejects(profiles.patchProfile(profile.id, { name: 'Changed', ...fields }, { id: profile.id, name: 'Changed' }), isHelmx('validation_error'))
  }
  assert.deepEqual(await new ProfileService(dir).get(profile.id), profile)
})

test('new profile prompts keep shared file guidance, distinguish the built-in assistant and preserve edits', async (t) => {
  const profiles = new ProfileService(useTempDir(t, 'helmx-profile-prompts-'))
  await profiles.ensureDefault()
  const assistant = await profiles.getSystem('assistant')
  assert.match(assistant, /personal tasks and project work/)
  const writer = await profiles.createProfile({ id: 'writer', name: 'Writer' })
  assert.ok(writer.system)
  assert.match(writer.system, /You are an agent/)
  assert.doesNotMatch(writer.system, /personal assistant/i)
  for (const prompt of [assistant, writer.system]) assert.ok(prompt.includes('artifact:<id>'))

  await profiles.updateSystem('writer', 'Review technical documents.')
  await profiles.save({ id: 'writer', name: 'Reviewer' })
  assert.equal(await profiles.getSystem('writer'), 'Review technical documents.')
  await profiles.createProfile({ id: 'blank', system: '' })
  assert.equal(await profiles.getSystem('blank'), '')
})

test('template writes from separate services share one file transaction', async (t) => {
  const dir = useTempDir(t, 'helmx-template-file-lock-')
  const first = new TemplateService(dir)
  const second = new TemplateService(dir)
  await Promise.all([
    first.save('first', { label: 'First', prompt: 'first prompt' }),
    second.save('second', { label: 'Second', prompt: 'second prompt' }),
  ])
  assert.deepEqual((await first.list()).map(({ id }) => id).sort(), ['first', 'second'])
})

test('template writes stay in call order when the first file lock lookup stalls', async (t) => {
  const dir = useTempDir(t, 'helmx-template-lock-order-')
  const file = join(dir, 'templates.json')
  const service = new TemplateService(dir)
  const entered = deferred<void>()
  const release = deferred<void>()
  const lookup = fsp.realpath
  let lookups = 0
  const spy = vi.spyOn(fsp, 'realpath').mockImplementation(async (path, opts) => {
    if (path === file && ++lookups === 1) {
      entered.resolve()
      await release.promise
    }
    return lookup(path, opts)
  })
  t.onTestFinished(() => spy.mockRestore())

  const first = service.save('t', { label: 'First', prompt: 'first prompt' })
  await entered.promise
  const second = service.save('t', { label: 'Second', prompt: 'second prompt' })
  try {
    // Force a separate second lookup, if any, to finish before the first can proceed.
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (lookups > 1) await second
  } finally {
    release.resolve()
  }
  await Promise.all([first, second])
  assert.equal((await service.get('t'))?.label, 'Second')
})

test('every default platform write entry consults the host guard once and rejects before touching disk', async (t) => {
  const dataDir = useTempDir(t, 'helmx-platform-guard-')
  let guardCalls = 0
  const platform = createPlatform({
    dataDir, externalSkillRoots: [], publish: () => undefined, addRedaction: () => () => {},
    assertWritable: () => { guardCalls++; throw new HelmxError('runtime_closed', 'closing', 503) },
  })
  const entries: Array<[string, () => Promise<unknown>]> = [
    ['gateways.save', () => platform.gateways.save([GATEWAY])],
    ['gateways.delete', () => platform.gateways.delete('missing')],
    ['providerKeys.set', () => platform.providerKeys.set('gw', 'sk-gw')],
    ['providerKeys.delete', () => platform.providerKeys.delete('missing')],
    ['pluginSecrets.setPluginSecret', () => platform.pluginSecrets.setPluginSecret('test:plugin', 'k', 'v')],
    ['pluginSecrets.deletePluginSecret', () => platform.pluginSecrets.deletePluginSecret('test:plugin', 'k')],
    ['pluginSecrets.deletePluginSecrets', () => platform.pluginSecrets.deletePluginSecrets('test:plugin')],
    ['profiles.ensureDefault', () => platform.profiles.ensureDefault()],
    ['profiles.save', () => platform.profiles.save({ id: 'late', name: 'Late' })],
    ['templates.save', () => platform.templates.save('late', { label: 'Late', prompt: 'p' })],
    ['nodeCredentials.issueToken', () => platform.nodeCredentials.issueToken('late-node', () => undefined)],
    ['nodeCredentials.removeToken', () => platform.nodeCredentials.removeToken('late-node', { beforeRelease: () => undefined, afterRelease: () => undefined })],
    ['accounts.setup', () => platform.accounts.setup('late-account-pw')],
    ['accounts.login', () => platform.accounts.login('late-account-pw')],
    ['skills.saveCustomSkill', () => platform.skills.saveCustomSkill('late-skill', { skillMd: '---\nname: late\n---\nbody\n' })],
    ['skills.deleteCustomSkill', () => platform.skills.deleteCustomSkill('late-skill')],
    ['skills.ensureSkill', () => platform.skills.ensureSkill({ id: 'late-managed', skillMd: '---\nname: m\nmanagedByPlugin: test:plugin\n---\nb\n', references: { 'guide.md': '# g\n' } })],
    ['skills.reconcileManagedOwners', () => platform.skills.reconcileManagedOwners(['test:plugin'])],
  ]
  for (const [label, write] of entries) {
    const before = guardCalls
    await assertRejectedWriteLeavesDirUnchanged(dataDir, write, isRuntimeClosed, label)
    assert.equal(guardCalls, before + 1, label)
  }
  assert.deepEqual(await snapshotFiles(dataDir), {})
})

test('queued-write & file-lock races: host closing while queued/waiting vetoes write with zero disk/memory mutation', async (t) => {
  // 1. File queues (providers / templates)
  const d1 = useTempDir(t, 'helmx-platform-queue-race-')
  for (const [label, start] of [
    ['gateways.save', (g: PlatformWriteOptions) => new ProviderService(d1, g).save([GATEWAY])],
    ['gateways.delete', (g: PlatformWriteOptions) => new ProviderService(d1, g).delete('missing')],
    ['templates.save', (g: PlatformWriteOptions) => new TemplateService(d1, undefined, g).save('t', { label: 'T', prompt: 'p' })],
    ['templates.delete', (g: PlatformWriteOptions) => new TemplateService(d1, undefined, g).delete('missing')],
  ] as const) {
    const g = guardUntilHostCloses()
    const p = start(g.options); g.close()
    assert.ok(isRuntimeClosed(await captureError(p, label)), label)
  }
  assert.deepEqual(await snapshotFiles(d1), {})

  // 2. Node token file-lock & mutation-queue races
  const d2 = useTempDir(t, 'helmx-platform-nt-race-')
  const g2 = guardUntilHostCloses()
  const cfgFile = new JsonConfigFile(join(d2, 'config.json'))
  const { live, addRedaction } = makeRedactionTracker()
  const tokens = new NodeTokenService(cfgFile, { addRedaction }, g2.options)
  const seeded = await tokens.issueToken('seeded-node', (x) => x)
  const lock = await holdFileLocks(join(d2, 'config.json'))
  const entered = deferred()
  const update = cfgFile.updateBy.bind(cfgFile)
  cfgFile.updateBy = (...args) => { entered.resolve(); return update(...args) }
  const pLock = captureError(tokens.issueToken('late-node', () => new Error('must not run')))
  await entered.promise
  g2.close()
  const before2 = await snapshotFiles(d2)
  await lock.release()
  assert.ok(isRuntimeClosed(await pLock))
  assert.deepEqual(await snapshotFiles(d2), before2)
  assert.equal(tokens.has('late-node'), false)
  assert.equal(tokens.digestOf('seeded-node'), sha256hex(seeded.token))
  assert.equal(live.size, 2)

  // Queue-turn race
  const d2q = useTempDir(t, 'helmx-platform-nt-qrace-')
  const g2q = guardUntilHostCloses()
  const t2q = new NodeTokenService(new JsonConfigFile(join(d2q, 'config.json')), makeRedactionTracker(), g2q.options)
  await t2q.issueToken('seeded-node', () => undefined)
  const pQ = [
    captureError(t2q.issueToken('late-node', () => new Error('no'))),
    captureError(t2q.removeToken('seeded-node', { beforeRelease: () => new Error('no'), afterRelease: () => new Error('no') })),
  ]
  g2q.close()
  const before2q = await snapshotFiles(d2q)
  for (const o of pQ) assert.ok(isRuntimeClosed(await o))
  assert.deepEqual(await snapshotFiles(d2q), before2q)

  // Start all writes under the lock, then close the host before letting them proceed.
  async function closeWhileLocked(dir: string, paths: string[], start: (options: PlatformWriteOptions) => Promise<unknown>[]) {
    const before = await snapshotFiles(dir)
    const locks = await holdFileLocks(...paths.map((path) => join(dir, path)))
    const guard = guardUntilHostCloses()
    const writes = start(guard.options).map((p, i) => captureError(p, `w${i}`))
    guard.close()
    await locks.release()
    for (const result of writes) assert.ok(isRuntimeClosed(await result))
    assert.deepEqual(await snapshotFiles(dir), before)
    return guard.checks()
  }

  const shared = useTempDir(t, 'helmx-platform-lock-race-')
  await closeWhileLocked(shared, ['credentials.json', 'profiles/assistant/profile.json'], (options) => {
    const creds = new CredentialService(shared, options)
    return [creds.set('gw', 'sk-gw'), creds.setPluginSecret('test:plugin', 'k', 'v'), new ProfileService(shared, undefined, options).ensureDefault()]
  })
  assert.deepEqual(await snapshotFiles(shared), {})

  const profiles = useTempDir(t, 'helmx-platform-sys-race-')
  await new ProfileService(profiles).save({ id: 'writer', name: 'Writer' })
  await closeWhileLocked(profiles, ['profiles/writer/SYSTEM.md'], (options) => [
    new ProfileService(profiles, undefined, options).updateSystem('writer', 'late'),
  ])

  const skills = useTempDir(t, 'helmx-platform-skill-race-')
  await new SkillService(skills).saveCustomSkill('racy', { skillMd: '---\nname: racy\n---\nbefore\n', references: { 'references/keep.md': '# k\n' } })
  const checks = await closeWhileLocked(skills, ['skills/racy'], (options) => {
    const service = new SkillService(skills, [], options)
    return [
      service.saveCustomSkill('racy', { skillMd: '---\nname: r\n---\nafter\n', references: { 'references/l.md': '# l\n' } }),
      service.deleteCustomSkill('racy'),
    ]
  })
  assert.equal(checks, 5)
})

test('final-write guard: every persist path re-checks live guard right before atomic write/removal', async (t) => {
  const dataDir = useTempDir(t, 'helmx-platform-final-guard-')
  await new ProviderService(dataDir).save([GATEWAY])
  await new CredentialService(dataDir).set('gw', 'sk-gw')
  await new TemplateService(dataDir).save('t1', { label: 'T1', prompt: 'p' })
  await new ProfileService(dataDir).save({ id: 'seeded', name: 'Seeded' })
  await new NodeTokenService(new JsonConfigFile(join(dataDir, 'config.json')), { addRedaction: () => () => {} }).issueToken('seeded-node', () => undefined)
  const accountDir = join(dataDir, 'accounts')
  await mkdir(accountDir)
  await new SkillService(dataDir).saveCustomSkill('seeded-skill', { skillMd: '---\nname: s\n---\nb\n' })

  const nodeTokens = (o: PlatformWriteOptions) => new NodeTokenService(new JsonConfigFile(join(dataDir, 'config.json')), { addRedaction: () => () => {} }, o)
  const expectFinal = async (label: string, rejectAt: number, op: (o: PlatformWriteOptions) => Promise<unknown>) => {
    const g = guardUntilHostCloses(rejectAt)
    await assertRejectedWriteLeavesDirUnchanged(dataDir, () => op(g.options), isRuntimeClosed, label)
    assert.equal(g.checks(), rejectAt, label)
  }

  await expectFinal('providers.save', 3, (o) => new ProviderService(dataDir, o).save([{ ...GATEWAY, label: 'late' }]))
  await expectFinal('providers.delete', 3, (o) => new ProviderService(dataDir, o).delete('gw'))
  await expectFinal('providerKeys.set', 3, (o) => new CredentialService(dataDir, o).set('late', 'sk-late'))
  await expectFinal('providerKeys.delete', 3, (o) => new CredentialService(dataDir, o).delete('gw'))
  await expectFinal('pluginSecrets.set', 3, (o) => new CredentialService(dataDir, o).setPluginSecret('test:plugin', 'k', 'v'))
  await expectFinal('templates.save', 3, (o) => new TemplateService(dataDir, undefined, o).save('late', { label: 'L', prompt: 'p' }))
  await expectFinal('templates.delete', 3, (o) => new TemplateService(dataDir, undefined, o).delete('t1'))
  await expectFinal('profiles.save', 2, (o) => new ProfileService(dataDir, undefined, o).save({ id: 'late', name: 'Late' }))
  await expectFinal('profiles.updateSystem', 3, (o) => new ProfileService(dataDir, undefined, o).updateSystem('seeded', 'late'))
  await expectFinal('profiles.delete', 2, (o) => new ProfileService(dataDir, undefined, o).delete('seeded'))
  await expectFinal('nodeCredentials.issue', 4, (o) => nodeTokens(o).issueToken('late-node', () => undefined))
  await expectFinal('nodeCredentials.remove', 4, async (o) => { const tk = nodeTokens(o); await tk.load(); return tk.removeToken('seeded-node', { beforeRelease: () => undefined, afterRelease: () => undefined }) })
  await expectFinal('accounts.setup', 2, (o) => new AccountService(accountDir, o).setup('seed-account-pw'))
  await new AccountService(accountDir).setup('seed-account-pw')
  await expectFinal('accounts.login', 2, (o) => new AccountService(accountDir, o).login('seed-account-pw'))
  await expectFinal('skills.saveCustom', 4, (o) => new SkillService(dataDir, [], o).saveCustomSkill('late-skill', { skillMd: '---\nname: l\n---\nb\n', references: { 'references/l.md': '# l\n' } }))
  await expectFinal('skills.deleteCustom', 3, (o) => new SkillService(dataDir, [], o).deleteCustomSkill('seeded-skill'))
  await expectFinal('skills.ensure', 2, (o) => new SkillService(dataDir, [], o).ensureSkill({ id: 'late-managed', skillMd: '---\nname: m\n---\nb\n', references: {} }))
  await expectFinal('skills.reconcile', 2, (o) => new SkillService(dataDir, [], o).reconcileManagedOwners(['test:plugin']))

  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(accountDir, 'config.json'), 'utf8')).auth.tokens), ['t1'])
  assert.ok(existsSync(join(dataDir, 'skills', 'seeded-skill', 'SKILL.md')))
  assert.equal(existsSync(join(dataDir, 'skills', 'late-skill')), false)
})

test('ensureDefault: concurrent bootstrap, pre-commit/second-file/fatal/prior-SYSTEM/commit-fail rollbacks, and cleanup error reporting', async (t) => {
  // 1. Concurrent bootstrap writes once (5 total guard calls)
  const d1 = useTempDir(t, 'helmx-platform-ed-conc-')
  let c1 = 0
  const p1 = new ProfileService(d1, undefined, { assertWritable: () => { c1++ } })
  const lock1 = await holdFileLocks(join(d1, 'profiles', 'assistant', 'profile.json'))
  const f1 = p1.ensureDefault(); const f2 = p1.ensureDefault()
  assert.equal(c1, 2)
  await lock1.release()
  const [a, b] = await Promise.all([f1, f2])
  assert.deepEqual(a, b); assert.equal(c1, 5)

  // 2. First-commit window (call #3) cleans stage files
  const d2 = useTempDir(t, 'helmx-platform-ed-pre-')
  const dir2 = join(d2, 'profiles', 'assistant')
  let c2 = 0
  await assert.rejects(() => new ProfileService(d2, undefined, {
    assertWritable: () => {
      if (++c2 < 3) return
      const entries = readdirSync(dir2)
      assert.equal(entries.filter((e) => e.includes('.stage-')).length, 2)
      assert.ok(!entries.includes('profile.json'))
      throw new HelmxError('runtime_closed', 'closing', 503)
    },
  }).ensureDefault(), isRuntimeClosed)
  assert.deepEqual(await snapshotFiles(d2), {})

  // 3. Second-file window (call #4): 503 rollback, fatal error propagation, and prior SYSTEM.md preservation
  const d3 = useTempDir(t, 'helmx-platform-ed-win-')
  await assert.rejects(() => new ProfileService(d3, undefined, guardUntilHostCloses(4).options).ensureDefault(), isRuntimeClosed)
  assert.deepEqual(await snapshotFiles(d3), {})
  assert.equal((await new ProfileService(d3).ensureDefault()).id, 'assistant')

  const d4 = useTempDir(t, 'helmx-platform-ed-fatal-')
  const fatal = new HelmxError('storage_failed', 'simulated', 500)
  let c4 = 0
  const out4 = await captureError(new ProfileService(d4, undefined, { assertWritable: () => { if (++c4 >= 4) throw fatal } }).ensureDefault())
  assert.equal(out4, fatal)
  assert.deepEqual(await snapshotFiles(d4), {})

  const d5 = useTempDir(t, 'helmx-platform-ed-prior-')
  const sys5 = join(d5, 'profiles', 'assistant', 'SYSTEM.md')
  await mkdir(dirname(sys5), { recursive: true })
  await writeFile(sys5, 'prior system\n')
  const before5 = await snapshotFiles(d5)
  await assert.rejects(() => new ProfileService(d5, undefined, guardUntilHostCloses(4).options).ensureDefault(), isRuntimeClosed)
  assert.deepEqual(await snapshotFiles(d5), before5)

  // 4. Stage cleanup failure reported + bootstrapCleanupError formatting + second rename commit failure rollback
  const d6 = useTempDir(t, 'helmx-platform-ed-clean-')
  const dir6 = join(d6, 'profiles', 'assistant')
  t.onTestFinished(() => rm(dir6, { recursive: true, force: true }))
  let c6 = 0
  await assert.rejects(() => new ProfileService(d6, undefined, {
    assertWritable: () => {
      if (++c6 < 3) return
      for (const e of readdirSync(dir6).filter((x) => x.includes('.stage-'))) {
        rmSync(join(dir6, e), { force: true })
        mkdirSync(join(dir6, e, 'occupant'), { recursive: true })
      }
      throw new HelmxError('runtime_closed', 'closing', 503)
    },
  }).ensureDefault(), (e: unknown) => e instanceof HelmxError && e.code === 'profile_bootstrap_cleanup_failed' && (e.details as { cleanupErrors?: string[] }).cleanupErrors?.length === 2)

  const onlyClean = bootstrapCleanupError(undefined, ['EIO: a'])
  assert.match(onlyClean.message, /committed but staging cleanup failed: EIO: a/)
  const combined = bootstrapCleanupError(new HelmxError('runtime_closed', 'closed', 503), ['EISDIR: a', 'EIO: b'])
  assert.match(combined.message, /bootstrap failed \(runtime_closed: closed\) and staging cleanup also failed/)

  const d7 = useTempDir(t, 'helmx-platform-ed-cfail-')
  await mkdir(join(d7, 'profiles', 'assistant', 'SYSTEM.md'), { recursive: true })
  const before7 = await snapshotFiles(d7)
  await assert.rejects(() => new ProfileService(d7).ensureDefault())
  assert.deepEqual(await snapshotFiles(d7), before7)
  assert.deepEqual(await readdir(join(d7, 'profiles', 'assistant')), ['SYSTEM.md'])
})

test('guarded Profile & Template ports: locks, model preflight, validation errors, and corrupt store errors', async (t) => {
  const dataDir = useTempDir(t, 'helmx-platform-guards-')
  const { platform } = harness(dataDir)
  await platform.profiles.ensureDefault()
  await assert.rejects(() => platform.profiles.deleteProfile('assistant'), isHelmx('profile_default_locked'))
  await assert.rejects(() => platform.profiles.createProfile({ id: 'spoof', managedByPlugin: 'test:owner' }), isHelmx('profile_managed_by_plugin'))

  const calls: string[] = []
  const rec = (p: string, m: string) => { calls.push(`${p}/${m}`) }
  const deny = (p: string, m: string) => { rec(p, m); throw new HelmxError('model_disabled', 'disabled', 409) }
  await assert.rejects(() => platform.profiles.createProfile({ id: 'coder', model: 'faux/off' }, { assertModelEnabled: deny }), isHelmx('model_disabled'))
  assert.equal(await platform.profiles.get('coder'), undefined)
  await assert.rejects(() => platform.templates.save('review', { label: 'R', prompt: 'p', model: 'faux/off' }, { assertModelEnabled: deny }), isHelmx('model_disabled'))
  assert.equal((await platform.templates.save('tier-tpl', { label: 'T', prompt: 'p', model: 'tier/reviewer' }, { assertModelEnabled: rec })).model, 'tier/reviewer')
  await platform.templates.save('plain', { label: 'P', prompt: 'p' }, { assertModelEnabled: rec })
  assert.deepEqual(calls, ['faux/off', 'faux/off', 'tier/reviewer'])

  for (const run of [() => platform.templates.get('Bad Id'), () => platform.templates.delete('Bad Id'), () => platform.templates.save('Bad Id', { label: 'x', prompt: 'p' })]) {
    await assert.rejects(run, (e: unknown) => isHelmx('validation_error', 400)(e) && (e as HelmxError).details && ((e as HelmxError).details as { templateId?: string }).templateId === 'Bad Id')
  }
  await assert.rejects(() => platform.profiles.getEnriched('missing'), isHelmx('not_found'))
  await assert.rejects(() => platform.providerKeys.delete('absent'), (e: unknown) => e instanceof FileNotFoundError)
  await assert.rejects(() => platform.templates.delete('absent'), isHelmx('not_found'))
  assert.throws(() => validatePromptTemplate({ id: 'Bad Id', label: 'x', prompt: 'p' }), /illegal template id/)
  await writeFile(join(dataDir, 'templates.json'), '{ "templates": "nope" }')
  await assert.rejects(() => platform.templates.list(), /templates field must be an array/)
})

test.for([
  [{ id: 42 }, 'provider id must be a string: 42'],
  [{ id: 'bad id' }, 'illegal provider id: bad id'],
  [{ id: 'tier' }, "provider id 'tier' is reserved for model tiers"],
  [{ protocol: 'grpc', models: [] }, "provider 'gw' protocol must be 'openai' | 'anthropic'"],
  [{ baseUrl: 'ftp://gw' }, "provider 'gw' baseUrl must be an http(s) URL"],
  [{ models: [''] }, "provider 'gw' models must be a non-empty string array"],
  [{ enabled: 'yes' }, "provider 'gw' enabled must be a boolean"],
  [{ label: '' }, "provider 'gw' label must be a non-empty string"],
] as const)('provider decoding rejects %j on read and write without replacing the file', async ([patch, message], t) => {
  const dir = useTempDir(t, 'hx-provider-')
  const catalog = new ProviderService(dir)
  const invalid = { ...GATEWAY, ...patch }
  const file = join(dir, 'providers.json')
  const bytes = JSON.stringify({ providers: [invalid] })
  await writeFile(file, bytes)
  await assert.rejects(catalog.list(), { message })
  await assert.rejects(catalog.save([invalid as ProviderConfig]), { message })
  assert.equal(await readFile(file, 'utf8'), bytes)
  assert.deepEqual(await catalog.save([GATEWAY]), [GATEWAY])
})
