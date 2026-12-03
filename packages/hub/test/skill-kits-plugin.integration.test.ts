/**
 * `builtin:skill-kits` through the real Hub: companion kit sync / export is plugin policy served by
 * `POST /api/actions/builtin:skill-kits/{status|record|export}` (the retired `/api/skills/kits*` core routes
 * are gone), the `skill-kits` SOP is a plugin managed skill, process tokens keep human parity, and disabling
 * the plugin removes the actions, the managed skill and the CLI command metadata without phantoms.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { SkillKitExportResult, SkillKitsStatusResponse } from '@helmx/protocol'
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

test('builtin:skill-kits: default-enabled plugin serves status/record/export actions, bootstraps its managed skill, and keeps process-token parity', TIMEOUT, async (t) => {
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
  assert.ok((await env.kernel.skills.readFile(SKILL_KITS_SKILL_ID, 'SKILL.md')).includes(`${PLUGIN_ID}.status`))

  type ActionListItem = { pluginId: string; id: string; cli?: { command?: string[] } }
  const actions = (await env.call<ActionListItem[]>('GET', '/api/actions')).body
  const ownActions = actions.filter((entry) => entry.pluginId === PLUGIN_ID)
  assert.deepEqual(
    ownActions.map((entry) => entry.id).sort(),
    ['export', 'record', 'status'],
  )
  assert.deepEqual(ownActions.find((entry) => entry.id === 'status')?.cli?.command, ['skill-kits', 'status'])
  assert.deepEqual(ownActions.find((entry) => entry.id === 'record')?.cli?.command, ['skill-kits', 'record'])
  assert.deepEqual(ownActions.find((entry) => entry.id === 'export')?.cli?.command, ['skill-kits', 'export'])
  assert.equal(
    actions.some((entry) => entry.pluginId === 'core:skills' && entry.id.startsWith('kits_')),
    false,
    'core:skills must not carry retired kits_* actions',
  )

  // 2. Retired core routes are gone (route not found), plugin actions carry the same DTOs.
  const retired = await env.call('GET', '/api/skills/kits')
  assert.equal(retired.status, 404, `retired core route must not be served: ${retired.raw}`)
  const retiredRecord = await env.call('POST', '/api/skills/kits/demo-kit/record', {})
  assert.equal(retiredRecord.status, 404, `retired core route must not be served: ${retiredRecord.raw}`)

  const statusRes = await env.call<SkillKitsStatusResponse>('POST', ACTION_STATUS, { input: {} })
  assert.equal(statusRes.status, 200, `status failed: ${statusRes.raw}`)
  assert.equal(statusRes.body.kits.length, 1)
  assert.equal(statusRes.body.kits[0]?.skillId, 'demo-kit')
  assert.equal(statusRes.body.kits[0]?.status, 'uninstalled')

  // Input boundary: unknown fields are rejected before any handler runs.
  const invalid = await env.call('POST', ACTION_STATUS, { input: { nope: 1 } })
  assert.equal(invalid.status, 400, `invalid input must be rejected: ${invalid.raw}`)
  assert.equal(((invalid.body as { error: { code: string } }).error).code, 'validation_error')

  // 3. Process tokens from a helmx-owned child and a top-level human conversation are both accepted
  //    (same parity the retired core routes had: `skills.*` defaults processAuth to 'allow').
  const child = await env.kernel.conversations.createConversation({ title: 'child', parentConversationId: 1, ownedBy: 'helmx' })
  const human = await env.kernel.conversations.createConversation({ title: 'human', ownedBy: 'human' })
  for (const conversationId of [child.id, human.id]) {
    const token = env.kernel.processTokenForScope({ nodeId: 'local', conversationId })
    assert.ok(token, `process token for conversation ${conversationId}`)
    const scoped = await env.call<SkillKitsStatusResponse>('POST', ACTION_STATUS, { input: {} }, { token })
    assert.equal(scoped.status, 200, `process token status failed: ${scoped.raw}`)
  }

  // 4. record + export keep their DTOs, error codes and the kits-state.json byte format.
  await env.kernel.profiles.save({ id: 'kit-helper', name: 'Kit Helper', system: '# Kit Helper\n' })
  const recordRes = await env.call<{ ok: boolean; skillId: string; state?: { profiles: Record<string, unknown> } }>(
    'POST',
    ACTION_RECORD,
    { input: { id: 'demo-kit' } },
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

  const exportRes = await env.call<SkillKitExportResult>('POST', ACTION_EXPORT, {
    input: { skillId: 'exported-demo', profiles: ['kit-helper'] },
  })
  assert.equal(exportRes.status, 200, `export failed: ${exportRes.raw}`)
  assert.ok(exportRes.body.files['helmx/kit.json'])
  assert.ok(exportRes.body.files['helmx/profiles/kit-helper/SYSTEM.md'])
  assert.ok(exportRes.body.totalBytes > 0)

  const missingKit = await env.call('POST', ACTION_RECORD, { input: { id: 'no-such-kit' } })
  assert.equal(missingKit.status, 404, `unknown kit must 404: ${missingKit.raw}`)
  assert.equal(((missingKit.body as { error: { code: string } }).error).code, 'not_found')

  // 5. Disabling the plugin removes actions, managed skill and CLI command metadata at once (no phantoms).
  await env.kernel.plugins.disable(PLUGIN_ID)
  try {
    const afterActions = (await env.call<ActionListItem[]>('GET', '/api/actions')).body
    assert.equal(afterActions.some((entry) => entry.pluginId === PLUGIN_ID), false, 'actions must vanish on disable')
    // Managed skill files stay on disk, but the host reader refuses skills whose owner plugin is disabled.
    await assert.rejects(
      () => env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md'),
      (err: unknown) => (err as { code?: string }).code === 'skill_not_available',
    )
    const disabled = await env.call('POST', ACTION_STATUS, { input: {} })
    assert.equal(disabled.status, 409, `disabled plugin invocation must fail explicitly: ${disabled.raw}`)
    assert.equal(((disabled.body as { error: { code: string } }).error).code, 'plugin_disabled')
  } finally {
    await env.kernel.plugins.enable(PLUGIN_ID)
  }
  const reEnabled = await env.call<SkillKitsStatusResponse>('POST', ACTION_STATUS, { input: {} })
  assert.equal(reEnabled.status, 200, `re-enabled plugin must serve again: ${reEnabled.raw}`)
  assert.equal(reEnabled.body.kits[0]?.status, 'up_to_date', 'ledger survives disable/enable')
  assert.equal(
    (await env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md')).includes(`${PLUGIN_ID}.status`),
    true,
    'managed skill is readable again on enable',
  )
})
