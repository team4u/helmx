/**
 * Contract tests for `helmx nodes upgrade`, `nodes list` version column, and `nodes retry-upgrade`.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { assertMatches, openMockHubCli } from './helpers/cli-harness.js'

const CHECK_RESULT = {
  currentVersion: '0.1.0', latestVersion: '0.2.0', updateAvailable: true,
  blocked: { version: '0.1.5', reason: 'canary rollback', at: '2026-01-01T00:00:00.000Z' },
}
const UPGRADE_OK = { ok: true, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: true, pid: 4321 }

test('nodes upgrade: --check, execute, human/json outcomes, 502 unconfirmed, --current, validation, nodes list version, retry-upgrade', async (t) => {
  const { hub, ok, json, fail, run, lastHit } = await openMockHubCli(t, {
    'GET /api/nodes/gpu-box/upgrade/check': () => ({ body: CHECK_RESULT }),
    'GET /api/nodes/gpu-box/upgrade/check?registryUrl=https%3A%2F%2Fregistry.npmjs.org': () => ({ body: CHECK_RESULT }),
    'GET /api/nodes/bad-check/upgrade/check': () => ({ body: { currentVersion: 'x' } }),
    'POST /api/nodes/gpu-box/upgrade': () => ({ body: UPGRADE_OK }),
    'POST /api/nodes/gpu.box-1/upgrade': () => ({ body: UPGRADE_OK }),
    'POST /api/nodes/env-node/upgrade': () => ({ body: UPGRADE_OK }),
    'POST /api/nodes/n-noop/upgrade': () => ({ body: { ok: true, previousVersion: '0.2.0', targetVersion: '0.2.0', upgraded: false } }),
    'POST /api/nodes/n-fail/upgrade': () => ({ body: { ok: false, previousVersion: '0.1.0', targetVersion: '0.2.0', upgraded: false } }),
    'POST /api/nodes/n-unconf/upgrade': () => ({ status: 502, body: { error: { code: 'node_upgrade_unconfirmed', message: 'node upgrade result unconfirmed' } } }),
    'GET /api/nodes': () => ({
      body: [
        { id: 'local', kind: 'local', online: true, version: '0.2.0', hostname: 'hub', platform: 'linux' },
        { id: 'gpu-box', kind: 'byom', online: true, version: '0.1.0', hostname: 'gpu', platform: 'linux' },
      ],
    }),
    'POST /api/nodes/mac-1/auto-upgrade/retry': () => ({ body: { ok: true, autoUpgrade: { status: 'upgrading', targetVersion: '0.8.0', attempts: 1, updatedAt: 1000, reason: 'upgrading from 0.7.0 to 0.8.0' } } }),
    'POST /api/nodes/offline-1/auto-upgrade/retry': () => ({ status: 409, body: { error: { code: 'node_offline', message: 'node offline: offline-1' } } }),
  })

  // --check
  assert.deepEqual(await json(['nodes', 'upgrade', 'gpu-box', '--check']), CHECK_RESULT)
  assert.equal(lastHit()?.method, 'GET')
  assert.equal(lastHit()?.path, '/api/nodes/gpu-box/upgrade/check')
  assertMatches((await ok(['nodes', 'upgrade', 'gpu-box', '--check'])).out, [/0\.1\.0/, /0\.2\.0/, /Update available/, /0\.1\.5/])
  await ok(['nodes', 'upgrade', 'gpu-box', '--check', '--registry', 'https://registry.npmjs.org'])
  assert.equal(lastHit()?.path, '/api/nodes/gpu-box/upgrade/check?registryUrl=https%3A%2F%2Fregistry.npmjs.org')

  // execute + special nodeId + flags
  assert.deepEqual(await json(['nodes', 'upgrade', 'gpu-box']), UPGRADE_OK)
  assert.equal(lastHit()?.method, 'POST')
  await ok(['nodes', 'upgrade', 'gpu-box', '--version', 'v0.2.0', '--registry', 'https://registry.npmjs.org', '--force'])
  assert.deepEqual(lastHit()?.body, { targetVersion: 'v0.2.0', registryUrl: 'https://registry.npmjs.org', force: true })
  await ok(['nodes', 'upgrade', 'gpu.box-1'])
  assert.equal(lastHit()?.path, '/api/nodes/gpu.box-1/upgrade')

  // human outcomes (success, noop, ok:false, 502 unconfirmed) + --json ok:false
  assertMatches((await ok(['nodes', 'upgrade', 'gpu-box'])).out, [/upgraded:/, /0\.1\.0/, /0\.2\.0/, /4321/])
  assert.match((await ok(['nodes', 'upgrade', 'n-noop'])).out, /does not need an upgrade/)

  const failHuman = await run(['nodes', 'upgrade', 'n-fail'])
  assert.equal(failHuman.code, 1)
  assert.match(failHuman.err, /did not complete/)
  assert.doesNotMatch(failHuman.out, /upgraded:|does not need an upgrade/)

  const { res: failJsonRes } = await fail(['nodes', 'upgrade', 'n-fail'], 'node_upgrade_failed', { match: /did not complete/ })
  assert.equal(failJsonRes.out.trim(), '')

  const unconf = await run(['nodes', 'upgrade', 'n-unconf'])
  assert.equal(unconf.code, 1)
  assert.match(unconf.err, /unconfirmed/)
  assert.doesNotMatch(unconf.out, /upgraded:|does not need an upgrade/)

  // --current
  await ok(['nodes', 'upgrade', '--current'], { extraEnv: { HELMX_NODE_ID: 'env-node' } })
  assert.equal(lastHit()?.path, '/api/nodes/env-node/upgrade')

  // Mutual exclusions & local validation (zero Hub hits)
  const hitsBefore = hub.hits.length
  for (const [argv, pattern, extraEnv] of [
    [['nodes', 'upgrade', 'gpu-box', '--check', '--version', '1.0.0'], /mutually exclusive/],
    [['nodes', 'upgrade', 'gpu-box', '--check', '--force'], /mutually exclusive/],
    [['nodes', 'upgrade', 'gpu-box', '--current'], /mutually exclusive/, { HELMX_NODE_ID: 'env-node' }],
    [['nodes', 'upgrade', '--current'], /HELMX_NODE_ID/],
    [['nodes', 'upgrade', 'gpu-box', '--target'], /unknown option|--target/],
    [['nodes', 'upgrade'], /missing node target|nodeId/],
  ] as Array<[string[], RegExp, Record<string, string>?]>) {
    const r = await run(argv, extraEnv ? { extraEnv } : undefined)
    assert.equal(r.code, 1, argv.join(' '))
    assert.match(r.err, pattern)
  }
  assert.equal(hub.hits.length, hitsBefore)

  const badCheck = await run(['nodes', 'upgrade', 'bad-check', '--check'])
  assert.equal(badCheck.code, 1)
  assert.match(badCheck.err, /invalid_response|field/)

  // nodes list version column + retry-upgrade
  assertMatches((await ok(['nodes', 'list'])).out, [/version/, /0\.1\.0/, /0\.2\.0/])
  assertMatches((await ok(['nodes', 'retry-upgrade', 'mac-1'])).out, [/Node mac-1 auto-upgrade retry: upgrading \(target 0\.8\.0\)/, /upgrading from 0\.7\.0 to 0\.8\.0/])
  assert.equal((await json<{ autoUpgrade: { status: string } }>(['nodes', 'retry-upgrade', 'mac-1'])).autoUpgrade.status, 'upgrading')
  const retryFail = await run(['nodes', 'retry-upgrade', 'offline-1'])
  assert.equal(retryFail.code, 1)
  assert.match(retryFail.err, /node_offline/)
})
