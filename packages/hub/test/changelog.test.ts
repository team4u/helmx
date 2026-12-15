/**
 * Installed-version changelog parsing, slicing, `/api/hub-update/changelog` route contract, and run-version tracking.
 */
import { useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { loadHubChangelog, parseChangelog, sliceChangelog } from '../src/changelog.js'
import { readLastRunVersion, recordRunVersion } from '../src/run-version.js'
import { createHubUpdateRoutes } from '../src/updater-routes.js'
import { emptyCounts } from './helpers/hub-test-env.js'

const SAMPLE = `# Changelog\n\n## v0.2.0 (2026-11-22)\n\n- feat(web): changelog 界面\n- fix(hub): 通道停止\n\n## v0.1.2 (2026-11-21)\n\n- feat(hub): 静默备包\n\n## v0.1.1 (2026-11-19)\n\n- ci(release): Trusted Publishing\n`

const makeRoutes = (opts?: { changelog?: Parameters<typeof createHubUpdateRoutes>[0]['changelog']; upgradeFrom?: string | null }) =>
  createHubUpdateRoutes({
    updater: null, kernel: { activitySnapshot: emptyCounts, dataDir: '/tmp/unused' }, root: null,
    changelog: opts?.changelog ?? { available: true, sourcePath: '/tmp/x', sections: parseChangelog(SAMPLE), version: '0.2.0' },
    upgrade: { upgradedFrom: opts?.upgradeFrom ?? null },
  })

test('parseChangelog, sliceChangelog, and loadHubChangelog', async (t) => {
  const sections = parseChangelog(SAMPLE)
  assert.deepEqual(sections.map((s) => s.version), ['0.2.0', '0.1.2', '0.1.1'])
  assert.equal(sections[0]!.date, '2026-11-22')
  assert.match(sections[0]!.markdown, /changelog 界面/)
  assert.equal(sections[2]!.markdown, '- ci(release): Trusted Publishing')
  assert.equal(parseChangelog('# Changelog\n\nnothing here\n').length, 0)

  const matched = sliceChangelog(sections, '0.1.1')
  assert.deepEqual([matched.sections.map((s) => s.version), matched.fromMatched], [['0.2.0', '0.1.2'], true])
  assert.deepEqual(sliceChangelog(sections, '0.1.2').sections.map((s) => s.version), ['0.2.0'])
  const older = sliceChangelog(sections, '0.1.0')
  assert.deepEqual([older.sections.map((s) => s.version), older.fromMatched], [['0.2.0', '0.1.2', '0.1.1'], false])
  const full = sliceChangelog(sections)
  assert.deepEqual([full.sections.length, full.fromMatched], [3, true])

  const root = useTempDir(t, 'helmx-changelog-load-')
  const file = join(root, 'CHANGELOG.md')
  await writeFile(file, SAMPLE, 'utf8')
  const loaded = await loadHubChangelog({ HELMX_HUB_CHANGELOG: file }, '/nowhere')
  assert.deepEqual([loaded.available, loaded.sections.length, loaded.sourcePath], [true, 3, file])
  for (const val of ['false', '', join(root, 'missing.md')]) assert.equal((await loadHubChangelog({ HELMX_HUB_CHANGELOG: val }, '/nowhere')).available, false)
  const bad = join(root, 'bad.md')
  await writeFile(bad, '# Changelog\n\nno sections\n', 'utf8')
  assert.equal((await loadHubChangelog({ HELMX_HUB_CHANGELOG: bad }, '/nowhere')).available, false)
})

test('changelog route, status upgrade fields, and recordRunVersion', async (t) => {
  const routes = makeRoutes()
  const full = await routes(new Request('http://x/api/hub-update/changelog'))
  const fullBody = (await full!.json()) as { available: boolean; version: string; sections: { version: string }[] }
  assert.deepEqual([full?.status, fullBody.available, fullBody.version, fullBody.sections.length], [200, true, '0.2.0', 3])

  const sliced = (await (await routes(new Request('http://x/api/hub-update/changelog?from=0.1.1')))!.json()) as { from: string; fromMatched: boolean; sections: { version: string }[] }
  assert.deepEqual([sliced.from, sliced.fromMatched, sliced.sections.map((s) => s.version)], ['0.1.1', true, ['0.2.0', '0.1.2']])

  const invalid = await routes(new Request('http://x/api/hub-update/changelog?from=v1.0.0'))
  assert.deepEqual([invalid?.status, ((await invalid!.json()) as { error: { code: string } }).error.code], [400, 'invalid_from'])

  const absent = await (makeRoutes({ changelog: { available: false, sourcePath: null, sections: [], version: '0.2.0' } }))(new Request('http://x/api/hub-update/changelog'))
  const abBody = (await absent!.json()) as { available: boolean; version: string }
  assert.deepEqual([abBody.available, abBody.version], [false, '0.2.0'])
  assert.equal((await routes(new Request('http://x/api/hub-update/changelog', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })))?.status, 405)
  assert.equal(await routes(new Request('http://x/api/other')), undefined)

  const stBody = (await (await makeRoutes({ upgradeFrom: '0.1.1' })(new Request('http://x/api/hub-update/status')))!.json()) as { upgradedFrom: string | null; changelogAvailable: boolean; currentVersion: string | null }
  assert.deepEqual([stBody.upgradedFrom, stBody.changelogAvailable, stBody.currentVersion], ['0.1.1', true, '0.2.0'])

  const dataDir = join(useTempDir(t, 'helmx-run-version-'), 'data')
  assert.equal((await recordRunVersion(dataDir, '0.1.1')).upgradedFrom, null)
  assert.equal((await recordRunVersion(dataDir, '0.1.1')).upgradedFrom, null)
  assert.equal((await recordRunVersion(dataDir, '0.1.2')).upgradedFrom, '0.1.1')
  assert.equal(await readLastRunVersion(dataDir), '0.1.2')
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(dataDir, 'hub-version.json'), '{corrupt', 'utf8')
  assert.equal(await readLastRunVersion(dataDir), null)
  assert.equal((await recordRunVersion(dataDir, '0.1.3')).upgradedFrom, null)
})
