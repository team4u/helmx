/**
 * `@helmx/platform` contract: `createPlatform` assembles the default platform services bound to the
 * kernel-owned data directory and host ports, every service satisfies its kernel-facing port, catalog
 * change events flow through the host publish port, and the host writability guard gates writes.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { HelmxError, validatePromptTemplate, type ProfileChangedEvent, type ProviderConfig, type TemplatesChangedEvent } from '@helmx/protocol'
import { FileNotFoundError, isPrivateMode, JsonConfigFile, withFileLock } from '@helmx/env-io'
import { assertRejectedWriteLeavesDirUnchanged, cleanupDir, makeTempDir, snapshotFiles } from '@helmx/test-kit/node'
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
  type NodeTokenConfigPort,
  type PlatformHost,
  type PlatformModelSource,
  type PlatformWriteOptions,
} from '../src/index.js'
import { bootstrapCleanupError } from '../src/profile-service.js'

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
    externalSkillRoots: [],
    publish: (type, payload) => {
      published.push({ type, payload })
      return undefined
    },
    assertWritable: () => undefined,
    addRedaction: () => () => {},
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
  assert.ok(platform.skills instanceof SkillService)
  assert.equal(platform.pluginSecrets, platform.providerKeys, 'plugin secrets and provider keys share one credential store instance')
  assert.ok(platform.accounts instanceof AccountService, 'the single-user account policy is a platform service (kernel AccountPort)')
  assert.deepEqual(await platform.accounts.status(), { configured: false })
  const modelSource: PlatformModelSource = platform.modelSource
  assert.ok(modelSource, 'the model catalog data source is derived from the gateway manifest and the credential store')
  assert.ok(platform.nodeCredentials instanceof NodeTokenService, 'node join-token credentials are a platform service')
  assert.equal(platform.nodeCredentials.nodeIds().next().done, true, 'the node credential table starts empty')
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
  const skill = await platform.skills.saveCustomSkill('platform-skill', { skillMd: '---\nname: Platform Skill\ndescription: d\n---\nbody\n' })
  assert.equal(skill.id, 'platform-skill')
  assert.equal(await platform.skills.readFile('platform-skill', 'SKILL.md'), '---\nname: Platform Skill\ndescription: d\n---\nbody\n')
  assert.deepEqual(await platform.skills.list(), [skill])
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
    ['nodeCredentials.issueToken', () => platform.nodeCredentials.issueToken('late-node', () => undefined)],
    ['nodeCredentials.removeToken', () => platform.nodeCredentials.removeToken('late-node', { beforeRelease: () => undefined, afterRelease: () => undefined })],
    ['accounts.setup', () => platform.accounts.setup('late-account-pw')],
    ['accounts.login', () => platform.accounts.login('late-account-pw')],
    ['skills.saveCustomSkill', () => platform.skills.saveCustomSkill('late-skill', { skillMd: '---\nname: late\n---\nbody\n' })],
    ['skills.deleteCustomSkill', () => platform.skills.deleteCustomSkill('late-skill')],
    ['skills.ensureSkill', () =>
      platform.skills.ensureSkill({
        id: 'late-managed',
        skillMd: '---\nname: late-managed\nmanagedByPlugin: test:plugin\n---\nbody\n',
        references: { 'guide.md': '# guide\n' },
      })],
    ['skills.reconcileManagedOwners', () => platform.skills.reconcileManagedOwners(['test:plugin'])],
  ]
}

const isRuntimeClosed = (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed' && err.status === 503

const sha256hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

test('every default platform write entry consults the host guard exactly once and rejects before touching disk (per-entry snapshot)', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-guard-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // The host guard rejects from the very first call: nothing can be seeded, so every write entry is proven
  // against an empty directory and must leave it byte-identical.
  let guardCalls = 0
  const platform = createPlatform({
    dataDir,
    externalSkillRoots: [],
    publish: () => undefined,
    assertWritable: () => {
      guardCalls += 1
      throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
    addRedaction: () => () => {},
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
  // Only the writing attempt reaches the in-lock guards (decision point, pre-commit window, second-file window):
  // 3 more calls in total; the attempt that found the existing profile consulted nothing further and wrote nothing.
  assert.equal(guardCalls, 5, 'exactly one attempt performs the three in-lock guard checks that bracket the commit')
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

test('queued-write race on the config.json file lock (node tokens): locking the host while the mutation waits for the lock is vetoed by beforeRename right before the commit and writes nothing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-node-token-lock-race-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const guard = flipGuard()
  const file = new JsonConfigFile(join(dataDir, 'config.json'))
  // Observable: once `updateBy` is entered the entry / queue-turn / WriteGuard.run checks have all passed while the
  // host was writable, and only the beforeRename final-commit check (right before the rename) remains.
  const updateByEntered = deferred<void>()
  const config: NodeTokenConfigPort = {
    get: () => file.get(),
    updateBy: (mutate, options) => {
      updateByEntered.resolve()
      return file.updateBy(mutate, options)
    },
  }
  const live = new Set<string>()
  const tokens = new NodeTokenService(
    config,
    {
      addRedaction: (secret) => {
        live.add(secret)
        return () => {
          live.delete(secret)
        }
      },
    },
    guard.options,
  )
  const seeded = await tokens.issueToken('seeded-node', (x) => x)
  // Hold config.json from the test so the queued mutation parks on the in-process file lock.
  const lockHeld = deferred<void>()
  const release = deferred<void>()
  const holding = withFileLock(join(dataDir, 'config.json'), async () => {
    lockHeld.resolve()
    await release.promise
  })
  await lockHeld.promise
  const pending = tokens.issueToken('late-node', () => new Error('late-node commit hook must not run')).then(
    () => new Error('node token issue landed after the host locked'),
    (error: unknown) => error,
  )
  await updateByEntered.promise
  guard.lock()
  const before = await snapshotFiles(dataDir)
  release.resolve()
  await holding
  assert.ok(isRuntimeClosed(await pending), 'the beforeRename final-commit check must reject the mutation that waited for the file lock')
  assert.deepEqual(await snapshotFiles(dataDir), before, 'a node token mutation queued before the host locked must not land')
  assert.equal(tokens.has('late-node'), false, 'a rejected issue registers nothing')
  assert.equal(tokens.digestOf('seeded-node'), sha256hex(seeded.token), 'the registered digest is untouched')
  assert.equal(live.size, 2, 'the seeded redactions stay registered')
})

test('queued-write race on the node token mutation queue: locking the host after the pre-check rejects on the queue turn and changes nothing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-node-token-queue-race-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const guard = flipGuard()
  const live = new Set<string>()
  const tokens = new NodeTokenService(
    new JsonConfigFile(join(dataDir, 'config.json')),
    {
      addRedaction: (secret) => {
        live.add(secret)
        return () => {
          live.delete(secret)
        }
      },
    },
    guard.options,
  )
  await tokens.issueToken('seeded-node', () => undefined)
  const digestBefore = tokens.digestOf('seeded-node')
  assert.equal(live.size, 2, 'the seeded token and its secret are registered for redaction')
  // Both attempts pass the entry pre-check while writable and then wait for the queue turn.
  const pending = [
    tokens.issueToken('late-node', () => new Error('late-node commit hook must not run')).then(
      () => new Error('node token issue landed after the host locked'),
      (error: unknown) => error,
    ),
    tokens
      .removeToken('seeded-node', {
        beforeRelease: () => new Error('beforeRelease must not run'),
        afterRelease: () => new Error('afterRelease must not run'),
      })
      .then(
        () => new Error('node token removal landed after the host locked'),
        (error: unknown) => error,
      ),
  ]
  guard.lock()
  const before = await snapshotFiles(dataDir)
  for (const outcome of pending) {
    assert.ok(isRuntimeClosed(await outcome), 'the queue-turn re-check must reject the queued node token mutation')
  }
  assert.deepEqual(await snapshotFiles(dataDir), before, 'queued node token mutations must not land after the host locked')
  assert.equal(tokens.has('late-node'), false, 'a rejected issue must not register the node in memory')
  assert.equal(tokens.digestOf('seeded-node'), digestBefore, 'a rejected removal must keep the registered digest')
  assert.equal(live.size, 2, 'a rejected removal must keep the seeded redactions registered')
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

test('queued-write race on the per-skill lock (skills.saveCustomSkill / deleteCustomSkill): locking the host while the write waits for the lock rejects under the lock, changes nothing and never starts a second guarded commit', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-skill-lock-race-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // Seed an existing bundle through a permissive store so the race proves the bundle stays byte-identical.
  await new SkillService(dataDir).saveCustomSkill('racy-skill', {
    skillMd: '---\nname: racy\ndescription: before\n---\nbefore\n',
    references: { 'references/keep.md': '# keep\n' },
  })
  const before = await snapshotFiles(dataDir)
  const lockHeld = deferred<void>()
  const release = deferred<void>()
  // Hold the per-skill file lock (keyed by the skill directory's real path) from the test.
  const holding = withFileLock(join(dataDir, 'skills', 'racy-skill'), async () => {
    lockHeld.resolve()
    await release.promise
  })
  await lockHeld.promise
  let writable = true
  let guardCalls = 0
  const guarded = new SkillService(dataDir, [], {
    assertWritable: () => {
      guardCalls += 1
      if (!writable) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
  })
  const outcomes = [
    guarded.saveCustomSkill('racy-skill', {
      skillMd: '---\nname: racy\ndescription: after-close\n---\nafter-close\n',
      references: { 'references/late.md': '# late\n' },
    }),
    guarded.deleteCustomSkill('racy-skill'),
  ].map((write, index) =>
    write.then(
      () => new Error(`write #${index} landed after the host locked`),
      (error: unknown) => error,
    ),
  )
  // Both attempts passed the entry check while writable (the save also passed its skills-root guard) and are now
  // queued behind the held lock. Lock the host, then release the lock.
  writable = false
  release.resolve()
  await holding
  for (const [index, outcome] of outcomes.entries()) {
    assert.ok(isRuntimeClosed(await outcome), `write #${index}: the under-lock re-check must reject the queued write`)
  }
  // Guard sequence: save entry (1) + skills-root runSync (2) + delete entry (3), all while writable; then the two
  // lock-turn checkpoints (4, 5) reject. Nothing follows them: no commit block is ever entered for a closed host.
  assert.equal(guardCalls, 5, 'the rejection comes from the lock-turn checkpoints with no guarded commit afterwards')
  assert.deepEqual(await snapshotFiles(dataDir), before, 'no queued skill write may land after the host locked')
  assert.deepEqual((await readdir(join(dataDir, 'skills', 'racy-skill'))).sort(), ['SKILL.md', 'references'], 'no temp file or partial bundle is left behind')
})

/**
 * Final-write guard: every persist path consults the live guard again after its awaits (queue turn, lock
 * acquisition, store read) and immediately before the atomic write/removal. A guard that starts rejecting on
 * its Nth call pins the exact guard sequence of each entry and proves the final check is the one that stops
 * the write with nothing on disk changed.
 */
function guardRejectingOnCall(rejectAt: number): { options: PlatformWriteOptions; calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    options: {
      assertWritable: () => {
        calls += 1
        if (calls >= rejectAt) throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
      },
    },
  }
}

async function expectFinalGuardRejection(
  dataDir: string,
  label: string,
  rejectAt: number,
  op: (options: PlatformWriteOptions) => Promise<unknown>,
): Promise<void> {
  const guard = guardRejectingOnCall(rejectAt)
  const before = await snapshotFiles(dataDir)
  const outcome = op(guard.options).then(
    () => new Error(`${label}: write landed`),
    (error: unknown) => error,
  )
  assert.ok(isRuntimeClosed(await outcome), `${label}: expected 503 runtime_closed from guard call #${rejectAt}`)
  assert.equal(guard.calls(), rejectAt, `${label}: the rejection must come from the final guard (call #${rejectAt}) with no further consultation`)
  assert.deepEqual(await snapshotFiles(dataDir), before, `${label}: a write stopped by the final guard must leave the directory byte-identical`)
}

test('final-write guard: every persist path re-checks the live guard after its awaits and right before the atomic write/removal', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-final-guard-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const gateway: ProviderConfig = { id: 'gw', protocol: 'openai', baseUrl: 'https://gw.example/v1', models: ['m1'], enabled: true }
  // Seed through permissive stores so delete paths reach their final guard instead of failing on a missing record.
  await new ProviderService(dataDir).save([gateway])
  await new CredentialService(dataDir).set('gw', 'sk-gw')
  await new TemplateService(dataDir).save('t1', { label: 'T1', prompt: 'p' })
  await new ProfileService(dataDir).save({ id: 'seeded', name: 'Seeded' })
  await new NodeTokenService(new JsonConfigFile(join(dataDir, 'config.json')), { addRedaction: () => () => {} }).issueToken('seeded-node', () => undefined)

  // Guard sequence per entry: pre-check -> (queue/lock entry) -> [reads/awaits] -> final check.
  await expectFinalGuardRejection(dataDir, 'providers.save', 3, (o) => new ProviderService(dataDir, o).save([{ ...gateway, label: 'late' }]))
  await expectFinalGuardRejection(dataDir, 'providers.delete', 3, (o) => new ProviderService(dataDir, o).delete('gw'))
  await expectFinalGuardRejection(dataDir, 'providerKeys.set', 3, (o) => new CredentialService(dataDir, o).set('late', 'sk-late'))
  await expectFinalGuardRejection(dataDir, 'providerKeys.delete', 3, (o) => new CredentialService(dataDir, o).delete('gw'))
  await expectFinalGuardRejection(dataDir, 'pluginSecrets.setPluginSecret', 3, (o) => new CredentialService(dataDir, o).setPluginSecret('test:plugin', 'k', 'v'))
  await expectFinalGuardRejection(dataDir, 'templates.save', 3, (o) => new TemplateService(dataDir, undefined, o).save('late', { label: 'L', prompt: 'p' }))
  await expectFinalGuardRejection(dataDir, 'templates.delete', 3, (o) => new TemplateService(dataDir, undefined, o).delete('t1'))
  await expectFinalGuardRejection(dataDir, 'profiles.save', 2, (o) => new ProfileService(dataDir, undefined, o).save({ id: 'late', name: 'Late' }))
  // updateSystem: pre-check (1) -> lock-turn check (2) -> WriteGuard.run final check (3); rejecting on #3 pins the final write.
  await expectFinalGuardRejection(dataDir, 'profiles.updateSystem', 3, (o) => new ProfileService(dataDir, undefined, o).updateSystem('seeded', 'late system'))
  // Node tokens: pre-check (1) -> queue-turn check (2) -> WriteGuard.run check as the locked write starts (3) ->
  // beforeRename (4), synchronously right before the committing rename after every write await; rejecting on #4
  // pins the final-commit guard.
  const nodeTokens = (o: PlatformWriteOptions) => new NodeTokenService(new JsonConfigFile(join(dataDir, 'config.json')), { addRedaction: () => () => {} }, o)
  await expectFinalGuardRejection(dataDir, 'nodeCredentials.issueToken', 4, (o) => nodeTokens(o).issueToken('late-node', () => undefined))
  await expectFinalGuardRejection(dataDir, 'nodeCredentials.removeToken', 4, async (o) => {
    const tokens = nodeTokens(o)
    await tokens.load()
    return tokens.removeToken('seeded-node', { beforeRelease: () => undefined, afterRelease: () => undefined })
  })
  await expectFinalGuardRejection(dataDir, 'profiles.delete', 2, (o) => new ProfileService(dataDir, undefined, o).delete('seeded'))
  // Account setup/login: pre-check (1) -> final check through `JsonConfigFile.updateBy`'s `beforeRename` (2),
  // after the scrypt awaits and after the temp write, synchronously right before the committing rename; rejecting
  // on #2 pins the commit (see account-service.test.ts for the close-after-temp-write window).
  const accountDir = join(dataDir, 'accounts')
  await mkdir(accountDir)
  await expectFinalGuardRejection(dataDir, 'accounts.setup', 2, (o) => new AccountService(accountDir, o).setup('seed-account-pw'))
  await new AccountService(accountDir).setup('seed-account-pw')
  await expectFinalGuardRejection(dataDir, 'accounts.login', 2, (o) => new AccountService(accountDir, o).login('seed-account-pw'))

  // Skill store: every entry commits through one synchronous `runSync` block, so the guard sequence is
  // entry check -> (skills root runSync for a custom save) -> (lock-turn check) -> the single commit runSync that
  // performs every rename/unlink of the operation; rejecting on that last call proves nothing of the bundle lands.
  await new SkillService(dataDir).saveCustomSkill('seeded-skill', { skillMd: '---\nname: seeded\n---\nbody\n' })
  await expectFinalGuardRejection(dataDir, 'skills.saveCustomSkill', 4, (o) =>
    new SkillService(dataDir, [], o).saveCustomSkill('late-skill', {
      skillMd: '---\nname: late\n---\nbody\n',
      references: { 'references/late.md': '# late\n' },
    }),
  )
  await expectFinalGuardRejection(dataDir, 'skills.deleteCustomSkill', 3, (o) => new SkillService(dataDir, [], o).deleteCustomSkill('seeded-skill'))
  await expectFinalGuardRejection(dataDir, 'skills.ensureSkill', 2, (o) =>
    new SkillService(dataDir, [], o).ensureSkill({ id: 'late-managed', skillMd: '---\nname: late-managed\n---\nbody\n', references: {} }),
  )
  await expectFinalGuardRejection(dataDir, 'skills.reconcileManagedOwners', 2, (o) => new SkillService(dataDir, [], o).reconcileManagedOwners(['test:plugin']))
  // The seeded state is intact: no entry reached its write.
  assert.deepEqual(await new ProviderService(dataDir).list(), [gateway])
  assert.deepEqual(await new CredentialService(dataDir).listAll(), { gw: 'sk-gw' })
  assert.deepEqual(await new TemplateService(dataDir).list(), [(await new TemplateService(dataDir).list())[0]])
  assert.ok(await new ProfileService(dataDir).get('seeded'))
  assert.equal(await new ProfileService(dataDir).get('late'), undefined)
  assert.deepEqual(Object.keys(await readAccountTokens(accountDir)), ['t1'], 'the rejected login appended no token')
  assert.ok(existsSync(join(dataDir, 'skills', 'seeded-skill', 'SKILL.md')), 'the custom skill stopped at its final guard is still there')
  assert.equal(existsSync(join(dataDir, 'skills', 'late-skill')), false, 'no custom skill bundle is left behind')
  assert.equal(existsSync(join(dataDir, 'skills', 'late-managed')), false, 'no managed skill bundle is left behind')
})

async function readAccountTokens(accountDir: string): Promise<Record<string, unknown>> {
  const config = JSON.parse(await readFile(join(accountDir, 'config.json'), 'utf8')) as { auth: { tokens: Record<string, unknown> } }
  return config.auth.tokens
}

test('queued-write race on the SYSTEM.md lock (profiles.updateSystem): locking the host while the write waits for the lock rejects under the lock and writes nothing', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-system-lock-race-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  await new ProfileService(dataDir).save({ id: 'writer', name: 'Writer' })
  const systemPath = join(dataDir, 'profiles', 'writer', 'SYSTEM.md')
  const lockHeld = deferred<void>()
  const release = deferred<void>()
  const holding = withFileLock(systemPath, async () => {
    lockHeld.resolve()
    await release.promise
  })
  await lockHeld.promise
  const guard = flipGuard()
  const pending = new ProfileService(dataDir, undefined, guard.options).updateSystem('writer', 'late system')
  // The pre-check passed while writable; the write is now waiting for the lock. Lock the host, then release.
  guard.lock()
  const outcome = pending.then(
    () => new Error('updateSystem landed after the host locked'),
    (error: unknown) => error,
  )
  const before = await snapshotFiles(dataDir)
  release.resolve()
  await holding
  assert.ok(isRuntimeClosed(await outcome), 'the under-lock re-check must reject the queued write')
  assert.deepEqual(await snapshotFiles(dataDir), before, 'a write queued before the host locked must not land on disk')
})

test('ensureDefault first-commit window: a host that turns closed while the stages are being written commits nothing and cleans the stages', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-ensure-default-precommit-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // Guard sequence for a writing bootstrap: pre-lock (1) -> decision point (2) -> pre-commit window after both
  // stages are complete (3) -> second-file window (4). Rejecting on #3 pins the window right before the first
  // rename: at that call both stage files exist and no target has been committed yet (asserted inside the guard,
  // so a missing pre-commit guard would surface as the second-file window seeing profile.json already renamed).
  const dir = join(dataDir, 'profiles', 'assistant')
  let calls = 0
  const profiles = new ProfileService(dataDir, undefined, {
    assertWritable: () => {
      calls += 1
      if (calls < 3) return
      const entries = readdirSync(dir)
      assert.equal(entries.filter((entry) => entry.includes('.stage-')).length, 2, 'both stage files exist at the pre-commit guard')
      assert.ok(!entries.includes('profile.json'), 'no target has been committed before the pre-commit guard')
      throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
    },
  })
  assert.deepEqual(await snapshotFiles(dataDir), {}, 'precondition: nothing exists before the bootstrap')
  await assert.rejects(() => profiles.ensureDefault(), isRuntimeClosed)
  assert.equal(calls, 3, 'the rejection must come from the pre-commit guard that follows the staged writes')
  assert.deepEqual(await snapshotFiles(dataDir), {}, 'no target may be committed and no staged temp may remain')
  assert.deepEqual(await readdir(join(dataDir, 'profiles', 'assistant')), [], 'the profile directory holds neither targets nor stage files')
  assert.equal(await profiles.get('assistant'), undefined)
})

test('ensureDefault second-file window: a host that turns closed between the two commits aborts and rolls back to the pre-call snapshot', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-ensure-default-window-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // Guard sequence for a writing bootstrap: pre-lock (1) -> decision point (2) -> pre-commit window (3) -> second-file window (4).
  const guard = guardRejectingOnCall(4)
  const profiles = new ProfileService(dataDir, undefined, guard.options)
  assert.deepEqual(await snapshotFiles(dataDir), {}, 'precondition: nothing exists before the bootstrap')
  await assert.rejects(() => profiles.ensureDefault(), isRuntimeClosed)
  assert.equal(guard.calls(), 4, 'the rejection must come from the second-file window guard')
  assert.deepEqual(await snapshotFiles(dataDir), {}, 'the committed profile.json must be rolled back and no staged temp may remain')
  assert.equal(await profiles.get('assistant'), undefined)
  // The next attempt (writable again) bootstraps cleanly: the rollback left no residue behind.
  const fresh = new ProfileService(dataDir)
  assert.equal((await fresh.ensureDefault()).id, 'assistant')
  assert.equal(await fresh.getSystem('assistant'), SYSTEM_DEFAULT)
})

test('ensureDefault second-file window, fatal state: a fatal guard between the two commits rolls back and propagates the fatal error with the directory byte-identical', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-ensure-default-window-fatal-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  const fatal = new HelmxError('storage_failed', 'Fatal storage fault (harness): simulated', 500)
  // Guard sequence for a writing bootstrap: pre-lock (1) -> decision point (2) -> pre-commit window (3) -> second-file window (4).
  let calls = 0
  const profiles = new ProfileService(dataDir, undefined, {
    assertWritable: () => {
      calls += 1
      if (calls >= 4) throw fatal
    },
  })
  const before = await snapshotFiles(dataDir)
  const outcome = profiles.ensureDefault().then(
    () => new Error('bootstrap landed after the fatal fault'),
    (error: unknown) => error,
  )
  assert.equal(await outcome, fatal, 'the fatal error object must propagate unchanged from the second-file window')
  assert.equal(calls, 4)
  assert.deepEqual(await snapshotFiles(dataDir), before, 'both targets must equal their pre-commit snapshot after the rollback')
  assert.equal(await profiles.get('assistant'), undefined)
})

test('ensureDefault rollback restores a pre-existing SYSTEM.md and never leaves profile.json behind', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-ensure-default-prior-system-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // A leftover SYSTEM.md without profile.json is the pre-call snapshot that must survive a rejected commit.
  const systemPath = join(dataDir, 'profiles', 'assistant', 'SYSTEM.md')
  await mkdir(dirname(systemPath), { recursive: true })
  await writeFile(systemPath, 'prior system prompt that must survive\n')
  const guard = guardRejectingOnCall(4)
  const before = await snapshotFiles(dataDir)
  await assert.rejects(() => new ProfileService(dataDir, undefined, guard.options).ensureDefault(), isRuntimeClosed)
  assert.deepEqual(await snapshotFiles(dataDir), before, 'pre-existing SYSTEM.md restored byte-exact and no profile.json left behind')
  assert.equal(await readFile(systemPath, 'utf8'), 'prior system prompt that must survive\n')
})

test('ensureDefault stage cleanup failure is reported, never swallowed: a failed commit plus a failed cleanup surfaces both errors', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-ensure-default-cleanup-')
  const dir = join(dataDir, 'profiles', 'assistant')
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
    await cleanupDir(dataDir)
  }, { timeout: 60_000 })
  // At the pre-commit guard (call #3) both stage files exist: replace them with non-empty directories so the
  // non-recursive cleanup rm fails (ERR_FS_EISDIR, root-independent), then reject the commit.
  let calls = 0
  await assert.rejects(
    () =>
      new ProfileService(dataDir, undefined, {
        assertWritable: () => {
          calls += 1
          if (calls < 3) return
          // Synchronous fs surgery on the stage files (both exist at this point), then reject.
          for (const entry of readdirSync(dir)) {
            if (!entry.includes('.stage-')) continue
            rmSync(join(dir, entry), { force: true })
            mkdirSync(join(dir, entry, 'occupant'), { recursive: true })
          }
          throw new HelmxError('runtime_closed', 'kernel is closing; rejecting write operation', 503)
        },
      }).ensureDefault(),
    (err: unknown) => {
      if (!(err instanceof HelmxError) || err.code !== 'profile_bootstrap_cleanup_failed') return false
      const details = err.details as { cause?: string; cleanupErrors?: string[] }
      return typeof details.cause === 'string' && details.cause.includes('runtime_closed') && details.cleanupErrors?.length === 2
    },
  )
  assert.equal(existsSync(join(dir, 'profile.json')), false, 'a rejected pre-commit window must not commit any target')
  assert.equal(existsSync(join(dir, 'SYSTEM.md')), false)
})

test('bootstrapCleanupError reports a cleanup failure after a successful commit on its own (no swallowed cause)', { timeout: 60_000 }, () => {
  const onlyCleanup = bootstrapCleanupError(undefined, ['EIO: stage-a'])
  assert.equal(onlyCleanup.code, 'profile_bootstrap_cleanup_failed')
  assert.match(onlyCleanup.message, /committed but staging cleanup failed: EIO: stage-a/)
  const onlyDetails = onlyCleanup.details as { cause?: string; cleanupErrors?: string[] }
  assert.equal(onlyDetails.cause, undefined)
  const combined = bootstrapCleanupError(new HelmxError('runtime_closed', 'closed', 503), ['EISDIR: stage-a', 'EIO: stage-b'])
  assert.match(combined.message, /bootstrap failed \(runtime_closed: closed\) and staging cleanup also failed: EISDIR: stage-a; EIO: stage-b/)
  const details = combined.details as { cause?: string; cleanupErrors?: string[] }
  assert.equal(details.cause, 'runtime_closed: closed')
  assert.deepEqual(details.cleanupErrors, ['EISDIR: stage-a', 'EIO: stage-b'])
})

test('ensureDefault commit failure after the first rename rolls back profile.json so the directory equals its pre-call snapshot', { timeout: 60_000 }, async (t) => {
  const dataDir = await makeTempDir('helmx-platform-ensure-default-commit-fail-')
  t.after(() => cleanupDir(dataDir), { timeout: 60_000 })
  // Make the SYSTEM.md commit fail deterministically: a directory sits where the file must be renamed to.
  const systemDir = join(dataDir, 'profiles', 'assistant', 'SYSTEM.md')
  await mkdir(systemDir, { recursive: true })
  const before = await snapshotFiles(dataDir)
  const profiles = new ProfileService(dataDir)
  await assert.rejects(() => profiles.ensureDefault())
  assert.deepEqual(await snapshotFiles(dataDir), before, 'the first commit (profile.json) must be rolled back when the second commit fails')
  assert.equal(existsSync(join(dataDir, 'profiles', 'assistant', 'profile.json')), false)
  assert.deepEqual((await readdir(join(dataDir, 'profiles', 'assistant'))).sort(), ['SYSTEM.md'], 'no staged temp file may remain')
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
  // Templates share the same preflight: a disabled `provider/model` preset is rejected before persistence and the hook
  // receives the first-slash split verbatim (a `tier/<id>` preset reaches the hook as `tier` / `<id>` for the kernel to resolve).
  const preflightCalls: string[] = []
  const recordingHook = (providerId: string, modelId: string): void => {
    preflightCalls.push(`${providerId}/${modelId}`)
  }
  const disabledModelHook = (providerId: string, modelId: string): void => {
    recordingHook(providerId, modelId)
    throw new HelmxError('model_disabled', 'disabled', 409)
  }
  await assert.rejects(
    () => platform.templates.save('review', { label: 'Review', prompt: 'p', model: 'faux/off' }, { assertModelEnabled: disabledModelHook }),
    (err: unknown) => err instanceof HelmxError && err.code === 'model_disabled',
  )
  assert.deepEqual(preflightCalls, ['faux/off'])
  assert.equal(await platform.templates.get('review'), undefined)
  const tierTemplate = await platform.templates.save('tier-tpl', { label: 'Tier', prompt: 'p', model: 'tier/reviewer' }, { assertModelEnabled: recordingHook })
  assert.equal(tierTemplate.model, 'tier/reviewer')
  assert.deepEqual(preflightCalls, ['faux/off', 'tier/reviewer'])
  // Without a preset the hook is never consulted (empty string clears the binding).
  await platform.templates.save('plain', { label: 'Plain', prompt: 'p' }, { assertModelEnabled: recordingHook })
  assert.deepEqual(preflightCalls, ['faux/off', 'tier/reviewer'])
  // Illegal template ids surface the shared 400 validation_error (with the offending id in details) on every entry point.
  for (const run of [() => platform.templates.get('Bad Id'), () => platform.templates.delete('Bad Id'), () => platform.templates.save('Bad Id', { label: 'x', prompt: 'p' })]) {
    await assert.rejects(
      run,
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'validation_error' &&
        err.status === 400 &&
        /illegal template id: Bad Id/.test(err.message) &&
        (err.details as { templateId?: string })?.templateId === 'Bad Id',
    )
  }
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
