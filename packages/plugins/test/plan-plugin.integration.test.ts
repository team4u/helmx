/**
 * builtin:plan real composition-root integration tests (`createHelmx` + `faux` provider):
 * - T3: `/plan <task>` first turn (`onInput` transform, fallback title without `/plan `,
 *       `before_turn` strict 8-tool whitelist + `plan.mode` section, `<available_profiles>` suppression);
 * - T4: normal mode hides `plan_save`/`plan_propose` with zero prompt section; subagent & `helmx`-owned
 *       conversations reject `toggle`/`set_mode` with `400 plan_unsupported_conversation` and ignore `/plan`;
 * - T5: `plan_propose` without draft fails; `revise`, `cancelled`, and Composer new message (`superseded`)
 *       keep `planning` with no Artifact; `approve` creates `plan-v1.md` + restores tools; `approve_handoff`
 *       & `approve_handoff_model` (`tier/coder`) reset context in-place and continue immediately;
 * - T6: `approve_handoff_model` with disabled model (`409 model_disabled`) or missing tier (`404 model_tier_not_found`)
 *       stays `planning`, returns `{ isError: true }`, creates no Artifact, performs no handoff/fallback;
 * - T7: pending ask + human abort -> `cancelAsk` releases `blocked`; `set_mode('normal')`/`toggle` -> releases `blocked`;
 *       disable while pending -> `409 plugin_has_live_tasks`; simulated Hub restart `reconcile()` clears orphaned
 *       `pendingAskId` & `AskDoc`; idle planning disable -> `409 plugin_in_use`; `--force` restores tools; re-enable works;
 * - T8: spawned `subagent` reads approved `plan-v1.md` via `read_artifact`; deleting parent cleans KV/sessionDoc/badges.
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { HelmxError } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createHelmx } from '../../hub/src/app.js'
import { createWorkflowPlugin } from '../src/workflow.js'
import { TIERS_PLUGIN_ID } from '../src/tiers/contracts.js'
import { TITLE_PLUGIN_ID } from '../src/title/contracts.js'
import {
  PLAN_ACTION_HANDOFF,
  PLAN_BADGES_DOC,
  PLAN_COMMAND_ID,
  PLAN_COMMAND_SLASH,
  PLAN_HANDOFF_COMMAND_ID,
  PLAN_HANDOFF_COMMAND_SLASH,
  PLAN_INPUT_META_KEY,
  PLAN_MODE_SECTION_ID,
  PLAN_MODE_TOOL_WHITELIST,
  PLAN_PANEL_ID,
  PLAN_PLUGIN_ID,
  PLAN_RECORD_DOC,
  PLAN_SESSION_DOC,
  PLAN_SKILL_ID,
  PLAN_TOOL_PROPOSE,
  PLAN_TOOL_SAVE,
  createPlanPlugin,
  type PlanBadgesDoc,
  type PlanConversationRecord,
  type PlanHandoffResult,
  type PlanSessionView,
} from '../src/plan.js'
import {
  assertRejectsCode,
  cleanupDir,
  makeFauxProvider,
  makeTempDir,
  openMinimalRuntime,
  waitFor,
  type FauxProviderHandle,
  fauxToolMsg,
} from './helpers/plugin-test-env.js'
import { localShellPwd } from './helpers/local-shell-pwd.js'

interface CapturedTurnRequest {
  modelId: string
  toolNames: string[]
  sectionsById: Record<string, string | null>
  messages: Array<{ role?: string; content?: unknown }>
}

interface PlanIntegrationEnv {
  dataDir: string
  faux: FauxProviderHandle
  app: Awaited<ReturnType<typeof createHelmx>>
  close: () => Promise<void>
}

async function openPlanIntegrationEnv(options: {
  models?: Array<{ id: string; name?: string; contextWindow?: number }>
  defaultModel?: string
  disableAutoTitle?: boolean
} = {}): Promise<PlanIntegrationEnv> {
  const dataDir = await makeTempDir('helmx-plan-it-')
  const faux = makeFauxProvider({
    models: options.models ?? [
      { id: 'faux-1', name: 'Primary', contextWindow: 100_000 },
      { id: 'coder', name: 'Coder', contextWindow: 200_000 },
    ],
  })
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: options.defaultModel ?? 'faux/faux-1',
    providers: [faux.provider],
  })
  if (options.disableAutoTitle !== false && app.kernel.plugins.get(TITLE_PLUGIN_ID)?.enabled) {
    await app.kernel.plugins.setConfig(TITLE_PLUGIN_ID, { autoTitle: false })
  }
  return {
    dataDir,
    faux,
    app,
    async close() {
      await app.close().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
}

let sharedEnv!: PlanIntegrationEnv

beforeAll(async () => {
  sharedEnv = await openPlanIntegrationEnv({
    models: [
      { id: 'faux-1', name: 'Primary', contextWindow: 100_000 },
      { id: 'coder', name: 'Coder', contextWindow: 200_000 },
      { id: 'disabled-target', contextWindow: 100_000 },
    ],
  })
})

afterAll(async () => {
  await sharedEnv?.close()
})

function captureRequest(
  sink: CapturedTurnRequest[],
  reply: string | ReturnType<typeof fauxAssistantMessage> = 'acknowledged',
): FauxResponseStep {
  return (context, _opts, _state, model) => {
    const sectionsById: Record<string, string | null> = {}
    for (const msg of context.messages as unknown as Array<Record<string, unknown>>) {
      if (msg['role'] !== 'system') continue
      const sections = msg['sections'] as Record<string, string | null> | undefined
      if (sections === undefined) continue
      for (const [k, v] of Object.entries(sections)) {
        sectionsById[k] = v
      }
    }
    sink.push({
      modelId: `${model.provider}/${model.id}`,
      toolNames: getCurrentTools(context.messages as never).map((t) => t.name),
      sectionsById,
      messages: context.messages.map((m) => ({
        role: m.role,
        content: 'content' in m ? m.content : undefined,
      })),
    })
    return typeof reply === 'string' ? fauxAssistantMessage(reply) : reply
  }
}

function readPlanSession(kernel: PlanIntegrationEnv['app']['kernel'], convId: number): PlanSessionView {
  return kernel.plugins.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, convId).value as PlanSessionView
}

function readPlanBadges(kernel: PlanIntegrationEnv['app']['kernel']): PlanBadgesDoc {
  return kernel.plugins.getPublicDoc(PLAN_PLUGIN_ID, PLAN_BADGES_DOC).value as PlanBadgesDoc
}

// ---------------------------------------------------------------------------
// T3 & T4: /plan <task> first turn, strict tool whitelist, normal mode & scope guards
// ---------------------------------------------------------------------------

test('T3 & T4: /plan <task> first turn transforms input, derives clean title, enforces strict whitelist; normal mode & non-eligible conversations stay isolated', async () => {
  const env = sharedEnv
  const { kernel } = env.app

    // Registered & enabled by default with command, workbench panel, and compiled client bundle
    const summary = kernel.plugins.get(PLAN_PLUGIN_ID)
    assert.ok(summary && summary.enabled, 'builtin:plan must be registered and enabled by default')
    const uiList = kernel.plugins.listUi()
    const cmd = uiList.find(
      (u) => u.pluginId === PLAN_PLUGIN_ID && u.surface === 'commandPalette' && (u.spec as { id?: unknown }).id === PLAN_COMMAND_ID,
    )
    assert.ok(cmd)
    assert.equal((cmd.spec as { slash?: unknown }).slash, PLAN_COMMAND_SLASH)
    assert.deepEqual((cmd.spec as { scope?: unknown }).scope, { topLevelOnly: true })
    const handoffCmd = uiList.find(
      (u) => u.pluginId === PLAN_PLUGIN_ID && u.surface === 'commandPalette' && (u.spec as { id?: unknown }).id === PLAN_HANDOFF_COMMAND_ID,
    )
    assert.ok(handoffCmd)
    assert.equal((handoffCmd.spec as { slash?: unknown }).slash, PLAN_HANDOFF_COMMAND_SLASH)
    assert.equal((handoffCmd.spec as { acceptsArgs?: unknown }).acceptsArgs, true)
    assert.equal((handoffCmd.spec as { actionId?: unknown }).actionId, PLAN_ACTION_HANDOFF)
    assert.deepEqual((handoffCmd.spec as { surfaces?: unknown }).surfaces, ['conversation'])
    const panel = uiList.find((u) => u.pluginId === PLAN_PLUGIN_ID && u.surface === 'workbench.panel')
    assert.ok(panel)
    assert.equal((panel.spec as { id?: unknown }).id, PLAN_PANEL_ID)
    assert.deepEqual((panel.spec as { scope?: unknown }).scope, { topLevelOnly: true })
    const clientMod = await kernel.plugins.getClientModule(PLAN_PLUGIN_ID, 'index.tsx')
    assert.match(clientMod.code, /PlanMenuItem/)
    assert.match(clientMod.code, /PlanToolbarButton/)
    assert.match(clientMod.code, /useComposerCommand/)
    assert.match(clientMod.code, /PlanActiveTray/)
    assert.match(clientMod.code, /PlanWorkbenchPanel/)
    assert.match(clientMod.code, /PlanToolRow/)

    // Create a second profile so mentions.catalog would normally appear when dispatch tools are active
    await kernel.profiles.save({
      id: 'reviewer',
      name: 'Reviewer',
      system: 'Code reviewer profile.',
    })

    // T4 (normal mode): hides plan_save/plan_propose and injects zero plan.mode section
    const convNormal = await kernel.conversations.createConversation({ title: 'Normal check' })
    const normalRequests: CapturedTurnRequest[] = []
    env.faux.setResponses([captureRequest(normalRequests, 'normal reply')])
    await kernel.conversations.submitInput(convNormal.id, 'inspect repo normally')
    await kernel.conversations.waitForIdle(convNormal.id)

    assert.equal(normalRequests.length, 1)
    const normalReq = normalRequests[0]!
    assert.equal(normalReq.toolNames.includes(PLAN_TOOL_SAVE), false)
    assert.equal(normalReq.toolNames.includes(PLAN_TOOL_PROPOSE), false)
    for (const expectedNormalTool of ['read', 'write', 'edit', 'register_artifact', 'run_action', 'subagent']) {
      assert.equal(
        normalReq.toolNames.includes(expectedNormalTool),
        true,
        `normal mode must retain ${expectedNormalTool}`,
      )
    }
    assert.equal(normalReq.sectionsById[PLAN_MODE_SECTION_ID], undefined)
    assert.ok(
      typeof normalReq.sectionsById['mentions.catalog'] === 'string',
      'normal mode with subagent active should still allow mentions.catalog',
    )

    // T4 (scope guards): child/subagent conversations reject toggle/set_mode with 400 plan_unsupported_conversation,
    // while top-level helmx-owned conversations are eligible (scope: { topLevelOnly: true }).
    const helmxConv = await kernel.conversations.createConversation({
      title: 'Background job',
      ownedBy: 'helmx',
    })
    const childConv = await kernel.conversations.createConversation({
      title: 'Child worker',
      parentConversationId: convNormal.id,
      ownedBy: 'human',
    })
    await assertRejectsCode(
      () => kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', { conversationId: childConv.id }),
      'plan_unsupported_conversation',
      400,
    )
    await assertRejectsCode(
      () =>
        kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', {
          conversationId: childConv.id,
          mode: 'planning',
        }),
      'plan_unsupported_conversation',
      400,
    )

    // `/plan` submitted to child/subagent conversation is ignored by onInput (does not enter planning mode)
    const childReqs: CapturedTurnRequest[] = []
    env.faux.setResponses([captureRequest(childReqs, 'child normal')])
    await kernel.conversations.submitInput(childConv.id, '/plan ignore me', { origin: 'human' })
    await kernel.conversations.waitForIdle(childConv.id)
    assert.equal(
      (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'get', { conversationId: childConv.id }) as PlanSessionView).mode,
      'normal',
    )
    assert.equal(childReqs[0]!.sectionsById[PLAN_MODE_SECTION_ID], undefined)

    // Top-level helmx-owned conversation can enter and exit planning mode cleanly.
    const helmxPlanning = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', {
      conversationId: helmxConv.id,
    })) as PlanSessionView
    assert.equal(helmxPlanning.mode, 'planning')
    const helmxBackToNormal = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', {
      conversationId: helmxConv.id,
    })) as PlanSessionView
    assert.equal(helmxBackToNormal.mode, 'normal')

    // T3: `/plan <task>` on untitled first turn
    const convPlan = await kernel.conversations.createConversation({ profileId: 'assistant' })
    assert.equal(convPlan.title, '')
    const planRequests: CapturedTurnRequest[] = []
    env.faux.setResponses([captureRequest(planRequests, 'planning response')])

    await kernel.conversations.submitInput(convPlan.id, '/plan Audit auth flow and propose rollout')
    await kernel.conversations.waitForIdle(convPlan.id)

    const updatedConvPlan = kernel.conversations.getConversation(convPlan.id)
    assert.equal(updatedConvPlan.title, 'Audit auth flow and propose rollout')
    assert.equal(updatedConvPlan.title.startsWith('/plan'), false)

    assert.deepEqual(readPlanSession(kernel, convPlan.id), {
      mode: 'planning',
      awaitingApproval: false,
    })
    assert.equal(readPlanBadges(kernel).byConversation[String(convPlan.id)]?.tone, 'accent')

    assert.equal(planRequests.length, 1)
    const planReq = planRequests[0]!
    for (const forbiddenTool of [
      'write',
      'edit',
      'register_artifact',
      'update_steps',
      'subagent',
      'SubagentWorkflow',
      'cleanup_worktree',
      'update_memory',
      'swarm_dispatch_worker',
      'exit_plan_mode',
      'hand_back_to_planner',
    ]) {
      assert.equal(
        planReq.toolNames.includes(forbiddenTool),
        false,
        `planning mode must strip ${forbiddenTool}`,
      )
    }
    assert.equal(PLAN_MODE_TOOL_WHITELIST.size, 8)
    for (const allowedTool of [...PLAN_MODE_TOOL_WHITELIST]) {
      assert.equal(
        planReq.toolNames.includes(allowedTool),
        true,
        `planning mode must allow ${allowedTool}`,
      )
    }
    assert.equal(
      planReq.toolNames.every((name) => PLAN_MODE_TOOL_WHITELIST.has(name)),
      true,
      `unexpected tool leaked into planning mode: ${planReq.toolNames.join(', ')}`,
    )
    assert.equal(
      planReq.sectionsById['mentions.catalog'] ?? null,
      null,
      'stripping dispatch tools before -100 must suppress <available_profiles>',
    )
    const planModeSection = planReq.sectionsById[PLAN_MODE_SECTION_ID]
    assert.ok(typeof planModeSection === 'string' && /READ-ONLY Plan Mode/i.test(planModeSection))
    assert.ok(
      planModeSection.includes('`bash`') &&
        planModeSection.includes('`run_action`') &&
        planModeSection.includes('ask_user') &&
        planModeSection.includes('plan_save') &&
        planModeSection.includes('plan_propose') &&
        planModeSection.includes('## Goal') &&
        planModeSection.includes('## User Review Required') &&
        planModeSection.includes('## Proposed Changes') &&
        planModeSection.includes('[MODIFY]') &&
        planModeSection.includes('## Verification Plan') &&
        planModeSection.includes('DO NOT paste or re-summarize'),
    )
    assert.equal(planReq.toolNames.includes('bash'), true)
    assert.equal(planReq.toolNames.includes('run_action'), true)
    assert.equal(planReq.toolNames.includes('ask_user'), true)
    assert.equal(planReq.toolNames.includes('update_steps'), false)

    // Bare `/plan` enters planning mode without hitting model
    const bareConv = await kernel.conversations.createConversation({ title: 'Bare slash' })
    const callsBeforeBare = env.faux.state.callCount
    const bareSub = await kernel.conversations.submitInput(bareConv.id, '  /plan  ')
    assert.ok(bareSub.submissionId.startsWith('handled:'))
    assert.equal(env.faux.state.callCount, callsBeforeBare)
    assert.equal(readPlanSession(kernel, bareConv.id).mode, 'planning')

    // Standby pre-armed first turn (`meta['builtin:plan'] = { mode: 'planning' }`) enters planning preserving text & title
    const standbyMetaConv = await kernel.conversations.createConversation({ profileId: 'assistant' })
    const metaRequests: CapturedTurnRequest[] = []
    env.faux.setResponses([captureRequest(metaRequests, 'standby meta planning response')])
    await kernel.conversations.submitInput(
      standbyMetaConv.id,
      'Review cache invalidation plan',
      { meta: { [PLAN_INPUT_META_KEY]: { mode: 'planning' } } },
    )
    await kernel.conversations.waitForIdle(standbyMetaConv.id)

    assert.equal(
      kernel.conversations.getConversation(standbyMetaConv.id).title,
      'Review cache invalidation plan',
    )
    assert.deepEqual(readPlanSession(kernel, standbyMetaConv.id), {
      mode: 'planning',
      awaitingApproval: false,
    })
    assert.equal(metaRequests.length, 1)
    assert.equal(
      metaRequests[0]!.toolNames.every((name) => PLAN_MODE_TOOL_WHITELIST.has(name)),
      true,
      'standby inputMeta must apply strict planning whitelist on Turn 1',
    )
    assert.ok(typeof metaRequests[0]!.sectionsById[PLAN_MODE_SECTION_ID] === 'string')
})

// ---------------------------------------------------------------------------
// T5: plan_propose no-draft, revise/cancelled/superseded, approve/handoff/model matrix
// ---------------------------------------------------------------------------

test('T5: plan_propose outcome matrix (no-draft, revise, cancelled, Composer superseded, approve, approve_handoff, approve_handoff_model)', async () => {
  const env = sharedEnv
  const disposeSecret = env.app.kernel.stash.addRedaction('TOP_SECRET_PLAN_KEY')
  try {
    const { kernel } = env.app
    await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', {
      id: 'coder',
      model: 'faux/coder',
      description: 'Execution coder tier',
    })
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: 'tier/coder' })

    const conv = await kernel.conversations.createConversation({ title: 'Plan matrix' })
    const cid = conv.id
    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })

    // 1) plan_propose without draft fails explicitly
    let noDraftResultSeen = ''
    env.faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall(PLAN_TOOL_PROPOSE, { summary: 'No draft yet' })], { stopReason: 'toolUse' }),
      (context) => {
        noDraftResultSeen = JSON.stringify(context.messages)
        return fauxAssistantMessage('Need to save draft first.')
      },
    ])
    await kernel.conversations.submitInput(cid, 'propose without draft')
    await kernel.conversations.waitForIdle(cid)
    assert.match(noDraftResultSeen, /No plan draft exists yet/i)
    assert.equal(kernel.asks.listAsks().length, 0)
    assert.equal(readPlanSession(kernel, cid).mode, 'planning')

    // 2) plan_save v1 -> plan_propose -> revise (stays planning, no artifact)
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE,
          { title: 'Cache Rollout', markdown: '# Cache Plan\n1. Add key TOP_SECRET_PLAN_KEY\n2. Verify', },
        ),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Add cache rollout with verification' }),
      () => fauxAssistantMessage('Revising based on feedback.'),
    ])
    const reviseTurn = kernel.conversations.submitInput(cid, 'draft and propose v1')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1 && kernel.conversations.getConversation(cid).status === 'blocked')

    const askRevise = kernel.asks.listAsks('pending')[0]!
    const decisionField = askRevise.fields.find((f) => f.name === 'decision')
    assert.equal(decisionField?.type, 'choice')
    assert.equal(decisionField?.defaultValue, 'approve_handoff')
    assert.deepEqual(
      decisionField?.options?.map((o) => o.value),
      ['approve_handoff', 'approve', 'revise'],
    )
    const executionModelField = askRevise.fields.find((f) => f.name === 'executionModel')
    assert.equal(executionModelField?.type, 'model')
    assert.equal(executionModelField?.defaultValue, 'tier/coder')
    assert.ok(askRevise.hint !== undefined)
    assert.equal(readPlanSession(kernel, cid).awaitingApproval, true)
    assert.equal(readPlanBadges(kernel).byConversation[String(cid)]?.tone, 'warn')

    await kernel.asks.answerAsk(
      askRevise.id,
      { decision: 'revise', feedback: 'Include metrics' },
      askRevise.expectedStateSeq,
    )
    await reviseTurn
    await kernel.conversations.waitForIdle(cid)

    assert.equal(readPlanSession(kernel, cid).mode, 'planning')
    assert.equal(readPlanSession(kernel, cid).awaitingApproval, false)
    assert.equal(readPlanSession(kernel, cid).draft?.markdown.includes('TOP_SECRET_PLAN_KEY'), false)
    assert.match(readPlanSession(kernel, cid).draft?.markdown ?? '', /\[REDACTED\]/)
    assert.equal((await kernel.artifacts.list(cid)).length, 0)

    // 3) plan_propose -> cancelled (stays planning, no artifact)
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v1 again' }),
      () => fauxAssistantMessage('Cancelled cleanly.'),
    ])
    await kernel.conversations.submitInput(cid, 'propose again for cancel')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const askCancel = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.cancelAsk(askCancel.id, 'cancelled')
    await kernel.conversations.waitForIdle(cid)
    assert.equal(readPlanSession(kernel, cid).mode, 'planning')
    assert.equal((await kernel.artifacts.list(cid)).length, 0)

    // 4) plan_propose -> Composer new human message supersedes pending ask (stays planning, no artifact)
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v1 before composer steer' }),
      (context) => {
        const serialized = JSON.stringify(context.messages)
        assert.match(serialized, /superseded/i)
        assert.match(serialized, /Also add circuit breaker/)
        return fauxAssistantMessage('Incorporated composer steer in planning mode.')
      },
    ])
    await kernel.conversations.submitInput(cid, 'propose before composer message')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const askSupersedeId = kernel.asks.listAsks('pending')[0]!.id
    await kernel.conversations.submitInput(cid, 'Also add circuit breaker', { origin: 'human' })
    await kernel.conversations.waitForIdle(cid)

    assert.equal(kernel.asks.listAsks('superseded').some((a) => a.id === askSupersedeId), true)
    assert.equal(readPlanSession(kernel, cid).mode, 'planning')
    assert.equal(readPlanSession(kernel, cid).awaitingApproval, false)
    assert.equal((await kernel.artifacts.list(cid)).length, 0)
    const detailAfterSuper = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
    const superToolResult = detailAfterSuper.entries
      .filter((e) => e.kind === 'pi.tool-result')
      .map((e) => (e.model?.[0] as { details?: { outcome?: string } } | undefined)?.details?.outcome)
      .filter(Boolean)
    assert.ok(superToolResult.includes('superseded'))

    // 5) plan_propose -> approve (switches to normal, creates plan-v1.md, restores full tools next turn)
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Ready for plain approval' }),
      () => fauxAssistantMessage('Approved without handoff.'),
    ])
    await kernel.conversations.submitInput(cid, 'propose for plain approve')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const askApprove = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.answerAsk(askApprove.id, { decision: 'approve' }, askApprove.expectedStateSeq)
    await kernel.conversations.waitForIdle(cid)

    const sessionAfterApprove = readPlanSession(kernel, cid)
    assert.equal(sessionAfterApprove.mode, 'normal')
    assert.equal(sessionAfterApprove.approved?.artifactName, 'plan-v1.md')
    assert.equal(sessionAfterApprove.approved?.handoffUsed, false)
    const artifactsV1 = await kernel.artifacts.list(cid)
    assert.equal(artifactsV1.length, 1)
    assert.equal(artifactsV1[0]!.name, 'plan-v1.md')
    const v1Bytes = Buffer.from(await kernel.artifacts.readBuffer(artifactsV1[0]!.id))
    assert.equal(v1Bytes.toString('utf8'), '# Cache Plan\n1. Add key [REDACTED]\n2. Verify')

    // Next turn has full tools restored
    const restoredReqs: CapturedTurnRequest[] = []
    env.faux.setResponses([captureRequest(restoredReqs, 'tools restored')])
    await kernel.conversations.submitInput(cid, 'verify tools restored')
    await kernel.conversations.waitForIdle(cid)
    assert.equal(restoredReqs[0]!.toolNames.includes('write'), true)
    assert.equal(restoredReqs[0]!.toolNames.includes('edit'), true)
    assert.equal(restoredReqs[0]!.toolNames.includes('subagent'), true)
    assert.equal(restoredReqs[0]!.toolNames.includes(PLAN_TOOL_SAVE), false)
    assert.equal(restoredReqs[0]!.sectionsById[PLAN_MODE_SECTION_ID], undefined)

    // 6) approve_handoff -> in-place pi.reset + immediate continuation on current model
    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })
    const seqBeforeHandoff = kernel.conversations.getConversation(cid).completionSeq
    const handoffReqs: CapturedTurnRequest[] = []
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Cache Rollout v2', markdown: '# v2\nExecute cache rollout cleanly.', }),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v2 for handoff' }),
      captureRequest(handoffReqs, 'Executed on fresh handoff context.'),
    ])
    await kernel.conversations.submitInput(cid, 'save v2 and propose handoff')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const askHandoff = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.answerAsk(
      askHandoff.id,
      { decision: 'approve_handoff', feedback: 'Focus on step 1 first' },
      askHandoff.expectedStateSeq,
    )
    await kernel.conversations.waitForIdle(cid)

    assert.equal(kernel.conversations.getConversation(cid).completionSeq, seqBeforeHandoff + 1)
    assert.equal(await kernel.conversations.getLastAssistantText(cid), 'Executed on fresh handoff context.')
    assert.equal(handoffReqs.length, 1)
    assert.equal(handoffReqs[0]!.modelId, 'faux/faux-1')
    const handoffNonSys = handoffReqs[0]!.messages.filter((m) => m.role !== 'system')
    assert.equal(handoffNonSys.length, 1)
    assert.equal(handoffNonSys[0]!.role, 'user')
    assert.match(String(handoffNonSys[0]!.content), /Approved Plan v2: Cache Rollout v2/)
    assert.match(String(handoffNonSys[0]!.content), /Focus on step 1 first/)
    assert.equal(readPlanSession(kernel, cid).mode, 'normal')
    assert.equal(readPlanSession(kernel, cid).approved?.handoffUsed, true)
    assert.equal(readPlanSession(kernel, cid).approved?.artifactName, 'plan-v2.md')

    // 7) decision: 'approve_handoff' + executionModel: 'tier/coder' -> switches to tier/coder (faux/coder) & runs immediate handoff on coder
    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })
    const modelHandoffReqs: CapturedTurnRequest[] = []
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE,
          { title: 'Coder Implementation Plan', markdown: '# v3\nImplement with tier/coder.', },
        ),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v3 for coder tier handoff' }),
      captureRequest(modelHandoffReqs, 'Executed on coder model.'),
    ])
    await kernel.conversations.submitInput(cid, 'save v3 and handoff to coder')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const askModelHandoff = kernel.asks.listAsks('pending')[0]!
    assert.equal(askModelHandoff.fields.find((f) => f.name === 'executionModel')?.defaultValue, 'tier/coder')
    await kernel.asks.answerAsk(
      askModelHandoff.id,
      { decision: 'approve_handoff', executionModel: 'tier/coder', feedback: 'Proceed with coder tier' },
      askModelHandoff.expectedStateSeq,
    )
    await kernel.conversations.waitForIdle(cid)

    assert.equal(modelHandoffReqs.length, 1)
    assert.equal(modelHandoffReqs[0]!.modelId, 'faux/coder')
    // setConversationRuntimeModel(..., { resetOnRunEnd: true }) auto-restores baseline after run settles without mutating modelOverride
    assert.equal(kernel.conversations.getConversation(cid).modelOverride, undefined)
    assert.equal(kernel.conversations.getConversation(cid).runtimeModelOverride, undefined)
    assert.equal(await kernel.conversations.getLastAssistantText(cid), 'Executed on coder model.')
    assert.equal(readPlanSession(kernel, cid).mode, 'normal')
    assert.equal(readPlanSession(kernel, cid).approved?.executionModel, 'tier/coder')
    assert.equal(readPlanSession(kernel, cid).approved?.artifactName, 'plan-v3.md')
    const detailV3 = await kernel.conversations.getConversationDetail(cid, { limit: 60 })
    const lastReset = [...detailV3.entries].reverse().find((e) => e.kind === 'pi.reset')
    assert.ok(lastReset !== undefined)
    assert.match(JSON.stringify(lastReset.model), /Execution Model: tier\/coder/)
  } finally {
    disposeSecret()
  }
})

// ---------------------------------------------------------------------------
// T6: Disabled model (409 model_disabled) & missing tier (404 model_tier_not_found)
// ---------------------------------------------------------------------------

test('T6: approve_handoff with disabled model or missing tier fails honestly, stays planning, and creates no artifact', async () => {
  const env = sharedEnv
  const { kernel } = env.app
  try {
    await kernel.models.setDisabledModels('faux', ['disabled-target'])
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: 'faux/disabled-target' })

    const conv = await kernel.conversations.createConversation({ title: 'Model error safety' })
    const cid = conv.id
    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })

    let sawDisabledError = ''
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Disabled Check', markdown: '# Plan\n1. Test' }),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose with disabled model' }),
      (context) => {
        sawDisabledError = JSON.stringify(context.messages)
        return fauxAssistantMessage('Saw disabled model error, staying in planning.')
      },
    ])
    await kernel.conversations.submitInput(cid, 'propose disabled model')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const ask1 = kernel.asks.listAsks('pending')[0]!
    assert.equal(ask1.fields.find((f) => f.name === 'executionModel')?.defaultValue, 'faux/disabled-target')
    await kernel.asks.answerAsk(
      ask1.id,
      { decision: 'approve_handoff', executionModel: 'faux/disabled-target' },
      ask1.expectedStateSeq,
    )
    await kernel.conversations.waitForIdle(cid)

    assert.match(sawDisabledError, /disabled/i)
    assert.equal(readPlanSession(kernel, cid).mode, 'planning')
    assert.equal(kernel.conversations.getConversation(cid).model, 'faux/faux-1')
    assert.equal((await kernel.artifacts.list(cid)).length, 0)
    const detail1 = await kernel.conversations.getConversationDetail(cid, { limit: 40 })
    assert.equal(detail1.entries.some((e) => e.kind === 'pi.reset'), false)

    // Missing tier: tier/missing -> stays planning, returns isError, no artifact, no fallback
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: 'tier/missing' })
    let sawMissingTierError = ''
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose with missing tier' }),
      (context) => {
        sawMissingTierError = JSON.stringify(context.messages)
        return fauxAssistantMessage('Saw missing tier error, staying in planning.')
      },
    ])
    await kernel.conversations.submitInput(cid, 'propose missing tier')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const ask2 = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.answerAsk(
      ask2.id,
      { decision: 'approve_handoff', executionModel: 'tier/missing' },
      ask2.expectedStateSeq,
    )
    await kernel.conversations.waitForIdle(cid)

    assert.match(sawMissingTierError, /tier|not found/i)
    assert.equal(readPlanSession(kernel, cid).mode, 'planning')
    assert.equal(kernel.conversations.getConversation(cid).model, 'faux/faux-1')
    assert.equal((await kernel.artifacts.list(cid)).length, 0)
    const detail2 = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
    assert.equal(detail2.entries.some((e) => e.kind === 'pi.reset'), false)
    const proposeMetas = detail2.entries
      .filter((e) => e.kind === 'pi.tool-result')
      .map((e) => e.model?.[0] as { isError?: boolean; details?: { kind?: string; outcome?: string } } | undefined)
      .filter((m) => m?.details?.kind === 'propose')
    assert.equal(proposeMetas.length, 2)
    assert.ok(proposeMetas.every((m) => m?.isError === true && m?.details?.outcome === 'error'))
  } finally {
    await kernel.models.setDisabledModels('faux', [])
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: '' })
  }
})

// ---------------------------------------------------------------------------
// T7: Abort, set_mode/toggle cancelAsk, liveTasks 409, restart reconcile(), inUse 409 & --force disable/re-enable
// ---------------------------------------------------------------------------

test('T7: pending ask abort, set_mode/toggle cancellation, disable 409 gates, restart reconcile(), force-disable & re-enable', async () => {
  const dataDir = await makeTempDir('helmx-plan-t7-')
  let activeRuntime: Awaited<ReturnType<typeof openMinimalRuntime>> | undefined
  try {
    const rt1 = await openMinimalRuntime(
      [createWorkflowPlugin(), createPlanPlugin()],
      { dataDir, fauxOptions: { models: [{ id: 'faux-1' }] } },
    )
    activeRuntime = rt1
    const faux1 = rt1.faux
    const k1 = rt1.kernel
    const conv = await k1.conversations.createConversation({ title: 'Lifecycle test' })
    const cid = conv.id
    await k1.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })

    // (a) Human abort while approval is pending -> cancelAsk releases blocked
    faux1.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Abortable Plan', markdown: '# Step 1\nCheck abort' }),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Pending ask for abort' }),
      () => fauxAssistantMessage('After abort'),
    ])
    await k1.conversations.submitInput(cid, 'propose then abort')
    await waitFor(() => k1.asks.listAsks('pending').length === 1 && k1.conversations.getConversation(cid).status === 'blocked')
    const abortAskId = k1.asks.listAsks('pending')[0]!.id

    await k1.conversations.abortConversation(cid)
    await k1.conversations.waitForIdle(cid)
    assert.equal(k1.conversations.getConversation(cid).pendingAskCount, 0)
    assert.notEqual(k1.conversations.getConversation(cid).status, 'blocked')
    assert.equal(k1.asks.listAsks('cancelled').some((a) => a.id === abortAskId), true)
    assert.equal(readPlanSession(k1, cid).mode, 'planning')
    assert.equal(readPlanSession(k1, cid).awaitingApproval, false)

    // (b) & (c) Pending ask -> disable returns 409 plugin_has_live_tasks (even with force); set_mode('normal') cancels ask & releases blocked
    faux1.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Pending ask for disable & set_mode' }),
      () => fauxAssistantMessage('Exited planning during ask.'),
    ])
    await k1.conversations.submitInput(cid, 'propose for set_mode and disable check')
    await waitFor(() => k1.asks.listAsks('pending').length === 1 && k1.conversations.getConversation(cid).status === 'blocked')
    const modeAskId = k1.asks.listAsks('pending')[0]!.id

    // (c) Disable blocked by liveTasks (even with force: true)
    await assertRejectsCode(() => k1.plugins.disable(PLAN_PLUGIN_ID), 'plugin_has_live_tasks', 409)
    await assertRejectsCode(() => k1.plugins.disable(PLAN_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks', 409)

    // (b) set_mode('normal') cancels pending AskDoc and releases blocked
    const setNormalView = (await k1.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', {
      conversationId: cid,
      mode: 'normal',
    })) as PlanSessionView
    assert.equal(setNormalView.mode, 'normal')
    assert.equal(setNormalView.awaitingApproval, false)
    await k1.conversations.waitForIdle(cid)
    assert.equal(k1.conversations.getConversation(cid).pendingAskCount, 0)
    assert.notEqual(k1.conversations.getConversation(cid).status, 'blocked')
    assert.equal(k1.asks.listAsks('cancelled').some((a) => a.id === modeAskId), true)

    // Verify `toggle` also cancels an active pending ask when toggling off
    await k1.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', { conversationId: cid })
    faux1.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Pending ask for toggle off' }),
      () => fauxAssistantMessage('Toggled off during ask.'),
    ])
    await k1.conversations.submitInput(cid, 'propose for toggle off')
    await waitFor(() => k1.asks.listAsks('pending').length === 1 && k1.conversations.getConversation(cid).status === 'blocked')
    const toggleAskId = k1.asks.listAsks('pending')[0]!.id
    const toggledOff = (await k1.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', {
      conversationId: cid,
    })) as PlanSessionView
    assert.equal(toggledOff.mode, 'normal')
    assert.equal(toggledOff.awaitingApproval, false)
    await k1.conversations.waitForIdle(cid)
    assert.equal(k1.asks.listAsks('cancelled').some((a) => a.id === toggleAskId), true)

    // (d) Seed orphaned pendingAskId in KV + pending AskDoc in SQLite before closing, then restart Hub
    await k1.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })
    const orphanAskId = 'orphan-plan-ask-restart'
    const orphanWaiter = k1.asks.createAsk({
      id: orphanAskId,
      conversationId: cid,
      ownerPluginId: PLAN_PLUGIN_ID,
      title: 'Orphaned Plan Approval',
      expectedStateSeq: k1.conversations.getConversation(cid).stateChangeSeq,
      fields: [
        {
          name: 'decision',
          label: 'Decision',
          type: 'select',
          required: true,
          options: [{ label: 'Approve', value: 'approve' }],
        },
      ],
    })
    void orphanWaiter.catch(() => {})
    await waitFor(() => k1.asks.listAsks('pending').length === 1 && k1.conversations.getConversation(cid).status === 'blocked')
    const existingRecord = JSON.parse(
      k1.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, cid)!,
    ) as PlanConversationRecord
    k1.sessionDocStore.put(
      PLAN_PLUGIN_ID,
      PLAN_RECORD_DOC,
      cid,
      JSON.stringify({ ...existingRecord, pendingAskId: orphanAskId }),
    )
    await k1.sessionDocStore.flush()

    await rt1.close()
    activeRuntime = undefined

    // Simulated Hub restart: reconcile() must supersede orphaned AskDoc & clear pendingAskId
    const rt2 = await openMinimalRuntime(
      [createWorkflowPlugin(), createPlanPlugin()],
      { dataDir, fauxOptions: { models: [{ id: 'faux-1' }] } },
    )
    activeRuntime = rt2
    const faux2 = rt2.faux
    const k2 = rt2.kernel
    assert.equal(k2.asks.listAsks('pending').length, 0)
    assert.equal(k2.asks.listAsks('superseded').some((a) => a.id === orphanAskId), true)
    assert.equal(k2.conversations.getConversation(cid).pendingAskCount, 0)
    assert.notEqual(k2.conversations.getConversation(cid).status, 'blocked')
    assert.deepEqual(readPlanSession(k2, cid).awaitingApproval, false)
    assert.equal(readPlanSession(k2, cid).mode, 'planning')
    assert.equal(readPlanBadges(k2).byConversation[String(cid)]?.tone, 'accent')

    // Idle planning session blocks disable with 409 plugin_in_use; --force disables & restores tools immediately
    await assertRejectsCode(() => k2.plugins.disable(PLAN_PLUGIN_ID), 'plugin_in_use', 409)
    await k2.plugins.disable(PLAN_PLUGIN_ID, { force: true })
    assert.equal(k2.plugins.listUi().some((u) => u.pluginId === PLAN_PLUGIN_ID), false)

    const disabledReqs: CapturedTurnRequest[] = []
    faux2.setResponses([captureRequest(disabledReqs, 'tools restored after force disable')])
    await k2.conversations.submitInput(cid, 'turn while plugin disabled')
    await k2.conversations.waitForIdle(cid)
    assert.equal(disabledReqs[0]!.toolNames.includes('write'), true)
    assert.equal(disabledReqs[0]!.toolNames.includes('edit'), true)
    assert.equal(disabledReqs[0]!.toolNames.includes('subagent'), true)
    assert.equal(disabledReqs[0]!.toolNames.includes(PLAN_TOOL_SAVE), false)
    assert.equal(disabledReqs[0]!.toolNames.includes(PLAN_TOOL_PROPOSE), false)
    assert.equal(disabledReqs[0]!.toolNames.includes('ask_user'), true)
    assert.equal(disabledReqs[0]!.sectionsById[PLAN_MODE_SECTION_ID], undefined)

    // Re-enabling restores planning mode & restricted whitelist
    await k2.plugins.enable(PLAN_PLUGIN_ID)
    assert.equal(
      k2.plugins.listUi().some((u) => u.pluginId === PLAN_PLUGIN_ID && u.surface === 'commandPalette'),
      true,
    )
    const reenabledReqs: CapturedTurnRequest[] = []
    faux2.setResponses([captureRequest(reenabledReqs, 'planning mode restored')])
    await k2.conversations.submitInput(cid, 'turn after re-enable')
    await k2.conversations.waitForIdle(cid)
    assert.equal(reenabledReqs[0]!.toolNames.includes(PLAN_TOOL_SAVE), true)
    assert.equal(reenabledReqs[0]!.toolNames.includes(PLAN_TOOL_PROPOSE), true)
    assert.equal(reenabledReqs[0]!.toolNames.includes('ask_user'), true)
    assert.equal(reenabledReqs[0]!.toolNames.includes('bash'), true)
    assert.equal(reenabledReqs[0]!.toolNames.includes('run_action'), true)
    assert.equal(reenabledReqs[0]!.toolNames.includes('write'), false)
    assert.equal(reenabledReqs[0]!.toolNames.includes('edit'), false)
    assert.equal(reenabledReqs[0]!.toolNames.includes('update_steps'), false)
    assert.ok(typeof reenabledReqs[0]!.sectionsById[PLAN_MODE_SECTION_ID] === 'string')
  } finally {
    await activeRuntime?.close()
    await cleanupDir(dataDir)
  }
})

// ---------------------------------------------------------------------------
// T8: Subagent reads approved plan artifact via read_artifact; parent deletion cleans KV/sessionDoc/badges
// ---------------------------------------------------------------------------

test('T8: spawned subagent reads approved plan artifact via read_artifact and deleting parent cleans KV, sessionDoc, and badges', async () => {
  const env = sharedEnv
  const { kernel } = env.app
    const parent = await kernel.conversations.createConversation({ title: 'Parent with plan artifact' })
    const pid = parent.id

    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: pid, mode: 'planning' })
    const planMarkdown = '# Execution Spec\n1. Update module A\n2. Run verification'
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Execution Spec', markdown: planMarkdown }),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Approve execution spec' }),
      () => fauxAssistantMessage('Plan approved.'),
    ])
    await kernel.conversations.submitInput(pid, 'save and approve plan')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const ask = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.answerAsk(ask.id, { decision: 'approve' }, ask.expectedStateSeq)
    await kernel.conversations.waitForIdle(pid)

    const approved = readPlanSession(kernel, pid).approved
    assert.ok(approved?.artifactId)
    const artifactId = approved.artifactId

    // Parent spawns subagent which reads artifactId via read_artifact
    let childReadText = ''
    env.faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('subagent', {
              label: 'read-plan',
              prompt: `Read the approved plan artifact ${artifactId} using read_artifact.`,
              background: false,
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      () =>
        fauxToolMsg('read_artifact', { id: artifactId }),
      (context) => {
        childReadText = JSON.stringify(context.messages)
        return fauxAssistantMessage('Read approved plan artifact successfully.')
      },
      () => fauxAssistantMessage('Subagent finished reading the plan.'),
    ])

    await kernel.conversations.submitInput(pid, 'delegate reading approved plan to subagent')
    await kernel.conversations.waitForIdle(pid)

    assert.match(childReadText, /Execution Spec/)
    assert.match(childReadText, /Run verification/)
    assert.equal(await kernel.conversations.getLastAssistantText(pid), 'Subagent finished reading the plan.')
    assert.ok(readPlanBadges(kernel).byConversation[String(pid)] !== undefined)
    assert.ok(kernel.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, pid) !== undefined)

    // Deleting parent cleans private sessionDoc, public sessionDoc, and badges
    await kernel.conversations.deleteConversation(pid)
    await waitFor(
      () =>
        kernel.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, pid) === undefined &&
        readPlanBadges(kernel).byConversation[String(pid)] === undefined,
    )
    assert.throws(
      () => kernel.plugins.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, pid),
      (err: unknown) => err instanceof HelmxError && err.status === 404,
    )
})

// ---------------------------------------------------------------------------
// T9: native bash & read-only run_action, kernel ask_user in plan mode, update_draft before approval, and manual /clear resetConversation
// ---------------------------------------------------------------------------

test('T9: native bash & read-only run_action work in plan mode, ask_user clarifies without setting awaitingApproval, update_draft edits before approval, and resetConversation clears plan state', async () => {
  const env = sharedEnv
  const { kernel } = env.app
    const conv = await kernel.conversations.createConversation({ title: 'T9 Plan Enhancements' })
    const cid = conv.id
    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })

    // 1) Native bash (`pwd`) and read-only `run_action` (`discover` & `builtin:plan.get`) execute cleanly during planning mode
    let sawReadOnlyResults = ''
    env.faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('bash', { command: 'pwd' }),
            fauxToolCall('run_action', { discover: true, pluginId: PLAN_PLUGIN_ID }),
            fauxToolCall('run_action', { actionId: 'builtin:plan.get', input: {} }),
          ],
          { stopReason: 'toolUse' },
        ),
      (context) => {
        sawReadOnlyResults = JSON.stringify(context.messages)
        return fauxAssistantMessage('Inspected workspace via native bash and read-only run_action.')
      },
    ])
    await kernel.conversations.submitInput(cid, 'run read-only bash and run_action queries')
    await kernel.conversations.waitForIdle(cid)

    // bash pwd 取证按本机 shell 的 pwd 视图比较（Windows Git Bash/MSYS 按挂载表输出 POSIX 视图，与原生 dataDir 指向同一目录）。
    const dataDirPwdView = await localShellPwd(env.app.kernel, env.dataDir)
    assert.equal(sawReadOnlyResults.includes(dataDirPwdView), true)
    assert.equal(sawReadOnlyResults.includes('builtin:plan.get'), true)
    assert.equal(sawReadOnlyResults.includes('"mode": "planning"') || sawReadOnlyResults.includes('\\"mode\\":\\"planning\\"'), true)
    const detailReadOnly = await kernel.conversations.getConversationDetail(cid, { limit: 30 })
    const toolResults = detailReadOnly.entries
      .filter((e) => e.kind === 'pi.tool-result')
      .map((e) => e.model?.[0] as { toolName?: string; isError?: boolean } | undefined)
    const bashResults = toolResults.filter((m) => m?.toolName === 'bash')
    const actionResults = toolResults.filter((m) => m?.toolName === 'run_action')
    assert.equal(bashResults.length, 1)
    assert.equal(bashResults[0]?.isError, false)
    assert.equal(actionResults.length, 2)
    assert.equal(actionResults[0]?.isError, false)
    assert.equal(actionResults[1]?.isError, false)

    // 2) kernel ask_user inside planning mode: creates question AskDoc with allowCustom without triggering awaitingApproval
    let sawClarificationAnswer = ''
    env.faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('ask_user', {
              title: 'Storage Strategy',
              questions: [
                {
                  id: 'store',
                  question: 'Which persistence layer should the module use?',
                  options: [
                    { value: 'sqlite', label: 'SQLite', description: 'Zero-config embedded DB', recommended: true },
                    { value: 'kv', label: 'Plugin KV', description: 'JSON document namespace' },
                  ],
                },
                {
                  id: 'notes',
                  question: 'Any constraints?',
                  type: 'text',
                  required: false,
                },
              ],
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      (context) => {
        sawClarificationAnswer = JSON.stringify(context.messages)
        return fauxAssistantMessage('Understood, targeting SQLite.')
      },
    ])
    await kernel.conversations.submitInput(cid, 'ask storage strategy')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)

    const clarifyAsk = kernel.asks.listAsks('pending')[0]!
    assert.equal(clarifyAsk.kind, 'question')
    assert.equal(clarifyAsk.fields[0]?.type, 'choice')
    assert.equal(clarifyAsk.fields[0]?.allowCustom, true)
    assert.equal(clarifyAsk.fields[0]?.options?.[0]?.recommended, true)
    assert.equal(clarifyAsk.fields[1]?.name, 'notes')
    assert.equal(clarifyAsk.hint, undefined)
    const clarifySession = readPlanSession(kernel, cid)
    assert.equal(clarifySession.mode, 'planning')
    assert.equal(clarifySession.awaitingApproval, false)

    await kernel.asks.answerAsk(
      clarifyAsk.id,
      { store: 'sqlite', notes: 'Use WAL mode' },
      clarifyAsk.expectedStateSeq,
    )
    await kernel.conversations.waitForIdle(cid)
    assert.equal(readPlanSession(kernel, cid).awaitingApproval, false)
    assert.match(sawClarificationAnswer, /sqlite \(SQLite\)/)
    assert.match(sawClarificationAnswer, /Use WAL mode/)

    // 3) plan_save v1 -> human update_draft -> v2 (with CAS 409 check) -> plan_propose archives edited v2
    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Initial Plan', markdown: '# v1\nInitial steps' }),
      () => fauxAssistantMessage('Saved v1 draft.'),
    ])
    await kernel.conversations.submitInput(cid, 'save v1 draft')
    await kernel.conversations.waitForIdle(cid)
    assert.equal(readPlanSession(kernel, cid).draft?.version, 1)

    await assertRejectsCode(
      () =>
        kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'update_draft', {
          conversationId: cid,
          title: 'Stale',
          markdown: '# Stale',
          expectedVersion: 0,
        }),
      'plan_draft_conflict',
    )

    const editedView = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'update_draft', {
      conversationId: cid,
      title: 'Human Edited Plan',
      markdown: '# Human Edited v2\nExecute carefully',
      expectedVersion: 1,
    })) as PlanSessionView
    assert.equal(editedView.draft?.version, 2)

    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Approve human-edited v2' }),
      () => fauxAssistantMessage('Approved edited v2.'),
    ])
    await kernel.conversations.submitInput(cid, 'propose edited v2')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)
    const proposeEditedAsk = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.answerAsk(
      proposeEditedAsk.id,
      { decision: 'approve', feedback: '' },
      proposeEditedAsk.expectedStateSeq,
    )
    await kernel.conversations.waitForIdle(cid)

    const approvedV2 = readPlanSession(kernel, cid).approved
    assert.equal(approvedV2?.version, 2)
    assert.equal(approvedV2?.artifactName, 'plan-v2.md')
    const artifactBytes = Buffer.from(await kernel.artifacts.readBuffer(approvedV2!.artifactId))
    assert.equal(artifactBytes.toString('utf8'), '# Human Edited v2\nExecute carefully')

    // 4) Manual /clear (resetConversation) emits pi.reset and resets plan state, KV, sessionDoc, and badge
    await kernel.conversations.resetConversation(cid)
    await waitFor(
      () =>
        kernel.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, cid) === undefined &&
        readPlanBadges(kernel).byConversation[String(cid)] === undefined,
    )
    assert.deepEqual(readPlanSession(kernel, cid), { mode: 'normal', awaitingApproval: false })
    const resetView = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'get', {
      conversationId: cid,
    })) as PlanSessionView
    assert.equal(resetView.mode, 'normal')
    assert.equal(resetView.draft, undefined)
    assert.equal(resetView.approved, undefined)
})

// ---------------------------------------------------------------------------
// T9: Managed skill `plan` bootstrap, disable cleanup (zero phantom prompts), and re-enable
// ---------------------------------------------------------------------------

test('T9: builtin:plan bootstraps managed skill plan and removes it cleanly from <available_skills> and load_skill on disable', async () => {
  const dataDir = await makeTempDir('helmx-plan-skill-')
  const env = await openMinimalRuntime([createPlanPlugin()], { dataDir })
  try {
    const { kernel } = env
    const skills = await kernel.skills.list()
    const planSkill = skills.find((s) => s.id === PLAN_SKILL_ID)
    assert.ok(planSkill, 'builtin:plan must bootstrap managed skill plan on startup')
    assert.equal(planSkill.managedByPlugin, PLAN_PLUGIN_ID)

    const skillMd = await kernel.skills.readFile(PLAN_SKILL_ID)
    assert.ok(skillMd.includes('managedByPlugin: builtin:plan'))
    for (const token of [
      'bash',
      'run_action',
      'ask_user',
      PLAN_TOOL_SAVE,
      PLAN_TOOL_PROPOSE,
      'User Review Required',
      '[MODIFY]',
      'Verification Plan',
      'previousDraft',
      'builtin:plan.get',
      'builtin:plan.toggle',
      'builtin:plan.set_mode',
      'builtin:plan.update_draft',
    ]) {
      assert.ok(skillMd.includes(token), `plan SKILL.md must document ${token}`)
    }

    const listAvailableIds = async () =>
      (await kernel.scopedSkills.listAvailableForConversation('assistant', kernel.conversations.getConversation(1))).available.map((s) => s.id)

    assert.ok((await listAvailableIds()).includes(PLAN_SKILL_ID), 'enabled builtin:plan must expose plan in available skills')
    const loaded = await kernel.scopedSkills.loadSkillForConversation(1, { skillId: PLAN_SKILL_ID })
    assert.ok(loaded.text.includes('# Plan Mode'))

    await kernel.plugins.disable(PLAN_PLUGIN_ID)
    assert.equal((await listAvailableIds()).includes(PLAN_SKILL_ID), false, 'disabled builtin:plan must leave zero phantom plan skill')
    await assert.rejects(
      () => kernel.scopedSkills.loadSkillForConversation(1, { skillId: PLAN_SKILL_ID }),
      (err: unknown) => err instanceof HelmxError && err.code === 'skill_not_available' && err.status === 403,
    )

    await kernel.plugins.enable(PLAN_PLUGIN_ID)
    assert.ok((await listAvailableIds()).includes(PLAN_SKILL_ID), 're-enabled builtin:plan must restore plan in available skills')
  } finally {
    await env.close()
    await cleanupDir(dataDir)
  }
})

test('T10: idempotent plan_save and anchored previousDraft baseline persist cleanly across propose -> revise -> multi-save -> approve', async () => {
  const env = sharedEnv
  const { kernel } = env.app
    const conv = await kernel.conversations.createConversation({ title: 'T10 Revision Diff' })
    const cid = conv.id
    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })

    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Rollout', markdown: '# v1\nStep 1' }),
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Rollout', markdown: '# v1\nStep 1' }),
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Rollout v2', markdown: '# v2\nStep 1\nStep 2' }),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v2' }),
      () => fauxAssistantMessage('Awaiting revision.'),
    ])
    await kernel.conversations.submitInput(cid, 'draft v1, duplicate, save v2, propose')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)

    const duringAsk = readPlanSession(kernel, cid) as PlanSessionView & Record<string, unknown>
    assert.equal(duringAsk.draft?.version, 2)
    assert.equal(duringAsk.previousDraft?.version, 1)
    assert.equal('lastProposedVersion' in duringAsk, false)

    const ask = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.answerAsk(ask.id, { decision: 'revise', feedback: 'Add step 3' }, ask.expectedStateSeq)
    await kernel.conversations.waitForIdle(cid)

    env.faux.setResponses([
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Rollout v3', markdown: '# v3\nStep 1\nStep 2\nStep 3a' }),
      () =>
        fauxToolMsg(PLAN_TOOL_SAVE, { title: 'Rollout v4', markdown: '# v4\nStep 1\nStep 2\nStep 3b' }),
      () =>
        fauxToolMsg(PLAN_TOOL_PROPOSE, { summary: 'Propose v4' }),
      () => fauxAssistantMessage('Approved v4.'),
    ])
    await kernel.conversations.submitInput(cid, 'revise across v3 and v4 then propose')
    await waitFor(() => kernel.asks.listAsks('pending').length === 1)

    const beforeApprove = readPlanSession(kernel, cid)
    assert.equal(beforeApprove.draft?.version, 4)
    assert.equal(beforeApprove.previousDraft?.version, 2)

    const ask2 = kernel.asks.listAsks('pending')[0]!
    await kernel.asks.answerAsk(ask2.id, { decision: 'approve' }, ask2.expectedStateSeq)
    await kernel.conversations.waitForIdle(cid)

    const afterApprove = readPlanSession(kernel, cid)
    assert.equal(afterApprove.mode, 'normal')
    assert.equal(afterApprove.draft?.version, 4)
    assert.equal(afterApprove.previousDraft?.version, 2)
    assert.equal(afterApprove.approved?.version, 4)
})

test('T11: planning mode rejects non-idempotent run_action calls while preserving discover/describe, builtin:plan.get, 8-tool whitelist, and HTTP/CLI mode switches', async () => {
  const { kernel } = sharedEnv.app
  assert.equal(PLAN_MODE_TOOL_WHITELIST.size, 8)
  assert.equal(PLAN_MODE_TOOL_WHITELIST.has('run_action'), true)

  const conv = await kernel.conversations.createConversation({ title: 'T11 Action Guard' })
  const cid = conv.id
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: cid, mode: 'planning' })

  const jobsBefore = (await kernel.plugins.invokeAction('builtin:triggers', 'cron_list', {})) as { jobs: unknown[] }
  const seenToolResults: Array<{ isError?: boolean; text: string }> = []

  sharedEnv.faux.setResponses([
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall('run_action', { discover: true, pluginId: PLAN_PLUGIN_ID }),
          fauxToolCall('run_action', { actionId: 'builtin:plan.set_mode', describe: true }),
          fauxToolCall('run_action', { actionId: 'builtin:plan.get', input: {} }),
          fauxToolCall('run_action', { actionId: 'builtin:plan.set_mode', input: { mode: 'normal' } }),
          fauxToolCall('run_action', {
            actionId: 'builtin:triggers.cron_create',
            input: { id: 'probe-cron-job', schedule: '0 * * * *', text: 'probe-write-in-plan' },
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    (context) => {
      for (const msg of context.messages) {
        if (msg.role === 'toolResult' && msg.toolName === 'run_action') {
          seenToolResults.push({
            isError: msg.isError,
            text: JSON.stringify(msg.content),
          })
        }
      }
      return fauxAssistantMessage('Verified read-only run_action guard.')
    },
  ])

  await kernel.conversations.submitInput(cid, 'exercise run_action guard in planning mode')
  await kernel.conversations.waitForIdle(cid)

  assert.equal(seenToolResults.length, 5)
  assert.equal(seenToolResults[0]?.isError, false)
  assert.ok(seenToolResults[0]!.text.includes('builtin:plan.get'))
  assert.equal(seenToolResults[1]?.isError, false)
  assert.ok(seenToolResults[1]!.text.includes('set_mode'))
  assert.equal(seenToolResults[2]?.isError, false)
  assert.ok(seenToolResults[2]!.text.includes('planning'))

  assert.equal(seenToolResults[3]?.isError, true)
  assert.ok(seenToolResults[3]!.text.includes("Cannot execute non-idempotent action 'builtin:plan.set_mode' via run_action"))
  assert.equal(seenToolResults[4]?.isError, true)
  assert.ok(
    seenToolResults[4]!.text.includes("Cannot execute non-idempotent action 'builtin:triggers.cron_create' via run_action"),
  )

  assert.equal(readPlanSession(kernel, cid).mode, 'planning')
  const jobsAfter = (await kernel.plugins.invokeAction('builtin:triggers', 'cron_list', {})) as { jobs: unknown[] }
  assert.equal(jobsAfter.jobs.length, jobsBefore.jobs.length)

  // HTTP/CLI invokeAction path remains unblocked in planning mode.
  const toggledToNormal = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', {
    conversationId: cid,
  })) as PlanSessionView
  assert.equal(toggledToNormal.mode, 'normal')
  const setToPlan = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', {
    conversationId: cid,
    mode: 'planning',
  })) as PlanSessionView
  assert.equal(setToPlan.mode, 'planning')
  const toggledBackNormal = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'toggle', {
    conversationId: cid,
  })) as PlanSessionView
  assert.equal(toggledBackNormal.mode, 'normal')

  // Outside planning mode, non-idempotent run_action executes normally.
  const normalActionResults: Array<{ isError?: boolean; text: string }> = []
  sharedEnv.faux.setResponses([
    () =>
      fauxToolMsg('run_action', { actionId: 'builtin:plan.set_mode', input: { mode: 'planning' } }),
    (context) => {
      const lastUserIdx = context.messages.findLastIndex((m) => m.role === 'user')
      for (const msg of context.messages.slice(lastUserIdx + 1)) {
        if (msg.role === 'toolResult' && msg.toolName === 'run_action') {
          normalActionResults.push({
            isError: msg.isError,
            text: JSON.stringify(msg.content),
          })
        }
      }
      return fauxAssistantMessage('Entered planning mode via run_action.')
    },
  ])

  await kernel.conversations.submitInput(cid, 'switch to planning via run_action from normal mode')
  await kernel.conversations.waitForIdle(cid)

  assert.equal(normalActionResults.length, 1)
  assert.equal(normalActionResults[0]?.isError, false)
  assert.equal(readPlanSession(kernel, cid).mode, 'planning')
})

// ---------------------------------------------------------------------------
// T9: Cross-profile plan_propose approve_handoff & standalone builtin:plan.handoff
// ---------------------------------------------------------------------------

test('T9: cross-profile approve_handoff and standalone builtin:plan.handoff route via resolveSpawnTarget with honest node_offline fast-fail', async () => {
  const { kernel } = sharedEnv.app
  try {
    await kernel.profiles.save({
      id: 'reviewer',
      name: 'Reviewer',
      system: 'Independent code reviewer.',
    })
    await kernel.profiles.save({
      id: 'remote-offline',
      name: 'Remote Offline',
      nodeId: 'offline-node-1',
      cwd: '/remote/repo',
      system: 'Remote worker on offline node.',
    })
    await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', {
      id: 'coder',
      model: 'faux/coder',
      description: 'Execution coder tier',
    })
    await kernel.models.setDisabledModels('faux', ['disabled-target'])
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: '' })

  // 1) Cross-profile plan_propose approve_handoff:
  //    First answer fails on disabled model -> stays in planning, zero artifacts, zero new conversations;
  //    Second answer succeeds -> archives plan-v1.md on A, creates top-level human B under 'reviewer' with faux/coder,
  //    submits self-contained prompt into B, exits planning on A without pi.reset, records handoffConversationId.
  const convA = await kernel.conversations.createConversation({ title: 'Cross-profile plan source' })
  const countBefore = kernel.conversations.listConversations({}).length

  const captured: CapturedTurnRequest[] = []
  sharedEnv.faux.setResponses([
    () =>
      fauxAssistantMessage(
        [
          fauxToolCall(PLAN_TOOL_SAVE, {
            title: 'Audit Auth Flow',
            markdown: '## Goal\nAudit token verification.\n\n## Proposed Changes\n- Check expiry bounds.',
          }),
        ],
        { stopReason: 'toolUse' },
      ),
    () => fauxAssistantMessage([fauxToolCall(PLAN_TOOL_PROPOSE, { summary: 'Audit auth flow plan' })], { stopReason: 'toolUse' }),
    // After failed cross-profile model validation, model re-proposes cleanly
    () => fauxAssistantMessage([fauxToolCall(PLAN_TOOL_PROPOSE, { summary: 'Retry with coder tier' })], { stopReason: 'toolUse' }),
    captureRequest(captured, 'Plan handed off to reviewer conversation.'),
    // Next turn runs inside the newly created conversation B!
    captureRequest(captured, 'Reviewer execution complete.'),
  ])

  await kernel.conversations.submitInput(convA.id, '/plan audit auth flow', { origin: 'human' })

  await waitFor(() => kernel.asks.listPendingByConversation(convA.id).length === 1, { timeoutMs: 10_000 })
  const askFail = kernel.asks.listPendingByConversation(convA.id)[0]!
  const profileField = askFail.fields.find((f) => f.name === 'executionProfileId')
  assert.ok(profileField && profileField.type === 'select')
  assert.equal(profileField.defaultValue, 'assistant')
  assert.ok(profileField.options?.some((o) => o.value === 'reviewer'))

  // Fail with disabled executionModel -> must stay in planning with no artifact or new conversation
  await kernel.asks.answerAsk(
    askFail.id,
    { decision: 'approve_handoff', executionProfileId: 'reviewer', executionModel: 'faux/disabled-target' },
    askFail.expectedStateSeq,
  )

  await waitFor(() => kernel.asks.listPendingByConversation(convA.id).length === 1, { timeoutMs: 10_000 })
  assert.equal(readPlanSession(kernel, convA.id).mode, 'planning')
  assert.equal((await kernel.artifacts.list(convA.id)).length, 0)
  assert.equal(kernel.conversations.listConversations({}).length, countBefore)

  // Succeed with reviewer + tier/coder
  const askOk = kernel.asks.listPendingByConversation(convA.id)[0]!
  await kernel.asks.answerAsk(
    askOk.id,
    {
      decision: 'approve_handoff',
      executionProfileId: 'reviewer',
      executionModel: 'tier/coder',
      feedback: 'Verify edge cases first',
    },
    askOk.expectedStateSeq,
  )

  await kernel.conversations.waitForIdle(convA.id)
  const sessionA = readPlanSession(kernel, convA.id)
  assert.equal(sessionA.mode, 'normal')
  assert.equal(sessionA.approved?.handoffUsed, true)
  assert.equal(sessionA.approved?.executionProfileId, 'reviewer')
  assert.equal(sessionA.approved?.executionModel, 'tier/coder')
  const convBId = sessionA.approved?.handoffConversationId
  assert.ok(typeof convBId === 'number' && convBId !== convA.id)

  await kernel.conversations.waitForIdle(convBId)
  const convB = kernel.conversations.getConversation(convBId)
  assert.equal(convB.profileId, 'reviewer')
  assert.equal(convB.ownedBy, 'human')
  assert.equal(convB.parentConversationId, undefined)
  assert.equal(convB.model, 'faux/coder')

  // Source conversation A was NOT reset (zero pi.reset entries) and has plan-v1.md archived
  const detailA = await kernel.conversations.getConversationDetail(convA.id)
  assert.equal(detailA.entries.some((e) => e.kind === 'pi.reset'), false)
  const artifactsA = await kernel.artifacts.list(convA.id)
  assert.equal(artifactsA.length, 1)
  assert.equal(artifactsA[0]!.name, 'plan-v1.md')

  // Conversation B received the self-contained plan prompt referencing conversation:A & plan-v1.md
  const reqB = captured.find((r) => r.modelId === 'faux/coder')
  assert.ok(reqB !== undefined, 'expected conversation B turn on faux/coder')
  const reqBText = JSON.stringify(reqB.messages)
  assert.ok(reqBText.includes(`conversation:${convA.id}`))
  assert.ok(reqBText.includes('plan-v1.md'))
  assert.ok(reqBText.includes('Audit token verification.'))
  assert.ok(reqBText.includes('Verify edge cases first'))

  // 2) Standalone builtin:plan.handoff without plan -> neutral anti-sycophancy <upstream_context>
  //    (zero extra LLM calls during handoff, never injects role: 'assistant' upstream messages)
  const convTurns = await kernel.conversations.createConversation({ title: 'Cache investigation' })
  sharedEnv.faux.setResponses([fauxAssistantMessage('Cache might be stale under load.')])
  await kernel.conversations.submitInput(convTurns.id, 'Why did cache miss spike?')
  await kernel.conversations.waitForIdle(convTurns.id)

  // Offline remote profile fails fast with 409 node_offline and creates zero conversations
  const beforeOfflineCount = kernel.conversations.listConversations({}).length
  await assertRejectsCode(
    () =>
      kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF, {
        conversationId: convTurns.id,
        profileId: 'remote-offline',
      }),
    'node_offline',
    409,
  )
  assert.equal(kernel.conversations.listConversations({}).length, beforeOfflineCount)

  const handoffReqs: CapturedTurnRequest[] = []
  sharedEnv.faux.setResponses([captureRequest(handoffReqs, 'Independent review started.')])
  const handoffRes = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF, {
    conversationId: convTurns.id,
    args: '@reviewer Check concurrency assumptions',
  })) as PlanHandoffResult

  assert.equal(handoffRes.profileId, 'reviewer')
  assert.equal(handoffRes.nodeId, 'local')
  assert.equal(handoffRes.sourceConversationId, convTurns.id)
  assert.ok(handoffRes.conversationId !== convTurns.id)

  await kernel.conversations.waitForIdle(handoffRes.conversationId)
  assert.equal(handoffReqs.length, 1, 'handoff must execute zero extra LLM summarization calls')
  const targetMessages = handoffReqs[0]!.messages
  assert.equal(
    targetMessages.some((m) => m.role === 'assistant'),
    false,
    'upstream context must NEVER be fed as role: assistant',
  )
  const targetPromptJson = JSON.stringify(targetMessages)
  assert.ok(targetPromptJson.includes('<upstream_context'))
  assert.ok(targetPromptJson.includes('Why did cache miss spike?'))
  assert.ok(targetPromptJson.includes('Cache might be stale under load.'))
  assert.ok(targetPromptJson.includes('Check concurrency assumptions'))
  assert.ok(targetPromptJson.includes('unverified observations'))

  // 3) Standalone builtin:plan.handoff when active plan draft exists -> hands off plan markdown + model + thinkingLevel
  const convPlanHandoff = await kernel.conversations.createConversation({ title: 'Draft handoff source' })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: convPlanHandoff.id, mode: 'planning' })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'update_draft', {
    conversationId: convPlanHandoff.id,
    title: 'Migrate Session Store',
    markdown: '## Goal\nMigrate session storage atomically.',
  })
  const planHandoffReqs: CapturedTurnRequest[] = []
  sharedEnv.faux.setResponses([captureRequest(planHandoffReqs, 'Plan draft handoff received.')])
  const planHandoffRes = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, PLAN_ACTION_HANDOFF, {
    conversationId: convPlanHandoff.id,
    profileId: 'reviewer',
    model: 'tier/coder',
    thinkingLevel: 'high',
    note: 'Focus on transaction boundaries',
  })) as PlanHandoffResult
  await kernel.conversations.waitForIdle(planHandoffRes.conversationId)
  const targetPlanConv = kernel.conversations.getConversation(planHandoffRes.conversationId)
  assert.equal(targetPlanConv.profileId, 'reviewer')
  assert.equal(targetPlanConv.ownedBy, 'human')
  assert.equal(targetPlanConv.model, 'faux/coder')
  assert.equal(planHandoffReqs.length, 1)
  assert.equal(planHandoffReqs[0]!.modelId, 'faux/coder')
  const planPromptJson = JSON.stringify(planHandoffReqs[0]!.messages)
  assert.ok(planPromptJson.includes('Migrate session storage atomically.'))
  assert.ok(planPromptJson.includes('Focus on transaction boundaries'))
  assert.ok(planPromptJson.includes(`conversation:${convPlanHandoff.id}`))
  } finally {
    await kernel.models.setDisabledModels('faux', [])
    await kernel.plugins.setConfig(PLAN_PLUGIN_ID, { executionModel: '' })
    await kernel.profiles.delete('remote-offline').catch(() => {})
  }
})

test('T10: Profile.restrictToCwd blocks agent/process handoff to outside profile while allowing human /handoff and plan_propose approval', async () => {
  const { kernel } = sharedEnv.app
  const restrictedDir = join(sharedEnv.dataDir, 'restricted-notes')
  const projectDir = join(sharedEnv.dataDir, 'external-project')
  mkdirSync(restrictedDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  await kernel.profiles.save({
    id: 'restricted-notes',
    name: 'Restricted Notes',
    cwd: restrictedDir,
    restrictToCwd: true,
    system: 'Restricted notes profile.',
  })
  await kernel.profiles.save({
    id: 'external-coder',
    name: 'External Coder',
    cwd: projectDir,
    system: 'External project coder profile.',
  })

  try {
    const sourceConv = await kernel.conversations.createConversation({
      title: 'Restricted source',
      profileId: 'restricted-notes',
      cwd: restrictedDir,
    })
    sharedEnv.faux.setResponses([fauxAssistantMessage('Captured notes about the bug.')])
    await kernel.conversations.submitInput(sourceConv.id, 'Log bug context')
    await kernel.conversations.waitForIdle(sourceConv.id)

    const countBefore = kernel.conversations.listConversations({}).length

    // 1) Agent run_action handoff from restricted profile to outside profile -> 403 path_outside_workspace + /handoff hint
    await assert.rejects(
      () =>
        kernel.plugins.invokeAction(
          PLAN_PLUGIN_ID,
          PLAN_ACTION_HANDOFF,
          { profileId: 'external-coder', note: 'Fix bug' },
          { conversationId: sourceConv.id },
          { surface: 'run_action' },
        ),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'path_outside_workspace' &&
        err.status === 403 &&
        err.message.includes('/handoff @external-coder'),
    )
    // 2) Process-token HTTP handoff from restricted profile -> 403 path_outside_workspace
    await assert.rejects(
      () =>
        kernel.plugins.invokeAction(
          PLAN_PLUGIN_ID,
          PLAN_ACTION_HANDOFF,
          { conversationId: sourceConv.id, profileId: 'external-coder', note: 'Fix bug' },
          { conversationId: sourceConv.id },
          { surface: 'http', authKind: 'process' },
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403,
    )
    assert.equal(kernel.conversations.listConversations({}).length, countBefore, 'rejected agent/process handoffs create zero conversations')

    // 3) Human Web UI /handoff (authKind: 'user') succeeds even when source profile sets restrictToCwd: true
    const humanHandoffReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([captureRequest(humanHandoffReqs, 'External coder took over.')])
    const humanRes = (await kernel.plugins.invokeAction(
      PLAN_PLUGIN_ID,
      PLAN_ACTION_HANDOFF,
      { conversationId: sourceConv.id, args: '@external-coder Take over fix' },
      { conversationId: sourceConv.id },
      { surface: 'http', authKind: 'user' },
    )) as PlanHandoffResult
    await kernel.conversations.waitForIdle(humanRes.conversationId)
    assert.equal(humanRes.profileId, 'external-coder')
    assert.equal(humanRes.cwd, projectDir)
    assert.equal(humanHandoffReqs.length, 1)

    // 4) Human plan_propose approve_handoff to outside profile also succeeds from a restrictToCwd source profile
    const planSource = await kernel.conversations.createConversation({
      title: 'Restricted plan source',
      profileId: 'restricted-notes',
      cwd: restrictedDir,
    })
    await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: planSource.id, mode: 'planning' })
    const proposeReqs: CapturedTurnRequest[] = []
    sharedEnv.faux.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall(PLAN_TOOL_SAVE, { title: 'Cross-dir Fix', markdown: '## Goal\nFix issue in external project.' })],
          { stopReason: 'toolUse' },
        ),
      () =>
        fauxAssistantMessage([fauxToolCall(PLAN_TOOL_PROPOSE, { summary: 'Approve cross-profile handoff.' })], {
          stopReason: 'toolUse',
        }),
      captureRequest(proposeReqs, 'Plan handed off.'),
      captureRequest(proposeReqs, 'Executing approved plan in external project.'),
    ])
    await kernel.conversations.submitInput(planSource.id, 'Draft and propose fix')
    await waitFor(() => kernel.asks.listPendingByConversation(planSource.id).length === 1, { timeoutMs: 10_000 })
    const ask = kernel.asks.listPendingByConversation(planSource.id)[0]!
    await kernel.asks.answerAsk(
      ask.id,
      {
        decision: 'approve_handoff',
        executionProfileId: 'external-coder',
        feedback: 'Run full test suite',
      },
      ask.expectedStateSeq,
    )
    await kernel.conversations.waitForIdle(planSource.id)
    const view = (await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'get', {
      conversationId: planSource.id,
    })) as PlanSessionView
    assert.ok(view.approved?.handoffConversationId !== undefined)
    await kernel.conversations.waitForIdle(view.approved!.handoffConversationId!)
    const targetConv = kernel.conversations.getConversation(view.approved!.handoffConversationId!)
    assert.equal(targetConv.profileId, 'external-coder')
    assert.equal(targetConv.cwd, projectDir)
    assert.equal(targetConv.ownedBy, 'human')
  } finally {
    await kernel.profiles.delete('restricted-notes').catch(() => {})
    await kernel.profiles.delete('external-coder').catch(() => {})
  }
})
