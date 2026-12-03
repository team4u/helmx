/**
 * Companion Skill Kit through the real Hub: the original `core:skills.kits_*` action identities, HTTP contract
 * (`GET /api/skills/kits`, `POST /api/skills/kits/:id/record`, `POST /api/skills/kits/export`) and static
 * `helmx skills kits*` command table stay unchanged, while the implementation is delegated to the
 * `builtin:skill-kits` plugin's `internal` actions. Process tokens keep their original parity, input/output
 * schemas and error codes are byte-identical, the SOP is a plugin managed skill, and disabling the plugin removes
 * every entry from the catalogs and rejects invocation (`409 plugin_disabled`) without ghost routes, actions or skills.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import {
  CORE_CLI_COMMAND_PATHS,
  SKILL_CORE_OPERATIONS,
  type CoreOperationSpec,
  SKILL_KITS_PLUGIN_ID,
  SKILL_KITS_SKILL_ID,
  type SkillKitExportResult,
  type SkillKitsStatusResponse,
} from '@helmx/protocol'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { openHubHandlerEnv, useTempDir, type HubHandlerTestEnv } from './helpers/hub-test-env.js'

const TIMEOUT = { timeout: 60_000 } as const

const PLUGIN_ID = SKILL_KITS_PLUGIN_ID
const CORE_OWNER = 'core:skills'
const CORE_STATUS = `/api/actions/${encodeURIComponent(CORE_OWNER)}/kits_status`
const CORE_RECORD = `/api/actions/${encodeURIComponent(CORE_OWNER)}/kits_record`
const CORE_EXPORT = `/api/actions/${encodeURIComponent(CORE_OWNER)}/kits_export`
const IMPL_STATUS = `/api/actions/${encodeURIComponent(PLUGIN_ID)}/status`

function writeTextSync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

interface ExtractedToolResult {
  isError: boolean
  text: string
}

/** Drive one real `run_action` tool call through a session turn and return the model-visible tool result. */
async function runActionFromSession(env: HubHandlerTestEnv, input: Record<string, unknown>): Promise<ExtractedToolResult> {
  let captured: ExtractedToolResult | undefined
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall('run_action', input as Record<string, never>)], { stopReason: 'toolUse' }),
    (context) => {
      const lastTool = [...(context.messages as unknown as Array<Record<string, unknown>>)]
        .reverse()
        .find((message) => message['role'] === 'toolResult') as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
      captured = {
        isError: lastTool?.isError === true,
        text: lastTool?.content?.map((block) => block.text ?? '').join('\n') ?? '',
      }
      return fauxAssistantMessage('done')
    },
  ])
  const conversation = await env.kernel.conversations.createConversation({ title: `run_action ${String(input['actionId'] ?? 'discover')}` })
  await env.kernel.conversations.submitInput(conversation.id, 'run the action')
  await env.kernel.conversations.waitForIdle(conversation.id)
  assert.ok(captured, 'run_action tool result must be captured')
  return captured
}

/** `run_action` text for a successful call (fails the test with the verbatim tool error otherwise). */
async function runActionOk(env: HubHandlerTestEnv, input: Record<string, unknown>): Promise<string> {
  const result = await runActionFromSession(env, input)
  assert.equal(result.isError, false, `run_action failed: ${result.text}`)
  return result.text
}

test('core:skills.kits_* keep their original identity, HTTP/CLI contract and run_action reachability while builtin:skill-kits implements them (internal) and gates them on its lifecycle', TIMEOUT, async (t) => {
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
  const sopText = await env.kernel.skills.readFile(SKILL_KITS_SKILL_ID, 'SKILL.md')
  assert.ok(sopText.includes('helmx skills export-kit'))
  assert.ok(sopText.includes('core:skills.kits_status'), 'SOP documents the public core identity')
  assert.equal(/builtin:skill-kits\./.test(sopText), false, 'SOP never advertises the internal implementation ids')

  // 2. Catalog: the public identities are the original `core:skills.kits_*` actions (same schemas / CLI
  //    metadata as the protocol operations); the plugin's implementation actions are internal and therefore
  //    absent from `/api/actions`, run_action and any CLI surface.
  type ActionListItem = { pluginId: string; id: string; visibility?: string; exposeToPrompt?: boolean; idempotent?: boolean; cli?: { hidden?: boolean; command?: string[] }; inputSchema: Record<string, unknown> }
  const actions = (await env.call<ActionListItem[]>('GET', '/api/actions')).body
  const kits = actions.filter((entry) => entry.pluginId === CORE_OWNER && entry.id.startsWith('kits_'))
  assert.deepEqual(kits.map((entry) => entry.id).sort(), ['kits_export', 'kits_record', 'kits_status'])
  for (const entry of kits) {
    const op = (SKILL_CORE_OPERATIONS as readonly CoreOperationSpec[]).find((item) => item.id === entry.id)!
    assert.equal(entry.visibility, 'public')
    assert.equal(entry.exposeToPrompt, false)
    assert.equal(entry.idempotent === true, op.action !== false && op.action.idempotent === true)
    assert.deepEqual(entry.cli?.command, [...op.cli.command])
    assert.deepEqual(entry.inputSchema, JSON.parse(JSON.stringify(op.inputSchema)))
  }
  assert.equal(actions.some((entry) => entry.pluginId === PLUGIN_ID), false, 'internal implementation actions never appear in the public catalog')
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

  // The original `core:skills.kits_*` action endpoints expose the same implementation and error codes
  // (process tokens scoped to a conversation keep their parity through `handleActionsDomain`), while the
  // plugin's internal implementation ids are not invocable over HTTP.
  const viaAction = await env.call<SkillKitsStatusResponse>('POST', CORE_STATUS, { input: {} })
  assert.equal(viaAction.status, 200, `core:skills.kits_status failed: ${viaAction.raw}`)
  assert.equal(viaAction.body.kits[0]?.status, 'up_to_date')
  const humanToken = env.kernel.processTokenForScope({ nodeId: 'local', conversationId: human.id })
  const viaActionProcess = await env.call<SkillKitsStatusResponse>('POST', CORE_RECORD, { input: { id: 'demo-kit' }, conversationId: human.id }, { token: humanToken })
  assert.equal(viaActionProcess.status, 200, `process-token kits_record failed: ${viaActionProcess.raw}`)
  const viaImpl = await env.call('POST', IMPL_STATUS, { input: {} })
  assert.equal(viaImpl.status, 403, `internal implementation must not be invocable over HTTP: ${viaImpl.raw}`)
  assert.equal(((viaImpl.body as { error: { code: string } }).error).code, 'action_visibility_forbidden')

  // 5b. Agent `run_action` keeps the original ids reachable (discover + invoke), and Workflow's prepare path
  //     (`ctx.host.prepareAction`) resolves them with the protocol idempotency.
  const discovered = JSON.parse(await runActionOk(env, { discover: true, query: 'kits_' })) as Array<{ actionId: string; idempotent?: boolean }>
  assert.deepEqual(discovered.map((item) => item.actionId).sort(), [
    'core:skills.kits_export',
    'core:skills.kits_record',
    'core:skills.kits_status',
  ])
  const invoked = JSON.parse(await runActionOk(env, { actionId: 'core:skills.kits_status', input: {} })) as SkillKitsStatusResponse
  assert.equal(invoked.kits[0]?.status, 'up_to_date')
  const described = JSON.parse(await runActionOk(env, { actionId: 'core:skills.kits_record', describe: true })) as { pluginId: string; id: string; idempotent?: boolean }
  assert.equal(described.pluginId, CORE_OWNER)
  assert.equal(described.id, 'kits_record')
  assert.equal(described.idempotent, undefined, 'kits_record stays non-idempotent (manifest omits the flag)')
  const implViaRunAction = JSON.parse(await runActionOk(env, { discover: true, query: 'skill-kits' })) as unknown[]
  assert.deepEqual(implViaRunAction, [], 'internal implementation actions are invisible to run_action')
  const implDirect = await runActionFromSession(env, { actionId: 'builtin:skill-kits.status', input: {} })
  assert.equal(implDirect.isError, true, 'internal implementation action must not be invocable via run_action')

  // 6. Disabling the plugin removes the core identities from every catalog (run_action discover included) and
  //    rejects every entry explicitly (HTTP routes, action endpoints, skill); re-enabling restores everything.
  await env.kernel.plugins.disable(PLUGIN_ID)
  try {
    const afterActions = (await env.call<ActionListItem[]>('GET', '/api/actions')).body
    assert.equal(afterActions.some((entry) => entry.id.startsWith('kits_')), false, 'core identities must vanish on disable')
    assert.equal(
      env.kernel.plugins.listActions().some((entry) => entry.id.startsWith('kits_')),
      false,
      'run_action / Workflow catalog (PluginHost.listActions) must not list the identities',
    )
    const discoverAfterDisable = JSON.parse(await runActionOk(env, { discover: true, query: 'kits_' })) as unknown[]
    assert.deepEqual(discoverAfterDisable, [], 'run_action discover must not list the identities while the plugin is disabled')
    const recordAfterDisable = await runActionFromSession(env, { actionId: 'core:skills.kits_record', input: { id: 'demo-kit' } })
    assert.equal(recordAfterDisable.isError, true, 'run_action must reject the identity while the plugin is disabled')
    assert.match(recordAfterDisable.text, /builtin:skill-kits is disabled/)
    // Managed skill files stay on disk, but the host reader refuses skills whose owner plugin is disabled.
    await assert.rejects(
      () => env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md'),
      (err: unknown) => (err as { code?: string }).code === 'skill_not_available',
    )
    for (const [method, path, body] of [
      ['GET', '/api/skills/kits', undefined],
      ['POST', '/api/skills/kits/demo-kit/record', {}],
      ['POST', '/api/skills/kits/export', { skillId: 'x' }],
      ['POST', CORE_STATUS, { input: {} }],
      ['POST', CORE_RECORD, { input: { id: 'demo-kit' } }],
      ['POST', CORE_EXPORT, { input: { skillId: 'x' } }],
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
  assert.ok(env.kernel.plugins.listActions().some((entry) => entry.pluginId === CORE_OWNER && entry.id === 'kits_status'), 'identity is listed again')
  assert.equal(
    (await env.kernel.scopedSkills.readForHost(SKILL_KITS_SKILL_ID, 'SKILL.md')).includes('core:skills.kits_status'),
    true,
    'managed skill is readable again on enable',
  )
})
