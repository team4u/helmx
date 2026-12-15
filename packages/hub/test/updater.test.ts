/**
 * In-Hub updater unit coverage: config resolution, cooldown, check->stage->ready cycle,
 * honest error recording, and /api/hub-update routes (gates, single-flight, 413, corrupt state, auth/redaction).
 */
import { writeCurrentRelease } from '@helmx/env-io'
import { clearUpdateReady, readUpdateReady, updateReadyPath, writeUpdateReady, type HubUpdateCore } from '@helmx/env-io/hub-payload'
import { makeJsonRedactor } from '@helmx/hub-http'
import { HelmxError } from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { hubControlRecordPath } from '../src/control.js'
import { isBlockedVersionActive, resolveUpdaterConfig, startHubUpdater } from '../src/updater.js'
import { createHubUpdateRoutes } from '../src/updater-routes.js'
import { emptyCounts, makeApply } from './helpers/hub-test-env.js'

const EMPTY_CHANGELOG = { available: false, sourcePath: null, sections: [], version: '1.0.0' }
const EMPTY_UPGRADE = { upgradedFrom: null }

function fakeCore(spec: { latest: string; fail?: Error }): HubUpdateCore {
  return {
    async fetchLatestVersion() { if (spec.fail) throw spec.fail; return spec.latest },
    async downloadVerifiedTarball() { throw new Error('download not expected in fake core') },
    async runNpm() {},
    async stageRelease(_root, version, extractor) {
      return { version, releaseDir: `/fake/releases/${version}/uuid`, entries: await extractor('/fake/staging'), reused: false }
    },
  }
}

async function seedRelease(root: string, readyVersion?: string) {
  await writeCurrentRelease(root, { version: '1.0.0', updatedAt: new Date().toISOString(), entries: { entryPath: 'start.mjs' } })
  if (readyVersion) {
    await writeUpdateReady(root, { version: readyVersion, entryPath: 'start.mjs', releaseDir: `/fake/releases/${readyVersion}/uuid`, tag: 'latest', stagedAt: new Date().toISOString() })
  }
}

test('resolveUpdaterConfig & isBlockedVersionActive', () => {
  assert.equal(resolveUpdaterConfig({ root: undefined, env: {} }), null)
  assert.equal(resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_INTERVAL_MS: '0' } }), null)
  const active = resolveUpdaterConfig({ root: '/r', env: { HELMX_NPM_REGISTRY: 'https://registry.example.com/' } })!
  assert.deepEqual([active.channel, active.intervalMs, active.registryUrl], ['latest', 15 * 60_000, 'https://registry.example.com'])
  assert.equal(resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_TAG: 'beta' } })?.channel, 'beta')
  assert.throws(() => resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_TAG: '1.2.3' } }), /dist-tag/)
  assert.throws(() => resolveUpdaterConfig({ root: '/r', env: { HELMX_HUB_UPDATE_INTERVAL_MS: '-5' } }), /INTERVAL/)

  const now = new Date('2026-11-20T12:00:00Z')
  const blocked = { version: '1.2.0', reason: 'r', at: '2026-11-20T11:50:00Z' }
  assert.equal(isBlockedVersionActive(blocked, '1.2.0', now), true)
  assert.equal(isBlockedVersionActive(blocked, '1.3.0', now), false)
  assert.equal(isBlockedVersionActive({ ...blocked, at: '2026-11-20T11:00:00Z' }, '1.2.0', now), false)
  assert.equal(isBlockedVersionActive({ ...blocked, at: 'garbage' }, '1.2.0', now), true)
  assert.equal(isBlockedVersionActive(null, '1.2.0', now), false)
})

test('updater cycle: stages newer release, idempotent on same version, records registry failure honestly', async (t) => {
  const root = useTempDir(t, 'helmx-hub-updater-')
  await seedRelease(root)
  const logs: string[] = []
  const updater = startHubUpdater({
    root, pkgName: '@fake/hub', env: {}, dataDir: join(root, 'data'), core: fakeCore({ latest: '1.1.0' }),
    stage: async ({ version }) => ({ version, entryPath: 'start.mjs', releaseDir: `/fake/releases/${version}/uuid` }),
    intervalMs: 3_600_000, log: (l) => logs.push(l),
  })!
  t.onTestFinished(() => updater.stop())
  await updater.triggerCheck()
  const ready = await readUpdateReady(root)
  assert.deepEqual([ready?.version, ready?.releaseDir, updater.status().readyVersion, updater.status().lastError], ['1.1.0', '/fake/releases/1.1.0/uuid', '1.1.0', null])
  await updater.triggerCheck()
  assert.equal((await readUpdateReady(root))?.version, '1.1.0')
  assert.match(logs.join('\n'), /staged 1\.1\.0/)

  const errRoot = useTempDir(t, 'helmx-hub-updater-err-')
  await seedRelease(errRoot)
  const failing = startHubUpdater({ root: errRoot, pkgName: '@fake/hub', env: {}, dataDir: join(errRoot, 'data'), core: fakeCore({ latest: '9.9.9', fail: new Error('registry unreachable') }), intervalMs: 3_600_000 })!
  t.onTestFinished(() => failing.stop())
  await failing.triggerCheck()
  assert.match(failing.status().lastError ?? '', /registry unreachable/)
  assert.deepEqual([failing.status().readyVersion, await readUpdateReady(errRoot)], [null, null])
})

test('hub-update routes: unmanaged/no-candidate/busy/force/idle/400/unknown-path, single-flight 409, 413, and default spawn error', async (t) => {
  const root = useTempDir(t, 'helmx-hub-routes-')
  let counts = emptyCounts()
  const kernel = { activitySnapshot: () => counts, dataDir: join(root, 'data') }

  // unmanaged
  const unmanaged = createHubUpdateRoutes({ updater: null, kernel, root: null, changelog: EMPTY_CHANGELOG, upgrade: EMPTY_UPGRADE })
  const st = await unmanaged(new Request('http://x/api/hub-update/status'))
  assert.deepEqual([st?.status, (await st!.json()).active], [200, false])
  const appUn = await unmanaged(makeApply())
  assert.deepEqual([appUn?.status, (await appUn!.json()).error.code], [409, 'hub_update_unmanaged'])

  // managed but nothing staged
  const updater = startHubUpdater({ root, pkgName: '@fake/hub', env: {}, dataDir: kernel.dataDir, core: fakeCore({ latest: '1.1.0' }), intervalMs: 3_600_000 })!
  t.onTestFinished(() => updater.stop())
  const noCand = await createHubUpdateRoutes({ updater, kernel, root, changelog: EMPTY_CHANGELOG, upgrade: EMPTY_UPGRADE })(makeApply())
  assert.deepEqual([noCand?.status, (await noCand!.json()).error.code], [409, 'no_staged_update'])

  // busy -> force -> idle -> 400 -> fallthrough
  await seedRelease(root, '1.1.0')
  const spawned: string[] = []
  const routes = createHubUpdateRoutes({ updater, kernel, root, changelog: EMPTY_CHANGELOG, upgrade: EMPTY_UPGRADE, spawnHandoff: async (r) => { spawned.push(r.version); return { pid: 4242 } } })

  counts = { ...emptyCounts(), activeConversations: 2 }
  const busy = await routes(makeApply())
  const busyBody = (await busy!.json()) as { error: { code: string; details: { counts: { activeConversations: number } } } }
  assert.deepEqual([busy?.status, busyBody.error.code, busyBody.error.details.counts.activeConversations], [409, 'hub_busy', 2])

  const forced = await routes(makeApply({ force: true }))
  assert.equal(forced?.status, 202)
  assert.deepEqual(await forced!.json(), { ok: true, switching: true, targetVersion: '1.1.0', handoffPid: 4242 })
  counts = emptyCounts()
  assert.equal((await routes(makeApply()))?.status, 202)
  assert.deepEqual(spawned, ['1.1.0', '1.1.0'])
  assert.equal((await routes(makeApply({ force: 'yes' })))?.status, 400)
  assert.equal(await routes(new Request('http://x/api/hub-update/other', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })), undefined)

  // single-flight 409 + 413 body_too_large + default spawnHandoff 500
  let releaseHandoff!: () => void, handoffEntered!: () => void
  const entered = new Promise<void>((r) => { handoffEntered = r })
  const gate = new Promise<void>((r) => { releaseHandoff = r })
  const gatedRoutes = createHubUpdateRoutes({ updater, kernel, root, changelog: EMPTY_CHANGELOG, upgrade: EMPTY_UPGRADE, spawnHandoff: async () => { handoffEntered(); await gate; return { pid: 5150 } } })
  const first = gatedRoutes(makeApply())
  await entered
  const conc = await gatedRoutes(makeApply())
  assert.deepEqual([conc?.status, (await conc!.json()).error.code], [409, 'hub_update_in_progress'])
  releaseHandoff()
  assert.equal((await first)?.status, 202)

  const huge = await gatedRoutes(new Request('http://x/api/hub-update/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ force: false, pad: 'x'.repeat(70_000) }) }))
  assert.deepEqual([huge?.status, (await huge!.json()).error.code], [413, 'body_too_large'])
  assert.equal((await gatedRoutes(makeApply()))?.status, 202)

  const noCtl = await createHubUpdateRoutes({ updater, kernel, root, changelog: EMPTY_CHANGELOG, upgrade: EMPTY_UPGRADE })(makeApply())
  assert.deepEqual([noCtl?.status, (await noCtl!.json()).error.code], [500, 'handoff_spawn_failed'])
  await clearUpdateReady(root)
})

test('hub-update routes: case-insensitive content-type, corrupt state errors, process auth guard, and secret redaction', async (t) => {
  const root = useTempDir(t, 'helmx-hub-corrupt-sec-')
  const dataDir = join(root, 'data')
  await mkdir(dataDir, { recursive: true })
  await seedRelease(root, '1.1.0')

  const secret = 'sk-SECRET-HUB-UPDATER-999'
  const redactor = makeJsonRedactor((txt) => txt.replaceAll(secret, '[REDACTED]'))
  let counts = { ...emptyCounts(), activeConversations: 1 }
  const kernel = { activitySnapshot: () => counts, dataDir }
  const updater = startHubUpdater({ root, pkgName: '@fake/hub', env: {}, dataDir, core: fakeCore({ latest: '1.1.0', fail: new Error(`fetch failed with ${secret}`) }), intervalMs: 3_600_000 })!
  t.onTestFinished(() => updater.stop())
  await updater.triggerCheck()

  let spawned = 0
  const secRoutes = createHubUpdateRoutes({ updater, kernel, root, changelog: EMPTY_CHANGELOG, upgrade: EMPTY_UPGRADE, spawnHandoff: async () => { spawned += 1; throw new Error(`spawn boom ${secret}`) } })

  // Guarded process token (e.g. Plan Mode) -> 403 before spawnHandoff
  const guarded = await secRoutes(makeApply({ force: true }), { authKind: 'process', redactor, assertProcessAuth: () => { throw new HelmxError('forbidden', 'blocked by Plan mode', 403) } })
  assert.deepEqual([guarded?.status, (await guarded!.json()).error.code, spawned], [403, 'forbidden', 0])

  // Unguarded process token allowed + redacted
  const procErr = await secRoutes(makeApply({ force: true }), { authKind: 'process', redactor })
  const procText = await procErr!.text()
  assert.ok(procErr?.status === 500 && spawned === 1 && !procText.includes(secret) && procText.includes('[REDACTED]'))

  // Status & user apply redact secrets
  const stRes = await secRoutes(new Request('http://x/api/hub-update/status'), { authKind: 'user', redactor })
  const stText = await stRes!.text()
  assert.ok(stRes?.status === 200 && !stText.includes(secret) && stText.includes('[REDACTED]'))
  counts = emptyCounts()
  const appErr = await secRoutes(makeApply(), { authKind: 'user', redactor })
  const appText = await appErr!.text()
  assert.ok(appErr?.status === 500 && !appText.includes(secret) && appText.includes('[REDACTED]'))

  // Case-insensitive content-type + corrupt hub-control.json + corrupt update-ready.json
  const okRoutes = createHubUpdateRoutes({ updater, kernel, root, changelog: EMPTY_CHANGELOG, upgrade: EMPTY_UPGRADE, spawnHandoff: async () => ({ pid: 7777 }) })
  counts = { ...emptyCounts(), activeConversations: 1 }
  assert.equal((await okRoutes(new Request('http://x/api/hub-update/apply', { method: 'POST', headers: { 'content-type': 'Application/JSON; charset=utf-8' }, body: JSON.stringify({ force: true }) })))?.status, 202)
  counts = emptyCounts()
  await writeFile(hubControlRecordPath(dataDir), '{corrupt', 'utf8')
  await assert.rejects(() => okRoutes(makeApply()), /corrupt/)
  await writeFile(updateReadyPath(root), '{not json', 'utf8')
  await assert.rejects(() => okRoutes(new Request('http://x/api/hub-update/status')), /update-ready\.json/)
  await assert.rejects(() => okRoutes(makeApply()), /update-ready\.json/)
  await updater.triggerCheck()
  assert.match(updater.status().lastError ?? '', /update-ready\.json/)
})
