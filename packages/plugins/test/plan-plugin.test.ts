/**
 * builtin:plan unit & PluginHost behavior tests:
 * contracts, registration/UI/bilingual copy, actions & scope guard, onInput & onBeforeTurn hooks,
 * plan_save / update_draft / plan_propose flows (CAS, handoff, model switch, rollback),
 * lifecycle (hydration, reconcile, inUse, liveTasks, conversation.deleted, pi.reset, helmx.rewind, stop),
 * and CONVERSATION_ACTION_GUARD_CAPABILITY_ID / HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID enforcement.
 */
import assert from 'node:assert/strict'
import { pluginConfigProperties } from '@helmx/protocol'
import { test, type TestContext } from 'vitest'
import {
  COMPOSER_DOCK_SLOT, COMPOSER_MENU_SLOT, COMPOSER_TOOLBAR_SLOT,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID,
  HelmxError, assertBoundedPresentationMeta, createExternalMcpActionToolResolver, parseNonEmptyLocalizedText, validateActionCliExtensions,
  type ArtifactMetadata, type AskResult, type BeforeTurnHookPayload, type ConversationActionGuardCapability,
  type ConversationDetail, type ConversationEntry, type ConversationSummary, type ExternalAgentContextCapability,
  type LocalizedText, type PluginToolResultEnvelope, type PluginToolSpec, type Profile,
} from '@helmx/protocol'
import { pluginToolResult } from '@helmx/kernel/testing'
import {
  PLAN_ACTION_HANDOFF, PLAN_ACTION_HANDOFF_DRAFT, PLAN_BADGES_DOC, PLAN_COMMAND_ID, PLAN_COMMAND_SLASH, PLAN_HANDOFF_COMMAND_ID,
  PLAN_HANDOFF_COMMAND_SLASH, PLAN_HANDOFF_DRAFT_OUTPUT_SCHEMA, PLAN_HANDOFF_GOAL_MAX_CHARS, PLAN_HANDOFF_MAX_BYTES,
  PLAN_HANDOFF_MATERIAL_MAX_BYTES, PLAN_HANDOFF_MATERIAL_MAX_ENTRIES, PLAN_INPUT_META_KEY, PLAN_MARKDOWN_MAX_BYTES,
  PLAN_MODE_SECTION_ID, PLAN_MODE_TOOL_WHITELIST, PLAN_PANEL_ID, PLAN_PLUGIN_ID, PLAN_RECORD_DOC,
  PLAN_SESSION_DOC, PLAN_SUMMARY_MAX_CHARS, PLAN_TITLE_MAX_CHARS, PLAN_TOOL_META_SCHEMA,
  PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE, asPlanDeletedConversationId, createPlanPlugin,
  hasPlanModeInputMeta, isPlanConversationEligible, parseHandoffSlashArgs, parsePlanSlashInput,
  serializeUpstreamContext, type PlanBadgesDoc, type PlanConversationRecord, type PlanHandoffDraft, type PlanHandoffResult,
  type PlanSessionView,
} from '../src/plan.js'
import {
  HANDOFF_GOAL_DISTILL_SYSTEM_PROMPT, assertHandoffTargetAnchor, extractHandoffCitations, formatHandoffEvidence,
  loadHandoffMaterialEntries, resolveHandoffTitle, selectBoundedHandoffEvidence, stripSelfHandoffCall, validateConfirmedHandoffDraft, validateDistilledBriefing,
} from '../src/plan/handoff.js'
import { parseHandoffDraft } from '../src/plan/client/models.ts'
import { MAX_PLAN_BADGE_ENTRIES, resolveNextPreviousDraft } from '../src/plan/state.js'
import { selectConversationEvidence } from '../src/conversation-evidence.js'
import {
  MemorySessionDocStore, assertRejectsCode, deferred, makeConversationSummary,
  openPluginHostHarness, waitFor, type OpenPluginHostHarnessOptions,
} from './helpers/plugin-test-env.js'
import { COLLABORATION_SCOPE_CAPABILITY_ID, type CollaborationScope, type ScopeProvider } from '../src/collaboration/contracts.js'
import { mixedSourceEntries } from './notes-evidence-samples.js'

const scope = { pluginId: 'builtin:projects', id: 'personal' }

type CompleteTextCall = { conversationId?: number; model?: string; systemPrompt: string; text: string; maxTokens?: number; signal?: AbortSignal }

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
const HAN_RE = /[\u4e00-\u9fff]/
const makeToolSpec = (name: string): PluginToolSpec => ({
  name, description: `Tool ${name}`, inputSchema: { type: 'object', properties: {} }, execute: () => 'ok',
})

type PlanHarnessOptions = Pick<OpenPluginHostHarnessOptions,
  'initialConfig' | 'deferServices' | 'sessionDocs' | 'seedConversations' | 'seedProfiles' | 'onlineNodes' | 'conversationEntries'
> & {
  registerDisabledPluginId?: string
  registerFailedPluginId?: string
  completeText?: (input: CompleteTextCall) => Promise<string>
  getConversationDetail?: (id: number, opts?: { limit?: number; cursor?: string }) => Promise<ConversationDetail>
}

async function openPlanHarness(t: TestContext, options: PlanHarnessOptions = {}) {
  const { registerDisabledPluginId, registerFailedPluginId, completeText: complete, getConversationDetail, ...hostOptions } = options
  const completeTextCalls: CompleteTextCall[] = []
  const project: CollaborationScope = { id: scope.id, workspaces: [] }
  const h = await openPluginHostHarness(t, {
    prefix: 'helmx-plan-unit-',
    ...hostOptions,
    seedConversations: hostOptions.seedConversations ?? [makeConversationSummary({ id: 1, stateChangeSeq: 5 })],
    redact: (text) => text.replaceAll('SECRET_TOKEN', '[REDACTED]'),
    registerGuardedDelivery: true,
    backend: {
      ...(complete && {
        completeText(input: CompleteTextCall) {
          completeTextCalls.push(input)
          return complete(input)
        },
      }),
      ...(getConversationDetail && { getConversationDetail }),
    },
    async beforeRegister(host) {
      if (registerDisabledPluginId) {
        await host.register({ id: registerDisabledPluginId, name: 'Disabled Owner', description: 'Test', version: '0.1.0', definePlugin() {} })
        await host.disable(registerDisabledPluginId)
      }
      if (registerFailedPluginId) {
        const depId = `${registerFailedPluginId}-dep`
        await host.register({ id: depId, name: 'Failed Dep', description: 'Test', version: '0.1.0', definePlugin() {} })
        await host.register({ id: registerFailedPluginId, name: 'Failed Owner', description: 'Test', version: '0.1.0', dependencies: [depId], definePlugin() {} })
        await host.disable(depId, { force: true })
      }
    },
    plugins: [{ id: scope.pluginId, definePlugin(ctx) {
      ctx.provide<ScopeProvider>(COLLABORATION_SCOPE_CAPABILITY_ID, {
        defaultScopeId: scope.id, directoryDoc: 'directory', rootScopeId: () => project.id,
        resolve: () => project, get: id => id === project.id ? project : undefined, exclusive: fn => fn(),
      })
    } }, createPlanPlugin()],
  })
  const propose = (summary: string, conversationId = 1, signal?: AbortSignal) =>
    h.host.executeTool(PLAN_TOOL_PROPOSE, { summary }, { conversationId, ...(signal ? { signal } : {}) }) as Promise<PluginToolResultEnvelope>
  async function pendingProposal(expectedCount: number, ...args: Parameters<typeof propose>) {
    const result = propose(...args)
    await waitFor(() => h.createdAsks.length === expectedCount)
    return { ask: h.createdAsks[expectedCount - 1]!, result }
  }
  const act = <T = PlanSessionView>(action: string, input: Record<string, unknown> = {}, ctx?: { conversationId?: number; signal?: AbortSignal }) =>
    h.host.invokeAction(PLAN_PLUGIN_ID, action, input, ctx) as Promise<T>
  return {
    ...h, act, completeTextCalls, project,
    mode: (mode: PlanSessionView['mode'], conversationId = 1) => act('set_mode', { conversationId, mode }),
    handoff: (input: Record<string, unknown>, ctx?: { conversationId?: number }) => act<PlanHandoffResult>(PLAN_ACTION_HANDOFF, input, ctx),
    draft: (input: Record<string, unknown>, ctx?: { conversationId?: number; signal?: AbortSignal }) =>
      act<PlanHandoffDraft>(PLAN_ACTION_HANDOFF_DRAFT, input, ctx),
    readBadgesDoc: () => h.host.getPublicDoc(PLAN_PLUGIN_ID, PLAN_BADGES_DOC).value as PlanBadgesDoc,
    readSessionDoc: (cid: number) => h.host.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, cid).value as PlanSessionView,
    save: (title: string, markdown: string, conversationId = 1) =>
      h.host.executeTool(PLAN_TOOL_SAVE, { title, markdown }, { conversationId }) as Promise<PluginToolResultEnvelope>,
    propose, pendingProposal,
    async decide(expectedCount: number, summary: string, response: Pick<AskResult, 'decision' | 'answers'>, conversationId = 1) {
      const { ask, result } = await pendingProposal(expectedCount, summary, conversationId)
      h.answerAsk(ask.id!, response)
      return result
    },
  }
}

const seedThreeConvs = (): ConversationSummary[] => [
  makeConversationSummary({ id: 1, stateChangeSeq: 2 }),
  makeConversationSummary({ id: 2, parentConversationId: 1 }),
  makeConversationSummary({ id: 3, ownedBy: 'helmx' }),
]

// 1. Pure contracts & schemas
test('contracts: eligibility, slash parsers, deleted event guard, PLAN_TOOL_META_SCHEMA, and serializeUpstreamContext', () => {
  for (const [conv, expected] of [
    [{ parentConversationId: undefined, ownedBy: undefined }, true],
    [{ parentConversationId: undefined, ownedBy: 'human' as const }, true],
    [{ parentConversationId: 1, ownedBy: 'human' as const }, false],
    [{ parentConversationId: undefined, ownedBy: 'helmx' as const }, true],
  ] as const) assert.equal(isPlanConversationEligible(conv), expected)

  for (const [input, expected] of [
    ['/plan', { matched: true, remainder: '' }],
    ['  /plan   \n  ', { matched: true, remainder: '' }],
    ['/plan  design auth\nwith JWT  ', { matched: true, remainder: 'design auth\nwith JWT' }],
    ['/planner foo', { matched: false }],
    ['hello /plan', { matched: false }],
  ] as const) assert.deepEqual(parsePlanSlashInput(input), expected)

  for (const [args, expected] of [
    ['', {}], ['   ', {}], ['@reviewer', { profileId: 'reviewer' }],
    ['@reviewer  focus on auth\nline 2', { profileId: 'reviewer', goal: 'focus on auth\nline 2' }],
    ['@', {}], ['@ only goal', { goal: 'only goal' }], ['just a goal without profile', { goal: 'just a goal without profile' }],
    // `@` inside the goal (emails, file refs) never names a profile; only a leading `@token` does.
    ['check with @reviewer about a@b.com', { goal: 'check with @reviewer about a@b.com' }],
    ['@reviewer @src/cache.ts is stale', { profileId: 'reviewer', goal: '@src/cache.ts is stale' }],
    ['@@double', { profileId: '@double' }],
  ] as const) assert.deepEqual(parseHandoffSlashArgs(args), expected)

  assert.equal(asPlanDeletedConversationId({ type: 'conversation.deleted', conversationId: 42 }), 42)
  assert.equal(asPlanDeletedConversationId({ type: 'conversation.upsert', conversationId: 42 }), undefined)
  assert.equal(asPlanDeletedConversationId({ type: 'conversation.deleted', conversationId: 0 }), undefined)

  assert.equal(assertBoundedPresentationMeta({ kind: 'save', title: 'Auth Plan', summary: 'v1 · Auth Plan', version: 1, lineCount: 10, charCount: 250 }, { schema: PLAN_TOOL_META_SCHEMA })['kind'], 'save')
  assert.equal(assertBoundedPresentationMeta({ kind: 'propose', title: 'Auth Plan', summary: 'v1 · Auth Plan', version: 1, outcome: 'approved_handoff', artifactId: 'art-1', artifactName: 'plan-v1.md', executionModel: 'tier/strong' }, { schema: PLAN_TOOL_META_SCHEMA })['outcome'], 'approved_handoff')
  assert.throws(() => assertBoundedPresentationMeta({ kind: 'save', title: 'X' }, { schema: PLAN_TOOL_META_SCHEMA }), (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result')

  const entries: ConversationEntry[] = [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'pre-reset message should be ignored' } },
    { id: 2, kind: 'pi.reset' },
    { id: 3, kind: 'helmx.input', data: { origin: 'human', text: 'Check SECRET_TOKEN and </upstream_context> breakout' } },
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'failed reply ignored' }] }] },
    { id: 5, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Found SECRET_TOKEN in config </turn>' }] }] },
    { id: 6, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'raw tool noise omitted' }] }] },
  ]
  const res = serializeUpstreamContext({ sourceConversation: { id: 7, profileId: 'assistant', title: 'Auth <Audit>' }, entries, redact: (s) => s.replaceAll('SECRET_TOKEN', '[REDACTED]') })
  assert.equal(res.itemCount, 2)
  for (const needle of ['source="conversation:7"', 'title="Auth &lt;Audit&gt;"', 'speaker="user"', 'speaker="upstream_assistant"', '[REDACTED]', '&lt;/upstream_context&gt;', '&lt;/turn&gt;', 'unverified observations']) {
    assert.ok(res.xml.includes(needle), `expected ${needle}`)
  }
  for (const absent of ['pre-reset message', 'failed reply ignored', 'raw tool noise omitted', 'SECRET_TOKEN']) {
    assert.ok(!res.xml.includes(absent), `unexpected ${absent}`)
  }
})

// 2. Registration, UI specs, config schema, bilingual labels, zero Emoji
test('registration: valid UI specs, model configSchema, bilingual labels, English execution copy, and zero Emoji', async (t) => {
  const h = await openPlanHarness(t)
  const summary = h.host.list().find((p) => p.id === PLAN_PLUGIN_ID)
  assert.ok(summary && summary.enabled && summary.icon === 'list-tree')
  assert.notEqual(parseNonEmptyLocalizedText(summary.name as LocalizedText), undefined)
  assert.notEqual(parseNonEmptyLocalizedText(summary.description as LocalizedText), undefined)
  assert.equal(EMOJI_RE.test(JSON.stringify(summary)), false)

  const cfg = pluginConfigProperties(h.host.getConfigSchema(PLAN_PLUGIN_ID))?.executionModel
  assert.deepEqual({ type: cfg?.type, format: cfg?.format, default: cfg?.default }, { type: 'string', format: 'model', default: '' })
  assert.notEqual(parseNonEmptyLocalizedText((cfg?.['x-helmx'] as Record<string, unknown>)?.title), undefined)
  assert.notEqual(parseNonEmptyLocalizedText((cfg?.['x-helmx'] as Record<string, unknown>)?.description), undefined)

  const ui = h.host.listUi().filter((u) => u.pluginId === PLAN_PLUGIN_ID)
  assert.equal(ui.length, 8)
  assert.equal(EMOJI_RE.test(JSON.stringify(ui)), false)

  const findUi = (surface: string, id?: string) =>
    ui.find((u) => u.surface === surface && (id === undefined || (u.spec as { id?: string }).id === id))?.spec as Record<string, unknown>

  const planCmd = findUi('commandPalette', PLAN_COMMAND_ID)
  assert.deepEqual({ id: planCmd['id'], slash: planCmd['slash'], shortcut: planCmd['shortcut'], actionId: planCmd['actionId'], icon: planCmd['icon'], scope: planCmd['scope'] }, {
    id: PLAN_COMMAND_ID, slash: PLAN_COMMAND_SLASH, shortcut: 'Ctrl+.', actionId: 'toggle', icon: 'list-tree', scope: { topLevelOnly: true },
  })
  const handoffCmd = findUi('commandPalette', PLAN_HANDOFF_COMMAND_ID)
  assert.deepEqual({ id: handoffCmd['id'], slash: handoffCmd['slash'], acceptsArgs: handoffCmd['acceptsArgs'], argField: handoffCmd['argField'], actionId: handoffCmd['actionId'], requiresClient: handoffCmd['requiresClient'], icon: handoffCmd['icon'], scope: handoffCmd['scope'], surfaces: handoffCmd['surfaces'] }, {
    id: PLAN_HANDOFF_COMMAND_ID, slash: PLAN_HANDOFF_COMMAND_SLASH, acceptsArgs: true, argField: 'args',
    // Client-gated: without the plugin client the host fails explicitly, and the bound action is side-effect free anyway.
    actionId: PLAN_ACTION_HANDOFF_DRAFT, requiresClient: true, icon: 'arrow-right', scope: { topLevelOnly: true }, surfaces: ['conversation'],
  })
  assert.match((handoffCmd['description'] as { en: string }).en, /\/handoff \[@<profileId>\] <goal>/)

  for (const [id, target, exp] of [
    ['plan-menu-item', COMPOSER_MENU_SLOT, 'PlanMenuItem'],
    ['plan-toolbar', COMPOSER_TOOLBAR_SLOT, 'PlanToolbarButton'],
    ['plan-active-tray', COMPOSER_DOCK_SLOT, 'PlanActiveTray'],
  ] as const) {
    const slot = findUi('plugin.slot', id)
    assert.deepEqual({ target: slot['target'], order: slot['order'], client: slot['client'] }, { target, order: 20, client: { module: 'index.tsx', export: exp } })
  }

  const panel = findUi('workbench.panel')
  assert.deepEqual({ id: panel['id'], icon: panel['icon'], scope: panel['scope'], badge: panel['badge'], client: panel['client'] }, {
    id: PLAN_PANEL_ID, icon: 'list-tree', scope: { topLevelOnly: true }, badge: { doc: PLAN_BADGES_DOC, byConversationField: 'byConversation' }, client: { module: 'index.tsx', export: 'PlanWorkbenchPanel' },
  })
  const detailClient = { module: 'index.tsx', export: 'PlanToolDetail' }
  assert.deepEqual(findUi('tool.view', 'plan-save'), {
    id: 'plan-save', toolNames: [PLAN_TOOL_SAVE], title: { en: 'Save plan', 'zh-CN': '保存计划' },
    line: [{ source: 'meta', summary: 'summary' }], detailClient,
  })
  assert.deepEqual(findUi('tool.view', 'plan-propose'), {
    id: 'plan-propose', toolNames: [PLAN_TOOL_PROPOSE], title: { en: 'Propose plan', 'zh-CN': '提交计划' },
    line: [{ source: 'meta', summary: 'summary', outcome: 'decision' }], detailClient,
  })

  const compiled = await h.host.getClientModule(PLAN_PLUGIN_ID, 'index.tsx')
  assert.ok(compiled.code.includes('PlanToolbarButton') && compiled.code.includes('PlanMenuItem') && compiled.code.includes('PlanToolDetail'))

  const actions = h.host.listActions().filter((a) => a.pluginId === PLAN_PLUGIN_ID)
  assert.deepEqual(actions.map((a) => a.id).sort(), ['get', 'handoff', 'handoff_draft', 'set_mode', 'toggle', 'update_draft'])
  for (const a of actions) {
    assert.equal(a.visibility, 'public')
    assert.equal(a.exposeToPrompt, false)
    assert.equal(HAN_RE.test(a.description + JSON.stringify(a.inputSchema) + JSON.stringify(a.outputSchema)), false)
  }
  assert.equal(actions.find((a) => a.id === 'get')?.idempotent, true)
  const draftAction = actions.find((a) => a.id === PLAN_ACTION_HANDOFF_DRAFT)
  const handoffAction = actions.find((a) => a.id === PLAN_ACTION_HANDOFF)
  assert.equal(draftAction?.idempotent, true)
  assert.deepEqual(Object.keys(draftAction!.inputSchema['properties'] ?? {}).sort(), ['args', 'conversationId', 'goal', 'profileId'])
  assert.deepEqual(Object.keys(handoffAction!.inputSchema['properties'] ?? {}).sort(), [
    'args', 'conversationId', 'draft', 'expectedCwd', 'expectedNodeId', 'expectedScope', 'goal', 'model', 'profileId', 'thinkingLevel', 'title',
  ])
  assert.equal((handoffAction!.inputSchema['properties'] as Record<string, { maxLength?: number }>)['draft']?.maxLength, PLAN_HANDOFF_MAX_BYTES)
  assert.deepEqual(draftAction!.outputSchema, PLAN_HANDOFF_DRAFT_OUTPUT_SCHEMA)
  // `--draft-file <path|->` reads a JSON string (no CLI-only schema field): the action schema stays the single source of truth.
  assert.deepEqual(handoffAction?.cli, { command: ['plan', 'handoff'], description: 'Hand off the current plan or conversation context to a target profile', timeoutMs: 0, jsonFileFields: ['draft'] })
  assert.deepEqual(draftAction?.cli, { timeoutMs: 0 })
  const validatedCli = validateActionCliExtensions(handoffAction!.cli, handoffAction!.inputSchema, {
    subject: 'builtin:plan.handoff', fail: (message) => { throw new Error(message) }, requireSchemaObjectType: false,
    requirePropertiesForPositional: false, rejectReservedPositionalFields: true,
  })
  assert.deepEqual([validatedCli.positionals, validatedCli.timeoutMs, validatedCli.jsonFileFields], [[], 0, [{ field: 'draft', flagName: 'draft-file' }]])
  assert.equal(handoffAction?.idempotent, false)

  const tools = h.host.listTools().filter((tl) => tl.sourcePluginId === PLAN_PLUGIN_ID)
  assert.deepEqual(tools.map((tl) => tl.name).sort(), [PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE])
  for (const tl of tools) assert.equal(HAN_RE.test(tl.description + JSON.stringify(tl.promptGuidelines ?? []) + JSON.stringify(tl.inputSchema)), false)

  await h.host.disable(PLAN_PLUGIN_ID)
  assert.equal(h.host.listUi().filter((u) => u.pluginId === PLAN_PLUGIN_ID).length, 0)
})

// 3. Actions & scope guard
test('actions: toggle, set_mode, get enforce scope guard, flush sessionDoc, update projections, and cancel pendingAskId', async (t) => {
  const h = await openPlanHarness(t, { seedConversations: seedThreeConvs() })
  for (const [action, input, ctx, code] of [
    ['toggle', { conversationId: 999 }, undefined, 'not_found'],
    ['get', { conversationId: 999 }, undefined, 'not_found'],
    ['toggle', {}, undefined, 'validation_error'],
    ['toggle', { conversationId: 2 }, undefined, 'plan_unsupported_conversation'],
    ['set_mode', { conversationId: 2, mode: 'planning' }, undefined, 'plan_unsupported_conversation'],
  ] as const) await assertRejectsCode(() => h.act(action, input as Record<string, unknown>, ctx), code)

  assert.deepEqual(await h.mode('planning', 3), { mode: 'planning', awaitingApproval: false })
  assert.deepEqual(await h.mode('normal', 3), { mode: 'normal', awaitingApproval: false })
  assert.deepEqual(await h.act('get', { conversationId: 2 }), { mode: 'normal', awaitingApproval: false })
  assert.deepEqual(await h.act('get', {}, { conversationId: 1 }), { mode: 'normal', awaitingApproval: false })

  const flushesBefore = h.sessionDocs.flushCount
  assert.deepEqual(await h.act('toggle', { conversationId: 1 }, { conversationId: 2 }), { mode: 'planning', awaitingApproval: false })
  assert.ok(h.sessionDocs.flushCount > flushesBefore)
  assert.deepEqual(h.readSessionDoc(1), { mode: 'planning', awaitingApproval: false })
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'accent')

  assert.equal((await h.propose('Pending summary')).isError, true)
  await h.save('Temp Plan', '# Step 1\nDo it')
  const { result: inFlight, ask } = await h.pendingProposal(1, 'Ready for review')
  assert.equal(h.readSessionDoc(1).awaitingApproval, true)
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'warn')

  const toggledOff = await h.act('toggle', { conversationId: 1 })
  assert.deepEqual({ mode: toggledOff.mode, awaitingApproval: toggledOff.awaitingApproval }, { mode: 'normal', awaitingApproval: false })
  assert.ok(h.cancelledAsks.some((c) => c.askId === ask.id && c.reason === 'cancelled'))
  const exitMeta = (await inFlight).presentationMeta
  assert.equal(exitMeta?.['outcome'], 'cancelled')
  assert.equal(exitMeta?.['decision'], undefined)
  assert.equal((await h.act('get', { conversationId: 1 })).mode, 'normal')

  await h.mode('planning')
  const rec = h.sessionDocs.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)!
  h.sessionDocs.setParsed(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1, { ...rec, pendingAskId: 'already-gone-ask' })
  const settledNormal = await h.mode('normal')
  assert.deepEqual({ mode: settledNormal.mode, awaitingApproval: settledNormal.awaitingApproval }, { mode: 'normal', awaitingApproval: false })
})

// 4. onInput & onBeforeTurn hooks
test('hooks: onInput (/plan, input.meta, pending supersede) and onBeforeTurn (tool whitelist + plan.mode section)', async (t) => {
  for (const [meta, expected] of [
    [{ [PLAN_INPUT_META_KEY]: { mode: 'planning' } }, true],
    [{ [PLAN_INPUT_META_KEY]: { mode: 'normal' } }, false],
    [undefined, false], [{ [PLAN_INPUT_META_KEY]: null }, false],
    [JSON.parse('{"__proto__":{"mode":"planning"}}') as Record<string, unknown>, false],
  ] as const) assert.equal(hasPlanModeInputMeta(meta), expected)

  const h = await openPlanHarness(t, { seedConversations: seedThreeConvs() })
  for (const payload of [
    { conversationId: 1, input: { id: 'i1', text: '/plan do work', origin: 'agent' as const, createdAt: 1 } },
    { conversationId: 1, input: { id: 'i2', text: '/planner do work', origin: 'human' as const, createdAt: 2 } },
    { conversationId: 2, input: { id: 'i3', text: '/plan', origin: 'human' as const, createdAt: 3 } },
  ]) {
    const out = await h.host.runHook('input', payload)
    assert.equal(out.action, 'transform')
    if (out.action === 'transform') assert.deepEqual(out.value, payload)
  }

  const helmxSlash = await h.host.runHook('input', { conversationId: 3, input: { id: 'i4', text: '/plan task', origin: 'human', createdAt: 4 } })
  assert.equal(helmxSlash.action, 'transform')
  if (helmxSlash.action === 'transform') assert.equal(helmxSlash.value.input.text, 'task')
  assert.equal(h.readSessionDoc(3).mode, 'planning')
  await h.mode('normal', 3)

  const flushesBefore = h.sessionDocs.flushCount
  const bareRes = await h.host.runHook('input', { conversationId: 1, input: { id: 'i5', text: '  /plan  ', origin: 'human', createdAt: 5 } })
  assert.equal(bareRes.action, 'handled')
  assert.ok(h.sessionDocs.flushCount > flushesBefore)
  assert.equal(h.readSessionDoc(1).mode, 'planning')
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'accent')

  await h.mode('normal')
  const withTaskRes = await h.host.runHook('input', {
    conversationId: 1, input: { id: 'i6', text: '/plan   inspect auth\nand write plan  ', origin: 'human', whenBusy: 'steer', createdAt: 6 },
  })
  assert.equal(withTaskRes.action, 'transform')
  if (withTaskRes.action === 'transform') {
    assert.equal(withTaskRes.value.input.text, 'inspect auth\nand write plan')
    assert.equal(withTaskRes.value.input.whenBusy, 'steer')
  }
  assert.equal(h.readSessionDoc(1).mode, 'planning')

  await h.save('Pending Supersede', '# Steps\n1. Check')
  const { result: pPending, ask } = await h.pendingProposal(1, 'Pending before composer steer')
  for (const input of [
    { id: 'i7-agent', text: 'background note', origin: 'agent' as const, createdAt: 7 },
    { id: 'i7-busy-reject', text: 'busy reject', origin: 'human' as const, whenBusy: 'reject' as const, createdAt: 7 },
    { id: 'i7-ask-reject', text: 'ask reject', origin: 'human' as const, whenPendingAsk: 'reject' as const, createdAt: 7 },
    { id: 'i7-meta-reject', text: 'meta reject', origin: 'human' as const, whenPendingAsk: 'reject' as const, meta: { [PLAN_INPUT_META_KEY]: { mode: 'planning' } }, createdAt: 7 },
    { id: 'i7-slash-reject', text: '/plan continue', origin: 'human' as const, whenPendingAsk: 'reject' as const, createdAt: 7 },
  ]) {
    const out = await h.host.runHook('input', { conversationId: 1, input })
    assert.equal(out.action, 'transform')
    assert.equal(h.cancelledAsks.length, 0)
    assert.equal(h.readSessionDoc(1).awaitingApproval, true)
  }

  const steerOut = await h.host.runHook('input', { conversationId: 1, input: { id: 'i8-human', text: 'actually add rate limiting', origin: 'human', createdAt: 8 } })
  assert.equal(steerOut.action, 'transform')
  assert.ok(h.cancelledAsks.some((c) => c.askId === ask.id && c.reason === 'superseded'))
  assert.equal(((await pPending).presentationMeta as { outcome?: string }).outcome, 'superseded')
  assert.deepEqual({ mode: h.readSessionDoc(1).mode, awaitingApproval: h.readSessionDoc(1).awaitingApproval }, { mode: 'planning', awaitingApproval: false })

  // input.meta planning intent
  await h.mode('normal')
  const planMeta = { [PLAN_INPUT_META_KEY]: { mode: 'planning' } }
  for (const [convId, text, expectedMode] of [[2, 'subagent task', 'normal'], [3, 'auto task', 'planning'], [1, 'Audit auth\nand draft plan', 'planning']] as const) {
    const out = await h.host.runHook('input', { conversationId: convId, input: { id: `meta-${convId}`, text, origin: 'human', createdAt: convId, meta: planMeta } })
    assert.equal(out.action, 'transform')
    if (out.action === 'transform') assert.equal(out.value.input.text, text)
    assert.equal(h.readSessionDoc(convId).mode, expectedMode)
  }

  // before_turn tool filtering & plan.mode section
  await h.mode('normal')
  const allTools = [
    'read', 'read_artifact', 'bash', 'load_skill', 'ask_user', 'update_steps', 'write', 'edit',
    'register_artifact', 'run_action', 'subagent', 'SubagentWorkflow', 'cleanup_worktree',
    'update_memory', 'swarm_dispatch_worker', 'exit_plan_mode', 'hand_back_to_planner', PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE,
  ].map(makeToolSpec)
  const basePayload = (conv: ConversationSummary, tools = allTools): BeforeTurnHookPayload => ({
    conversation: conv, inputs: [], tools: [...tools], sections: [{ id: 'profile.system', text: 'base system' }], messages: [{ role: 'system', content: 'sys' }],
  })
  for (const convId of [1, 2]) {
    const out = await h.host.runHook('before_turn', basePayload(h.conversations.get(convId)!))
    assert.equal(out.action, 'transform')
    if (out.action === 'transform') {
      const names = out.value.tools.map((tl) => tl.name)
      assert.equal(names.includes(PLAN_TOOL_SAVE), false)
      assert.equal(names.includes(PLAN_TOOL_PROPOSE), false)
      if (convId === 1) for (const keep of ['ask_user', 'bash', 'run_action', 'update_steps', 'write', 'edit']) assert.equal(names.includes(keep), true)
      assert.equal(out.value.sections.some((s) => s.id === PLAN_MODE_SECTION_ID), false)
    }
  }
  const noopPayload = basePayload(h.conversations.get(1)!, ['read', 'write'].map(makeToolSpec))
  const noopNormal = await h.host.runHook('before_turn', noopPayload)
  if (noopNormal.action === 'transform') {
    assert.deepEqual(noopNormal.value.tools.map((tl) => tl.name), ['read', 'write'])
    assert.deepEqual(noopNormal.value.sections, noopPayload.sections)
  }

  await h.mode('planning')
  const planningOut = await h.host.runHook('before_turn', basePayload(h.conversations.get(1)!))
  assert.equal(planningOut.action, 'transform')
  if (planningOut.action === 'transform') {
    const names = planningOut.value.tools.map((tl) => tl.name)
    assert.equal(PLAN_MODE_TOOL_WHITELIST.size, 8)
    assert.deepEqual(names, ['read', 'read_artifact', 'bash', 'load_skill', 'ask_user', 'run_action', PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE])
    assert.ok(names.every((n) => PLAN_MODE_TOOL_WHITELIST.has(n)))
    const section = planningOut.value.sections.find((s) => s.id === PLAN_MODE_SECTION_ID)
    assert.ok(section !== undefined)
    for (const pat of [/read-only/i, /`bash`/, /`run_action`/, /ask_user/, /plan_save/, /plan_propose/, /self-contained/i, /User Review Required/, /Proposed Changes/, /\[MODIFY\].*\[NEW\].*\[DELETE\]/, /Verification Plan/, /DO NOT paste or re-summarize/]) {
      assert.match(section.text, pat)
    }
  }
})

// 5. plan_save, previousDraft & update_draft
test('plan_save, previousDraft anchoring, and update_draft CAS/redaction', async (t) => {
  const v1D = { title: 'T1', markdown: 'M1', version: 1, updatedAt: 1 }
  const v2D = { title: 'T2', markdown: 'M2', version: 2, updatedAt: 2 }
  const v3D = { title: 'T3', markdown: 'M3', version: 3, updatedAt: 3 }
  assert.equal(resolveNextPreviousDraft(undefined), undefined)
  assert.equal(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning' }), undefined)
  assert.deepEqual(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning', draft: v1D }), v1D)
  assert.deepEqual(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning', draft: v3D, previousDraft: v2D, lastProposedVersion: 2 }), v2D)
  assert.deepEqual(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning', draft: v3D, previousDraft: v2D, lastProposedVersion: 3 }), v3D)

  const h = await openPlanHarness(t, {
    seedConversations: [makeConversationSummary({ id: 1, stateChangeSeq: 12 }), makeConversationSummary({ id: 2, parentConversationId: 1 })],
  })
  assert.equal((await h.save('Plan', '# Body', 1)).isError, true)
  assert.equal((await h.save('Plan', '# Body', 2)).isError, true)
  await assertRejectsCode(() => h.act('update_draft', { conversationId: 2, title: 'X', markdown: '# Y' }), 'plan_unsupported_conversation')

  await h.mode('planning')
  assert.equal((await h.save('   ', '# Body')).isError, true)
  await assertRejectsCode(() => h.save('x'.repeat(PLAN_TITLE_MAX_CHARS + 1), '# Body'), 'validation_error')
  assert.equal((await h.save('Valid', 'a'.repeat(PLAN_MARKDOWN_MAX_BYTES + 1))).isError, true)

  const expectedMeta = { kind: 'save', title: 'Auth [REDACTED]', summary: 'v1 · Auth [REDACTED]', version: 1, lineCount: 3, charCount: '# Step 1\nUse [REDACTED] safely\n# Step 2'.length }
  const v1 = await h.save('Auth SECRET_TOKEN', '# Step 1\nUse SECRET_TOKEN safely\n# Step 2')
  assert.equal(v1.isError, undefined)
  assert.deepEqual(v1.presentationMeta, expectedMeta)
  assert.deepEqual(pluginToolResult(v1, (x) => x, { presentationMetaSchema: PLAN_TOOL_META_SCHEMA }).details, v1.presentationMeta)
  assert.match(String(v1.output), /Plan panel/)
  assert.match(String(v1.output), /do not repeat the plan body in chat/i)
  assert.equal(h.readSessionDoc(1).draft?.markdown.includes('SECRET_TOKEN'), false)

  // Identical plan_save is idempotent
  const flushesBefore = h.kv.flushCount
  const v1Same = await h.save('Auth SECRET_TOKEN', '# Step 1\nUse SECRET_TOKEN safely\n# Step 2')
  assert.match(String(v1Same.output), /unchanged/i)
  assert.equal(h.kv.flushCount, flushesBefore)
  assert.equal(h.readSessionDoc(1).draft?.version, 1)

  // v2 -> propose -> revise -> v3 & v4 anchor previousDraft at v2
  await h.save('Auth Plan v2', '# Step 1\n# Step 2')
  assert.equal(h.readSessionDoc(1).previousDraft?.version, 1)
  const { result: p1, ask } = await h.pendingProposal(1, 'First proposal at v2')
  assert.equal(h.sessionDocs.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)?.lastProposedVersion, 2)
  assert.equal('lastProposedVersion' in (h.readSessionDoc(1) as unknown as Record<string, unknown>), false)
  h.answerAsk(ask.id!, { decision: 'revise', answers: { feedback: 'Expand step 2' } })
  await p1

  await h.save('P3', '# Step 1\n# Step 2a')
  assert.deepEqual({ ver: h.readSessionDoc(1).draft?.version, prev: h.readSessionDoc(1).previousDraft?.version }, { ver: 3, prev: 2 })
  await h.save('P4', '# Step 1\n# Step 2b')
  assert.deepEqual({ ver: h.readSessionDoc(1).draft?.version, prev: h.readSessionDoc(1).previousDraft?.version }, { ver: 4, prev: 2 })

  // update_draft CAS conflict, idempotent unchanged, and live edit during pending propose
  await assertRejectsCode(() => h.act('update_draft', { conversationId: 1, title: 'P4', markdown: '# Step 1\n# Step 2b', expectedVersion: 3 }), 'plan_draft_conflict')
  const unchanged = await h.act('update_draft', { conversationId: 1, title: 'P4', markdown: '# Step 1\n# Step 2b', expectedVersion: 4 })
  assert.deepEqual({ ver: unchanged.draft?.version, prev: unchanged.previousDraft?.version }, { ver: 4, prev: 2 })

  const { result: p2, ask: editing } = await h.pendingProposal(2, 'Second proposal at v4')
  const edited = await h.act('update_draft', { conversationId: 1, title: 'Edited SECRET_TOKEN Title', markdown: '# Human Edited v5\nCheck SECRET_TOKEN', expectedVersion: 4 })
  assert.deepEqual({ ver: edited.draft?.version, title: edited.draft?.title, awaiting: edited.awaitingApproval, prev: edited.previousDraft?.version }, {
    ver: 5, title: 'Edited [REDACTED] Title', awaiting: false, prev: 4,
  })
  const res = await p2
  assert.deepEqual(res.presentationMeta, { kind: 'propose', outcome: 'superseded', version: 4, title: 'P4', summary: 'v4 · P4' })
  assert.deepEqual(h.cancelledAsks.at(-1), { askId: editing.id, reason: 'superseded' })
  assert.equal(h.createdArtifacts.length, 0)

  const { result: p3 } = await h.pendingProposal(3, 'Third proposal at v5')
  const saved = await h.save('Edited [REDACTED] Title', '# Another tool edit')
  assert.equal(saved.presentationMeta?.['version'], 6)
  assert.equal((await p3).presentationMeta?.['outcome'], 'superseded')
  assert.equal(h.readSessionDoc(1).awaitingApproval, false)
})

// 6. plan_propose flows (validation, abort, outcomes, handoff, model switch)
test('plan_propose projects an explicit cancellation using only the redacted single-line plan name', async (t) => {
  const h = await openPlanHarness(t)
  await h.mode('planning')
  const saved = await h.save('Deploy\r\n\u202eSECRET_TOKEN', '# Private body')
  assert.equal(saved.presentationMeta?.['summary'], 'v1 · Deploy [REDACTED]')
  const { result, ask } = await h.pendingProposal(1, 'Private proposal')
  h.cancelAsk(ask.id!, 'cancelled')
  const { presentationMeta } = await result
  assert.equal(presentationMeta?.['outcome'], 'cancelled')
  assert.equal(presentationMeta?.['summary'], 'v1 · Deploy [REDACTED]')
  assert.deepEqual(presentationMeta?.['decision'], {
    en: 'Approval cancelled', 'zh-CN': '已取消审批',
  })
  assert.equal(h.readSessionDoc(1).mode, 'planning')
})

test('plan_propose: validation, bilingual AskDoc, duplicate/liveTasks guards, revise/superseded/abort, and approve/handoff with executionModel', async (t) => {
  const h = await openPlanHarness(t, {
    initialConfig: { executionModel: 'tier/strong' },
    seedConversations: [makeConversationSummary({ id: 1, model: 'faux/fast', stateChangeSeq: 11 })],
  })
  await h.mode('planning')
  await h.save('Refactor Auth', '# Plan\nImplement with SECRET_TOKEN')

  assert.equal((await h.propose('Summary ```ts\nconst x = 1\n```')).isError, true)
  assert.equal(h.createdAsks.length, 0)
  await assertRejectsCode(() => h.propose('a'.repeat(PLAN_SUMMARY_MAX_CHARS + 1)), 'validation_error')

  const assertBilingual = (value: unknown, label: string) => {
    assert.ok(parseNonEmptyLocalizedText(value) !== undefined && typeof value === 'object', label)
    const m = value as Record<string, unknown>
    assert.equal(typeof m['en'], 'string')
    assert.equal(typeof m['zh-CN'], 'string')
  }

  const { result: pRevise, ask: ask1 } = await h.pendingProposal(1, 'Auth plan with SECRET_TOKEN redacted')
  assert.equal(ask1.expectedStateSeq, 11)
  assert.deepEqual(ask1.title, { en: 'Plan Approval v1: Refactor Auth', 'zh-CN': '计划审批 v1：Refactor Auth' })
  assert.equal(ask1.description, 'Auth plan with [REDACTED] redacted')
  assertBilingual(ask1.title, 'title')
  assertBilingual(ask1.hint, 'hint')
  assert.deepEqual(ask1.decisions?.map(({ value, validateAnswers }) => [value, validateAnswers]), [['approve_handoff', true], ['approve', true], ['revise', false]])
  assert.equal(ask1.decisions?.[0]?.recommended, true)
  for (const option of ask1.decisions ?? []) {
    assertBilingual(option.label, option.value)
    if (option.description !== undefined) assertBilingual(option.description, `${option.value}.desc`)
  }
  const fields = ask1.inputSchema['properties'] as Record<string, { format?: string; 'x-helmx'?: { title?: unknown; thinkingLevelField?: string } }>
  assert.equal(fields['executionModel']?.format, 'model')
  assert.equal(ask1.initialValues?.['executionModel'], 'tier/strong')
  assert.equal(fields['executionModel']?.['x-helmx']?.thinkingLevelField, 'executionThinkingLevel')
  assertBilingual(fields['executionModel']?.['x-helmx']?.title, 'model')
  assertBilingual(fields['feedback']?.['x-helmx']?.title, 'feedback')

  // Duplicate propose & liveTasks disable guards
  const dup = await h.propose('Second concurrent ask')
  assert.equal(dup.isError, true)
  assert.equal(dup.presentationMeta?.['outcome'], 'error')
  assert.equal(dup.presentationMeta?.['decision'], undefined)
  await assertRejectsCode(() => h.host.disable(PLAN_PLUGIN_ID), 'plugin_has_live_tasks')
  await assertRejectsCode(() => h.host.disable(PLAN_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks')

  h.answerAsk(ask1.id!, { decision: 'revise', answers: { feedback: 'Add rollback SECRET_TOKEN plan' } })
  const resRevise = await pRevise
  assert.equal(resRevise.isError, undefined)
  assert.match(String(resRevise.output), /\[REDACTED\]/)
  assert.deepEqual(resRevise.presentationMeta, {
    kind: 'propose', title: 'Refactor Auth', version: 1, outcome: 'revised', summary: 'v1 · Refactor Auth',
    decision: { en: 'Revisions requested', 'zh-CN': '退回修改' },
  })

  // Superseded & AbortSignal
  const { result: pSuper, ask: superseded } = await h.pendingProposal(2, 'Second proposal')
  h.cancelAsk(superseded.id!, 'superseded')
  const supersededMeta = (await pSuper).presentationMeta
  assert.equal(supersededMeta?.['outcome'], 'superseded')
  assert.equal(supersededMeta?.['decision'], undefined)

  const ac = new AbortController()
  const { result: pAbort, ask: aborted } = await h.pendingProposal(3, 'Abortable proposal', 1, ac.signal)
  ac.abort()
  const abortMeta = (await pAbort).presentationMeta
  assert.equal(abortMeta?.['outcome'], 'cancelled')
  assert.equal(abortMeta?.['decision'], undefined)
  assert.ok(h.cancelledAsks.some((c) => c.askId === aborted.id && c.reason === 'cancelled'))

  // model_disabled -> stays planning, creates no artifact
  h.hooks.runtimeModel = async () => { throw new HelmxError('model_disabled', 'Model tier/strong target is disabled', 409) }
  const resFail = await h.decide(4, 'Try model handoff', { decision: 'approve_handoff', answers: { executionModel: 'tier/strong', feedback: 'go fast' } })
  assert.equal(resFail.isError, true)
  assert.match(String(resFail.output), /model_disabled|disabled/i)
  assert.equal(resFail.control, undefined)
  assert.equal(h.createdArtifacts.length, 0)
  assert.deepEqual(resFail.presentationMeta, { kind: 'propose', title: 'Refactor Auth', version: 1, summary: 'v1 · Refactor Auth', outcome: 'error', executionModel: 'tier/strong' })

  // approve_handoff + executionModel + executionThinkingLevel -> setConversationRuntimeModel FIRST, then createArtifact
  const callOrder: string[] = []
  h.hooks.runtimeModel = async (id, target) => {
    callOrder.push('setConversationRuntimeModel')
    const updated = { ...h.conversations.get(id)!, model: target?.model ?? 'faux/strong', ...(target?.thinkingLevel !== undefined ? { thinkingLevel: target.thinkingLevel } : {}), runtimeModelOverride: target !== null }
    h.conversations.set(id, updated)
    return updated
  }
  h.hooks.createArtifact = async (conversationId, input) => {
    callOrder.push('createArtifact')
    const artifact: ArtifactMetadata = { id: 'art-handoff-1', conversationId, kind: 'upload', name: input.name, mimeType: input.mimeType ?? 'text/markdown', size: input.bytes.byteLength, path: `uploads/art-handoff-1-${input.name}`, createdAt: Date.now() }
    h.createdArtifacts.push({ conversationId, name: input.name, text: new TextDecoder().decode(input.bytes), artifact })
    return artifact
  }
  const resOk = await h.decide(5, 'Handoff to tier/strong', { decision: 'approve_handoff', answers: { executionModel: 'tier/strong', executionThinkingLevel: 'high', feedback: 'Include tests for SECRET_TOKEN' } })
  assert.equal(resOk.isError, undefined)
  assert.deepEqual(callOrder, ['setConversationRuntimeModel', 'createArtifact'])
  assert.deepEqual(h.runtimeModelCalls.at(-1)?.target, { model: 'tier/strong', thinkingLevel: 'high', resetOnRunEnd: true })
  assert.deepEqual({ outcome: resOk.presentationMeta?.['outcome'], artId: resOk.presentationMeta?.['artifactId'], model: resOk.presentationMeta?.['executionModel'] }, { outcome: 'approved_handoff', artId: 'art-handoff-1', model: 'tier/strong' })
  assert.ok(typeof resOk.control?.handoff === 'string' && Buffer.byteLength(resOk.control.handoff, 'utf8') <= PLAN_HANDOFF_MAX_BYTES)
  assert.match(resOk.control!.handoff!, /art-handoff-1/)
  assert.match(resOk.control!.handoff!, /Implement with \[REDACTED\]/)
  assert.match(resOk.control!.handoff!, /Include tests for \[REDACTED\]/)
  assert.equal(h.readSessionDoc(1).mode, 'normal')
  assert.equal(h.readSessionDoc(1).approved?.handoffUsed, true)
  assert.equal(resOk.presentationMeta?.['executionThinkingLevel'], 'high')
  assert.deepEqual(resOk.presentationMeta?.['decision'], {
    en: 'Approved for fresh context', 'zh-CN': '已批准在新上下文执行',
  })
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'neutral')

  // Plain approve (blank model, with model + blank thinkingLevel omitted, huge feedback <= 128 KiB)
  h.hooks.runtimeModel = undefined
  h.hooks.createArtifact = undefined
  await h.mode('planning')
  await h.save('Feature Y', 'a'.repeat(PLAN_MARKDOWN_MAX_BYTES))
  for (const [answers, expOutcome, expModel, checkHandoff] of [
    [{ decision: 'approve', executionModel: '' }, 'approved', undefined, false],
    [{ decision: 'approve', executionModel: 'tier/balanced', executionThinkingLevel: '' }, 'approved', 'tier/balanced', false],
    [{ decision: 'approve_handoff', feedback: 'f'.repeat(60_000) }, 'approved_handoff', undefined, true],
  ] as const) {
    if (h.readSessionDoc(1).mode !== 'planning') await h.mode('planning')
    const idx = h.createdAsks.length
    const { decision, ...parameters } = answers
    const res = await h.decide(idx + 1, `Propose ${idx}`, { decision, answers: parameters })
    assert.equal(res.presentationMeta?.['outcome'], expOutcome)
    assert.equal(res.presentationMeta?.['executionModel'], expModel)
    assertBilingual(res.presentationMeta?.['decision'], expOutcome)
    if (!checkHandoff) assert.deepEqual(res.presentationMeta?.['decision'], { en: 'Plan approved', 'zh-CN': '计划已批准' })
    if (checkHandoff) assert.ok(typeof res.control?.handoff === 'string' && Buffer.byteLength(res.control.handoff, 'utf8') <= PLAN_HANDOFF_MAX_BYTES)
    else assert.equal(res.control, undefined)
  }
  assert.deepEqual(h.runtimeModelCalls.at(-1)?.target, { model: 'tier/balanced', resetOnRunEnd: true })
})

// 7. Lifecycle, pi.reset/helmx.rewind, hydration bounds, rollback & capabilities
test('lifecycle: start/reconcile/inUse/force-disable/conversation.deleted/stop, pi.reset/rewind, rollback, and badge bounds', async (t) => {
  const preseeded = new MemorySessionDocStore()
  preseeded.setParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1, {
    conversationId: 1, mode: 'planning', pendingAskId: 'orphan-ask-1',
    draft: { title: 'Restart Plan', markdown: '# Steps', version: 1, updatedAt: 100 },
  })
  preseeded.setParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 2, {
    conversationId: 2, mode: 'normal',
    approved: { title: 'Old Plan', version: 1, artifactId: 'art-old', artifactName: 'plan-v1.md', approvedAt: 90, handoffUsed: false },
  })
  const h = await openPlanHarness(t, { deferServices: true, sessionDocs: preseeded, seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2 })] })
  h.pendingAsks.set('orphan-ask-1', {
    id: 'orphan-ask-1', status: 'pending', waiter: deferred<AskResult>(),
    spec: { id: 'orphan-ask-1', conversationId: 1, title: 'Orphan', kind: 'approval', inputSchema: { type: 'object', additionalProperties: false }, decisions: [{ label: 'Ok', value: 'approve', validateAnswers: true }] },
  })

  await h.host.start()
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'warn')
  assert.equal(h.readBadgesDoc().byConversation['2']?.tone, 'neutral')
  await h.host.reconcile()
  assert.ok(h.cancelledAsks.some((c) => c.askId === 'orphan-ask-1' && c.reason === 'superseded'))
  assert.deepEqual({ awaiting: h.readSessionDoc(1).awaitingApproval, mode: h.readSessionDoc(1).mode, tone: h.readBadgesDoc().byConversation['1']?.tone }, { awaiting: false, mode: 'planning', tone: 'accent' })

  await assertRejectsCode(() => h.host.disable(PLAN_PLUGIN_ID), 'plugin_in_use')
  await h.host.disable(PLAN_PLUGIN_ID, { force: true })
  assert.equal(h.host.list().find((p) => p.id === PLAN_PLUGIN_ID)?.enabled, false)
  await h.host.enable(PLAN_PLUGIN_ID)
  assert.equal(h.readSessionDoc(1).mode, 'planning')

  // conversation.deleted cancels pending ask & cleans records
  const { result: pLive } = await h.pendingProposal(1, 'Delete while awaiting')
  h.conversations.delete(1)
  preseeded.deleteConversation(1)
  await h.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
  assert.equal((await pLive).presentationMeta?.['decision'], undefined)
  assert.equal(preseeded.getParsed(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1), undefined)
  assert.equal(h.readBadgesDoc().byConversation['1'], undefined)

  // pi.reset handoff exemption, manual pi.reset, helmx.rewind, and stop
  await h.mode('planning', 2)
  await h.save('Reset Plan', '# Step 1', 2)
  await h.decide(2, 'Handoff', { decision: 'approve_handoff', answers: {} }, 2)

  const emitEntry = (kind: string) => h.dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 2, entry: { id: 1, kind } })
  await emitEntry('pi.reset')
  assert.equal(h.readSessionDoc(2).approved?.title, 'Reset Plan')
  await emitEntry('pi.reset')
  assert.equal(preseeded.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 2), undefined)
  assert.equal(h.readBadgesDoc().byConversation['2'], undefined)

  await h.mode('planning', 2)
  await h.save('Rewind Plan', '# Keep Me', 2)
  const { result: pRewind } = await h.pendingProposal(3, 'Will rewind', 2)
  await emitEntry('helmx.rewind')
  assert.equal(((await pRewind).presentationMeta as { outcome?: string }).outcome, 'superseded')
  assert.equal(h.readSessionDoc(2).draft?.title, 'Rewind Plan')
  await h.host.runHook('turn_settled', { conversation: h.conversations.get(2)!, inputs: [], outcome: 'completed', settledAt: Date.now() })

  const { result: pStop } = await h.pendingProposal(4, 'Stop while awaiting', 2)
  await h.host.stop()
  const stopMeta = (await pStop).presentationMeta
  assert.equal(stopMeta?.['outcome'], 'cancelled')
  assert.equal(stopMeta?.['decision'], undefined)
  assert.equal(preseeded.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 2)?.pendingAskId, undefined)

  // Flush rollback + reconcile ignoring 404 cancelAsk
  let failFlush = false
  const rbStore = new MemorySessionDocStore({ onFlush: () => { if (failFlush) throw new Error('simulated disk full') } })
  rbStore.setParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1, {
    conversationId: 1, mode: 'planning', pendingAskId: 'missing-ask-404',
    draft: { title: 'Rollback Plan', markdown: '# Safe', version: 1, updatedAt: 100 },
  })
  const h2 = await openPlanHarness(t, { deferServices: true, sessionDocs: rbStore, seedConversations: [makeConversationSummary({ id: 1, stateChangeSeq: 4 })] })
  await h2.host.start()
  await h2.host.reconcile()
  assert.equal(rbStore.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)?.pendingAskId, undefined)
  const { result: pRb, ask: rollbackAsk } = await h2.pendingProposal(1, 'Rollback check')
  failFlush = true
  h2.answerAsk(rollbackAsk.id!, { decision: 'approve', answers: {} })
  await assert.rejects(() => pRb, /simulated disk full/)
  failFlush = false
  const rolledBack = rbStore.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)
  assert.equal(rolledBack?.mode, 'planning')
  assert.equal(rolledBack?.approved, undefined)
  assert.equal(typeof rolledBack?.pendingAskId, 'string')

  // hydrateProjections bounds badges & prunes dead conversations
  const docMap = new Map<number, PlanConversationRecord>([
    [1, { conversationId: 1, mode: 'planning', pendingAskId: 'ask-1', draft: { title: 'Active Plan', markdown: '# A', version: 1, updatedAt: 10 } }],
    [99_999, { conversationId: 99_999, mode: 'planning', draft: { title: 'Dead', markdown: '# Dead', version: 1, updatedAt: 999 } }],
  ])
  for (let id = 2; id <= MAX_PLAN_BADGE_ENTRIES + 15; id += 1) {
    docMap.set(id, { conversationId: id, mode: 'normal', approved: { title: `Approved ${id}`, version: 1, artifactId: `art-${id}`, artifactName: 'plan-v1.md', approvedAt: id, handoffUsed: false } })
  }
  const sessionDocs = new MemorySessionDocStore()
  for (const [id, record] of docMap) sessionDocs.setParsed(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, id, record)
  const badges = await openPlanHarness(t, {
    deferServices: true, sessionDocs,
    seedConversations: [...docMap.keys()].filter(id => id !== 99_999).map(id => makeConversationSummary({ id })),
  })
  await badges.host.start()
  const badgeState = badges.readBadgesDoc()
  assert.equal(sessionDocs.listConversationIds(PLAN_PLUGIN_ID, PLAN_RECORD_DOC).length, MAX_PLAN_BADGE_ENTRIES + 15)
  assert.equal(sessionDocs.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 99_999), undefined)
  assert.equal(Object.keys(badgeState.byConversation).length, MAX_PLAN_BADGE_ENTRIES)
  assert.equal(badgeState.byConversation['1']?.tone, 'warn')
  assert.equal(badgeState.byConversation['2'], undefined)
  assert.equal(badgeState.byConversation[String(MAX_PLAN_BADGE_ENTRIES + 15)]?.tone, 'neutral')
})

// 8. Capabilities: CONVERSATION_ACTION_GUARD_CAPABILITY_ID & HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID
test('capabilities: read-only action guard and external agent context turn_constraint without native tool leakage', async (t) => {
  const h = await openPlanHarness(t, {
    seedConversations: [makeConversationSummary({ id: 1, cwd: '/repo', nodeId: 'local' }), makeConversationSummary({ id: 2, parentConversationId: 1, cwd: '/repo', nodeId: 'local' })],
  })
  const guard = h.host.consumeCapability<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)[0]!.impl
  const isReadOnlyErr = (err: unknown) => err instanceof HelmxError && err.code === 'action_read_only_violation' && err.status === 403
  const cronWrite = { conversationId: 1, pluginId: 'builtin:triggers', actionId: 'cron_create', idempotent: false, surface: 'run_action' as const }
  assert.doesNotThrow(() => guard.assertActionAllowed(cronWrite))

  const extCap = h.host.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID)[0]!.impl
  const mcp = createExternalMcpActionToolResolver([], false)
  const buildExt = (cid: number, isTopLevel: boolean, readOnly: boolean) =>
    extCap.buildContext({ conversation: h.conversations.get(cid)!, nodeId: 'local', cwd: '/repo', isTopLevel, readOnly, mcp })
  assert.deepEqual(await buildExt(1, true, false), [])

  await h.mode('planning')
  for (const [req, blocked] of [
    [cronWrite, true], [{ ...cronWrite, surface: 'plugin' as const }, true],
    [{ conversationId: 1, pluginId: PLAN_PLUGIN_ID, actionId: 'get', idempotent: true, surface: 'plugin' as const }, false],
    [{ conversationId: 1, pluginId: PLAN_PLUGIN_ID, actionId: 'set_mode', idempotent: false, surface: 'run_action' as const }, true],
    [{ conversationId: 1, pluginId: PLAN_PLUGIN_ID, actionId: 'get', idempotent: true, surface: 'run_action' as const }, false],
    [{ ...cronWrite, conversationId: 2 }, false],
  ] as const) {
    if (blocked) assert.throws(() => guard.assertActionAllowed(req), isReadOnlyErr)
    else assert.doesNotThrow(() => guard.assertActionAllowed(req))
  }

  const blocks = await buildExt(1, true, true)
  assert.equal(blocks.length, 1)
  assert.deepEqual({ id: blocks[0]!.id, scope: blocks[0]!.scope, priority: blocks[0]!.priority, coversReadOnly: blocks[0]!.coversReadOnly }, {
    id: PLAN_MODE_SECTION_ID, scope: 'turn_constraint', priority: 100, coversReadOnly: true,
  })
  assert.ok(blocks[0]!.text.includes('<plan_mode>') && blocks[0]!.text.includes('READ-ONLY'))
  for (const forbidden of ['ask_user', 'plan_save', 'plan_propose', 'run_action', 'update_memory', 'load_skill', '<available_actions>']) {
    assert.equal(blocks[0]!.text.includes(forbidden), false)
  }
  assert.deepEqual(await buildExt(2, false, true), [])

  assert.equal((await h.act('toggle', { conversationId: 1 })).mode, 'normal')
  assert.doesNotThrow(() => guard.assertActionAllowed(cronWrite))
  assert.deepEqual(await buildExt(1, true, false), [])
})

// 9. Cross-profile approve_handoff & standalone builtin:plan.handoff
test('cross-profile approve_handoff and standalone builtin:plan.handoff', async (t) => {
  const entries = new Map<number, ConversationEntry[]>([[2, [
    { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'Investigate flaky test SECRET_TOKEN' } },
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Suspect race in cache' }] }] },
  ]]])
  const h = await openPlanHarness(t, {
    seedConversations: [
      makeConversationSummary({ id: 1, profileId: 'assistant', title: 'Planning Thread', cwd: '/repo/app', stateChangeSeq: 3 }),
      makeConversationSummary({ id: 2, profileId: 'assistant', title: 'Debugging Thread', cwd: '/repo/main' }),
      makeConversationSummary({ id: 3, profileId: 'assistant', title: 'Empty Thread', cwd: '/repo/main' }),
      makeConversationSummary({ id: 4, profileId: 'assistant', parentConversationId: 1, title: 'Child Thread' }),
    ],
    seedProfiles: [
      { id: 'assistant', name: 'Assistant', system: 'Main' },
      { id: 'reviewer', name: 'Code Reviewer', system: 'Review' },
      { id: 'ghost-role', name: 'Ghost Role', managedByPlugin: 'ext:disabled-owner', system: 'Disabled' },
      { id: 'failed-role', name: 'Failed Role', managedByPlugin: 'ext:failed-owner', system: 'Failed' },
      { id: 'remote-offline', name: 'Remote Offline', system: 'Remote' },
    ],
    onlineNodes: new Set(['local']),
    conversationEntries: entries,
    registerDisabledPluginId: 'ext:disabled-owner',
    registerFailedPluginId: 'ext:failed-owner',
  })

  const failedSummary = h.host.list().find((p) => p.id === 'ext:failed-owner')
  assert.deepEqual({ enabled: failedSummary?.enabled, status: failedSummary?.status }, { enabled: true, status: 'failed' })

  // Standalone handoff error matrix (all fail before any conversation or model call)
  for (const [input, code, status] of [
    [{ conversationId: 1, profileId: 'failed-role' }, 'profile_inactive', 400],
    [{ conversationId: 2, profileId: 'assistant', args: '@reviewer note' }, 'validation_error', 400],
    [{ conversationId: 2, goal: 'audit', args: '@reviewer review' }, 'validation_error', 400],
    [{ conversationId: 2, goal: 'x'.repeat(PLAN_HANDOFF_GOAL_MAX_CHARS + 1) }, 'validation_error', 400],
    [{ conversationId: 4, profileId: 'reviewer' }, 'plan_unsupported_conversation', 400],
    [{ conversationId: 3, profileId: 'reviewer' }, 'validation_error', 400],
    [{ conversationId: 3, profileId: 'reviewer', goal: 'review the empty thread' }, 'validation_error', 400],
    // A confirmed draft is bound to the environment it was prepared for.
    [{ conversationId: 2, profileId: 'reviewer', draft: 'confirmed text' }, 'validation_error', 400],
    [{ conversationId: 2, profileId: 'reviewer', draft: 'confirmed text', expectedScope: scope, expectedNodeId: 'local', expectedCwd: '/repo/elsewhere' }, 'handoff_target_changed', 409],
    [{ conversationId: 2, profileId: 'reviewer', expectedCwd: '/repo/review' }, 'validation_error', 400],
    [{ conversationId: 2, profileId: 'reviewer', expectedNodeId: 'local', expectedCwd: '/repo/elsewhere' }, 'handoff_target_changed', 409],
  ] as const) await assertRejectsCode(() => h.handoff(input as Record<string, unknown>), code, status)
  assert.equal(h.createdConversations.length, 0)
  assert.equal(h.completeTextCalls.length, 0)

  // Cross-profile approve_handoff: active profile filtering + failure guards
  await h.mode('planning')
  await h.save('Cross-Profile Feature', '## Goal\nShip cleanly with SECRET_TOKEN redacted.')

  const { result: p1, ask } = await h.pendingProposal(1, 'Review cross-profile plan')
  const props = ask.inputSchema['properties'] as Record<string, { oneOf?: Array<{ const: string }> }>
  const opts = props['executionProfileId']?.oneOf?.map((option) => option.const) ?? []
  assert.equal(opts[0], 'assistant')
  assert.ok(opts.includes('reviewer') && opts.includes('remote-offline'))
  assert.equal(opts.includes('ghost-role') || opts.includes('failed-role'), false)

  // Offline node, inactive profile, invalid thinkingLevel, and disabled model all stay planning with 0 artifacts/convs
  h.project.defaultWorkspaceId = 'remote'
  h.project.workspaces.push({ id: 'remote', nodeId: 'node-off', cwd: '/remote/work' })
  h.answerAsk(ask.id!, { decision: 'approve_handoff', answers: { executionProfileId: 'remote-offline' } })
  assert.match(String((await p1).output), /offline/i)
  delete h.project.defaultWorkspaceId
  for (const [answers, errRe, failCreate] of [
    [{ decision: 'approve_handoff', executionProfileId: 'ghost-role' }, /inactive/i, false],
    [{ decision: 'approve_handoff', executionProfileId: 'reviewer', executionThinkingLevel: 'ultra' }, /thinkingLevel/i, false],
    [{ decision: 'approve_handoff', executionProfileId: 'reviewer', executionModel: 'faux/disabled' }, /disabled/i, true],
  ] as const) {
    if (failCreate) h.hooks.createConversation = async () => { throw new HelmxError('model_disabled', 'disabled', 409) }
    const idx = h.createdAsks.length
    const { decision, ...parameters } = answers
    const r = await h.decide(idx + 1, `Try ${idx}`, { decision, answers: parameters })
    h.hooks.createConversation = undefined
    assert.equal(r.isError, true)
    assert.match(String(r.output), errRe)
    assert.equal(h.readSessionDoc(1).mode, 'planning')
    assert.equal(h.createdArtifacts.length, 0)
    assert.equal(h.createdConversations.length, 0)
  }

  // Successful cross-profile approve_handoff
  const resOk = await h.decide(5, 'Approve cross-profile handoff', { decision: 'approve_handoff', answers: { executionProfileId: 'reviewer', executionModel: 'tier/strong', executionThinkingLevel: 'high', feedback: 'Check SECRET_TOKEN handling' } })
  assert.equal(resOk.isError, undefined, String(resOk.output))
  assert.equal(resOk.control, undefined)
  assert.equal(h.runtimeModelCalls.length, 0)
  assert.equal(h.createdArtifacts[0]!.name, 'plan-v1.md')
  assert.deepEqual(h.createdConversations[0]!.init.scope, scope)
  const convB = h.createdConversations[0]!.conversation
  assert.deepEqual({ profileId: convB.profileId, ownedBy: convB.ownedBy, parent: convB.parentConversationId, cwd: convB.cwd, model: convB.model }, {
    profileId: 'reviewer', ownedBy: 'human', parent: undefined, cwd: '/repo', model: 'tier/strong',
  })
  assert.ok(h.updateCalls.some((u) => u.id === convB.id && u.patch.thinkingLevel === 'high'))
  assert.ok(h.sentInputs[0]!.text.includes('conversation:1') && h.sentInputs[0]!.text.includes('plan-v1.md') && h.sentInputs[0]!.text.includes('[REDACTED]') && !h.sentInputs[0]!.text.includes('SECRET_TOKEN'))
  assert.equal(h.readSessionDoc(1).approved?.handoffConversationId, convB.id)
  assert.equal(resOk.presentationMeta?.['handoffConversationId'], convB.id)
  assert.deepEqual(resOk.presentationMeta?.['decision'], {
    en: 'Approved and handed off', 'zh-CN': '已批准并交接',
  })
  assert.equal(resOk.presentationMeta?.['summary'], `@reviewer #${convB.id} · v1 · Cross-Profile Feature`)

  // Same-profile approve_handoff keeps in-place reset
  await h.mode('planning')
  const resSame = await h.decide(6, 'Same-profile handoff', { decision: 'approve_handoff', answers: { executionProfileId: 'assistant' } })
  assert.ok(typeof resSame.control?.handoff === 'string')
  assert.equal(h.createdConversations.length, 1)

  // Standalone handoff: active draft handed off verbatim (goal-less), neutral <upstream_context>, and rollback on send failure
  await h.mode('planning')
  await h.save('Refactor Auth', '## Goal\nMove token parsing to middleware.')
  const resPlan = await h.handoff({ conversationId: 1, profileId: 'reviewer', model: 'tier/strong', thinkingLevel: 'medium' })
  assert.deepEqual({ profileId: resPlan.profileId, nodeId: resPlan.nodeId, cwd: resPlan.cwd, src: resPlan.sourceConversationId }, {
    profileId: 'reviewer', nodeId: 'local', cwd: '/repo', src: 1,
  })
  assert.match(h.sentInputs.at(-1)!.text, /Plan Draft Handoff v\d+: Refactor Auth/)
  assert.ok(h.sentInputs.at(-1)!.text.includes('Move token parsing to middleware.') && h.sentInputs.at(-1)!.text.includes('core:conversations.grep'))
  assert.equal(h.completeTextCalls.length, 0)
  // Goal-less direct handoff keeps the suggested title of the same build (plan title / source title), explicit title still wins
  assert.equal(h.createdConversations.at(-1)!.conversation.title, 'Refactor Auth')
  assert.equal((await h.handoff({ conversationId: 1, profileId: 'reviewer', title: 'Custom' })).conversationId > 0, true)
  assert.equal(h.createdConversations.at(-1)!.conversation.title, 'Custom')

  const resTurns = await h.handoff({ args: '@reviewer' }, { conversationId: 2 })
  assert.equal(resTurns.sourceConversationId, 2)
  assert.equal(h.createdConversations.at(-1)!.conversation.title, 'Handoff: Debugging Thread')
  const sent2 = h.sentInputs[3]!
  for (const s of ['<upstream_context', 'core:conversations.grep', 'core:conversations.get', 'core:conversations.entry', 'Investigate flaky test [REDACTED]', 'Suspect race in cache']) {
    assert.ok(sent2.text.includes(s), `missing ${s}`)
  }
  assert.ok(!sent2.text.includes('SECRET_TOKEN'))

  // Default target profile: no `@profile` / `--profile-id` hands off to the source conversation's own profile.
  const resSelf = await h.handoff({ conversationId: 2 })
  assert.equal(resSelf.profileId, 'assistant')
  assert.equal(h.resolveSpawnTargetCalls.at(-1)?.profileId, 'assistant')

  h.hooks.send = async () => { throw new HelmxError('runtime_closed', 'simulated send failure', 503) }
  await assertRejectsCode(() => h.handoff({ conversationId: 2, profileId: 'reviewer' }), 'runtime_closed', 503)
  assert.equal(h.deletedConversations.length, 1)
})

// 10. Goal-driven handoff: handoff_draft (distill only) and handoff with a confirmed draft
const goalEntries = (): ConversationEntry[] => [
  { id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'Investigate flaky cache test SECRET_TOKEN' } },
  { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Decision: add a TTL keyed by request id.' }] }] },
  { id: 3, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'pnpm test:unit' } }] }] },
  { id: 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: '99 tests passed' }], isError: false }] },
  { id: 5, kind: 'helmx.input', data: { origin: 'human', text: 'Actually drop the TTL, use an LRU instead.' } },
  { id: 6, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Agreed, LRU replaces the TTL decision.' }] }] },
]
const goalProfiles = (): Profile[] => [
  { id: 'assistant', name: 'Assistant', system: 'Main' },
  { id: 'reviewer', name: 'Code Reviewer', system: 'Review' },
]
const briefingFor = (citations: string): string => `## Goal\nVerify the cache fix.\n\n## Corrections\nTTL was dropped for an LRU ${citations}`

async function openGoalHarness(t: TestContext, options: {
  completeText?: (input: CompleteTextCall) => Promise<string>
  entries?: ConversationEntry[]
  profiles?: Profile[]
  onlineNodes?: Set<string>
  getConversationDetail?: (id: number, opts?: { limit?: number; cursor?: string }) => Promise<ConversationDetail>
} = {}) {
  return openPlanHarness(t, {
    completeText: options.completeText ?? (async () => { throw new HelmxError('unsupported', 'unexpected completeText call', 501) }),
    ...(options.getConversationDetail ? { getConversationDetail: options.getConversationDetail } : {}),
    seedConversations: [
      makeConversationSummary({ id: 1, profileId: 'assistant', title: 'Cache investigation', cwd: '/repo/main', stateChangeSeq: 3 }),
      makeConversationSummary({ id: 3, profileId: 'assistant', title: 'Empty Thread', cwd: '/repo/main' }),
    ],
    seedProfiles: options.profiles ?? goalProfiles(),
    onlineNodes: options.onlineNodes,
    conversationEntries: new Map<number, ConversationEntry[]>([[1, options.entries ?? goalEntries()]]),
  })
}

test('handoff drafts preserve source attribution in the excerpt, evidence, and source list', async t => {
  const h = await openGoalHarness(t, {
    entries: mixedSourceEntries(),
    completeText: async () => 'Keep the requirement and verify the published work [conversation:1#1] [conversation:1#4] [conversation:1#11]',
  })
  const excerpt = await h.draft({ conversationId: 1 })
  for (const line of [
    'speaker="user">\nHuman requirement', 'speaker="agent">\nAgent proposal', 'speaker="trigger">\nScheduled check',
    'speaker="input">\nInput of unknown origin', 'speaker="upstream_assistant" reply_source="Work report &amp; check">\nPublished result',
  ]) assert.ok(excerpt.draft.includes(line), line)
  assert.doesNotMatch(excerpt.draft, /INTERNAL|Tests passed/)
  assert.equal(h.completeTextCalls.length, 0)

  const distillation = await h.draft({ conversationId: 1, goal: 'Verify the work' })
  const prompt = h.completeTextCalls[0]!.text
  const evidence = [
    '[conversation:1#1 user]\nHuman requirement', '[conversation:1#3 agent]\nAgent proposal',
    '[conversation:1#4 tool; call conversation:1#2]\nbash {"command":"pnpm test"}\n→ Tests passed',
    '[conversation:1#5 trigger]\nScheduled check', '[conversation:1#6 input]\nInput of unknown origin',
    '[conversation:1#11 Assistant (public background reply: Work report & check)]\nPublished result',
  ]
  const positions = evidence.map(item => prompt.indexOf(item))
  assert.ok(positions.every((i, index) => i > (positions[index - 1] ?? -1)))
  assert.doesNotMatch(prompt, /INTERNAL|conversation:1#(?:8|9|10)\b/)
  assert.deepEqual(distillation.sources.map(({ entryId, role }) => [entryId, role]), [
    [1, 'user'], [3, 'agent'], [4, 'tool'], [5, 'trigger'], [6, 'input'], [7, 'assistant'], [11, 'assistant'],
  ])
  assert.deepEqual(parseHandoffDraft(distillation)?.sources, distillation.sources)
})

test('handoff_draft: goal-driven distillation is citable, bounded, redacted, and creates nothing', async (t) => {
  const h = await openGoalHarness(t, { completeText: async () => briefingFor('[conversation:1#5] [conversation:1#6]') })
  const before = { convs: h.createdConversations.length, sent: h.sentInputs.length, planDoc: JSON.stringify(h.readSessionDoc(1)) }
  const res = await h.draft({ conversationId: 1, args: '@reviewer Verify the cache fix' })
  assert.deepEqual(
    { src: res.sourceConversationId, profileId: res.profileId, profileName: res.profileName, nodeId: res.nodeId, cwd: res.cwd, kind: res.kind, goal: res.goal, title: res.title, sources: res.sources },
    {
      src: 1, profileId: 'reviewer', profileName: 'Code Reviewer', nodeId: 'local', cwd: '/repo', kind: 'goal', goal: 'Verify the cache fix',
      title: 'Handoff: Verify the cache fix',
      sources: [{ entryId: 1, role: 'user' }, { entryId: 2, role: 'assistant' }, { entryId: 4, role: 'tool' }, { entryId: 5, role: 'user' }, { entryId: 6, role: 'assistant' }],
    },
  )
  assert.ok(res.draft.startsWith('Handoff from conversation:1 (profile: assistant)'))
  assert.ok(res.draft.includes('TTL was dropped for an LRU [conversation:1#5] [conversation:1#6]') && res.draft.includes('core:conversations.entry') && res.draft.includes('unverified summary'))
  assert.equal(res.draft.includes('Investigate flaky cache test'), false)
  assert.ok(Buffer.byteLength(res.draft, 'utf8') <= PLAN_HANDOFF_MAX_BYTES)
  assert.deepEqual({ convs: h.createdConversations.length, sent: h.sentInputs.length, planDoc: JSON.stringify(h.readSessionDoc(1)) }, before)

  // Exactly one stateless completion on the source conversation's model, with citable evidence and both the early decision and its reversal.
  assert.equal(h.completeTextCalls.length, 1)
  const call = h.completeTextCalls[0]!
  assert.deepEqual({ conversationId: call.conversationId, model: call.model, systemPrompt: call.systemPrompt, maxTokens: call.maxTokens }, {
    conversationId: 1, model: undefined, systemPrompt: HANDOFF_GOAL_DISTILL_SYSTEM_PROMPT, maxTokens: 3_000,
  })
  assert.ok(call.text.startsWith('Handoff Goal:\n\nVerify the cache fix'))
  for (const needle of ['[conversation:1#1 user]', 'Investigate flaky cache test [REDACTED]', '[conversation:1#2 assistant]', 'Decision: add a TTL', '[conversation:1#4 tool; call conversation:1#3]', 'pnpm test:unit', '99 tests passed', '[conversation:1#5 user]', 'Actually drop the TTL', '[conversation:1#6 assistant]']) {
    assert.ok(call.text.includes(needle), `evidence missing ${needle}`)
  }
  assert.equal(call.text.includes('SECRET_TOKEN'), false)
  assert.equal(call.signal, undefined)

  // Default profile (no `@profile`), explicit goal vs args conflict, and offline node fail before any model call
  const selfRes = await h.draft({ conversationId: 1, goal: 'Verify the cache fix' })
  assert.deepEqual({ profileId: selfRes.profileId, kind: selfRes.kind, cwd: selfRes.cwd }, { profileId: 'assistant', kind: 'goal', cwd: '/repo' })
  await assertRejectsCode(() => h.draft({ conversationId: 1, goal: 'other', args: '@reviewer Verify' }), 'validation_error', 400)
  const off = await openGoalHarness(t, { completeText: async () => 'unused', profiles: [{ id: 'assistant', name: 'Assistant', system: 'Main' }, { id: 'remote', name: 'Remote', system: 'R' }], onlineNodes: new Set(['local']) })
  off.project.defaultWorkspaceId = 'offline'
  off.project.workspaces.push({ id: 'offline', nodeId: 'node-off', cwd: '/remote' })
  await assertRejectsCode(() => off.draft({ conversationId: 1, profileId: 'remote', goal: 'Verify' }), 'node_offline', 409)
  assert.equal(off.completeTextCalls.length, 0)
  assert.equal(h.completeTextCalls.length, 2)
})

test('handoff_draft: no goal keeps the deterministic paths (plan verbatim / neutral context); a goal filters an existing plan instead of appending it', async (t) => {
  const h = await openGoalHarness(t, { completeText: async () => briefingFor('[conversation:1#6]') })
  const planRes = await h.draft({ conversationId: 1, args: '@reviewer' })
  assert.equal(planRes.kind, 'context')
  assert.equal(planRes.sources.length, 0)
  assert.ok(planRes.draft.includes('<upstream_context') && planRes.draft.includes('Suspect race in cache') === false)

  // Goal + existing plan A that was later rejected: the model sees a bounded plan excerpt AND the later turns; the plan is never pasted whole.
  await h.mode('planning')
  await h.save('Cache Plan A', `## Goal\nShip the TTL cache.\n\n## Proposed Changes\n${'step detail line\n'.repeat(900)}`)
  const withPlan = await h.draft({ conversationId: 1, args: '@reviewer Continue the cache work under the new goal' })
  assert.equal(withPlan.kind, 'goal')
  assert.ok(withPlan.title.startsWith('Handoff: Continue the cache work'))
  assert.equal(withPlan.draft.includes('## Proposed Changes\nstep detail line'), false)
  const call = h.completeTextCalls[0]!
  assert.ok(call.text.includes('[plan conversation:1] Plan v1 "Cache Plan A" — unapproved draft (read in full via run_action builtin:plan.get with conversationId 1)'))
  assert.ok(call.text.includes('Ship the TTL cache.') && call.text.includes('Excerpt (') && call.text.includes('truncated):'))
  assert.ok(call.text.includes('[conversation:1#5 user]\nActually drop the TTL, use an LRU instead.'))
  assert.ok(withPlan.draft.includes('Plan v1 "Cache Plan A" (unapproved draft) exists on the source conversation'))
  assert.ok(Buffer.byteLength(call.text, 'utf8') <= PLAN_HANDOFF_MATERIAL_MAX_BYTES + 12_000)

  // Approved plan (real approval flow): the excerpt points at the archived artifact instead of builtin:plan.get
  await h.decide(1, 'Approve plan A', { decision: 'approve', answers: {} })
  assert.equal(h.createdArtifacts[0]?.name, 'plan-v1.md')
  const approvedRes = await h.draft({ conversationId: 1, args: '@reviewer Continue the cache work' })
  assert.equal(approvedRes.kind, 'goal')
  assert.ok(h.completeTextCalls[1]!.text.includes('approved, archived as plan-v1.md (read_artifact id art-1 on conversation:1)'))
  const noGoal = await h.draft({ conversationId: 1, args: '@reviewer' })
  assert.equal(noGoal.kind, 'plan')
  assert.ok(noGoal.draft.startsWith('Approved Plan Handoff v1: Cache Plan A'))
  assert.equal(h.completeTextCalls.length, 2)
})

test('handoff_draft: model failures are explicit and leave no residue; citations must be grounded in the evidence', async (t) => {
  const h = await openGoalHarness(t, { completeText: async () => { throw new HelmxError('model_provider_failed', 'upstream down', 502) } })
  await assertRejectsCode(() => h.draft({ conversationId: 1, args: '@reviewer Verify' }), 'model_provider_failed', 502)
  assert.equal(h.createdConversations.length, 0)

  for (const [reply, message] of [
    ['', 'empty handoff briefing'],
    ['## Goal\nAll good, trust me.', 'without any source citation'],
    ['## Goal\nSee [conversation:1#5] and [conversation:1#999]', 'not part of the handoff evidence: conversation:1#999'],
    ['## Goal\nSee [conversation:9#1]', 'not part of the handoff evidence: conversation:9#1'],
    ['## Goal\n' + 'x'.repeat(20_000) + ' [conversation:1#1]', 'exceeds 16384 bytes'],
  ] as const) {
    const h2 = await openGoalHarness(t, { completeText: async () => reply })
    await assertRejectsCode(() => h2.draft({ conversationId: 1, args: '@reviewer Verify' }), 'handoff_distill_failed', 502, message)
    assert.equal(h2.createdConversations.length, 0)
  }
  // Empty conversation cannot be distilled; an aborted request passes the signal through to completeText
  const h3 = await openGoalHarness(t, { completeText: async () => briefingFor('[conversation:1#1]') })
  await assertRejectsCode(() => h3.draft({ conversationId: 3, args: '@reviewer Verify' }), 'validation_error', 400)
  const ac = new AbortController()
  const pending = h3.draft({ conversationId: 1, args: '@reviewer Verify' }, { signal: ac.signal })
  ac.abort()
  await pending.catch(() => {})
  assert.equal(h3.completeTextCalls.at(-1)?.signal, ac.signal)
})

test('handoff refuses to send a briefing when the source changes project during distillation', async t => {
  const entered = deferred<void>()
  const release = deferred<void>()
  const h = await openGoalHarness(t, { completeText: async () => {
    entered.resolve()
    await release.promise
    return briefingFor('[conversation:1#5]')
  } })
  const pending = h.handoff({ conversationId: 1, args: '@reviewer Verify' })
  await entered.promise
  h.project.id = 'moved'
  release.resolve()
  await assertRejectsCode(() => pending, 'handoff_target_changed', 409)
  assert.deepEqual(h.createdConversations, [])
  assert.deepEqual(h.sentInputs, [])
})

test('handoff: a confirmed draft is sent verbatim to the prepared environment; direct goal handoff distills before creating', async (t) => {
  const h = await openGoalHarness(t, { completeText: async () => briefingFor('[conversation:1#5] [conversation:1#6]') })
  const prepared = await h.draft({ conversationId: 1, args: '@reviewer Verify the cache fix' })
  assert.equal(h.completeTextCalls.length, 1)

  // Cross-node: an online project workspace resolves to its own node/cwd and the confirmed draft lands there verbatim
  const remote = await openGoalHarness(t, {
    completeText: async () => briefingFor('[conversation:1#6]'),
    profiles: [{ id: 'assistant', name: 'Assistant', system: 'Main' }, { id: 'remote-on', name: 'Remote Coder', system: 'R' }],
    onlineNodes: new Set(['local', 'node-on']),
  })
  remote.project.defaultWorkspaceId = 'remote'
  remote.project.workspaces.push({ id: 'remote', nodeId: 'node-on', cwd: '/remote/work' })
  const remoteDraft = await remote.draft({ conversationId: 1, args: '@remote-on Verify the cache fix' })
  assert.deepEqual({ profileId: remoteDraft.profileId, nodeId: remoteDraft.nodeId, cwd: remoteDraft.cwd }, { profileId: 'remote-on', nodeId: 'node-on', cwd: '/remote/work' })
  const remoteRes = await remote.handoff({ conversationId: 1, profileId: 'remote-on', draft: remoteDraft.draft, title: remoteDraft.title, expectedScope: remoteDraft.scope, expectedNodeId: 'node-on', expectedCwd: '/remote/work' })
  assert.deepEqual({ nodeId: remoteRes.nodeId, cwd: remoteRes.cwd, init: remote.createdConversations[0]!.init.nodeId, sent: remote.sentInputs[0]!.text === remoteDraft.draft }, {
    nodeId: 'node-on', cwd: '/remote/work', init: 'node-on', sent: true,
  })
  assert.equal(remote.completeTextCalls.length, 1)

  // Confirmed draft: verbatim (edited) text, prepared title, no second model call, model/thinkingLevel applied to the new conversation
  const edited = `${prepared.draft}\n\n**Edited by user**: focus on the LRU first.\n\n    indented code stays indented`
  h.project.id = 'moved'
  await assertRejectsCode(() => h.handoff({ conversationId: 1, profileId: prepared.profileId, draft: edited,
    expectedScope: prepared.scope, expectedNodeId: prepared.nodeId, expectedCwd: prepared.cwd }), 'handoff_target_changed', 409)
  assert.equal(h.createdConversations.length, 0)
  h.project.id = scope.id
  const res = await h.handoff({
    conversationId: 1, profileId: prepared.profileId, draft: edited, title: prepared.title, expectedScope: prepared.scope, expectedNodeId: prepared.nodeId, expectedCwd: prepared.cwd,
    model: 'tier/strong', thinkingLevel: 'high',
  })
  assert.deepEqual({ profileId: res.profileId, nodeId: res.nodeId, cwd: res.cwd, src: res.sourceConversationId }, { profileId: 'reviewer', nodeId: 'local', cwd: '/repo', src: 1 })
  assert.equal(h.sentInputs.at(-1)!.text, edited)
  assert.equal(h.createdConversations.at(-1)!.conversation.title, 'Handoff: Verify the cache fix')
  assert.equal(h.createdConversations.at(-1)!.init.model, 'tier/strong')
  assert.ok(h.updateCalls.some((u) => u.id === res.conversationId && u.patch.thinkingLevel === 'high'))
  assert.equal(h.completeTextCalls.length, 1)

  // Draft bound/redaction validation happens before anything is created
  for (const [input, code] of [
    [{ draft: '   ' }, 'validation_error'],
    [{ draft: 'x'.repeat(PLAN_HANDOFF_MAX_BYTES + 1) }, 'validation_error'],
  ] as const) {
    await assertRejectsCode(() => h.handoff({ conversationId: 1, profileId: 'reviewer', expectedNodeId: 'local', expectedCwd: prepared.cwd, expectedScope: prepared.scope, ...input }), code, 400)
  }
  assert.equal(h.createdConversations.length, 1)

  // Direct goal handoff (CLI / Agent / Workflow parity): distill first, then create and send the same composed draft
  const direct = await h.handoff({ conversationId: 1, args: '@reviewer Verify the cache fix' })
  assert.equal(h.completeTextCalls.length, 2)
  assert.equal(h.sentInputs.at(-1)!.text, prepared.draft)
  assert.equal(h.createdConversations.at(-1)!.conversation.id, direct.conversationId)
  assert.equal(h.createdConversations.at(-1)!.conversation.title, 'Handoff: Verify the cache fix')

  // Send failure after a successful distillation rolls the new conversation back
  h.hooks.send = async () => { throw new HelmxError('runtime_closed', 'simulated send failure', 503) }
  await assertRejectsCode(() => h.handoff({ conversationId: 1, args: '@reviewer Verify again' }), 'runtime_closed', 503)
  assert.deepEqual(h.deletedConversations, [direct.conversationId + 1])
})

test('handoff goal helpers: citation extraction, evidence formatting, confirmed-draft guards, and title resolution', async (t) => {
  assert.deepEqual(extractHandoffCitations('a [conversation:12#3] b conversation:12#4 conversation:9#1 c#5'), [
    { conversationId: 12, entryId: 3 }, { conversationId: 12, entryId: 4 }, { conversationId: 9, entryId: 1 },
  ])
  const selection = selectConversationEvidence({ entries: goalEntries(), redact: (s) => s, includeToolEvidence: true, maxTurns: 1 })
  assert.ok(selection.gaps.length > 0)
  const rendered = formatHandoffEvidence(selection, 7)
  assert.ok(rendered.startsWith('[... ') && rendered.includes('message(s) omitted from this evidence ...]'))
  assert.ok(rendered.includes('[conversation:7#5 user]\nActually drop the TTL, use an LRU instead.') && rendered.includes('[conversation:7#6 assistant]'))

  const redact = (s: string) => s.replaceAll('SECRET_TOKEN', '[REDACTED]')
  assert.equal(validateConfirmedHandoffDraft('  body SECRET_TOKEN  ', redact), '  body [REDACTED]  ')
  assert.equal(validateConfirmedHandoffDraft('    code\n  more', redact), '    code\n  more')
  assert.throws(() => validateConfirmedHandoffDraft('SECRET_TOKEN', (s) => s.replaceAll('SECRET_TOKEN', '')), (err: unknown) => err instanceof HelmxError && err.code === 'validation_error')
  const ok = validateDistilledBriefing('## Goal\nSee [conversation:1#1]', { conversationId: 1, citableEntryIds: new Set([1]), redact })
  assert.equal(ok, '## Goal\nSee [conversation:1#1]')
  assert.throws(() => validateDistilledBriefing('## Goal\nSee [conversation:1#2]', { conversationId: 1, citableEntryIds: new Set([1]), redact }), /not part of the handoff evidence/)

  const target = { scope, profile: { id: 'reviewer', name: 'Reviewer', system: '' }, nodeId: 'local', cwd: '/repo/review' }
  assert.doesNotThrow(() => assertHandoffTargetAnchor({}, target))
  assert.throws(() => assertHandoffTargetAnchor({ draft: 'x' }, target), /requires expectedScope, expectedNodeId and expectedCwd/)
  assert.throws(() => assertHandoffTargetAnchor({ expectedNodeId: 'local' }, target), /must be given together/)
  assert.doesNotThrow(() => assertHandoffTargetAnchor({ draft: 'x', expectedScope: scope, expectedNodeId: 'local', expectedCwd: '/repo/review' }, target))
  // Anchors given without a draft are honoured too (direct pass-through path re-checks the prepared environment).
  assert.throws(() => assertHandoffTargetAnchor({ expectedNodeId: 'local', expectedCwd: '/repo/other' }, target), (err: unknown) => err instanceof HelmxError && err.code === 'handoff_target_changed' && err.status === 409)
  let changedDetails: unknown
  assert.throws(() => assertHandoffTargetAnchor({ draft: 'x', expectedScope: scope, expectedNodeId: 'local', expectedCwd: '/repo/other' }, target), (err: unknown) => {
    changedDetails = (err as HelmxError).details
    return err instanceof HelmxError && err.code === 'handoff_target_changed' && err.status === 409
  })
  assert.deepEqual(changedDetails, { profileId: 'reviewer', expected: { nodeId: 'local', cwd: '/repo/other' }, actual: { nodeId: 'local', cwd: '/repo/review' } })
  assert.deepEqual([
    resolveHandoffTitle(undefined, '', 12, redact), resolveHandoffTitle(undefined, 'Fix cache', 12, redact), resolveHandoffTitle('  Custom title  ', 'Fix cache', 12, redact),
  ], ['Handoff from #12', 'Handoff: Fix cache', 'Custom title'])

  // Same-turn tool flood after the latest user correction: the correction and its turn stay in the material (selector blocks by user turn)
  const flooded: ConversationEntry[] = []
  for (let i = 0; i < 100; i += 1) {
    flooded.push({ id: 1000 + i * 3, kind: 'helmx.input', data: { origin: 'human', text: `context question ${i} ${'x'.repeat(480)}` } })
    flooded.push({ id: 1001 + i * 3, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `answer ${i} ${'y'.repeat(480)}` }] }] })
    flooded.push({ id: 1002 + i * 3, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ack' }] }] })
  }
  flooded.push({ id: 5000, kind: 'helmx.input', data: { origin: 'human', text: `LATEST_CORRECTION: withdraw the earlier migration, keep the legacy table. ${'z'.repeat(440)}` } })
  for (let i = 0; i < 80; i += 1) {
    flooded.push({ id: 5001 + i * 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: `f${i}`, name: 'bash', arguments: { command: `echo ${i}` } }] }] })
    flooded.push({ id: 5002 + i * 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: `f${i}`, toolName: 'bash', content: [{ type: 'text', text: `diagnostic output ${i} ${'w'.repeat(500)}` }] }] })
  }
  const floodedRes = selectBoundedHandoffEvidence(flooded, redact, 9)
  assert.ok(Buffer.byteLength(floodedRes.rendered, 'utf8') <= PLAN_HANDOFF_MATERIAL_MAX_BYTES)
  assert.ok(floodedRes.rendered.includes('[conversation:9#5000 user]\nLATEST_CORRECTION: withdraw the earlier migration'), 'latest correction kept')
  assert.ok(floodedRes.rendered.includes('context question 0'), 'earliest constraint kept')
  assert.deepEqual(floodedRes.selection.pending, { kind: 'unanswered_input', role: 'user' })
  assert.ok(floodedRes.rendered.includes('[... ') && floodedRes.selection.gaps.length <= 6)
  assert.equal(floodedRes.selection.units.filter((u) => u.role === 'tool').length <= 10, true, 'same-turn tool results are capped')

  // Pending / abandoned tool units are rendered as such but are neither sources nor citable references
  const pendingEntries: ConversationEntry[] = [
    ...goalEntries(),
    { id: 7, kind: 'helmx.input', data: { origin: 'human', text: 'One more check' } },
    { id: 8, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c9', name: 'bash', arguments: { command: 'pnpm test' } }] }] },
  ]
  const pendingRes = selectBoundedHandoffEvidence(pendingEntries, redact, 1)
  assert.deepEqual(pendingRes.selection.pending, { kind: 'pending_tool_call', toolName: 'bash' })
  assert.ok(pendingRes.rendered.includes('[tool bash pending; no result, not citable]'))
  assert.equal(pendingRes.rendered.includes('conversation:1#8'), false)
  // A call that never returned before the turn's final reply is `abandoned`: rendered without a reference and flagged in the draft notes
  const abandonedEntries: ConversationEntry[] = [
    ...goalEntries(),
    { id: 7, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c9', name: 'bash', arguments: { command: 'pnpm test' } }] }] },
    { id: 8, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Moving on without that check.' }] }] },
  ]
  const abandonedRes = selectBoundedHandoffEvidence(abandonedEntries, redact, 1)
  assert.equal(abandonedRes.selection.units.some((u) => u.abandoned === true), true)
  assert.ok(formatHandoffEvidence(abandonedRes.selection, 1).includes('[tool bash abandoned; no result, not citable]'))
  const abandonedH = await openGoalHarness(t, { completeText: async () => briefingFor('[conversation:1#6]'), entries: abandonedEntries })
  const abandonedDraft = await abandonedH.draft({ conversationId: 1, args: '@reviewer Finish the checks' })
  assert.ok(abandonedDraft.draft.includes('Note: 1 tool call(s) in the source conversation ended without a result (bash); treat their outcome as unknown.'))
  assert.equal(abandonedDraft.sources.some((s) => s.role === 'tool' && s.entryId === 7), false)
  assert.ok(abandonedH.completeTextCalls[0]!.text.includes('[tool bash abandoned; no result, not citable]'))
  assert.equal(abandonedH.completeTextCalls[0]!.text.includes('conversation:1#7'), false)
  const pendingIds = new Set(pendingRes.selection.units.filter((u) => u.pending !== true && u.abandoned !== true && u.entryId !== undefined).map((u) => u.entryId))
  assert.equal(pendingIds.has(8), false)
  assert.throws(() => validateDistilledBriefing('## Goal\nSee [conversation:1#8]', { conversationId: 1, citableEntryIds: pendingIds as Set<number>, redact }), /not part of the handoff evidence/)

  // One user input followed by many long final replies (continue without new input): still bounded, latest input and final reply kept
  const longReplies: ConversationEntry[] = [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'the only constraint' } }]
  for (let i = 0; i < 15; i += 1) longReplies.push({ id: 2 + i, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `final reply ${i} ${'q'.repeat(4_300)}` }] }] })
  const longRes = selectBoundedHandoffEvidence(longReplies, redact, 5)
  assert.ok(Buffer.byteLength(longRes.rendered, 'utf8') <= PLAN_HANDOFF_MATERIAL_MAX_BYTES)
  assert.ok(longRes.rendered.includes('[conversation:5#1 user]\nthe only constraint') && longRes.rendered.includes('final reply 14'))

  // The draft's own run_action call (agent path) is stripped from the material and never reported as pending
  const selfCall: ConversationEntry[] = [
    ...goalEntries(),
    { id: 7, kind: 'helmx.input', data: { origin: 'human', text: 'Wrap up' } },
    { id: 8, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'c9', name: 'run_action', arguments: { actionId: 'builtin:plan.handoff_draft', input: { goal: 'Wrap up' } } }] }] },
  ]
  const selfSel = stripSelfHandoffCall(selectBoundedHandoffEvidence(selfCall, redact, 1).selection)
  assert.equal(selfSel.pending, undefined)
  assert.equal(selfSel.units.some((u) => u.entryId === 8), false)
  assert.ok(selfSel.gaps.at(-1)!.beforeIndex === selfSel.totalUnits && selfSel.gaps.at(-1)!.count >= 1)
  const pendingSel = selectBoundedHandoffEvidence(pendingEntries, redact, 1).selection
  assert.equal(stripSelfHandoffCall(pendingSel), pendingSel)

  // Dense short conversation: the citable rendering (headers + gap markers) is re-selected until it fits, and the tail correction survives
  const dense: ConversationEntry[] = []
  for (let i = 0; i < 800; i += 1) {
    dense.push({ id: i * 3 + 1, kind: 'helmx.input', data: { origin: 'human', text: `ok ${i}` } })
    dense.push({ id: i * 3 + 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `ack ${i}` }] }] })
    dense.push({ id: i * 3 + 3, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: `c${i}`, name: 'bash', arguments: { command: `echo ${i}` } }] }] })
    dense.push({ id: i * 3 + 4, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', content: [{ type: 'text', text: 'ok' }] }] })
  }
  dense.push({ id: 99901, kind: 'helmx.input', data: { origin: 'human', text: 'Correction: drop everything, the final decision is LRU.' } })
  dense.push({ id: 99902, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Final: LRU.' }] }] })
  const denseRes = selectBoundedHandoffEvidence(dense, redact, 3)
  assert.ok(Buffer.byteLength(denseRes.rendered, 'utf8') <= PLAN_HANDOFF_MATERIAL_MAX_BYTES)
  assert.ok(denseRes.rendered.includes('[conversation:3#99901 user]\nCorrection: drop everything') && denseRes.rendered.includes('[conversation:3#99902 assistant]'))
  assert.ok(denseRes.rendered.includes('[... ') && denseRes.selection.omittedUnits > 0)

  // Material paging: newest page first, bounded by PLAN_HANDOFF_MATERIAL_MAX_ENTRIES, `hasOlderHistory` only when the start was never reached
  const page = (ids: number[], nextCursor?: string): ConversationDetail => ({ ...makeConversationSummary({ id: 1 }), entries: ids.map((n) => ({ id: n, kind: 'helmx.input', data: { origin: 'human', text: `m${n}` } })), ...(nextCursor ? { nextCursor } : {}) })
  const detailCalls: Array<{ limit?: number; cursor?: string }> = []
  const h = await openGoalHarness(t, {
    completeText: async () => 'unused',
    getConversationDetail: async (id, opts) => {
      detailCalls.push({ ...(opts?.limit !== undefined ? { limit: opts.limit } : {}), ...(opts?.cursor !== undefined ? { cursor: opts.cursor } : {}) })
      if (opts?.cursor === undefined) return page([501, 502], 'c1')
      if (opts.cursor === 'c1') return page([3, 4], 'c2')
      return page([1, 2])
    },
  })
  assert.deepEqual(await loadHandoffMaterialEntries({ host: { getConversationDetail: (id: number, o?: { limit?: number; cursor?: string }) => h.backend.getConversationDetail(id, o) } } as never, 1), {
    entries: [1, 2, 3, 4, 501, 502].map((n) => ({ id: n, kind: 'helmx.input', data: { origin: 'human', text: `m${n}` } })),
    hasOlderHistory: false,
  })
  assert.deepEqual(detailCalls, [{ limit: 500 }, { limit: 500, cursor: 'c1' }, { limit: 500, cursor: 'c2' }])
  const truncated = await openGoalHarness(t, {
    completeText: async () => 'unused',
    getConversationDetail: async (_id, opts) => (opts?.cursor === undefined ? page(Array.from({ length: 500 }, (_, i) => i + 1), 'older') : page(Array.from({ length: 500 }, (_, i) => i + 501), 'older')),
  })
  const loaded = await loadHandoffMaterialEntries({ host: { getConversationDetail: (id: number, o?: { limit?: number; cursor?: string }) => truncated.backend.getConversationDetail(id, o) } } as never, 1)
  assert.equal(loaded.entries.length, PLAN_HANDOFF_MATERIAL_MAX_ENTRIES)
  assert.equal(loaded.hasOlderHistory, true)
})
