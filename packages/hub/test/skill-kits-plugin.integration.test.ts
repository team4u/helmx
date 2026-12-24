/**
 * Companion Skill Kit through real Hub: `core:skills.kits_*` public identity/HTTP/CLI/run_action
 * parity while `builtin:skill-kits` implements them internally and gates them on its lifecycle.
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import {
  CORE_CLI_COMMAND_PATHS,
  SKILL_CORE_OPERATIONS,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_SKILL_ID,
  type CoreOperationSpec,
  type SkillKitExportResult,
  type SkillKitsStatusResponse,
  type ScopedSkillCatalog,
} from '@helmx/protocol'
import { sameFileSystemPath } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { openHubHandlerEnv, runTurn, useTempDir, type HubHandlerTestEnv } from './helpers/hub-test-env.js'

const PLUGIN_ID = SKILL_KITS_PLUGIN_ID
const CORE_OWNER = 'core:skills'
const CORE_STATUS = `/api/actions/${encodeURIComponent(CORE_OWNER)}/kits_status`
const CORE_RECORD = `/api/actions/${encodeURIComponent(CORE_OWNER)}/kits_record`
const CORE_EXPORT = `/api/actions/${encodeURIComponent(CORE_OWNER)}/kits_export`
const IMPL_STATUS = `/api/actions/${encodeURIComponent(PLUGIN_ID)}/status`

const writeText = (p: string, c: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c, 'utf8') }

async function runActionFromSession(env: HubHandlerTestEnv, input: Record<string, unknown>) {
  let captured: { isError: boolean; text: string } | undefined
  const conv = await env.kernel.conversations.createConversation({ title: `run_action ${String(input.actionId ?? 'discover')}` })
  await runTurn(env, conv.id, 'run the action', [
    () => fauxAssistantMessage([fauxToolCall('run_action', input as Record<string, never>)], { stopReason: 'toolUse' }),
    (ctx) => {
      const m = [...(ctx.messages as unknown as Array<Record<string, unknown>>)].reverse().find((x) => x.role === 'toolResult') as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
      captured = { isError: m?.isError === true, text: m?.content?.map((b) => b.text ?? '').join('\n') ?? '' }
      return fauxAssistantMessage('done')
    },
  ])
  return captured!
}

async function runActionOk(env: HubHandlerTestEnv, input: Record<string, unknown>) {
  const res = await runActionFromSession(env, input)
  assert.equal(res.isError, false, res.text)
  return res.text
}

test('core:skills.kits_* keep original identity/HTTP/CLI/run_action parity while builtin:skill-kits gates them on lifecycle', async (t) => {
  const extRoot = join(useTempDir(t, 'helmx-skill-kits-plugin-'), 'agents-skills')
  const demoKit = join(extRoot, 'demo-kit')
  writeText(join(demoKit, 'SKILL.md'), '---\nname: demo-kit\ndescription: Demo kit\n---\n# Demo Kit\n')
  writeText(join(demoKit, 'helmx/kit.json'), `${JSON.stringify({ schemaVersion: 1, version: '0.1.0', profiles: [{ id: 'kit-helper', path: 'helmx/profiles/kit-helper' }] }, null, 2)}\n`)
  writeText(join(demoKit, 'helmx/profiles/kit-helper/profile.json'), `${JSON.stringify({ name: 'Kit Helper' }, null, 2)}\n`)
  writeText(join(demoKit, 'helmx/profiles/kit-helper/SYSTEM.md'), '# Kit Helper\n')

  const env = await openHubHandlerEnv({ prefix: 'helmx-skill-kits-hub-', externalSkillRoots: [extRoot] })
  t.onTestFinished(() => env.close())

  // 1. Plugin & SOP managed skill
  assert.equal(env.kernel.plugins.get(PLUGIN_ID)?.enabled, true)
  assert.equal((await env.kernel.skills.list()).find((s) => s.id === SKILL_KITS_SKILL_ID)?.managedByPlugin, PLUGIN_ID)
  const sop = await env.kernel.skills.readFile(SKILL_KITS_SKILL_ID, 'SKILL.md')
  assert.ok(sop.includes('helmx skills export-kit') && sop.includes('core:skills.kits_status') && !/builtin:skill-kits\./.test(sop))

  // 2. Public catalog & static CLI paths
  type ActionItem = { pluginId: string; id: string; visibility?: string; exposeToPrompt?: boolean; idempotent?: boolean; cli?: { command?: string[] }; inputSchema: Record<string, unknown> }
  const actions = (await env.call<ActionItem[]>('GET', '/api/actions')).body
  const kits = actions.filter((e) => e.pluginId === CORE_OWNER && e.id.startsWith('kits_'))
  assert.deepEqual(kits.map((e) => e.id).sort(), ['kits_export', 'kits_record', 'kits_status'])
  for (const e of kits) {
    const op = (SKILL_CORE_OPERATIONS as readonly CoreOperationSpec[]).find((o) => o.id === e.id)!
    assert.deepEqual([e.visibility, e.exposeToPrompt, e.idempotent === true, e.cli?.command, e.inputSchema], [
      'public', false, op.action !== false && op.action.idempotent === true, [...op.cli.command], JSON.parse(JSON.stringify(op.inputSchema)),
    ])
  }
  assert.equal(actions.some((e) => e.pluginId === PLUGIN_ID), false)
  for (const p of ['skills kits', 'skills kits-record', 'skills export-kit']) assert.ok((CORE_CLI_COMMAND_PATHS as readonly string[]).includes(p))

  // 3. GET /api/skills/kits + 400 + 405 + process tokens
  const st = await env.call<SkillKitsStatusResponse>('GET', '/api/skills/kits')
  assert.deepEqual([st.status, st.body.kits.length, st.body.kits[0]?.skillId, st.body.kits[0]?.status, st.body.kits[0]?.version], [200, 1, 'demo-kit', 'uninstalled', '0.1.0'])
  const badQ = await env.call<{ error: { code: string } }>('GET', '/api/skills/kits?cwd=%2Fsrv%2Fx')
  assert.deepEqual([badQ.status, badQ.body.error.code], [400, 'validation_error'])
  assert.equal((await env.call('PUT', '/api/skills/kits', {})).status, 405)

  const child = await env.kernel.conversations.createConversation({ title: 'child', parentConversationId: 1, ownedBy: 'helmx' })
  const human = await env.kernel.conversations.createConversation({ title: 'human', ownedBy: 'human' })
  for (const cid of [child.id, human.id]) {
    const token = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: cid })!
    assert.equal((await env.call('GET', '/api/skills/kits', undefined, { token })).status, 200)
  }

  // 4. record + ledger + export + error bounds + core action endpoints + internal 403
  await env.kernel.profiles.save({ id: 'kit-helper', name: 'Kit Helper', system: '# Kit Helper\n' })
  const rec = await env.call<{ ok: boolean; skillId: string; state?: { profiles: Record<string, unknown> } }>('POST', '/api/skills/kits/demo-kit/record', {})
  assert.ok(rec.status === 200 && rec.body.ok && rec.body.skillId === 'demo-kit' && Boolean(rec.body.state?.profiles['kit-helper']))

  const ledgerPath = join(env.dataDir, 'kits-state.json')
  const ledgerText = readFileSync(ledgerPath, 'utf8')
  const ledger = JSON.parse(ledgerText) as { schemaVersion: number; kits: Record<string, { syncedAt: number }> }
  assert.ok(ledgerText.endsWith('\n') && ledger.schemaVersion === 1 && typeof ledger.kits['demo-kit']?.syncedAt === 'number')
  if (process.platform !== 'win32') assert.equal(statSync(ledgerPath).mode & 0o077, 0)

  const exp = await env.call<SkillKitExportResult>('POST', '/api/skills/kits/export', { skillId: 'exported-demo', profiles: ['kit-helper'] })
  assert.ok(exp.status === 200 && Boolean(exp.body.files['helmx/kit.json']) && Boolean(exp.body.files['helmx/profiles/kit-helper/SYSTEM.md']) && exp.body.totalBytes > 0)
  assert.deepEqual([(await env.call<{ error: { code: string } }>('POST', '/api/skills/kits/export', { skillId: 'x', plugins: [{ id: 'vendor:plug', mode: 'source' }] })).status, (await env.call<{ error: { code: string } }>('POST', '/api/skills/kits/no-such-kit/record', {})).status, (await env.call('POST', '/api/skills/kits/demo-kit/record', { id: 'spoof', nope: 1 })).status], [400, 404, 400])

  assert.equal((await env.call<SkillKitsStatusResponse>('POST', CORE_STATUS, { input: {} })).body.kits[0]?.status, 'up_to_date')
  const humanTok = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: human.id })
  assert.equal((await env.call('POST', CORE_RECORD, { input: { id: 'demo-kit' }, conversationId: human.id }, { token: humanTok })).status, 200)
  const viaImpl = await env.call<{ error: { code: string } }>('POST', IMPL_STATUS, { input: {} })
  assert.deepEqual([viaImpl.status, viaImpl.body.error.code], [403, 'action_visibility_forbidden'])

  // 5. run_action discover/invoke/describe & internal hidden
  assert.deepEqual((JSON.parse(await runActionOk(env, { discover: true, query: 'kits_' })) as Array<{ actionId: string }>).map((i) => i.actionId).sort(), ['core:skills.kits_export', 'core:skills.kits_record', 'core:skills.kits_status'])
  assert.equal((JSON.parse(await runActionOk(env, { actionId: 'core:skills.kits_status', input: {} })) as SkillKitsStatusResponse).kits[0]?.status, 'up_to_date')
  const desc = JSON.parse(await runActionOk(env, { actionId: 'core:skills.kits_record', describe: true })) as { pluginId: string; id: string; idempotent?: boolean }
  assert.deepEqual([desc.pluginId, desc.id, desc.idempotent], [CORE_OWNER, 'kits_record', undefined])
  assert.deepEqual(JSON.parse(await runActionOk(env, { discover: true, query: 'skill-kits' })), [])
  assert.equal((await runActionFromSession(env, { actionId: 'builtin:skill-kits.status', input: {} })).isError, true)

  // 6. Disable gates every entry cleanly; enable restores everything
  await env.kernel.plugins.disable(PLUGIN_ID)
  try {
    assert.equal((await env.call<ActionItem[]>('GET', '/api/actions')).body.some((e) => e.id.startsWith('kits_')), false)
    assert.equal(env.kernel.plugins.listActions().some((e) => e.id.startsWith('kits_')), false)
    assert.deepEqual(JSON.parse(await runActionOk(env, { discover: true, query: 'kits_' })), [])
    const recDis = await runActionFromSession(env, { actionId: 'core:skills.kits_record', input: { id: 'demo-kit' } })
    assert.ok(recDis.isError && /builtin:skill-kits is disabled/.test(recDis.text))
    await assert.rejects(() => env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md'), (e: any) => e.code === 'skill_not_available')
    for (const [m, p, b] of [
      ['GET', '/api/skills/kits', undefined], ['POST', '/api/skills/kits/demo-kit/record', {}], ['POST', '/api/skills/kits/export', { skillId: 'x' }],
      ['POST', CORE_STATUS, { input: {} }], ['POST', CORE_RECORD, { input: { id: 'demo-kit' } }], ['POST', CORE_EXPORT, { input: { skillId: 'x' } }],
    ] as const) {
      const r = await env.call<{ error: { code: string } }>(m, p, b)
      assert.deepEqual([r.status, r.body.error.code], [409, 'plugin_disabled'], `${m} ${p}`)
    }
  } finally { await env.kernel.plugins.enable(PLUGIN_ID) }

  const reEn = await env.call<SkillKitsStatusResponse>('GET', '/api/skills/kits')
  assert.deepEqual([reEn.status, reEn.body.kits[0]?.status], [200, 'up_to_date'])
  assert.ok(env.kernel.plugins.listActions().some((e) => e.pluginId === CORE_OWNER && e.id === 'kits_status'))
  assert.ok((await env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md')).includes('core:skills.kits_status'))
})

test('conversation skill inspection, workflow save, and embedded kits resolve the same ancestor entry', async (t) => {
  const base = useTempDir(t, 'helmx-ancestor-kit-')
  const repo = join(base, 'repo')
  const cwd = join(repo, 'nested')
  const skillRoot = join(repo, '.agents', 'skills')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(skillRoot, { recursive: true })
  writeText(join(repo, '.git'), 'gitdir: ../metadata\n')
  const sharedKit = join(base, 'shared-kit')
  const script = 'export const meta = { name: "ancestor-review", description: "Ancestor skill workflow" }\nreturn 42\n'
  writeText(join(sharedKit, 'SKILL.md'), '---\nname: Ancestor Kit\n---\n')
  writeText(join(sharedKit, 'workflows/review.js'), script)
  writeText(join(sharedKit, 'helmx/kit.json'), JSON.stringify({
    schemaVersion: 1, plugins: [{ id: 'ancestor-ui', path: 'helmx/plugins/ancestor-ui' }],
  }))
  writeText(join(sharedKit, 'helmx/plugins/ancestor-ui/plugin.json'), JSON.stringify({ id: 'ancestor-ui', main: 'index.mjs' }))
  writeText(join(sharedKit, 'helmx/plugins/ancestor-ui/index.mjs'), 'export default { id: "ancestor-ui", definePlugin() {} }\n')
  symlinkSync(sharedKit, join(skillRoot, 'ancestor-kit'), 'junction')

  const env = await openHubHandlerEnv({ prefix: 'helmx-ancestor-kit-hub-', externalSkillRoots: [] })
  t.onTestFinished(() => env.close())
  const conversation = await env.kernel.conversations.createConversation({ cwd, title: 'Ancestor Skill' })
  const listed = await env.call<ScopedSkillCatalog>('GET', `/api/skills/scoped/catalog?conversationId=${conversation.id}`)
  assert.equal(listed.status, 200)
  const ancestorRoot = listed.body.skills.find(({ id }) => id === 'ancestor-kit')?.sourceRoot
  // Ancestor roots are reported canonically; on Windows that expands `os.tmpdir()`'s 8.3 short name.
  assert.ok(ancestorRoot !== undefined && sameFileSystemPath(ancestorRoot, skillRoot), `expected ${ancestorRoot} to be ${skillRoot}`)
  const url = `/api/skills/ancestor-kit?path=workflows%2Freview.js&conversationId=${conversation.id}`
  assert.deepEqual((await env.call<{ text: string }>('GET', url)).body, { text: script })
  const save = { skill: { skillId: 'ancestor-kit', path: 'workflows/review.js' } }
  const saved = await env.kernel.plugins.invokeAction('builtin:workflow', 'save', save, { conversationId: conversation.id }) as { workflow: { name: string } }
  assert.equal(saved.workflow.name, 'ancestor-review')
  const kits = await env.call<SkillKitsStatusResponse>('GET', `/api/skills/kits?conversationId=${conversation.id}`)
  assert.equal(kits.status, 200)
  assert.deepEqual(kits.body.kits.map((kit) => [kit.skillId, kit.status, kit.plugins[0]?.id, kit.plugins[0]?.status]), [
    ['ancestor-kit', 'uninstalled', 'ancestor-ui', 'missing'],
  ])

  await env.kernel.profiles.save({ id: 'restricted-kit', restrictToCwd: true })
  const restricted = await env.kernel.conversations.createConversation({ profileId: 'restricted-kit', cwd, title: 'Restricted' })
  const hidden = await env.call<ScopedSkillCatalog>('GET', `/api/skills/scoped/catalog?conversationId=${restricted.id}`)
  assert.equal(hidden.status, 200)
  assert.ok(!hidden.body.skills.some(({ id }) => id === 'ancestor-kit'))
  assert.equal((await env.call('GET', `/api/skills/ancestor-kit?conversationId=${restricted.id}`)).status, 404)
  await assert.rejects(() => env.kernel.plugins.invokeAction('builtin:workflow', 'save', save, { conversationId: restricted.id }), { code: 'not_found' })
  const token = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: restricted.id })!
  for (const attempted of [url, `/api/skills/kits?conversationId=${conversation.id}`, `/api/skills/kits?nodeId=local&cwd=${encodeURIComponent(repo)}`]) {
    assert.equal((await env.call('GET', attempted, undefined, { token })).status, 403)
  }
})
