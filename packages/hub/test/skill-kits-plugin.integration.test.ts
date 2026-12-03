/**
 * Companion Skill Kit through the real Hub: the original HTTP contract (`GET /api/skills/kits`,
 * `POST /api/skills/kits/:id/record`, `POST /api/skills/kits/export`) and the static `helmx skills kits*`
 * command table stay unchanged, while the implementation is the `builtin:skill-kits` plugin
 * (protocol `SKILL_KITS_OPERATIONS` delegate -> `status` / `record` / `export` actions). Process tokens keep
 * their original parity, input/output schemas and error codes are byte-identical, the SOP is a plugin managed
 * skill, and disabling the plugin rejects every entry explicitly (`409 plugin_disabled`) without ghost routes,
 * dynamic commands or skills.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { CORE_CLI_COMMAND_PATHS, type SkillKitExportResult, type SkillKitsStatusResponse } from '@helmx/protocol'
import { SKILL_KITS_PLUGIN_ID, SKILL_KITS_SKILL_ID } from '@helmx/protocol'
import { openHubHandlerEnv, useTempDir } from './helpers/hub-test-env.js'

const TIMEOUT = { timeout: 60_000 } as const

const PLUGIN_ID = SKILL_KITS_PLUGIN_ID
const ACTION_STATUS = `/api/actions/${encodeURIComponent(PLUGIN_ID)}/status`
const ACTION_RECORD = `/api/actions/${encodeURIComponent(PLUGIN_ID)}/record`
const ACTION_EXPORT = `/api/actions/${encodeURIComponent(PLUGIN_ID)}/export`

function writeTextSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

test('builtin:skill-kits keeps the original /api/skills/kits* HTTP contract (paths, schemas, status, errors, process tokens) as a plugin delegate', TIMEOUT, async (t) => {
  const workDir = useTempDir(t, 'helmx-skill-kits-plugin-')
  const extRoot = join(workDir, 'agents-skills')
  const demoKitDir = join(extRoot, 'demo-kit')
  writeTextSync(join(demoKitDir, 'SKILL.md'), '---\nname: demo-kit\ndescription: Demo companion kit\n---\n# Demo Kit\n')
  writeTextSync(
    join(demoKitDir, 'helmx/kit.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        version: '0.1.0',
        profiles: [{ id: 'kit-helper', path: 'helmx/profiles/kit-helper' }],
      },
      null,
      2,
    )}\n`,
  )
  writeTextSync(join(demoKitDir, 'helmx/profiles/kit-helper/profile.json'), `${JSON.stringify({ name: 'Kit Helper' }, null, 2)}\n`)
  writeTextSync(join(demoKitDir, 'helmx/profiles/kit-helper/SYSTEM.md'), '# Kit Helper\n')

  const env = await openHubHandlerEnv({ prefix: 'helmx-skill-kits-hub-', externalSkillRoots: [extRoot] })
  t.after(async () => {
    await env.close()
  }, TIMEOUT)

  // 1. Registered and enabled by the composition root; its SOP skill is a plugin managed skill (not core-owned).
  const plugin = env.kernel.plugins.get(PLUGIN_ID)
  assert.ok(plugin, 'builtin:skill-kits must be registered by createHelmx')
  assert.equal(plugin.enabled, true)
  const skill = (await env.kernel.skills.list()).find((entry) => entry.id === SKILL_KITS_SKILL_ID)
  assert.ok(skill, 'skill-kits SOP skill must be bootstrapped')
  assert.equal(skill.managedByPlugin, PLUGIN_ID)
  assert.ok((await env.kernel.skills.readFile(SKILL_KITS_SKILL_ID, 'SKILL.md')).includes('helmx skills export-kit'))

  // 2. The plugin exposes exactly status/record/export (public, prompt-quiet, hidden from dynamic CLI commands
  //    because the static `helmx skills kits*` table already owns those paths); no `core:skills.kits_*` phantom.
  type ActionListItem = { pluginId: string; id: string; exposeToPrompt?: boolean; cli?: { hidden?: boolean; command?: string[] } }
  const actions = (await env.call<ActionListItem[]>('GET', '/api/actions')).body
  const ownActions = actions.filter((entry) => entry.pluginId === PLUGIN_ID)
  assert.deepEqual(ownActions.map((entry) => entry.id).sort(), ['export', 'record', 'status'])
  for (const entry of ownActions) {
    assert.equal(entry.exposeToPrompt, false, `${entry.id} must stay prompt-quiet`)
    assert.equal(entry.cli?.hidden, true, `${entry.id} must not derive a second dynamic CLI command`)
    assert.equal(entry.cli?.command, undefined)
  }
  assert.equal(
    actions.some((entry) => entry.pluginId === 'core:skills' && entry.id.startsWith('kits_')),
    false,
    'plugins cannot register core:* and no core:skills.kits_* action may exist',
  )
  for (const path of ['skills kits', 'skills kits-record', 'skills export-kit']) {
    assert.ok((CORE_CLI_COMMAND_PATHS as readonly string[]).includes(path), `static command ${path} must stay declared`)
  }

  // 3. GET /api/skills/kits: same query schema and 200 DTO; engine-level 400 for `cwd` without `nodeId`;
  //    405 on wrong method (original `methodNotAllowed` contract).
  const statusRes = await env.call<SkillKitsStatusResponse>('GET', '/api/skills/kits')
  assert.equal(statusRes.status, 200, `status failed: ${statusRes.raw}`)
  assert.equal(statusRes.body.kits.length, 1)
  assert.equal(statusRes.body.kits[0]?.skillId, 'demo-kit')
  assert.equal(statusRes.body.kits[0]?.status, 'uninstalled')
  assert.equal(statusRes.body.kits[0]?.version, '0.1.0')
  const badQuery = await env.call('GET', '/api/skills/kits?cwd=%2Fsrv%2Fx')
  assert.equal(badQuery.status, 400, `cwd without nodeId must be rejected: ${badQuery.raw}`)
  assert.equal(((badQuery.body as { error: { code: string } }).error).code, 'validation_error')
  const wrongMethod = await env.call('PUT', '/api/skills/kits', {})
  assert.equal(wrongMethod.status, 405, `wrong method must be 405: ${wrongMethod.raw}`)

  // 4. Process tokens from a helmx-owned child and a top-level human conversation keep their original parity
  //    (the routes default processAuth to 'allow' and attach no conversation context, so Plan Mode is not engaged).
  const child = await env.kernel.conversations.createConversation({ title: 'child', parentConversationId: 1, ownedBy: 'helmx' })
  const human = await env.kernel.conversations.createConversation({ title: 'human', ownedBy: 'human' })
  for (const conversationId of [child.id, human.id]) {
    const token = env.kernel.processTokenForScope({ nodeId: 'local', conversationId })
    assert.ok(token, `process token for conversation ${conversationId}`)
    const scoped = await env.call<SkillKitsStatusResponse>('GET', '/api/skills/kits', undefined, { token })
    assert.equal(scoped.status, 200, `process token status failed: ${scoped.raw}`)
  }

  // 5. record + export keep their DTOs, error codes and the kits-state.json byte format.
  await env.kernel.profiles.save({ id: 'kit-helper', name: 'Kit Helper', system: '# Kit Helper\n' })
  const recordRes = await env.call<{ ok: boolean; skillId: string; state?: { profiles: Record<string, unknown> } }>(
    'POST',
    '/api/skills/kits/demo-kit/record',
    {},
  )
  assert.equal(recordRes.status, 200, `record failed: ${recordRes.raw}`)
  assert.equal(recordRes.body.ok, true)
  assert.equal(recordRes.body.skillId, 'demo-kit')
  assert.ok(recordRes.body.state?.profiles['kit-helper'])

  const ledgerPath = join(env.dataDir, 'kits-state.json')
  const ledgerText = readFileSync(ledgerPath, 'utf8')
  assert.ok(ledgerText.endsWith('\n'), 'ledger keeps its trailing newline')
  const ledger = JSON.parse(ledgerText) as { schemaVersion: number; kits: Record<string, { syncedAt: number }> }
  assert.equal(ledger.schemaVersion, 1)
  assert.equal(typeof ledger.kits['demo-kit']?.syncedAt, 'number')
  if (process.platform !== 'win32') {
    assert.equal(statSync(ledgerPath).mode & 0o077, 0, 'ledger is written 0600')
  }

  const exportRes = await env.call<SkillKitExportResult>('POST', '/api/skills/kits/export', {
    skillId: 'exported-demo',
    profiles: ['kit-helper'],
  })
  assert.equal(exportRes.status, 200, `export failed: ${exportRes.raw}`)
  assert.ok(exportRes.body.files['helmx/kit.json'])
  assert.ok(exportRes.body.files['helmx/profiles/kit-helper/SYSTEM.md'])
  assert.ok(exportRes.body.totalBytes > 0)
  const badExport = await env.call('POST', '/api/skills/kits/export', { skillId: 'x', plugins: [{ id: 'vendor:plug', mode: 'source' }] })
  assert.equal(badExport.status, 400, `invalid plugin id must 400: ${badExport.raw}`)
  assert.equal(((badExport.body as { error: { code: string } }).error).code, 'validation_error')

  const missingKit = await env.call('POST', '/api/skills/kits/no-such-kit/record', {})
  assert.equal(missingKit.status, 404, `unknown kit must 404: ${missingKit.raw}`)
  assert.equal(((missingKit.body as { error: { code: string } }).error).code, 'not_found')
  const badRecordBody = await env.call('POST', '/api/skills/kits/demo-kit/record', { id: 'spoof', nope: 1 })
  assert.equal(badRecordBody.status, 400, `record body must reject unknown/id fields: ${badRecordBody.raw}`)

  // The delegated action endpoints expose the same implementation and error codes.
  const viaAction = await env.call<SkillKitsStatusResponse>('POST', ACTION_STATUS, { input: {} })
  assert.equal(viaAction.status, 200)
  assert.equal(viaAction.body.kits[0]?.status, 'up_to_date')

  // 6. Disabling the plugin rejects every entry explicitly (HTTP 409 plugin_disabled, actions gone, skill
  //    unavailable) and leaves no dynamic CLI command behind; re-enabling restores everything.
  await env.kernel.plugins.disable(PLUGIN_ID)
  try {
    const afterActions = (await env.call<ActionListItem[]>('GET', '/api/actions')).body
    assert.equal(afterActions.some((entry) => entry.pluginId === PLUGIN_ID), false, 'actions must vanish on disable')
    // Managed skill files stay on disk, but the host reader refuses skills whose owner plugin is disabled.
    await assert.rejects(
      () => env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md'),
      (err: unknown) => (err as { code?: string }).code === 'skill_not_available',
    )
    for (const [method, path, body] of [
      ['GET', '/api/skills/kits', undefined],
      ['POST', '/api/skills/kits/demo-kit/record', {}],
      ['POST', '/api/skills/kits/export', { skillId: 'x' }],
      ['POST', ACTION_STATUS, { input: {} }],
      ['POST', ACTION_RECORD, { input: { id: 'demo-kit' } }],
      ['POST', ACTION_EXPORT, { input: { skillId: 'x' } }],
    ] as const) {
      const disabled = await env.call(method, path, body)
      assert.equal(disabled.status, 409, `${method} ${path} must reject explicitly: ${disabled.raw}`)
      assert.equal(((disabled.body as { error: { code: string } }).error).code, 'plugin_disabled', `${method} ${path}`)
    }
  } finally {
    await env.kernel.plugins.enable(PLUGIN_ID)
  }
  const reEnabled = await env.call<SkillKitsStatusResponse>('GET', '/api/skills/kits')
  assert.equal(reEnabled.status, 200, `re-enabled plugin must serve again: ${reEnabled.raw}`)
  assert.equal(reEnabled.body.kits[0]?.status, 'up_to_date', 'ledger survives disable/enable')
  assert.equal(
    (await env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md')).includes('builtin:skill-kits.status'),
    true,
    'managed skill is readable again on enable',
  )
})
