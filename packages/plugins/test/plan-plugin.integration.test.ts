import { createEnvFabric } from '@helmx/envfabric'
import { withLocalSkillHome } from '@helmx/envfabric/testing'
/**
 * builtin:plan real composition-root integration tests (`createHelmx` + `faux` provider):
 * - T3/T4: `/plan <task>`, standby inputMeta, strict 8-tool whitelist, `<available_profiles>` suppression, scope guards;
 * - T5/T6: `plan_propose` matrix (no-draft, revise/cancel/supersede, approve, approve_handoff, tier model, disabled/missing model);
 * - T7: abort, set_mode/toggle cancelAsk, liveTasks/inUse 409 gates, Hub restart `reconcile()`, force-disable & re-enable;
 * - T8: subagent `read_artifact` on approved plan & parent deletion GC;
 * - T9/T10/T11: native bash + read-only `run_action` guard, `ask_user`, `update_draft` CAS, `/clear`, managed skill,
 *   anchored `previousDraft`, cross-profile handoff & `restrictToCwd` security boundary.
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test, vi } from 'vitest'
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { HelmxError } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import { createHelmx } from '../../hub/src/app.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { TIERS_PLUGIN_ID } from '../src/tiers/contracts.js'
import { TITLE_PLUGIN_ID } from '../src/title/contracts.js'
import {
  PLAN_ACTION_HANDOFF, PLAN_ACTION_HANDOFF_DRAFT, PLAN_BADGES_DOC, PLAN_COMMAND_ID, PLAN_COMMAND_SLASH,
  PLAN_HANDOFF_COMMAND_ID, PLAN_HANDOFF_COMMAND_SLASH, PLAN_INPUT_META_KEY, PLAN_MODE_SECTION_ID,
  PLAN_MODE_TOOL_WHITELIST, PLAN_PANEL_ID, PLAN_PLUGIN_ID, PLAN_RECORD_DOC, PLAN_SESSION_DOC,
  PLAN_SKILL_ID, PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE, createPlanPlugin,
  type PlanBadgesDoc, type PlanConversationRecord, type PlanHandoffDraft, type PlanHandoffResult, type PlanSessionView,
} from '../src/plan.js'
import {
  assertRejectsCode, cleanupDir, deferred, fauxToolMsg, makeFauxProvider, makeTempDir, openMinimalRuntime,
  waitFor, type FauxProviderHandle,
} from './helpers/plugin-test-env.js'
import { localShellPwd } from './helpers/local-shell-pwd.js'

interface CapturedTurnRequest {
  modelId: string
  toolNames: string[]
  sectionsById: Record<string, string | null>
  messages: Array<{ role?: string; content?: unknown }>
}

type PlanKernel = Awaited<ReturnType<typeof createHelmx>>['kernel']

let sharedEnv!: { dataDir: string; faux: FauxProviderHandle; app: Awaited<ReturnType<typeof createHelmx>>; close: () => Promise<void> }

beforeAll(async () => {
  const dataDir = await makeTempDir('helmx-plan-it-')
  const faux = makeFauxProvider({
    models: [
      { id: 'faux-1', name: 'Primary', contextWindow: 100_000 },
      { id: 'coder', name: 'Coder', contextWindow: 200_000 },
      { id: 'disabled-target', contextWindow: 100_000 },
    ],
  })
  const app = await createHelmx({
      buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, externalSkillRoots: [],
      execution: (ports) => withLocalSkillHome(createEnvFabric(ports), dataDir), model: 'faux/faux-1', providers: [faux.provider],
  })
  await disableMemoryDreamSchedule(app.kernel)
  if (app.kernel.plugins.get(TITLE_PLUGIN_ID)?.enabled) await app.kernel.plugins.setConfig(TITLE_PLUGIN_ID, { autoTitle: false })
  sharedEnv = { dataDir, faux, app, close: async () => { await app.close().catch(() => {}); await cleanupDir(dataDir) } }
})

afterAll(async () => { await sharedEnv?.close() })

function captureRequest(sink: CapturedTurnRequest[], reply: string | ReturnType<typeof fauxAssistantMessage> = 'acknowledged'): FauxResponseStep {
  return (context, _opts, _state, model) => {
    const sectionsById: Record<string, string | null> = {}
    for (const msg of context.messages as unknown as Array<Record<string, unknown>>) {
      if (msg['role'] !== 'system') continue
      const sections = msg['sections'] as Record<string, string | null> | undefined
      if (sections) Object.assign(sectionsById, sections)
    }
    sink.push({
      modelId: `${model.provider}/${model.id}`,
      toolNames: getCurrentTools(context.messages as never).map((t) => t.name),
      sectionsById,
      messages: context.messages.map((m) => ({ role: m.role, content: 'content' in m ? m.content : undefined })),
    })
    return typeof reply === 'string' ? fauxAssistantMessage(reply) : reply
  }
}

const readPlanSession = (kernel: PlanKernel, cid: number) =>
  kernel.plugins.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, cid).value as PlanSessionView
const readPlanBadges = (kernel: PlanKernel) =>
  kernel.plugins.getPublicDoc(PLAN_PLUGIN_ID, PLAN_BADGES_DOC).value as PlanBadgesDoc
const planAct = <T = PlanSessionView>(kernel: PlanKernel, action: string, input: Record<string, unknown>) =>
  kernel.plugins.invokeAction(PLAN_PLUGIN_ID, action, input) as Promise<T>
/** A faux stateless completion that cites the first and last user entries of a conversation (grounds the handoff citation check). */
async function briefingCiting(kernel: PlanKernel, conversationId: number, goal: string): Promise<string> {
  const detail = await kernel.conversations.getConversationDetail(conversationId, { limit: 50 })
  const ids = detail.entries.filter((e) => e.kind === 'helmx.input').map((e) => Number(e.id))
  assert.ok(ids.length >= 1, `conversation ${conversationId} needs at least one citable entry`)
  return `## Goal\n${goal}\n\n## Decisions and Constraints\nHanded off from conversation:${conversationId} [conversation:${conversationId}#${ids[0]}]${ids.length > 1 ? ` [conversation:${conversationId}#${ids.at(-1)}]` : ''}`
}

async function waitAndAnswerPendingAsk(kernel: PlanKernel, response: import('@helmx/protocol').AskResponse, cid?: number) {
  await waitFor(() => (cid !== undefined ? kernel.asks.listPendingByConversation(cid) : kernel.asks.listAsks('pending')).length === 1, { timeoutMs: 10_000 })
  const ask = (cid !== undefined ? kernel.asks.listPendingByConversation(cid) : kernel.asks.listAsks('pending'))[0]!
  await kernel.asks.answerAsk(ask.id, { ...response, expectedStateSeq: ask.expectedStateSeq })
  return ask
}

test('T3 & T4: /plan <task>, standby inputMeta, strict 8-tool whitelist, normal mode & scope guards', async () => {
  const { kernel } = sharedEnv.app
  assert.ok(kernel.plugins.get(PLAN_PLUGIN_ID)?.enabled)
  const uiList = kernel.plugins.listUi()
  const cmd = uiList.find((u) => u.pluginId === PLAN_PLUGIN_ID && u.surface === 'commandPalette' && (u.spec as { id?: unknown }).id === PLAN_COMMAND_ID)
  assert.equal((cmd?.spec as { slash?: unknown }).slash, PLAN_COMMAND_SLASH)
  assert.deepEqual((cmd?.spec as { scope?: unknown }).scope, { topLevelOnly: true })
  const handoffCmd = uiList.find((u) => u.pluginId === PLAN_PLUGIN_ID && u.surface === 'commandPalette' && (u.spec as { id?: unknown }).id === PLAN_HANDOFF_COMMAND_ID)
  assert.deepEqual({ slash: (handoffCmd?.spec as { slash?: unknown }).slash, acceptsArgs: (handoffCmd?.spec as { acceptsArgs?: unknown }).acceptsArgs, actionId: (handoffCmd?.spec as { actionId?: unknown }).actionId, surfaces: (handoffCmd?.spec as { surfaces?: unknown }).surfaces }, {
    slash: PLAN_HANDOFF_COMMAND_SLASH, acceptsArgs: true, actionId: PLAN_ACTION_HANDOFF_DRAFT, surfaces: ['conversation'],
  })
  const panel = uiList.find((u) => u.pluginId === PLAN_PLUGIN_ID && u.surface === 'workbench.panel')
  assert.deepEqual({ id: (panel?.spec as { id?: unknown }).id, scope: (panel?.spec as { scope?: unknown }).scope }, { id: PLAN_PANEL_ID, scope: { topLevelOnly: true } })
  const clientMod = await kernel.plugins.getClientModule(PLAN_PLUGIN_ID, 'index.tsx')
  for (const sym of ['PlanMenuItem', 'PlanToolbarButton', 'useComposerCommand', 'PlanActiveTray', 'PlanWorkbenchPanel', 'PlanToolRow', 'PlanToolDetail']) assert.match(clientMod.code, new RegExp(sym))

  await kernel.profiles.save({ id: 'reviewer', name: 'Reviewer', system: 'Code reviewer profile.' })

  // Normal mode hides plan tools, retains standard tools & mentions.catalog
  const convNormal = await kernel.conversations.createConversation({ title: 'Normal check' })
  const normalReqs: CapturedTurnRequest[] = []
  sharedEnv.faux.setResponses([captureRequest(normalReqs, 'normal reply')])
  await kernel.conversations.submitInput(convNormal.id, 'inspect repo normally')
  await kernel.conversations.waitForIdle(convNormal.id)
  const nReq = normalReqs[0]!
  assert.equal(nReq.toolNames.includes(PLAN_TOOL_SAVE) || nReq.toolNames.includes(PLAN_TOOL_PROPOSE), false)
  for (const keep of ['read', 'write', 'edit', 'register_artifact', 'run_action', 'subagent']) assert.equal(nReq.toolNames.includes(keep), true)
  assert.equal(nReq.sectionsById[PLAN_MODE_SECTION_ID], undefined)
  assert.ok(typeof nReq.sectionsById['mentions.catalog'] === 'string')

  // Scope guards: child rejects toggle/set_mode & ignores /plan; top-level helmx-owned allowed
  const helmxConv = await kernel.conversations.createConversation({ title: 'Background job', ownedBy: 'helmx' })
  const childConv = await kernel.conversations.createConversation({ title: 'Child worker', parentConversationId: convNormal.id, ownedBy: 'human' })
  await assertRejectsCode(() => planAct(kernel, 'toggle', { conversationId: childConv.id }), 'plan_unsupported_conversation', 400)
  await assertRejectsCode(() => planAct(kernel, 'set_mode', { conversationId: childConv.id, mode: 'planning' }), 'plan_unsupported_conversation', 400)

  const childReqs: CapturedTurnRequest[] = []
  sharedEnv.faux.setResponses([captureRequest(childReqs, 'child normal')])
  await kernel.conversations.submitInput(childConv.id, '/plan ignore me', { origin: 'human' })
  await kernel.conversations.waitForIdle(childConv.id)
  assert.equal((await planAct(kernel, 'get', { conversationId: childConv.id })).mode, 'normal')
  assert.equal(childReqs[0]!.sectionsById[PLAN_MODE_SECTION_ID], undefined)

  assert.equal((await planAct(kernel, 'toggle', { conversationId: helmxConv.id })).mode, 'planning')
  assert.equal((await planAct(kernel, 'toggle', { conversationId: helmxConv.id })).mode, 'normal')

  // T3: `/plan <task>` first turn derives clean title, enforces strict 8-tool whitelist, suppresses mentions.catalog
  const convPlan = await kernel.conversations.createConversation({ profileId: 'assistant' })
  const planReqs: CapturedTurnRequest[] = []
  sharedEnv.faux.setResponses([captureRequest(planReqs, 'planning response')])
  await kernel.conversations.submitInput(convPlan.id, '/plan Audit auth flow and propose rollout')
  await kernel.conversations.waitForIdle(convPlan.id)
  assert.equal(kernel.conversations.getConversation(convPlan.id).title, 'Audit auth flow and propose rollout')
  assert.deepEqual(readPlanSession(kernel, convPlan.id), { mode: 'planning', awaitingApproval: false })
  assert.equal(readPlanBadges(kernel).byConversation[String(convPlan.id)]?.tone, 'accent')

  const pReq = planReqs[0]!
  assert.equal(PLAN_MODE_TOOL_WHITELIST.size, 8)
  for (const allowed of [...PLAN_MODE_TOOL_WHITELIST]) assert.equal(pReq.toolNames.includes(allowed), true, allowed)
  assert.equal(pReq.toolNames.every((n) => PLAN_MODE_TOOL_WHITELIST.has(n)), true)
  assert.equal(pReq.sectionsById['mentions.catalog'] ?? null, null)
  const pSec = pReq.sectionsById[PLAN_MODE_SECTION_ID] ?? ''
  for (const tok of ['`bash`', '`run_action`', 'ask_user', 'plan_save', 'plan_propose', '## Goal', '## User Review Required', '## Proposed Changes', '[MODIFY]', '## Verification Plan', 'DO NOT paste or re-summarize']) {
    assert.ok(pSec.includes(tok), `missing ${tok}`)
  }

  // Bare `/plan` skips LLM; standby inputMeta enters planning on Turn 1 preserving title
  const bareConv = await kernel.conversations.createConversation({ title: 'Bare slash' })
  const callsBefore = sharedEnv.faux.state.callCount
  const bareSub = await kernel.conversations.submitInput(bareConv.id, '  /plan  ')
  assert.deepEqual(bareSub, { status: 'handled' })
  assert.equal(sharedEnv.faux.state.callCount, callsBefore)
  assert.equal(readPlanSession(kernel, bareConv.id).mode, 'planning')

  const metaConv = await kernel.conversations.createConversation({ profileId: 'assistant' })
  const metaReqs: CapturedTurnRequest[] = []
  sharedEnv.faux.setResponses([captureRequest(metaReqs, 'standby meta')])
  await kernel.conversations.submitInput(metaConv.id, 'Review cache invalidation plan', { meta: { [PLAN_INPUT_META_KEY]: { mode: 'planning' } } })
  await kernel.conversations.waitForIdle(metaConv.id)
  assert.equal(kernel.conversations.getConversation(metaConv.id).title, 'Review cache invalidation plan')
  assert.equal(readPlanSession(kernel, metaConv.id).mode, 'planning')
  assert.equal(metaReqs[0]!.toolNames.every((n) => PLAN_MODE_TOOL_WHITELIST.has(n)), true)
  assert.ok(typeof metaReqs[0]!.sectionsById[PLAN_MODE_SECTION_ID] === 'string')
})

test('T5 & T6: plan_propose outcome matrix, tier/coder handoff, and disabled/missing model honesty', async () => {
  const { kernel } = sharedEnv.app
  const disposeSecret = kernel.stash.addRedaction('TOP_SECRET_PLAN_KEY')
  try {
    await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'coder', model: 'faux/coder', description: 'Coder tier' })
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: 'tier/coder' })
    const cid = (await kernel.conversations.createConversation({ title: 'Plan matrix' })).id
    await planAct(kernel, 'set_mode', { conversationId: cid, mode: 'planning' })

    // 1) No draft -> explicit error
    let noDraftSeen = ''
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'No draft yet' }),
      (ctx) => { noDraftSeen = JSON.stringify(ctx.messages); return fauxAssistantMessage('Need draft.') },
    ])
    await kernel.conversations.submitInput(cid, 'propose without draft')
    await kernel.conversations.waitForIdle(cid)
    assert.match(noDraftSeen, /No plan draft exists yet/i)
    assert.equal(kernel.asks.listAsks().length, 0)

    // 2) save v1 -> propose -> revise
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Cache Rollout', markdown: '# Cache Plan\n1. Add key TOP_SECRET_PLAN_KEY\n2. Verify' }),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Add cache rollout' }),
      () => fauxAssistantMessage('Revising.'),
    ])
    const revTurn = kernel.conversations.submitInput(cid, 'draft and propose v1')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1 && kernel.conversations.getConversation(cid).status === 'blocked')
    const askRev = kernel.asks.listAsks('pending')[0]!
    assert.deepEqual(askRev.decisions?.map((option) => option.value), ['approve_handoff', 'approve', 'revise'])
    assert.equal(askRev.initialValues['executionModel'], 'tier/coder')
    assert.equal(readPlanBadges(kernel).byConversation[String(cid)]?.tone, 'warn')
    await kernel.asks.answerAsk(askRev.id, { answers: { feedback: 'Include metrics' }, expectedStateSeq: askRev.expectedStateSeq, decision: 'revise' })
    await revTurn
    await kernel.conversations.waitForIdle(cid)
    assert.equal(readPlanSession(kernel, cid).mode, 'planning')
    assert.equal(readPlanSession(kernel, cid).draft?.markdown.includes('TOP_SECRET_PLAN_KEY'), false)
    assert.equal((await kernel.artifacts.list(cid)).length, 0)

    // 3) cancel & 4) Composer supersede
    sharedEnv.faux.setResponses([() => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'For cancel' }), () => fauxAssistantMessage('Cancelled.')])
    await kernel.conversations.submitInput(cid, 'propose for cancel')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    await kernel.asks.cancelAsk(kernel.asks.listAsks('pending')[0]!.id, 'cancelled')
    await kernel.conversations.waitForIdle(cid)
    assert.equal(readPlanSession(kernel, cid).mode, 'planning')

    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'For supersede' }),
      (ctx) => {
        const s = JSON.stringify(ctx.messages)
        assert.match(s, /superseded/i)
        assert.match(s, /Also add circuit breaker/)
        return fauxAssistantMessage('Steered.')
      },
    ])
    await kernel.conversations.submitInput(cid, 'propose before composer message')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const superId = kernel.asks.listAsks('pending')[0]!.id
    await kernel.conversations.submitInput(cid, 'Also add circuit breaker', { origin: 'human' })
    await kernel.conversations.waitForIdle(cid)
    assert.equal(kernel.asks.listAsks('superseded').some((a) => a.id === superId), true)
    assert.equal((await kernel.artifacts.list(cid)).length, 0)

    // 5) Plain approve -> plan-v1.md + restores full tools
    sharedEnv.faux.setResponses([() => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Approve plain' }), () => fauxAssistantMessage('Approved.')])
    await kernel.conversations.submitInput(cid, 'propose for plain approve')
    await waitAndAnswerPendingAsk(kernel, { decision: 'approve', answers: {} })
    await kernel.conversations.waitForIdle(cid)
    assert.equal(readPlanSession(kernel, cid).mode, 'normal')
    const arts = await kernel.artifacts.list(cid)
    assert.equal(arts[0]!.name, 'plan-v1.md')
    assert.equal(Buffer.from(await kernel.artifacts.readBuffer(arts[0]!.id)).toString('utf8'), '# Cache Plan\n1. Add key [REDACTED]\n2. Verify')

    const restoredReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([captureRequest(restoredReqs, 'tools restored')])
    await kernel.conversations.submitInput(cid, 'verify tools restored')
    await kernel.conversations.waitForIdle(cid)
    assert.ok(restoredReqs[0]!.toolNames.includes('write') && restoredReqs[0]!.toolNames.includes('subagent') && !restoredReqs[0]!.toolNames.includes(PLAN_TOOL_SAVE))

    // 6) approve_handoff (same model) & 7) approve_handoff + tier/coder (auto-restores baseline after run)
    await planAct(kernel, 'set_mode', { conversationId: cid, mode: 'planning' })
    const seqBefore = kernel.conversations.getConversation(cid).completionSeq
    const handoffReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Cache Rollout v2', markdown: '# v2\nExecute cleanly.' }),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v2' }),
      captureRequest(handoffReqs, 'Executed on fresh handoff context.'),
    ])
    await kernel.conversations.submitInput(cid, 'save v2 and propose handoff')
    await waitAndAnswerPendingAsk(kernel, { decision: 'approve_handoff', answers: { feedback: 'Focus on step 1 first' } })
    await kernel.conversations.waitForIdle(cid)
    assert.equal(kernel.conversations.getConversation(cid).completionSeq, seqBefore + 1)
    assert.equal(handoffReqs[0]!.modelId, 'faux/faux-1')
    assert.equal(handoffReqs[0]!.messages.filter((m) => m.role !== 'system').length, 1)
    assert.equal(readPlanSession(kernel, cid).approved?.artifactName, 'plan-v2.md')

    await planAct(kernel, 'set_mode', { conversationId: cid, mode: 'planning' })
    const modelReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Coder Plan', markdown: '# v3\nImplement with tier/coder.' }),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v3' }),
      captureRequest(modelReqs, 'Executed on coder model.'),
    ])
    await kernel.conversations.submitInput(cid, 'save v3 and handoff to coder')
    await waitAndAnswerPendingAsk(kernel, { decision: 'approve_handoff', answers: { executionModel: 'tier/coder', feedback: 'Proceed' } })
    await kernel.conversations.waitForIdle(cid)
    assert.equal(modelReqs[0]!.modelId, 'faux/coder')
    assert.equal(kernel.conversations.getConversation(cid).runtimeModelOverride, undefined)
    assert.equal(readPlanSession(kernel, cid).approved?.executionModel, 'tier/coder')

    // T6: Disabled model & missing tier fail honestly without creating artifacts or pi.reset
    await kernel.models.setDisabledModels('faux', ['disabled-target'])
    const errCid = (await kernel.conversations.createConversation({ title: 'Model error safety' })).id
    await planAct(kernel, 'set_mode', { conversationId: errCid, mode: 'planning' })
    for (const [execModel, errRe, saveFirst] of [
      ['faux/disabled-target', /disabled/i, true],
      ['tier/missing', /tier|not found/i, false],
    ] as const) {
      await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: execModel })
      let sawErr = ''
      sharedEnv.faux.setResponses([
        ...(saveFirst ? [() => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Disabled Check', markdown: '# Plan' })] : []),
        () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: `Propose ${execModel}` }),
        (ctx) => { sawErr = JSON.stringify(ctx.messages); return fauxAssistantMessage('Staying planning.') },
      ])
      await kernel.conversations.submitInput(errCid, `propose ${execModel}`)
      await waitAndAnswerPendingAsk(kernel, { decision: 'approve_handoff', answers: { executionModel: execModel } }, errCid)
      await kernel.conversations.waitForIdle(errCid)
      assert.match(sawErr, errRe)
      assert.equal(readPlanSession(kernel, errCid).mode, 'planning')
      assert.equal((await kernel.artifacts.list(errCid)).length, 0)
    }
    const detailErr = await kernel.conversations.getConversationDetail(errCid, { limit: 50 })
    assert.equal(detailErr.entries.some((e) => e.kind === 'pi.reset'), false)
    const metas = detailErr.entries.filter((e) => e.kind === 'pi.tool-result').map((e) => e.model?.[0] as { isError?: boolean; details?: { kind?: string; outcome?: string } }).filter((m) => m?.details?.kind === 'propose')
    assert.equal(metas.length, 2)
    assert.ok(metas.every((m) => m?.isError === true && m?.details?.outcome === 'error'))
  } finally {
    disposeSecret()
    await kernel.models.setDisabledModels('faux', [])
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: '' })
  }
})

test.each(['stale answer', 'concurrent answer', 'late publication'] as const)('draft edits invalidate v1 approval before executing v2 (%s)', async (scenario) => {
  const { kernel } = sharedEnv.app
  const { id: conversationId } = await kernel.conversations.createConversation({ title: 'Edit submitted plan' })
  const v1 = { title: 'First plan', markdown: '# Reviewed content' }
  const v2 = { title: 'Second plan', markdown: '# Changed content' }
  const updateDraft = (content: typeof v1) => kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'update_draft', {
    conversationId, ...content, expectedVersion: 1,
  }, undefined, { surface: 'http', authKind: 'user' }) as Promise<PlanSessionView>
  const entered = deferred()
  const release = deferred()
  const answer = { decision: 'approve_handoff', answers: {} }
  const createAsk = kernel.asks.createAsk.bind(kernel.asks)
  const cancelAsk = kernel.asks.cancelAsk.bind(kernel.asks)
  const createSpy = scenario === 'late publication' ? vi.spyOn(kernel.asks, 'createAsk').mockImplementationOnce(async (spec) => {
    entered.resolve()
    await release.promise
    return createAsk(spec)
  }) : undefined
  const cancelSpy = scenario === 'concurrent answer' ? vi.spyOn(kernel.asks, 'cancelAsk').mockImplementationOnce(async (askId, reason) => {
    entered.resolve()
    await release.promise
    return cancelAsk(askId, reason)
  }) : undefined

  try {
    let resultMessages = ''
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_SAVE, v1),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Review the first draft' }),
      (ctx) => { resultMessages = JSON.stringify(ctx.messages); return fauxAssistantMessage('Ready to review the revision.') },
    ])
    await kernel.conversations.submitInput(conversationId, '/plan propose v1')

    if (scenario === 'late publication') {
      await entered.promise
      assert.equal((await updateDraft(v2)).awaitingApproval, false)
      release.resolve()
    } else {
      await waitFor(() => kernel.asks.listPendingByConversation(conversationId).length === 1)
      const [ask] = kernel.asks.listPendingByConversation(conversationId)
      assert.match(JSON.stringify(ask!.title), /v1/)
      assert.equal((await updateDraft(v1)).awaitingApproval, true)
      const editing = updateDraft(v2)
      if (scenario === 'concurrent answer') {
        await entered.promise
        const result = await kernel.asks.answerAsk(ask!.id, { ...answer, expectedStateSeq: ask!.expectedStateSeq })
        assert.equal(result.status, 'answered')
        release.resolve()
      }
      assert.equal((await editing).awaitingApproval, false)
      if (scenario === 'stale answer') {
        assert.equal(kernel.asks.getAsk(ask!.id)?.status, 'superseded')
        await assertRejectsCode(() => kernel.asks.answerAsk(ask!.id, { ...answer, expectedStateSeq: ask!.expectedStateSeq }), 'ask_already_settled', 409)
      }
    }

    await kernel.conversations.waitForIdle(conversationId)
    assert.match(resultMessages, /Plan proposal was superseded/)
    const { mode, awaitingApproval, draft, approved } = readPlanSession(kernel, conversationId)
    assert.deepEqual({ mode, awaitingApproval, version: draft?.version, approved }, { mode: 'planning', awaitingApproval: false, version: 2, approved: undefined })
    assert.deepEqual(kernel.asks.listPendingByConversation(conversationId), [])
    assert.deepEqual(await kernel.artifacts.list(conversationId), [])
    const detail = await kernel.conversations.getConversationDetail(conversationId)
    assert.equal(detail.entries.some((entry) => entry.kind === 'pi.reset'), false)

    const executionRequests: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Review the second draft' }),
      captureRequest(executionRequests, 'Executing the approved revision.'),
    ])
    await kernel.conversations.submitInput(conversationId, 'propose v2')
    const newAsk = await waitAndAnswerPendingAsk(kernel, answer, conversationId)
    assert.match(JSON.stringify(newAsk.title), /v2/)
    await kernel.conversations.waitForIdle(conversationId)
    const [artifact] = await kernel.artifacts.list(conversationId)
    assert.equal(artifact?.name, 'plan-v2.md')
    assert.equal(Buffer.from(await kernel.artifacts.readBuffer(artifact!.id)).toString('utf8'), v2.markdown)
    assert.equal(readPlanSession(kernel, conversationId).approved?.version, 2)
    assert.match(JSON.stringify(executionRequests[0]?.messages), /Changed content/)
  } finally {
    release.resolve()
    createSpy?.mockRestore()
    cancelSpy?.mockRestore()
  }
})

test('T7 & T9-skill: abort, set_mode/toggle cancelAsk, 409 gates, restart reconcile(), force-disable/re-enable, and managed skill', async () => {
  const dataDir = await makeTempDir('helmx-plan-t7-')
  let activeRt: Awaited<ReturnType<typeof openMinimalRuntime>> | undefined
  try {
    const rt1 = await openMinimalRuntime([createWorkflowPlugin(), createPlanPlugin()], { dataDir, fauxOptions: { models: [{ id: 'faux-1' }] } })
    activeRt = rt1
    const { kernel: k1, faux: f1 } = rt1

    // Managed skill `plan` bootstrapped & exposed
    const skillMd = await k1.skills.readFile(PLAN_SKILL_ID)
    assert.ok(skillMd.includes('managedByPlugin: builtin:plan'))
    for (const tok of ['bash', 'run_action', 'ask_user', PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE, 'User Review Required', '[MODIFY]', 'Verification Plan', 'previousDraft', 'builtin:plan.get', 'builtin:plan.toggle', 'builtin:plan.set_mode', 'builtin:plan.update_draft']) {
      assert.ok(skillMd.includes(tok), `SKILL.md missing ${tok}`)
    }
    for (const tok of [PLAN_ACTION_HANDOFF_DRAFT, PLAN_ACTION_HANDOFF, 'expectedNodeId', 'expectedCwd', 'handoff_target_changed', 'handoff_distill_failed', '409 node_offline', '/handoff [@<profileId>] <goal>']) {
      assert.ok(skillMd.includes(tok), `SKILL.md missing ${tok}`)
    }
    assert.equal(skillMd.includes('[note]'), false)
    const listAvail = async (k: PlanKernel) => (await k.scopedSkills.listAvailableForConversation('assistant', k.conversations.getConversation(1))).available.map((s) => s.id)
    assert.ok((await listAvail(k1)).includes(PLAN_SKILL_ID))
    assert.ok((await k1.scopedSkills.loadSkillForConversation(1, { skillId: PLAN_SKILL_ID })).text.includes('# Plan Mode'))

    const cid = (await k1.conversations.createConversation({ title: 'Lifecycle test' })).id
    await planAct(k1, 'set_mode', { conversationId: cid, mode: 'planning' })

    // (a) Abort while pending ask
    f1.setResponses([
      () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Abortable Plan', markdown: '# Step 1' }),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Pending for abort' }),
      () => fauxAssistantMessage('After abort'),
    ])
    await k1.conversations.submitInput(cid, 'propose then abort')
    await waitFor(() => k1.asks.listAsks('pending').length === 1 && k1.conversations.getConversation(cid).status === 'blocked')
    const abortAskId = k1.asks.listAsks('pending')[0]!.id
    await k1.conversations.abortConversation(cid)
    await k1.conversations.waitForIdle(cid)
    assert.equal(k1.asks.listAsks('cancelled').some((a) => a.id === abortAskId), true)
    assert.equal(readPlanSession(k1, cid).awaitingApproval, false)

    // (b) liveTasks 409 gate + set_mode('normal') & toggle cancellation
    for (const action of ['set_mode', 'toggle'] as const) {
      if (readPlanSession(k1, cid).mode !== 'planning') await planAct(k1, 'toggle', { conversationId: cid })
      f1.setResponses([() => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: `Pending ${action}` }), () => fauxAssistantMessage('Exited.')])
      await k1.conversations.submitInput(cid, `propose for ${action}`)
      await waitFor(() => k1.asks.listAsks('pending').length === 1 && k1.conversations.getConversation(cid).status === 'blocked')
      const askId = k1.asks.listAsks('pending')[0]!.id
      if (action === 'set_mode') {
        await assertRejectsCode(() => k1.plugins.disable(PLAN_PLUGIN_ID), 'plugin_has_live_tasks', 409)
        await assertRejectsCode(() => k1.plugins.disable(PLAN_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks', 409)
      }
      const view = await planAct(k1, action, action === 'set_mode' ? { conversationId: cid, mode: 'normal' } : { conversationId: cid })
      assert.deepEqual({ mode: view.mode, awaiting: view.awaitingApproval }, { mode: 'normal', awaiting: false })
      await k1.conversations.waitForIdle(cid)
      assert.equal(k1.asks.listAsks('cancelled').some((a) => a.id === askId), true)
    }

    // (c) Seed orphan pendingAskId & restart -> reconcile() supersedes it
    await planAct(k1, 'set_mode', { conversationId: cid, mode: 'planning' })
    const orphanAskId = 'orphan-plan-ask-restart'
    void k1.asks.createAsk({
      id: orphanAskId, conversationId: cid, ownerPluginId: PLAN_PLUGIN_ID, title: 'Orphan',
      expectedStateSeq: k1.conversations.getConversation(cid).stateChangeSeq,
      kind: 'approval', inputSchema: { type: 'object', additionalProperties: false, properties: { decision: { type: 'string', enum: ['approve'], title: 'Decision' } }, required: ['decision'] },
    }).catch(() => {})
    await waitFor(() => k1.asks.listAsks('pending').length === 1)
    const rec = JSON.parse(k1.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, cid)!) as PlanConversationRecord
    k1.sessionDocStore.put(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, cid, JSON.stringify({ ...rec, pendingAskId: orphanAskId }))
    await k1.sessionDocStore.flush()
    await rt1.close()
    activeRt = undefined

    const rt2 = await openMinimalRuntime([createWorkflowPlugin(), createPlanPlugin()], { dataDir, fauxOptions: { models: [{ id: 'faux-1' }] } })
    activeRt = rt2
    const { kernel: k2, faux: f2 } = rt2
    assert.equal(k2.asks.listAsks('pending').length, 0)
    assert.equal(k2.asks.listAsks('superseded').some((a) => a.id === orphanAskId), true)
    assert.deepEqual({ mode: readPlanSession(k2, cid).mode, awaiting: readPlanSession(k2, cid).awaitingApproval, tone: readPlanBadges(k2).byConversation[String(cid)]?.tone }, { mode: 'planning', awaiting: false, tone: 'accent' })

    // Idle planning -> 409 plugin_in_use; --force disables UI, skill & restores tools; re-enable restores everything
    await assertRejectsCode(() => k2.plugins.disable(PLAN_PLUGIN_ID), 'plugin_in_use', 409)
    await k2.plugins.disable(PLAN_PLUGIN_ID, { force: true })
    assert.equal(k2.plugins.listUi().some((u) => u.pluginId === PLAN_PLUGIN_ID), false)
    assert.equal((await listAvail(k2)).includes(PLAN_SKILL_ID), false)
    await assertRejectsCode(() => k2.scopedSkills.loadSkillForConversation(1, { skillId: PLAN_SKILL_ID }), 'skill_not_available', 403)

    const disReqs: CapturedTurnRequest[] = []
    f2.setResponses([captureRequest(disReqs, 'disabled ok')])
    await k2.conversations.submitInput(cid, 'turn while disabled')
    await k2.conversations.waitForIdle(cid)
    assert.ok(disReqs[0]!.toolNames.includes('write') && disReqs[0]!.toolNames.includes('subagent') && !disReqs[0]!.toolNames.includes(PLAN_TOOL_SAVE))

    await k2.plugins.enable(PLAN_PLUGIN_ID)
    assert.ok((await listAvail(k2)).includes(PLAN_SKILL_ID))
    const reReqs: CapturedTurnRequest[] = []
    f2.setResponses([captureRequest(reReqs, 'reenabled ok')])
    await k2.conversations.submitInput(cid, 'turn after re-enable')
    await k2.conversations.waitForIdle(cid)
    assert.ok(reReqs[0]!.toolNames.includes(PLAN_TOOL_SAVE) && !reReqs[0]!.toolNames.includes('write') && typeof reReqs[0]!.sectionsById[PLAN_MODE_SECTION_ID] === 'string')
  } finally {
    await activeRt?.close()
    await cleanupDir(dataDir)
  }
})

test('T8, T9, T10 & T11: subagent read_artifact + GC, bash/run_action guard, ask_user, update_draft CAS, resetConversation, and previousDraft anchoring', async () => {
  const { kernel } = sharedEnv.app
  const pid = (await kernel.conversations.createConversation({ title: 'Parent plan' })).id
  await planAct(kernel, 'set_mode', { conversationId: pid, mode: 'planning' })

  // T11: native bash + read-only run_action pass; non-idempotent run_action rejected in planning mode
  const jobsBefore = (await kernel.plugins.invokeAction('builtin:triggers', 'cron_list', {})) as { jobs: unknown[] }
  const seenRunAction: Array<{ isError?: boolean; text: string }> = []
  let sawBash = ''
  sharedEnv.faux.setResponses([
    () => fauxAssistantMessage([
      fauxToolCall('bash', { command: 'pwd' }),
      fauxToolCall('run_action', { discover: true, pluginId: PLAN_PLUGIN_ID }),
      fauxToolCall('run_action', { actionId: 'builtin:plan.set_mode', describe: true }),
      fauxToolCall('run_action', { actionId: 'builtin:plan.get', input: {} }),
      fauxToolCall('run_action', { actionId: 'builtin:plan.set_mode', input: { mode: 'normal' } }),
      fauxToolCall('run_action', { actionId: 'builtin:triggers.cron_create', input: { id: 'probe-cron', schedule: '0 * * * *', text: 'probe' } }),
    ], { stopReason: 'toolUse' }),
    (ctx) => {
      sawBash = JSON.stringify(ctx.messages)
      for (const m of ctx.messages) if (m.role === 'toolResult' && m.toolName === 'run_action') seenRunAction.push({ isError: m.isError, text: JSON.stringify(m.content) })
      return fauxAssistantMessage('Guard checked.')
    },
  ])
  await kernel.conversations.submitInput(pid, 'exercise read-only guard')
  await kernel.conversations.waitForIdle(pid)
  assert.ok(sawBash.includes(await localShellPwd(kernel, sharedEnv.dataDir)))
  assert.deepEqual(seenRunAction.map((r) => r.isError), [false, false, false, true, true])
  assert.ok(seenRunAction[3]!.text.includes("Cannot execute non-idempotent action 'builtin:plan.set_mode'"))
  assert.ok(seenRunAction[4]!.text.includes("Cannot execute non-idempotent action 'builtin:triggers.cron_create'"))
  assert.equal(((await kernel.plugins.invokeAction('builtin:triggers', 'cron_list', {})) as { jobs: unknown[] }).jobs.length, jobsBefore.jobs.length)

  // ask_user clarifies without setting awaitingApproval
  let sawClarify = ''
  sharedEnv.faux.setResponses([
    () => fauxToolMsg('ask_user', {
      questions: [
        { question: 'Layer?', options: [{ label: 'SQLite', recommended: true }, { label: 'KV' }] },
        { question: 'Constraints?', type: 'text', required: false },
      ],
    }),
    (ctx) => { sawClarify = JSON.stringify(ctx.messages); return fauxAssistantMessage('Targeting SQLite.') },
  ])
  await kernel.conversations.submitInput(pid, 'ask storage strategy')
  const clarifyAsk = await waitAndAnswerPendingAsk(kernel, { answers: { q1: 'SQLite', q2: 'Use WAL mode' } }, pid)
  assert.equal(clarifyAsk.kind, 'question')
  assert.equal(Array.isArray((clarifyAsk.inputSchema['properties'] as Record<string, Record<string, unknown>>)['q1']?.['anyOf']), true)
  assert.equal(readPlanSession(kernel, pid).awaitingApproval, false)
  await kernel.conversations.waitForIdle(pid)
  assert.match(sawClarify, /- Layer\?: SQLite\\n/)
  assert.match(sawClarify, /Use WAL mode/)

  // T10: idempotent plan_save + anchored previousDraft + update_draft CAS -> approve
  sharedEnv.faux.setResponses([
    () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Execution Spec', markdown: '# v1\nStep 1' }),
    () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Execution Spec', markdown: '# v1\nStep 1' }),
    () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Execution Spec v2', markdown: '# v2\nStep 1\nStep 2' }),
    () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v2' }),
    () => fauxAssistantMessage('Awaiting revision.'),
  ])
  await kernel.conversations.submitInput(pid, 'draft v1 dup v2 propose')
  await waitAndAnswerPendingAsk(kernel, { decision: 'revise', answers: { feedback: 'Add step 3' } }, pid)
  assert.deepEqual({ ver: readPlanSession(kernel, pid).draft?.version, prev: readPlanSession(kernel, pid).previousDraft?.version }, { ver: 2, prev: 1 })
  await kernel.conversations.waitForIdle(pid)

  await assertRejectsCode(() => planAct(kernel, 'update_draft', { conversationId: pid, title: 'Stale', markdown: '# x', expectedVersion: 1 }), 'plan_draft_conflict')
  const edited = await planAct(kernel, 'update_draft', { conversationId: pid, title: 'Execution Spec v3', markdown: '# Execution Spec\n1. Update module A\n2. Run verification', expectedVersion: 2 })
  assert.deepEqual({ ver: edited.draft?.version, prev: edited.previousDraft?.version }, { ver: 3, prev: 2 })

  sharedEnv.faux.setResponses([() => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Approve v3' }), () => fauxAssistantMessage('Approved.')])
  await kernel.conversations.submitInput(pid, 'propose v3')
  await waitAndAnswerPendingAsk(kernel, { decision: 'approve', answers: {} }, pid)
  await kernel.conversations.waitForIdle(pid)
  const artifactId = readPlanSession(kernel, pid).approved!.artifactId
  assert.equal(readPlanSession(kernel, pid).approved?.artifactName, 'plan-v3.md')

  // T8: subagent reads approved artifact via read_artifact; normal mode run_action re-enters planning; reset & delete GC
  let childReadText = ''
  sharedEnv.faux.setResponses([
    () => fauxToolMsg('subagent', { label: 'read-plan', prompt: `Read ${artifactId}`, background: false }),
    () => fauxToolMsg('read_artifact', { id: artifactId }),
    (ctx) => { childReadText = JSON.stringify(ctx.messages); return fauxAssistantMessage('Read ok.') },
    () => fauxAssistantMessage('Subagent finished.'),
  ])
  await kernel.conversations.submitInput(pid, 'delegate reading approved plan')
  await kernel.conversations.waitForIdle(pid)
  assert.match(childReadText, /Execution Spec/)
  assert.match(childReadText, /Run verification/)

  // Outside planning mode, non-idempotent run_action executes normally
  sharedEnv.faux.setResponses([
    () => fauxToolMsg('run_action', { actionId: 'builtin:plan.set_mode', input: { mode: 'planning' } }),
    () => fauxAssistantMessage('Entered planning via run_action.'),
  ])
  await kernel.conversations.submitInput(pid, 'enter planning via run_action')
  await kernel.conversations.waitForIdle(pid)
  assert.equal(readPlanSession(kernel, pid).mode, 'planning')

  // Manual resetConversation clears plan state
  await kernel.conversations.resetConversation(pid)
  await waitFor(() => kernel.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, pid) === undefined && readPlanBadges(kernel).byConversation[String(pid)] === undefined)
  assert.deepEqual(readPlanSession(kernel, pid), { mode: 'normal', awaitingApproval: false })

  // Deleting conversation cleans private/public sessionDoc & badges
  await planAct(kernel, 'set_mode', { conversationId: pid, mode: 'planning' })
  await kernel.conversations.deleteConversation(pid)
  await waitFor(() => kernel.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, pid) === undefined && readPlanBadges(kernel).byConversation[String(pid)] === undefined)
  assert.throws(() => kernel.plugins.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, pid), (err: unknown) => err instanceof HelmxError && err.status === 404)
})

test('cross-profile handoff, standalone handoff, and Profile.restrictToCwd security boundary', async () => {
  const { kernel } = sharedEnv.app
  const restrictedDir = join(sharedEnv.dataDir, 'restricted-notes')
  const projectDir = join(sharedEnv.dataDir, 'external-project')
  mkdirSync(restrictedDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  await kernel.profiles.save({ id: 'reviewer', name: 'Reviewer', system: 'Independent code reviewer.' })
  await kernel.profiles.save({ id: 'remote-offline', name: 'Remote Offline', nodeId: 'offline-node-1', cwd: '/remote/repo', system: 'Remote.' })
  await kernel.profiles.save({ id: 'restricted-notes', name: 'Restricted Notes', cwd: restrictedDir, restrictToCwd: true, system: 'Restricted.' })
  await kernel.profiles.save({ id: 'external-coder', name: 'External Coder', cwd: projectDir, system: 'External.' })
  await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'coder', model: 'faux/coder', description: 'Coder' })
  await kernel.models.setDisabledModels('faux', ['disabled-target'])
  await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: '' })

  try {
    // 1) Cross-profile plan_propose: fail on disabled model -> retry with tier/coder -> creates top-level human B without resetting A
    const convA = await kernel.conversations.createConversation({ title: 'Cross-profile source' })
    const countBefore = kernel.conversations.listConversations({}).length
    const captured: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Audit Auth', markdown: '## Goal\nAudit token verification.' }),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Audit auth plan' }),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Retry with coder tier' }),
      captureRequest(captured, 'Handed off.'),
      captureRequest(captured, 'Reviewer done.'),
    ])
    await kernel.conversations.submitInput(convA.id, '/plan audit auth flow', { origin: 'human' })
    await waitAndAnswerPendingAsk(kernel, { decision: 'approve_handoff', answers: { executionProfileId: 'reviewer', executionModel: 'faux/disabled-target' } }, convA.id)
    await waitFor(() => kernel.asks.listPendingByConversation(convA.id).length === 1, { timeoutMs: 10_000 })
    assert.equal(readPlanSession(kernel, convA.id).mode, 'planning')
    assert.equal((await kernel.artifacts.list(convA.id)).length, 0)
    assert.equal(kernel.conversations.listConversations({}).length, countBefore)

    await waitAndAnswerPendingAsk(kernel, { decision: 'approve_handoff', answers: { executionProfileId: 'reviewer', executionModel: 'tier/coder', feedback: 'Verify edge cases' } }, convA.id)
    await kernel.conversations.waitForIdle(convA.id)
    const convBId = readPlanSession(kernel, convA.id).approved!.handoffConversationId!
    await kernel.conversations.waitForIdle(convBId)
    const convB = kernel.conversations.getConversation(convBId)
    assert.deepEqual({ profileId: convB.profileId, ownedBy: convB.ownedBy, parent: convB.parentConversationId, model: convB.model }, {
      profileId: 'reviewer', ownedBy: 'human', parent: undefined, model: 'faux/coder',
    })
    assert.equal((await kernel.conversations.getConversationDetail(convA.id)).entries.some((e) => e.kind === 'pi.reset'), false)
    assert.equal((await kernel.artifacts.list(convA.id))[0]!.name, 'plan-v1.md')
    const reqBText = JSON.stringify(captured.find((r) => r.modelId === 'faux/coder')!.messages)
    assert.ok(reqBText.includes(`conversation:${convA.id}`) && reqBText.includes('plan-v1.md') && reqBText.includes('Audit token verification.') && reqBText.includes('Verify edge cases'))

    // 2) Standalone handoff: node_offline 409; goal-less neutral <upstream_context> with zero assistant-role injection; plan draft verbatim
    const convTurns = await kernel.conversations.createConversation({ title: 'Cache investigation' })
    sharedEnv.faux.setResponses([fauxAssistantMessage('Cache might be stale under load.')])
    await kernel.conversations.submitInput(convTurns.id, 'Why did cache miss spike?')
    await kernel.conversations.waitForIdle(convTurns.id)
    const callsBeforeHandoff = sharedEnv.faux.state.callCount

    await assertRejectsCode(() => planAct(kernel, PLAN_ACTION_HANDOFF, { conversationId: convTurns.id, profileId: 'remote-offline' }), 'node_offline', 409)
    const handoffReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([captureRequest(handoffReqs, 'Independent review started.')])
    const handoffRes = await planAct<PlanHandoffResult>(kernel, PLAN_ACTION_HANDOFF, { conversationId: convTurns.id, args: '@reviewer' })
    await kernel.conversations.waitForIdle(handoffRes.conversationId)
    assert.equal(sharedEnv.faux.state.callCount, callsBeforeHandoff + 1)
    assert.equal(handoffReqs.length, 1)
    assert.equal(handoffReqs[0]!.messages.some((m) => m.role === 'assistant'), false)
    const hJson = JSON.stringify(handoffReqs[0]!.messages)
    for (const s of ['<upstream_context', 'Why did cache miss spike?', 'Cache might be stale under load.', 'unverified observations']) assert.ok(hJson.includes(s))

    const convDraft = await kernel.conversations.createConversation({ title: 'Draft handoff' })
    await planAct(kernel, 'set_mode', { conversationId: convDraft.id, mode: 'planning' })
    await planAct(kernel, 'update_draft', { conversationId: convDraft.id, title: 'Migrate Store', markdown: '## Goal\nMigrate atomically.' })
    const draftReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([captureRequest(draftReqs, 'Draft received.')])
    const draftRes = await planAct<PlanHandoffResult>(kernel, PLAN_ACTION_HANDOFF, { conversationId: convDraft.id, profileId: 'reviewer', model: 'tier/coder', thinkingLevel: 'high' })
    await kernel.conversations.waitForIdle(draftRes.conversationId)
    assert.equal(draftReqs[0]!.modelId, 'faux/coder')
    assert.ok(JSON.stringify(draftReqs[0]!.messages).includes('Migrate atomically.'))
    assert.ok(JSON.stringify(draftReqs[0]!.messages).includes('Plan Draft Handoff v1: Migrate Store'))

    // 3) Profile.restrictToCwd blocks agent/process handoff to outside profile while allowing human /handoff & plan_propose
    const restrictedConv = await kernel.conversations.createConversation({ title: 'Restricted source', profileId: 'restricted-notes', cwd: restrictedDir })
    sharedEnv.faux.setResponses([fauxAssistantMessage('Logged bug context.')])
    await kernel.conversations.submitInput(restrictedConv.id, 'Log bug context')
    await kernel.conversations.waitForIdle(restrictedConv.id)
    const beforeRestricted = kernel.conversations.listConversations({}).length

    for (const [input, opts, checkHint] of [
      [{ profileId: 'external-coder', goal: 'Fix bug' }, { surface: 'run_action' }, true],
      [{ conversationId: restrictedConv.id, profileId: 'external-coder' }, { surface: 'http', authKind: 'process' }, false],
    ] as const) {
      const err = await assertRejectsCode(
        () => kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF, input, { conversationId: restrictedConv.id }, opts),
        'path_outside_workspace',
        403,
      )
      if (checkHint) assert.ok(err.message.includes('/handoff @external-coder'))
    }
    assert.equal(kernel.conversations.listConversations({}).length, beforeRestricted)

    // Human `/handoff @external-coder <goal>` (authKind 'user') is not blocked by restrictToCwd; the goal drives one stateless distillation
    const humanReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([async () => fauxAssistantMessage(await briefingCiting(kernel, restrictedConv.id, 'Take over the fix')), captureRequest(humanReqs, 'Took over.')])
    const humanRes = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF, { conversationId: restrictedConv.id, args: '@external-coder Take over fix' }, { conversationId: restrictedConv.id }, { surface: 'http', authKind: 'user' })) as PlanHandoffResult
    await kernel.conversations.waitForIdle(humanRes.conversationId)
    assert.deepEqual({ profileId: humanRes.profileId, cwd: humanRes.cwd }, { profileId: 'external-coder', cwd: projectDir })

    const planSrc = await kernel.conversations.createConversation({ title: 'Restricted plan', profileId: 'restricted-notes', cwd: restrictedDir })
    await planAct(kernel, 'set_mode', { conversationId: planSrc.id, mode: 'planning' })
    const propReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([
      () => fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Cross-dir Fix', markdown: '## Goal\nFix outside.' }),
      () => fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Approve cross-profile' }),
      captureRequest(propReqs, 'Handed off.'),
      captureRequest(propReqs, 'Executing.'),
    ])
    await kernel.conversations.submitInput(planSrc.id, 'Draft and propose fix')
    await waitAndAnswerPendingAsk(kernel, { decision: 'approve_handoff', answers: { executionProfileId: 'external-coder', feedback: 'Run tests' } }, planSrc.id)
    await kernel.conversations.waitForIdle(planSrc.id)
    const targetId = (await planAct(kernel, 'get', { conversationId: planSrc.id })).approved!.handoffConversationId!
    await kernel.conversations.waitForIdle(targetId)
    const targetConv = kernel.conversations.getConversation(targetId)
    assert.deepEqual({ profileId: targetConv.profileId, cwd: targetConv.cwd, ownedBy: targetConv.ownedBy }, { profileId: 'external-coder', cwd: projectDir, ownedBy: 'human' })
  } finally {
    await kernel.models.setDisabledModels('faux', [])
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: '' })
    for (const id of ['remote-offline', 'restricted-notes', 'external-coder']) await kernel.profiles.delete(id).catch(() => {})
  }
})

test('goal-driven handoff: handoff_draft distills around the goal, confirmed draft goes verbatim to the prepared environment, run_action parity', async () => {
  const { kernel } = sharedEnv.app
  await kernel.profiles.save({ id: 'reviewer', name: 'Reviewer', system: 'Independent code reviewer.' })
  try {
    // Source: an early decision that the user later reverses
    const src = await kernel.conversations.createConversation({ title: 'Cache reversal' })
    sharedEnv.faux.setResponses([
      fauxAssistantMessage('Decision: add a TTL keyed by request id.'),
      captureRequest([], 'Switched to an LRU as you asked.'),
    ])
    await kernel.conversations.submitInput(src.id, 'Investigate the flaky cache test')
    await kernel.conversations.waitForIdle(src.id)
    await kernel.conversations.submitInput(src.id, 'Actually drop the TTL, use an LRU instead.')
    await kernel.conversations.waitForIdle(src.id)
    const detail = await kernel.conversations.getConversationDetail(src.id, { limit: 50 })
    const inputIds = detail.entries.filter((e) => e.kind === 'helmx.input').map((e) => Number(e.id))
    const assistantIds = detail.entries.filter((e) => e.kind === 'pi.assistant').map((e) => Number(e.id))
    assert.equal(inputIds.length, 2)

    // handoff_draft: one stateless completion on the source model, no conversation created, plan session doc untouched
    const countBefore = kernel.conversations.listConversations({}).length
    let distillPrompt = ''
    sharedEnv.faux.setResponses([(ctx) => {
      distillPrompt = ctx.messages.map((m) => (m.role === 'user' && typeof m.content === 'string' ? m.content : '')).join('\n')
      return fauxAssistantMessage(`## Goal\nFinish the cache fix.\n\n## Corrections\nThe TTL decision [conversation:${src.id}#${assistantIds[0]}] was replaced by an LRU [conversation:${src.id}#${assistantIds[1]}].`)
    }])
    const prepared = await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF_DRAFT, { conversationId: src.id, args: '@reviewer Finish the cache fix' }) as PlanHandoffDraft
    assert.equal(kernel.conversations.listConversations({}).length, countBefore)
    assert.equal(prepared.kind, 'goal')
    assert.deepEqual({ profileId: prepared.profileId, profileName: prepared.profileName, goal: prepared.goal, title: prepared.title, nodeId: prepared.nodeId }, {
      profileId: 'reviewer', profileName: 'Reviewer', goal: 'Finish the cache fix', title: 'Handoff: Finish the cache fix', nodeId: 'local',
    })
    assert.ok(prepared.draft.includes('replaced by an LRU') && prepared.draft.includes('core:conversations.entry'))
    assert.deepEqual(prepared.sources.map((s) => s.entryId), detail.entries.filter((e) => e.kind !== 'pi.system').map((e) => Number(e.id)).filter((id) => prepared.sources.some((s) => s.entryId === id)))
    assert.ok(prepared.sources.some((s) => s.entryId === inputIds[0]) && prepared.sources.some((s) => s.entryId === inputIds[1]))
    for (const needle of [`Handoff Goal:\n\nFinish the cache fix`, `[conversation:${src.id}#${inputIds[0]} user]\nInvestigate the flaky cache test`, `[conversation:${src.id}#${assistantIds[0]} assistant]\nDecision: add a TTL`, `[conversation:${src.id}#${inputIds[1]} user]\nActually drop the TTL`, 'Evidence is chronological']) {
      assert.ok(distillPrompt.includes(needle), `distill prompt missing ${needle}`)
    }

    // Fabricated citation -> refused, no conversation
    sharedEnv.faux.setResponses([fauxAssistantMessage('## Goal\nSee [conversation:9#1]')])
    await assertRejectsCode(() => kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF_DRAFT, { conversationId: src.id, profileId: 'reviewer', goal: 'Finish' }), 'handoff_distill_failed', 502)
    assert.equal(kernel.conversations.listConversations({}).length, countBefore)

    // Confirmed draft: verbatim, bound to the prepared (nodeId, cwd); a changed target is refused
    await kernel.profiles.save({ id: 'reviewer', name: 'Reviewer', cwd: join(sharedEnv.dataDir, 'review-moved'), system: 'Independent code reviewer.' })
    await assertRejectsCode(
      () => kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF, { conversationId: src.id, profileId: 'reviewer', draft: prepared.draft, expectedNodeId: prepared.nodeId, expectedCwd: prepared.cwd }),
      'handoff_target_changed', 409,
    )
    assert.equal(kernel.conversations.listConversations({}).length, countBefore)
    await kernel.profiles.save({ id: 'reviewer', name: 'Reviewer', system: 'Independent code reviewer.' })
    const edited = `${prepared.draft}\n\nEdited: focus on the LRU first.`
    const targetReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([captureRequest(targetReqs, 'On it.')])
    const submitted = await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF, {
      conversationId: src.id, profileId: prepared.profileId, draft: edited, title: prepared.title, expectedNodeId: prepared.nodeId, expectedCwd: prepared.cwd,
    }) as PlanHandoffResult
    await kernel.conversations.waitForIdle(submitted.conversationId)
    const target = kernel.conversations.getConversation(submitted.conversationId)
    assert.deepEqual({ profileId: target.profileId, ownedBy: target.ownedBy, parent: target.parentConversationId, title: target.title }, {
      profileId: 'reviewer', ownedBy: 'human', parent: undefined, title: 'Handoff: Finish the cache fix',
    })
    assert.equal(JSON.stringify(targetReqs[0]!.messages).includes('Edited: focus on the LRU first.'), true)
    const targetDetail = await kernel.conversations.getConversationDetail(submitted.conversationId, { limit: 10 })
    assert.equal((targetDetail.entries.find((e) => e.kind === 'helmx.input')?.data as { text?: string }).text, edited)

    // run_action parity from a normal-mode conversation: draft via run_action, then submit the confirmed draft via run_action
    const agentSrc = await kernel.conversations.createConversation({ title: 'Agent-driven handoff' })
    const countBeforeAgent = kernel.conversations.listConversations({}).length
    const toolJson = (content: unknown): unknown => {
      const text = typeof content === 'string' ? content : (content as Array<{ type: string; text?: string }>).find((b) => b.type === 'text')?.text ?? ''
      return JSON.parse(text)
    }
    let handoffFromTool: PlanHandoffResult | undefined
    let draftFromTool: PlanHandoffDraft | undefined
    const closingStep: FauxResponseStep = (ctx) => {
      const last = ctx.messages.filter((m) => m.role === 'toolResult').at(-1)
      if (!last) return fauxAssistantMessage('On it.')
      handoffFromTool = toolJson(last.content) as PlanHandoffResult
      return fauxAssistantMessage('Handed off.')
    }
    sharedEnv.faux.setResponses([
      () => fauxToolMsg('run_action', { actionId: 'builtin:plan.handoff_draft', input: { args: '@reviewer Wrap up' } }),
      // The stateless distillation shares the faux queue: cite the agent conversation's own input entry.
      async () => fauxAssistantMessage(await briefingCiting(kernel, agentSrc.id, 'Wrap up')),
      (ctx) => {
        const lastContent = ctx.messages.filter((m) => m.role === 'toolResult').at(-1)?.content
        try { draftFromTool = toolJson(lastContent) as PlanHandoffDraft } catch { assert.fail(`first tool result was not a draft: ${JSON.stringify(lastContent).slice(0, 1500)}`) }
        return fauxToolMsg('run_action', { actionId: 'builtin:plan.handoff', input: { profileId: draftFromTool.profileId, draft: draftFromTool.draft, title: draftFromTool.title, expectedNodeId: draftFromTool.nodeId, expectedCwd: draftFromTool.cwd } })
      },
      // The agent's closing request and the new target conversation's first turn share the queue in either order.
      closingStep,
      closingStep,
    ])
    await kernel.conversations.submitInput(agentSrc.id, 'hand this off')
    await kernel.conversations.waitForIdle(agentSrc.id)
    assert.ok(draftFromTool?.kind === 'goal' && draftFromTool.draft.includes('[conversation:') && draftFromTool.profileId === 'reviewer', JSON.stringify({ draftFromTool }))
    // The agent's own `run_action handoff_draft` call is not evidence: no pending note, only the user's input is a source.
    assert.equal(draftFromTool.draft.includes('pending tool call'), false)
    assert.deepEqual(draftFromTool.sources.map((s) => s.role), ['user'])
    assert.ok(handoffFromTool?.profileId === 'reviewer' && handoffFromTool.sourceConversationId === agentSrc.id)
    assert.equal(kernel.conversations.listConversations({}).length, countBeforeAgent + 1)
    await kernel.conversations.waitForIdle(handoffFromTool.conversationId)
  } finally {
    await kernel.profiles.delete('reviewer').catch(() => {})
  }
})
