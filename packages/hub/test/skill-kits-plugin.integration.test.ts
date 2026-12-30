import { fauxToolMsg } from '@helmx/kernel/testing'
import type { ActionManifest, ScopedSkillCatalog } from '@helmx/protocol'
import {
  SKILL_KITS_PLUGIN_ID as PLUGIN_ID, SKILL_KITS_SKILL_ID, type SkillKitExportResult,
  type SkillKitRecordResult, type SkillKitsStatusResponse,
} from '@helmx/plugins/skill-kits'
import { sameFileSystemPath } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'vitest'
import { runCli } from '../../cli/src/index.js'
import { openHubTestEnv, captureTurn, useTempDir, type HubHandlerTestEnv } from './helpers/hub-test-env.js'

const ACTIONS = `/api/actions/${encodeURIComponent(PLUGIN_ID)}`
const STATUS = `${ACTIONS}/status`
const RECORD = `${ACTIONS}/record`
const EXPORT = `${ACTIONS}/export`

const writeText = (p: string, c: string) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, c, 'utf8') }

async function runActionFromSession(env: HubHandlerTestEnv, input: Record<string, unknown>) {
  const conv = await env.kernel.conversations.createConversation({ title: `run_action ${String(input.actionId ?? 'discover')}` })
  const { toolResults } = await captureTurn(env, conv.id, 'run the action', [() => fauxToolMsg('run_action', input)], 'done')
  const result = toolResults.at(-1)
  assert.ok(result)
  return result
}

async function runActionOk(env: HubHandlerTestEnv, input: Record<string, unknown>) {
  const res = await runActionFromSession(env, input)
  assert.equal(res.isError, false, res.text)
  return res.text
}

test('skill-kits owns its public HTTP, run_action, workflow and managed skill lifecycle', async (t) => {
  const extRoot = join(useTempDir(t, 'helmx-skill-kits-plugin-'), 'agents-skills')
  const demoKit = join(extRoot, 'demo-kit')
  writeText(join(demoKit, 'SKILL.md'), '---\nname: demo-kit\ndescription: Demo kit\n---\n# Demo Kit\n')
  writeText(join(demoKit, 'helmx/kit.json'), `${JSON.stringify({ schemaVersion: 1, version: '0.1.0', profiles: [{ id: 'kit-helper', path: 'helmx/profiles/kit-helper' }] }, null, 2)}\n`)
  writeText(join(demoKit, 'helmx/profiles/kit-helper/profile.json'), `${JSON.stringify({ name: 'Kit Helper' }, null, 2)}\n`)
  writeText(join(demoKit, 'helmx/profiles/kit-helper/SYSTEM.md'), '# Kit Helper\n')

  const env = await openHubTestEnv({ transport: 'handler', prefix: 'helmx-skill-kits-hub-', externalSkillRoots: [extRoot] })
  t.onTestFinished(() => env.close())

  // 1. Plugin & SOP managed skill
  assert.equal(env.kernel.plugins.get(PLUGIN_ID)?.enabled, true)
  assert.equal((await env.kernel.skills.list()).find((s) => s.id === SKILL_KITS_SKILL_ID)?.managedByPlugin, PLUGIN_ID)
  const sop = await env.kernel.skills.readFile(SKILL_KITS_SKILL_ID, 'SKILL.md')
  assert.ok(sop.includes('helmx skill-kits export') && sop.includes('builtin:skill-kits.status'))

  const catalog = async () => (await env.call<ActionManifest[]>('GET', '/api/actions')).body.filter(a => a.pluginId === PLUGIN_ID)
  const kits = await catalog()
  assert.deepEqual(kits.map(e => e.id).sort(), ['export', 'record', 'status'])
  for (const e of kits) {
    assert.equal(e.visibility, 'public')
    assert.equal(e.idempotent === true, e.id !== 'record')
  }
  const st = await env.call<SkillKitsStatusResponse>('POST', `${STATUS}?intent=query`, { input: {} })
  assert.deepEqual([st.status, st.body.kits.length, st.body.kits[0]?.skillId, st.body.kits[0]?.status, st.body.kits[0]?.version], [200, 1, 'demo-kit', 'uninstalled', '0.1.0'])
  const badQ = await env.call<{ error: { code: string } }>('POST', STATUS, { input: { cwd: '/srv/x' } })
  assert.deepEqual([badQ.status, badQ.body.error.code], [400, 'validation_error'])
  assert.equal((await env.call('POST', `${RECORD}?intent=query`, { input: { id: 'demo-kit' } })).status, 403)

  const child = await env.kernel.conversations.createConversation({ title: 'child', parentConversationId: 1, ownedBy: 'helmx' })
  const human = await env.kernel.conversations.createConversation({ title: 'human', ownedBy: 'human' })
  for (const cid of [child.id, human.id]) {
    const token = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: cid })!
    assert.equal((await env.call('POST', STATUS, { input: {} }, { token })).status, 200)
  }

  await env.kernel.profiles.save({ id: 'kit-helper', name: 'Kit Helper', system: '# Kit Helper\n' })
  const rec = await env.call<SkillKitRecordResult>('POST', RECORD, { input: { id: 'demo-kit', profiles: ['kit-helper'] } })
  assert.ok(rec.status === 200 && rec.body.ok && rec.body.skillId === 'demo-kit' && rec.body.state?.profiles['kit-helper'])

  const ledgerPath = join(env.dataDir, 'kits-state.json')
  const ledgerText = readFileSync(ledgerPath, 'utf8')
  const ledger = JSON.parse(ledgerText) as { schemaVersion: number; kits: Record<string, { syncedAt: number }> }
  assert.ok(ledgerText.endsWith('\n') && ledger.schemaVersion === 1 && typeof ledger.kits['demo-kit']?.syncedAt === 'number')
  if (process.platform !== 'win32') assert.equal(statSync(ledgerPath).mode & 0o077, 0)

  const exp = await env.call<SkillKitExportResult>('POST', EXPORT, { input: { skillId: 'exported-demo', profiles: ['kit-helper'] } })
  assert.ok(exp.status === 200 && exp.body.files['helmx/kit.json'] && exp.body.files['helmx/profiles/kit-helper/SYSTEM.md'] && exp.body.totalBytes > 0)
  assert.equal((await env.call('POST', EXPORT, { input: { skillId: 'x', plugins: [{ id: 'vendor:plug', mode: 'source' }] } })).status, 400)
  assert.equal((await env.call('POST', RECORD, { input: { id: 'no-such-kit' } })).status, 404)
  assert.equal((await env.call('POST', RECORD, { input: { id: 'demo-kit', nope: 1 } })).status, 400)
  const humanTok = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: human.id })
  assert.equal((await env.call('POST', RECORD, { input: { id: 'demo-kit' } }, { token: humanTok })).status, 200)

  await env.kernel.profiles.save({ id: 'kit-exporter', skills: ['demo-kit'] })
  await env.kernel.profiles.save({ id: 'kit-limited', restrictToCwd: true, skills: ['another-skill'] })
  const limited = await env.kernel.conversations.createConversation({ profileId: 'kit-limited', cwd: env.dataDir })
  const exportBody = { input: { skillId: 'shared', profiles: ['kit-exporter'], includeReferencedSkills: true } }
  const path = 'references/included-skills/demo-kit/SKILL.md'
  const full = await env.call<SkillKitExportResult>('POST', EXPORT, exportBody)
  assert.match(full.body.files[path]!, /Demo Kit/)
  const token = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: limited.id })!
  const filtered = await env.call<SkillKitExportResult>('POST', EXPORT, exportBody, { token })
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.files[path], undefined)
  assert.ok(filtered.body.warnings.some(message => message.includes('demo-kit')))

  const discover = { discover: true, pluginId: PLUGIN_ID }
  const found = JSON.parse(await runActionOk(env, discover)) as Array<{ actionId: string }>
  assert.deepEqual(found.map(i => i.actionId).sort(), ['builtin:skill-kits.export', 'builtin:skill-kits.record', 'builtin:skill-kits.status'])
  const status = JSON.parse(await runActionOk(env, { actionId: 'builtin:skill-kits.status', input: {} })) as SkillKitsStatusResponse
  assert.equal(status.kits[0]?.status, 'up_to_date')
  const desc = JSON.parse(await runActionOk(env, { actionId: 'builtin:skill-kits.record', describe: true })) as ActionManifest
  assert.deepEqual([desc.pluginId, desc.id, desc.idempotent], [PLUGIN_ID, 'record', undefined])
  const workflow = await env.kernel.plugins.invokeAction('builtin:workflow', 'run', {
    script: 'export const meta = { name: "kit-status", description: "Read kit status" }\nreturn (await action("builtin:skill-kits.status", {})).kits[0].status',
    wait: true, conversationId: human.id,
  }) as { run: { result: string } }
  assert.equal(workflow.run.result, 'up_to_date')

  await env.kernel.plugins.disable(PLUGIN_ID)
  try {
    assert.deepEqual(await catalog(), [])
    assert.deepEqual(JSON.parse(await runActionOk(env, discover)), [])
    const disabled = await runActionFromSession(env, { actionId: 'builtin:skill-kits.record', input: { id: 'demo-kit' } })
    assert.ok(disabled.isError && /builtin:skill-kits is disabled/.test(disabled.text))
    await assert.rejects(() => env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md'), { code: 'skill_not_available' })
    for (const [path, input] of [[STATUS, {}], [RECORD, { id: 'demo-kit' }], [EXPORT, { skillId: 'x' }]] as const) {
      const r = await env.call<{ error: { code: string } }>('POST', path, { input })
      assert.deepEqual([r.status, r.body.error.code], [409, 'plugin_disabled'], path)
    }
  } finally { await env.kernel.plugins.enable(PLUGIN_ID) }

  const reEn = await env.call<SkillKitsStatusResponse>('POST', STATUS, { input: {} })
  assert.deepEqual([reEn.status, reEn.body.kits[0]?.status], [200, 'up_to_date'])
  assert.ok((await env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md')).includes('builtin:skill-kits.status'))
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
  writeText(join(sharedKit, 'helmx/plugins/ancestor-ui/plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id: 'ancestor-ui', main: 'index.mjs' }))
  writeText(join(sharedKit, 'helmx/plugins/ancestor-ui/index.mjs'), 'export default { id: "ancestor-ui", definePlugin() {} }\n')
  symlinkSync(sharedKit, join(skillRoot, 'ancestor-kit'), 'junction')

  const env = await openHubTestEnv({ transport: 'http', prefix: 'helmx-ancestor-kit-hub-', externalSkillRoots: [] })
  t.onTestFinished(() => env.close())
  const { id } = await env.kernel.plugins.invokeAction('builtin:projects', 'create', {
    name: 'Skill project', resources: [{ id: 'nested', name: 'Nested', kind: 'workspace', nodeId: 'local', cwd }],
  }) as { id: string }
  const location = { scope: { pluginId: 'builtin:projects', id }, workspaceId: 'nested' }
  const conversation = await env.kernel.conversations.createConversation({ ...location, title: 'Ancestor Skill' })
  assert.equal(conversation.cwd, cwd)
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
  const kits = await env.call<SkillKitsStatusResponse>('POST', STATUS, { input: { conversationId: conversation.id } })
  assert.equal(kits.status, 200)
  assert.deepEqual(kits.body.kits.map((kit) => [kit.skillId, kit.status, kit.plugins[0]?.id, kit.plugins[0]?.status]), [
    ['ancestor-kit', 'uninstalled', 'ancestor-ui', 'missing'],
  ])

  const run = async (...args: string[]) => {
    let out = '', err = ''
    const code = await runCli(['skill-kits', ...args], {
      cwd, env: { HELMX_HUB_URL: env.hubUrl, HELMX_TOKEN: env.token, HELMX_DATA_DIR: env.dataDir, HELMX_CONVERSATION_ID: String(conversation.id) },
      stdout: text => { out += text }, stderr: text => { err += text },
    })
    assert.equal(code, 0, err)
    return out
  }
  const cli = async <T>(...args: string[]) => JSON.parse(await run(...args, '--json')) as T
  const summary = await run('status', '--current')
  assert.match(summary, /ancestor-kit.*ancestor-ui/)
  assert.doesNotMatch(summary, /resolvedPath|sourceKey/)
  assert.doesNotMatch(await run('export', '--skill-id', 'demo'), /SKILL.md|helmx\/kit.json/)
  assert.deepEqual(await cli('status'), { kits: [] })
  assert.deepEqual(await cli('status', '--current'), kits.body)
  assert.deepEqual(await cli('status', '--node-id', 'local', '--cwd', cwd), kits.body)
  const recorded = await cli<SkillKitRecordResult>('record', 'ancestor-kit', '--current', '--plugins', '[]')
  assert.deepEqual(recorded.state?.plugins, {})
  assert.deepEqual(await cli('record', 'ancestor-kit', '--remove'), { ok: true, skillId: 'ancestor-kit', removed: true })
  const exported = await cli<SkillKitExportResult>('export', '--skill-id', 'demo')
  assert.ok(exported.files['SKILL.md'])
  assert.equal(existsSync(join(cwd, 'demo')), false)
  const written = await cli<{ fileCount: number }>('export', '--skill-id', 'demo', '--write-files', 'demo')
  assert.equal(written.fileCount, Object.keys(exported.files).length)
  assert.equal(readFileSync(join(cwd, 'demo', 'SKILL.md'), 'utf8'), exported.files['SKILL.md'])

  await env.kernel.profiles.save({ id: 'restricted-kit', restrictToCwd: true })
  const restricted = await env.kernel.conversations.createConversation({ ...location, profileId: 'restricted-kit', title: 'Restricted' })
  const hidden = await env.call<ScopedSkillCatalog>('GET', `/api/skills/scoped/catalog?conversationId=${restricted.id}`)
  assert.equal(hidden.status, 200)
  assert.ok(!hidden.body.skills.some(({ id }) => id === 'ancestor-kit'))
  assert.equal((await env.call('GET', `/api/skills/ancestor-kit?conversationId=${restricted.id}`)).status, 404)
  await assert.rejects(() => env.kernel.plugins.invokeAction('builtin:workflow', 'save', save, { conversationId: restricted.id }), { code: 'not_found' })
  const token = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: restricted.id })!
  assert.equal((await env.call('GET', url, undefined, { token })).status, 403)
  for (const scope of [{ conversationId: conversation.id }, { nodeId: 'local', cwd: repo }]) {
    const spoofed = { conversationId: conversation.id }
    assert.equal((await env.call('POST', STATUS, { ...spoofed, input: scope }, { token })).status, 403)
    assert.equal((await env.call('POST', RECORD, { ...spoofed, input: { ...scope, id: 'ancestor-kit' } }, { token })).status, 403)
  }
})
