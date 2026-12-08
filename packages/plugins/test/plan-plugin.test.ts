/**
 * builtin:plan unit & PluginHost behavior tests:
 * contracts, registration/UI/bilingual copy, actions & scope guard, onInput & onBeforeTurn hooks,
 * plan_save / update_draft / plan_propose flows (CAS, handoff, model switch, rollback),
 * lifecycle (hydration, reconcile, inUse, liveTasks, conversation.deleted, pi.reset, helmx.rewind, stop),
 * and CONVERSATION_ACTION_GUARD_CAPABILITY_ID read-only enforcement.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import {
  COMPOSER_DOCK_SLOT,
  COMPOSER_MENU_SLOT,
  COMPOSER_TOOLBAR_SLOT,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  assertBoundedPresentationMeta,
  parseNonEmptyLocalizedText,
  type ArtifactMetadata,
  type AskCreateSpec,
  type AskResult,
  type BeforeTurnHookPayload,
  type ConversationActionGuardCapability,
  type ConversationPatch,
  type ConversationSummary,
  type LocalizedText,
  type PluginToolResultEnvelope,
  type PluginToolSpec,
} from '@helmx/protocol'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { hostBackendStub, pluginToolResult } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  PLAN_BADGES_DOC,
  PLAN_COMMAND_ID,
  PLAN_COMMAND_SLASH,
  PLAN_HANDOFF_MAX_BYTES,
  PLAN_INPUT_META_KEY,
  PLAN_MARKDOWN_MAX_BYTES,
  PLAN_MODE_SECTION_ID,
  PLAN_MODE_TOOL_WHITELIST,
  PLAN_PANEL_ID,
  PLAN_PLUGIN_ID,
  PLAN_RECORD_DOC,
  PLAN_SESSION_DOC,
  PLAN_SUMMARY_MAX_CHARS,
  PLAN_TITLE_MAX_CHARS,
  PLAN_TOOL_META_SCHEMA,
  PLAN_TOOL_PROPOSE,
  PLAN_TOOL_SAVE,
  asPlanDeletedConversationId,
  createPlanPlugin,
  hasPlanModeInputMeta,
  isPlanConversationEligible,
  parsePlanSlashInput,
  type PlanBadgesDoc,
  type PlanConversationRecord,
  type PlanPluginOptions,
  type PlanSessionView,
} from '../src/plan.js'
import { MAX_PLAN_BADGE_ENTRIES, createPlanStateManager, resolveNextPreviousDraft } from '../src/plan/state.js'
import {
  MemoryConfigStore,
  MemoryDocStore,
  MemoryKvStore,
  MemorySessionDocStore,
  assertRejectsCode,
  cleanupDir,
  deferred,
  makeConversationSummary,
  makeTempDir,
  waitFor,
  type Deferred,
} from './helpers/plugin-test-env.js'

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
const HAN_RE = /[\u4e00-\u9fff]/

const makeToolSpec = (name: string): PluginToolSpec => ({
  name,
  description: `Tool ${name}`,
  inputSchema: { type: 'object', properties: {} },
  execute: () => 'ok',
})

type RuntimeModelTarget = { model: string; thinkingLevel?: string; resetOnRunEnd?: boolean } | null

interface PendingAskEntry {
  spec: AskCreateSpec
  id: string
  status: 'pending' | 'answered' | 'cancelled' | 'superseded'
  waiter: Deferred<AskResult>
}

interface PlanHarness {
  host: PluginHost
  kvStore: MemoryKvStore
  sessionDocStore: MemorySessionDocStore
  docStore: MemoryDocStore
  configStore: MemoryConfigStore
  conversations: Map<number, ConversationSummary>
  createdAsks: AskCreateSpec[]
  cancelledAsks: Array<{ askId: string; reason: 'cancelled' | 'superseded' }>
  createdArtifacts: Array<{ conversationId: number; name: string; text: string; artifact: ArtifactMetadata }>
  updateCalls: Array<{ id: number; patch: ConversationPatch }>
  runtimeModelCalls: Array<{ id: number; target: RuntimeModelTarget }>
  emittedEvents: Array<{ type: string; payload: unknown }>
  pendingAsks: Map<string, PendingAskEntry>
  setRuntimeModelHandler(fn: ((id: number, target: RuntimeModelTarget) => Promise<ConversationSummary>) | undefined): void
  setCreateArtifactHandler(
    fn: ((conversationId: number, input: { name: string; bytes: Uint8Array; mimeType?: string }) => Promise<ArtifactMetadata>) | undefined,
  ): void
  answerAsk(askId: string, answers: Record<string, string>): void
  cancelAsk(askId: string, reason: 'cancelled' | 'superseded'): void
  dispatchEvent(type: string, payload: unknown): Promise<void>
  readBadgesDoc(): PlanBadgesDoc
  readSessionDoc(conversationId: number): PlanSessionView
  act<T = PlanSessionView>(action: string, input?: Record<string, unknown>, ctx?: { conversationId?: number }): Promise<T>
  save(title: string, markdown: string, conversationId?: number): Promise<PluginToolResultEnvelope>
  propose(summary: string, conversationId?: number, signal?: AbortSignal): Promise<PluginToolResultEnvelope>
}

async function openPlanHarness(
  t: TestContext,
  options: {
    pluginOptions?: PlanPluginOptions
    initialConfig?: Record<string, unknown>
    deferServices?: boolean
    kvStore?: MemoryKvStore
    sessionDocStore?: MemorySessionDocStore
    skipClientRoot?: boolean
    seedConversations?: ConversationSummary[]
  } = {},
): Promise<PlanHarness> {
  const dataDir = await makeTempDir('helmx-plan-unit-')
  const clientDir = options.skipClientRoot ? undefined : await makeTempDir('helmx-plan-client-')
  if (clientDir !== undefined) {
    writeFileSync(
      join(clientDir, 'index.tsx'),
      ['PlanMenuItem', 'PlanToolbarButton', 'PlanActiveTray', 'PlanWorkbenchPanel', 'PlanToolRow']
        .map((n) => `export function ${n}() { return null }`)
        .join('\n'),
      'utf8',
    )
  }

  const kvStore = options.kvStore ?? new MemoryKvStore()
  const sessionDocStore = options.sessionDocStore ?? new MemorySessionDocStore()
  const docStore = new MemoryDocStore()
  const configStore = new MemoryConfigStore(options.initialConfig ?? {})
  const conversations = new Map<number, ConversationSummary>()
  for (const conv of options.seedConversations ?? [makeConversationSummary({ id: 1, stateChangeSeq: 5 })]) {
    conversations.set(conv.id, conv)
  }

  const createdAsks: AskCreateSpec[] = []
  const cancelledAsks: Array<{ askId: string; reason: 'cancelled' | 'superseded' }> = []
  const createdArtifacts: Array<{ conversationId: number; name: string; text: string; artifact: ArtifactMetadata }> = []
  const updateCalls: Array<{ id: number; patch: ConversationPatch }> = []
  const runtimeModelCalls: Array<{ id: number; target: RuntimeModelTarget }> = []
  const emittedEvents: Array<{ type: string; payload: unknown }> = []
  const listeners = new Map<string, Set<(payload: unknown) => Promise<void> | void>>()
  const pendingAsks = new Map<string, PendingAskEntry>()

  let customRuntimeModel: ((id: number, target: RuntimeModelTarget) => Promise<ConversationSummary>) | undefined
  let customCreateArtifact:
    | ((conversationId: number, input: { name: string; bytes: Uint8Array; mimeType?: string }) => Promise<ArtifactMetadata>)
    | undefined
  let artifactSeq = 0

  const backend: PluginHostBackend = {
    ...hostBackendStub(),
    isClosing: () => false,
    redact: (text) => text.replaceAll('SECRET_TOKEN', '[REDACTED]'),
    listConversations(filter) {
      let items = [...conversations.values()].map((c) => structuredClone(c))
      if (filter?.ownedBy !== undefined) items = items.filter((c) => (c.ownedBy ?? 'human') === filter.ownedBy)
      if (filter?.topLevelOnly) items = items.filter((c) => c.parentConversationId === undefined)
      return items
    },
    getConversation(id) {
      const conv = conversations.get(id)
      if (!conv) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      return structuredClone(conv)
    },
    async updateConversation(id, patch) {
      updateCalls.push({ id, patch: structuredClone(patch) })
      const existing = conversations.get(id)
      if (!existing) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      const updated: ConversationSummary = {
        ...existing,
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        stateChangeSeq: existing.stateChangeSeq + 1,
        updatedAt: Date.now(),
      }
      conversations.set(id, updated)
      return structuredClone(updated)
    },
    async setConversationRuntimeModel(id, target) {
      runtimeModelCalls.push({ id, target: structuredClone(target) })
      if (customRuntimeModel !== undefined) return customRuntimeModel(id, target)
      const existing = conversations.get(id)
      if (!existing) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      const updated: ConversationSummary =
        target === null
          ? { ...existing, runtimeModelOverride: false, updatedAt: Date.now() }
          : {
              ...existing,
              model: target.model,
              ...(target.thinkingLevel !== undefined ? { thinkingLevel: target.thinkingLevel } : {}),
              runtimeModelOverride: true,
              updatedAt: Date.now(),
            }
      conversations.set(id, updated)
      return structuredClone(updated)
    },
    async createArtifact(conversationId, input) {
      if (customCreateArtifact !== undefined) return customCreateArtifact(conversationId, input)
      if (!conversations.has(conversationId)) {
        throw new HelmxError('not_found', `Conversation ${conversationId} not found`, 404, { conversationId })
      }
      artifactSeq += 1
      const artifact: ArtifactMetadata = {
        id: `art-${artifactSeq}`,
        conversationId,
        kind: 'upload',
        name: input.name,
        mimeType: input.mimeType ?? 'text/markdown',
        size: input.bytes.byteLength,
        path: `uploads/art-${artifactSeq}-${input.name}`,
        createdAt: Date.now(),
      }
      createdArtifacts.push({ conversationId, name: input.name, text: new TextDecoder().decode(input.bytes), artifact })
      return structuredClone(artifact)
    },
    async createAsk(spec) {
      createdAsks.push(structuredClone(spec))
      const id = spec.id ?? `ask-${createdAsks.length}`
      if (pendingAsks.has(id)) throw new HelmxError('ask_id_conflict', `AskDoc '${id}' already exists`, 409)
      const entry: PendingAskEntry = { spec: structuredClone(spec), id, status: 'pending', waiter: deferred<AskResult>() }
      pendingAsks.set(id, entry)
      return entry.waiter.promise
    },
    async cancelAsk(askId, reason = 'cancelled') {
      cancelledAsks.push({ askId, reason })
      const entry = pendingAsks.get(askId)
      if (!entry) throw new HelmxError('not_found', `AskDoc not found: ${askId}`, 404)
      if (entry.status !== 'pending') throw new HelmxError('ask_already_settled', `AskDoc already settled: ${entry.status}`, 409)
      entry.status = reason
      entry.waiter.resolve({ id: askId, status: reason, answers: {} })
    },
    onEvent(type: string, listener: (payload: unknown) => Promise<void> | void) {
      let set = listeners.get(type)
      if (!set) listeners.set(type, (set = new Set()))
      set.add(listener)
      return () => { set.delete(listener) }
    },
    emitEvent(type: string, payload: unknown) {
      emittedEvents.push({ type, payload: structuredClone(payload) })
    },
  }

  const host = new PluginHost({
    dataDir,
    host: backend,
    docs: docStore,
    sessionDocs: sessionDocStore,
    kv: kvStore,
    config: configStore,
    buildProvider: createPluginBuildProvider(),
    deferServices: options.deferServices ?? false,
  })
  await host.register(
    createPlanPlugin(
      options.pluginOptions ?? (clientDir !== undefined ? { clientAssets: { clientRoot: clientDir } } : { clientAssets: {} }),
    ),
  )

  t.onTestFinished(async () => {
    await host.dispose().catch(() => {})
    await cleanupDir(dataDir)
    if (clientDir !== undefined) await cleanupDir(clientDir)
  })

  const settlePending = (askId: string, status: 'answered' | 'cancelled' | 'superseded', answers: Record<string, string>) => {
    const entry = pendingAsks.get(askId)
    if (!entry) throw new Error(`No pending ask ${askId}`)
    if (entry.status !== 'pending') throw new Error(`Ask ${askId} already settled as ${entry.status}`)
    entry.status = status
    entry.waiter.resolve({ id: askId, status, answers })
  }

  return {
    host, kvStore, sessionDocStore, docStore, configStore, conversations,
    createdAsks, cancelledAsks, createdArtifacts, updateCalls, runtimeModelCalls, emittedEvents, pendingAsks,
    setRuntimeModelHandler: (fn) => { customRuntimeModel = fn },
    setCreateArtifactHandler: (fn) => { customCreateArtifact = fn },
    answerAsk: (askId, answers) => settlePending(askId, 'answered', answers),
    cancelAsk: (askId, reason) => settlePending(askId, reason, {}),
    async dispatchEvent(type, payload) {
      for (const fn of [...(listeners.get(type) ?? [])]) await fn(payload)
    },
    readBadgesDoc: () => host.getPublicDoc(PLAN_PLUGIN_ID, PLAN_BADGES_DOC).value as PlanBadgesDoc,
    readSessionDoc: (conversationId) => host.getPublicSessionDoc(PLAN_PLUGIN_ID, PLAN_SESSION_DOC, conversationId).value as PlanSessionView,
    act: <T = PlanSessionView>(action: string, input: Record<string, unknown> = {}, ctx?: { conversationId?: number }) =>
      host.invokeAction(PLAN_PLUGIN_ID, action, input, ctx) as Promise<T>,
    save: (title, markdown, conversationId = 1) =>
      host.executeTool(PLAN_TOOL_SAVE, { title, markdown }, { conversationId }) as Promise<PluginToolResultEnvelope>,
    propose: (summary, conversationId = 1, signal) =>
      host.executeTool(PLAN_TOOL_PROPOSE, { summary }, { conversationId, ...(signal ? { signal } : {}) }) as Promise<PluginToolResultEnvelope>,
  }
}

const seedThreeConvs = (): ConversationSummary[] => [
  makeConversationSummary({ id: 1, stateChangeSeq: 2 }),
  makeConversationSummary({ id: 2, parentConversationId: 1 }),
  makeConversationSummary({ id: 3, ownedBy: 'helmx' }),
]

// ---------------------------------------------------------------------------
// 1. Pure contracts & schemas
// ---------------------------------------------------------------------------

test('contracts: eligibility, slash parser, deleted event guard, and PLAN_TOOL_META_SCHEMA', () => {
  for (const [conv, expected] of [
    [{ parentConversationId: undefined, ownedBy: undefined }, true],
    [{ parentConversationId: undefined, ownedBy: 'human' as const }, true],
    [{ parentConversationId: 1, ownedBy: 'human' as const }, false],
    [{ parentConversationId: undefined, ownedBy: 'helmx' as const }, true],
  ] as const) {
    assert.equal(isPlanConversationEligible(conv), expected)
  }

  for (const [input, expected] of [
    ['/plan', { matched: true, remainder: '' }],
    ['  /plan   \n  ', { matched: true, remainder: '' }],
    ['/plan  design auth\nwith JWT  ', { matched: true, remainder: 'design auth\nwith JWT' }],
    ['/planner foo', { matched: false }],
    ['hello /plan', { matched: false }],
  ] as const) {
    assert.deepEqual(parsePlanSlashInput(input), expected)
  }

  assert.equal(asPlanDeletedConversationId({ type: 'conversation.deleted', conversationId: 42 }), 42)
  assert.equal(asPlanDeletedConversationId({ type: 'conversation.upsert', conversationId: 42 }), undefined)
  assert.equal(asPlanDeletedConversationId({ type: 'conversation.deleted', conversationId: 0 }), undefined)

  assert.equal(
    assertBoundedPresentationMeta({ kind: 'save', title: 'Auth Plan', version: 1, lineCount: 10, charCount: 250 }, { schema: PLAN_TOOL_META_SCHEMA })['kind'],
    'save',
  )
  assert.equal(
    assertBoundedPresentationMeta(
      { kind: 'propose', title: 'Auth Plan', version: 1, outcome: 'approved_handoff', artifactId: 'art-1', artifactName: 'plan-v1.md', executionModel: 'tier/strong' },
      { schema: PLAN_TOOL_META_SCHEMA },
    )['outcome'],
    'approved_handoff',
  )
  assert.throws(
    () => assertBoundedPresentationMeta({ kind: 'save', title: 'X' }, { schema: PLAN_TOOL_META_SCHEMA }),
    (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result',
  )
})

// ---------------------------------------------------------------------------
// 2. Registration, UI specs, config schema, bilingual metadata, zero Emoji
// ---------------------------------------------------------------------------

test('registration: registers valid UI specs, model configSchema, bilingual labels, English execution copy, and zero Emoji', async (t) => {
  const h = await openPlanHarness(t)
  const summary = h.host.list().find((p) => p.id === PLAN_PLUGIN_ID)
  assert.ok(summary && summary.enabled && summary.icon === 'list-tree')
  assert.notEqual(parseNonEmptyLocalizedText(summary.name as LocalizedText), undefined)
  assert.notEqual(parseNonEmptyLocalizedText(summary.description as LocalizedText), undefined)
  assert.equal(EMOJI_RE.test(JSON.stringify(summary)), false)

  const cfg = h.host.getConfigSchema(PLAN_PLUGIN_ID)
  assert.deepEqual(
    { type: cfg['executionModel']?.type, format: cfg['executionModel']?.format, default: cfg['executionModel']?.default },
    { type: 'string', format: 'model', default: '' },
  )
  assert.notEqual(parseNonEmptyLocalizedText(cfg['executionModel']?.label), undefined)
  assert.notEqual(parseNonEmptyLocalizedText(cfg['executionModel']?.description), undefined)

  const ui = h.host.listUi().filter((u) => u.pluginId === PLAN_PLUGIN_ID)
  assert.equal(ui.length, 6)
  assert.equal(EMOJI_RE.test(JSON.stringify(ui)), false)

  const cmd = ui.find((u) => u.surface === 'commandPalette')?.spec as Record<string, unknown>
  assert.deepEqual(
    { id: cmd['id'], slash: cmd['slash'], shortcut: cmd['shortcut'], actionId: cmd['actionId'], icon: cmd['icon'], scope: cmd['scope'] },
    { id: PLAN_COMMAND_ID, slash: PLAN_COMMAND_SLASH, shortcut: 'Ctrl+.', actionId: 'toggle', icon: 'list-tree', scope: { topLevelOnly: true } },
  )

  for (const [id, target, exp] of [
    ['plan-menu-item', COMPOSER_MENU_SLOT, 'PlanMenuItem'],
    ['plan-toolbar', COMPOSER_TOOLBAR_SLOT, 'PlanToolbarButton'],
    ['plan-active-tray', COMPOSER_DOCK_SLOT, 'PlanActiveTray'],
  ] as const) {
    const slot = ui.find((u) => u.surface === 'plugin.slot' && (u.spec as { id?: string }).id === id)?.spec as Record<string, unknown>
    assert.deepEqual({ target: slot['target'], order: slot['order'], client: slot['client'] }, {
      target, order: 20, client: { module: 'index.tsx', export: exp },
    })
  }

  const panel = ui.find((u) => u.surface === 'workbench.panel')?.spec as Record<string, unknown>
  assert.deepEqual(
    { id: panel['id'], icon: panel['icon'], scope: panel['scope'], badge: panel['badge'], client: panel['client'] },
    { id: PLAN_PANEL_ID, icon: 'list-tree', scope: { topLevelOnly: true }, badge: { doc: PLAN_BADGES_DOC, byConversationField: 'byConversation' }, client: { module: 'index.tsx', export: 'PlanWorkbenchPanel' } },
  )

  const toolView = ui.find((u) => u.surface === 'tool.view')?.spec as Record<string, unknown>
  assert.deepEqual(
    { id: toolView['id'], toolNames: toolView['toolNames'], replaceRow: toolView['replaceRow'], client: toolView['client'] },
    { id: 'plan-tool-row', toolNames: [PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE], replaceRow: true, client: { module: 'index.tsx', export: 'PlanToolRow' } },
  )

  const compiled = await h.host.getClientModule(PLAN_PLUGIN_ID, 'index.tsx')
  assert.ok(compiled.code.includes('PlanToolbarButton') && compiled.code.includes('PlanMenuItem'))

  const actions = h.host.listActions().filter((a) => a.pluginId === PLAN_PLUGIN_ID)
  assert.deepEqual(actions.map((a) => a.id).sort(), ['get', 'set_mode', 'toggle', 'update_draft'])
  for (const action of actions) {
    assert.equal(action.visibility, 'public')
    assert.equal(action.exposeToPrompt, false)
    assert.equal(HAN_RE.test(action.description + JSON.stringify(action.inputSchema) + JSON.stringify(action.outputSchema)), false)
  }
  assert.equal(actions.find((a) => a.id === 'get')?.idempotent, true)

  const tools = h.host.listTools().filter((tl) => tl.sourcePluginId === PLAN_PLUGIN_ID)
  assert.deepEqual(tools.map((tl) => tl.name).sort(), [PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE])
  for (const tool of tools) {
    assert.equal(HAN_RE.test(tool.description + JSON.stringify(tool.promptGuidelines ?? []) + JSON.stringify(tool.inputSchema)), false)
  }

  await h.host.disable(PLAN_PLUGIN_ID)
  assert.equal(h.host.listUi().filter((u) => u.pluginId === PLAN_PLUGIN_ID).length, 0)
})

// ---------------------------------------------------------------------------
// 3. Actions & scope guard
// ---------------------------------------------------------------------------

test('actions: toggle, set_mode, get enforce scope guard, flush KV, update projections, and cancel pendingAskId', async (t) => {
  const h = await openPlanHarness(t, { seedConversations: seedThreeConvs() })
  for (const [action, input, ctx, code] of [
    ['toggle', { conversationId: 999 }, undefined, 'not_found'],
    ['get', { conversationId: 999 }, undefined, 'not_found'],
    ['toggle', {}, undefined, 'validation_error'],
    ['toggle', { conversationId: 1 }, { conversationId: 2 }, 'validation_error'],
    ['toggle', { conversationId: 2 }, undefined, 'plan_unsupported_conversation'],
    ['set_mode', { conversationId: 2, mode: 'planning' }, undefined, 'plan_unsupported_conversation'],
  ] as const) {
    await assertRejectsCode(() => h.act(action, input as Record<string, unknown>, ctx), code)
  }

  assert.deepEqual(await h.act('set_mode', { conversationId: 3, mode: 'planning' }), { mode: 'planning', awaitingApproval: false })
  assert.deepEqual(await h.act('set_mode', { conversationId: 3, mode: 'normal' }), { mode: 'normal', awaitingApproval: false })
  assert.deepEqual(await h.act('get', { conversationId: 2 }), { mode: 'normal', awaitingApproval: false })
  assert.deepEqual(await h.act('get', {}, { conversationId: 1 }), { mode: 'normal', awaitingApproval: false })

  const flushesBefore = h.sessionDocStore.flushCount
  assert.deepEqual(await h.act('toggle', {}, { conversationId: 1 }), { mode: 'planning', awaitingApproval: false })
  assert.ok(h.sessionDocStore.flushCount > flushesBefore)
  assert.deepEqual(h.readSessionDoc(1), { mode: 'planning', awaitingApproval: false })
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'accent')

  assert.equal((await h.propose('Pending summary')).isError, true)
  await h.save('Temp Plan', '# Step 1\nDo it')
  const inFlight = h.propose('Ready for review')
  await waitFor(() => h.createdAsks.length === 1)
  const askId = h.createdAsks[0]!.id!
  assert.equal(h.readSessionDoc(1).awaitingApproval, true)
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'warn')

  const toggledOff = await h.act('toggle', { conversationId: 1 })
  assert.deepEqual({ mode: toggledOff.mode, awaitingApproval: toggledOff.awaitingApproval }, { mode: 'normal', awaitingApproval: false })
  assert.ok(h.cancelledAsks.some((c) => c.askId === askId && c.reason === 'cancelled'))
  assert.equal(((await inFlight).presentationMeta as { outcome?: string }).outcome, 'cancelled')
  assert.equal((await h.act('get', { conversationId: 1 })).mode, 'normal')

  // set_mode('normal') ignores 404/409 from cancelAsk
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  const savedRecord = h.sessionDocStore.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)!
  h.sessionDocStore.setParsed(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1, { ...savedRecord, pendingAskId: 'already-gone-ask' })
  const settledNormal = await h.act('set_mode', { conversationId: 1, mode: 'normal' })
  assert.deepEqual({ mode: settledNormal.mode, awaitingApproval: settledNormal.awaitingApproval }, { mode: 'normal', awaitingApproval: false })
})

// ---------------------------------------------------------------------------
// 4. onInput & onBeforeTurn hooks
// ---------------------------------------------------------------------------

test('hooks: onInput handles bare /plan and transforms /plan <task>, while ignoring non-human/non-eligible inputs', async (t) => {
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

  const flushesBefore = h.sessionDocStore.flushCount
  const bareRes = await h.host.runHook('input', { conversationId: 1, input: { id: 'i5', text: '  /plan  ', origin: 'human', createdAt: 5 } })
  assert.equal(bareRes.action, 'handled')
  assert.ok(h.sessionDocStore.flushCount > flushesBefore)
  assert.equal(h.readSessionDoc(1).mode, 'planning')
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'accent')

  await h.act('set_mode', { conversationId: 1, mode: 'normal' })
  const withTaskRes = await h.host.runHook('input', {
    conversationId: 1,
    input: { id: 'i6', text: '/plan   inspect auth\nand write plan  ', origin: 'human', whenBusy: 'steer', createdAt: 6 },
  })
  assert.equal(withTaskRes.action, 'transform')
  if (withTaskRes.action === 'transform') {
    assert.equal(withTaskRes.value.input.text, 'inspect auth\nand write plan')
    assert.equal(withTaskRes.value.input.whenBusy, 'steer')
  }
  assert.equal(h.readSessionDoc(1).mode, 'planning')

  await h.save('Pending Supersede', '# Steps\n1. Check')
  const pPending = h.propose('Pending before composer steer')
  await waitFor(() => h.createdAsks.length === 1)
  const pendingId = h.createdAsks[0]!.id!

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

  const steerOutcome = await h.host.runHook('input', {
    conversationId: 1,
    input: { id: 'i8-human', text: 'actually add rate limiting', origin: 'human', createdAt: 8 },
  })
  assert.equal(steerOutcome.action, 'transform')
  assert.ok(h.cancelledAsks.some((c) => c.askId === pendingId && c.reason === 'superseded'))
  assert.equal(((await pPending).presentationMeta as { outcome?: string }).outcome, 'superseded')
  assert.deepEqual({ mode: h.readSessionDoc(1).mode, awaitingApproval: h.readSessionDoc(1).awaitingApproval }, { mode: 'planning', awaitingApproval: false })
})

test('hooks: onInput recognizes input.meta["builtin:plan"] planning intent on eligible human conversations and ignores ineligible targets', async (t) => {
  for (const [meta, expected] of [
    [{ [PLAN_INPUT_META_KEY]: { mode: 'planning' } }, true],
    [{ [PLAN_INPUT_META_KEY]: { mode: 'normal' } }, false],
    [undefined, false],
    [{ [PLAN_INPUT_META_KEY]: null }, false],
    [JSON.parse('{"__proto__":{"mode":"planning"}}') as Record<string, unknown>, false],
  ] as const) {
    assert.equal(hasPlanModeInputMeta(meta), expected)
  }

  const h = await openPlanHarness(t, { seedConversations: seedThreeConvs() })
  const planMeta = { [PLAN_INPUT_META_KEY]: { mode: 'planning' } }
  for (const [convId, text, expectedMode] of [
    [2, 'subagent task', 'normal'],
    [3, 'auto task', 'planning'],
    [1, 'Audit auth\nand draft plan', 'planning'],
  ] as const) {
    const out = await h.host.runHook('input', {
      conversationId: convId,
      input: { id: `meta-${convId}`, text, origin: 'human', createdAt: convId, meta: planMeta },
    })
    assert.equal(out.action, 'transform')
    if (out.action === 'transform') assert.equal(out.value.input.text, text)
    assert.deepEqual(h.readSessionDoc(convId), { mode: expectedMode, awaitingApproval: false })
  }
})

test('hooks: onBeforeTurn strips plan tools in normal/ineligible mode and enforces strict tool whitelist + plan.mode section in planning mode', async (t) => {
  const h = await openPlanHarness(t, {
    seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2, parentConversationId: 1 })],
  })
  const allTools = [
    'read', 'read_artifact', 'bash', 'load_skill', 'ask_user', 'update_steps', 'write', 'edit',
    'register_artifact', 'run_action', 'subagent', 'SubagentWorkflow', 'cleanup_worktree',
    'update_memory', 'swarm_dispatch_worker', 'exit_plan_mode', 'hand_back_to_planner',
    PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE,
  ].map(makeToolSpec)
  const basePayload = (conv: ConversationSummary, tools = allTools): BeforeTurnHookPayload => ({
    conversation: conv,
    inputs: [],
    tools: [...tools],
    sections: [{ id: 'profile.system', text: 'base system' }],
    messages: [{ role: 'system', content: 'sys' }],
  })

  // Normal mode & child conversation strip plan tools without adding sections
  for (const convId of [1, 2]) {
    const out = await h.host.runHook('before_turn', basePayload(h.conversations.get(convId)!))
    assert.equal(out.action, 'transform')
    if (out.action === 'transform') {
      const names = out.value.tools.map((tl) => tl.name)
      assert.equal(names.includes(PLAN_TOOL_SAVE), false)
      assert.equal(names.includes(PLAN_TOOL_PROPOSE), false)
      if (convId === 1) {
        for (const keep of ['ask_user', 'bash', 'run_action', 'update_steps', 'write', 'edit']) assert.equal(names.includes(keep), true)
      }
      assert.equal(out.value.sections.some((s) => s.id === PLAN_MODE_SECTION_ID), false)
    }
  }

  const noopPayload = basePayload(h.conversations.get(1)!, ['read', 'write'].map(makeToolSpec))
  const noopNormal = await h.host.runHook('before_turn', noopPayload)
  assert.equal(noopNormal.action, 'transform')
  if (noopNormal.action === 'transform') {
    assert.deepEqual(noopNormal.value.tools.map((tl) => tl.name), ['read', 'write'])
    assert.deepEqual(noopNormal.value.sections, noopPayload.sections)
  }

  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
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

// ---------------------------------------------------------------------------
// 5. plan_save, previousDraft & update_draft
// ---------------------------------------------------------------------------

test('plan_save: enforces planning mode, bounds, redaction, version bump, flush, and presentationMeta', async (t) => {
  const h = await openPlanHarness(t, {
    seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2, parentConversationId: 1 })],
  })
  assert.equal((await h.save('Plan', '# Body', 1)).isError, true)
  assert.equal((await h.save('Plan', '# Body', 2)).isError, true)

  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  assert.equal((await h.save('   ', '# Body')).isError, true)
  await assertRejectsCode(() => h.save('x'.repeat(PLAN_TITLE_MAX_CHARS + 1), '# Body'), 'validation_error')
  assert.equal((await h.save('Valid', 'a'.repeat(PLAN_MARKDOWN_MAX_BYTES + 1))).isError, true)

  const expectedMeta = {
    kind: 'save',
    title: 'Auth [REDACTED]',
    version: 1,
    lineCount: 3,
    charCount: '# Step 1\nUse [REDACTED] safely\n# Step 2'.length,
  }
  const v1 = await h.save('Auth SECRET_TOKEN', '# Step 1\nUse SECRET_TOKEN safely\n# Step 2')
  assert.equal(v1.isError, undefined)
  assert.deepEqual(v1.presentationMeta, expectedMeta)
  assert.deepEqual(pluginToolResult(v1, (x) => x, { presentationMetaSchema: PLAN_TOOL_META_SCHEMA }).details, v1.presentationMeta)
  assert.match(String(v1.output), /Plan panel/)
  assert.match(String(v1.output), /do not repeat the plan body in chat/i)

  const sessionV1 = h.readSessionDoc(1)
  assert.deepEqual({ mode: sessionV1.mode, ver: sessionV1.draft?.version, prev: sessionV1.previousDraft, title: sessionV1.draft?.title }, {
    mode: 'planning', ver: 1, prev: undefined, title: 'Auth [REDACTED]',
  })
  assert.equal(sessionV1.draft?.markdown.includes('SECRET_TOKEN'), false)

  // Identical plan_save is idempotent (no version bump, no flush)
  const flushesBeforeSame = h.kvStore.flushCount
  const v1Same = await h.save('Auth SECRET_TOKEN', '# Step 1\nUse SECRET_TOKEN safely\n# Step 2')
  assert.equal(v1Same.isError, undefined)
  assert.match(String(v1Same.output), /unchanged/i)
  assert.deepEqual(v1Same.presentationMeta, expectedMeta)
  assert.equal(h.kvStore.flushCount, flushesBeforeSame)
  assert.equal(h.readSessionDoc(1).draft?.version, 1)

  // v2 bumps version and preserves v1 as previousDraft
  const v2 = await h.save('Auth Plan v2', 'Line 1\nLine 2')
  assert.equal((v2.presentationMeta as { version?: number }).version, 2)
  const sessionV2 = h.readSessionDoc(1)
  assert.equal(sessionV2.draft?.version, 2)
  assert.equal(sessionV2.previousDraft?.version, 1)
  assert.equal(sessionV2.previousDraft?.title, 'Auth [REDACTED]')
})

test('previousDraft & lastProposedVersion: anchored baseline across proposals, idempotent update_draft, and schema safety', async (t) => {
  const v1Draft = { title: 'T1', markdown: 'M1', version: 1, updatedAt: 1 }
  const v2Draft = { title: 'T2', markdown: 'M2', version: 2, updatedAt: 2 }
  const v3Draft = { title: 'T3', markdown: 'M3', version: 3, updatedAt: 3 }
  assert.equal(resolveNextPreviousDraft(undefined), undefined)
  assert.equal(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning' }), undefined)
  assert.deepEqual(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning', draft: v1Draft }), v1Draft)
  assert.deepEqual(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning', draft: v3Draft, previousDraft: v2Draft, lastProposedVersion: 2 }), v2Draft)
  assert.deepEqual(resolveNextPreviousDraft({ conversationId: 1, mode: 'planning', draft: v3Draft, previousDraft: v2Draft, lastProposedVersion: 3 }), v3Draft)

  const h = await openPlanHarness(t, { seedConversations: [makeConversationSummary({ id: 1, stateChangeSeq: 12 })] })
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('P1', '# Step 1')
  await h.save('P2', '# Step 1\n# Step 2')
  assert.equal(h.readSessionDoc(1).previousDraft?.version, 1)

  const p1 = h.propose('First proposal at v2')
  await waitFor(() => h.createdAsks.length === 1)
  assert.equal(h.sessionDocStore.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)?.lastProposedVersion, 2)
  const viewDuringAsk = h.readSessionDoc(1) as PlanSessionView & Record<string, unknown>
  assert.equal(viewDuringAsk.previousDraft?.version, 1)
  assert.equal('lastProposedVersion' in viewDuringAsk, false)
  h.answerAsk(h.createdAsks[0]!.id!, { decision: 'revise', feedback: 'Expand step 2' })
  await p1

  await h.save('P3', '# Step 1\n# Step 2a')
  assert.deepEqual({ ver: h.readSessionDoc(1).draft?.version, prev: h.readSessionDoc(1).previousDraft?.version }, { ver: 3, prev: 2 })
  await h.save('P4', '# Step 1\n# Step 2b')
  assert.deepEqual({ ver: h.readSessionDoc(1).draft?.version, prev: h.readSessionDoc(1).previousDraft?.version }, { ver: 4, prev: 2 })

  await assertRejectsCode(
    () => h.act('update_draft', { conversationId: 1, title: 'P4', markdown: '# Step 1\n# Step 2b', expectedVersion: 3 }),
    'plan_draft_conflict',
  )
  const unchangedView = await h.act('update_draft', { conversationId: 1, title: 'P4', markdown: '# Step 1\n# Step 2b', expectedVersion: 4 })
  assert.deepEqual({ ver: unchangedView.draft?.version, prev: unchangedView.previousDraft?.version }, { ver: 4, prev: 2 })

  const p2 = h.propose('Second proposal at v4')
  await waitFor(() => h.createdAsks.length === 2)
  assert.equal(h.sessionDocStore.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)?.lastProposedVersion, 4)
  assert.equal(h.readSessionDoc(1).previousDraft?.version, 2)
  h.answerAsk(h.createdAsks[1]!.id!, { decision: 'revise', feedback: 'Tweak again' })
  await p2

  await h.save('P5', '# Step 1\n# Step 2c')
  assert.deepEqual({ ver: h.readSessionDoc(1).draft?.version, prev: h.readSessionDoc(1).previousDraft?.version }, { ver: 5, prev: 4 })
  const getView = await h.act('get', { conversationId: 1 })
  assert.deepEqual({ ver: getView.draft?.version, prev: getView.previousDraft?.version }, { ver: 5, prev: 4 })
})

// ---------------------------------------------------------------------------
// 6. plan_propose flows (validation, abort, outcomes, handoff, model switch)
// ---------------------------------------------------------------------------

test('plan_propose: validates summary, prevents code fences/duplicates, handles AbortSignal, superseded, cancelled, and revise', async (t) => {
  const h = await openPlanHarness(t, { seedConversations: [makeConversationSummary({ id: 1, stateChangeSeq: 11 })] })
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('Refactor Auth', '# Plan\n1. Inspect\n2. Implement')

  assert.equal((await h.propose('Summary ```ts\nconst x = 1\n```')).isError, true)
  assert.equal(h.createdAsks.length, 0)
  await assertRejectsCode(() => h.propose('a'.repeat(PLAN_SUMMARY_MAX_CHARS + 1)), 'validation_error')

  const assertBilingual = (value: unknown, label: string): void => {
    assert.ok(parseNonEmptyLocalizedText(value) !== undefined && typeof value === 'object', label)
    const map = value as Record<string, unknown>
    assert.equal(typeof map['en'], 'string')
    assert.equal(typeof map['zh-CN'], 'string')
  }

  const pRevise = h.propose('Auth plan with SECRET_TOKEN redacted')
  await waitFor(() => h.createdAsks.length === 1)
  const ask1 = h.createdAsks[0]!
  assert.equal(ask1.expectedStateSeq, 11)
  assert.deepEqual(ask1.title, { en: 'Plan Approval v1: Refactor Auth', 'zh-CN': '计划审批 v1：Refactor Auth' })
  assert.equal(ask1.description, 'Auth plan with [REDACTED] redacted')
  assertBilingual(ask1.title, 'ask1.title')
  assertBilingual(ask1.hint, 'ask1.hint')

  const decisionField = ask1.fields.find((f) => f.name === 'decision')
  assert.ok(decisionField && decisionField.type === 'choice' && decisionField.defaultValue === 'approve_handoff')
  assert.deepEqual(decisionField.options?.map((o) => o.value), ['approve_handoff', 'approve', 'revise'])
  assertBilingual(decisionField.label, 'decision.label')
  for (const opt of decisionField.options ?? []) {
    assertBilingual(opt.label, `decision.option.${opt.value}`)
    if (opt.description !== undefined) assertBilingual(opt.description, `decision.option.${opt.value}.description`)
  }
  const modelField = ask1.fields.find((f) => f.name === 'executionModel')
  assert.ok(modelField && modelField.type === 'model' && modelField.defaultValue === '' && modelField.thinkingLevelField === 'executionThinkingLevel')
  assertBilingual(modelField.label, 'executionModel.label')
  assertBilingual(ask1.fields.find((f) => f.name === 'feedback')?.label, 'feedback.label')

  // Duplicate propose & liveTasks disable guards
  const dup = await h.propose('Second concurrent ask')
  assert.equal(dup.isError, true)
  assert.equal((dup.presentationMeta as { outcome?: string }).outcome, 'error')
  await assertRejectsCode(() => h.host.disable(PLAN_PLUGIN_ID), 'plugin_has_live_tasks')
  await assertRejectsCode(() => h.host.disable(PLAN_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks')

  h.answerAsk(ask1.id!, { decision: 'revise', feedback: 'Add rollback SECRET_TOKEN plan' })
  const resRevise = await pRevise
  assert.equal(resRevise.isError, undefined)
  assert.match(String(resRevise.output), /\[REDACTED\]/)
  assert.deepEqual(resRevise.presentationMeta, { kind: 'propose', title: 'Refactor Auth', version: 1, outcome: 'revised' })
  assert.deepEqual({ mode: h.readSessionDoc(1).mode, awaitingApproval: h.readSessionDoc(1).awaitingApproval }, { mode: 'planning', awaitingApproval: false })

  // Superseded outcome
  const pSuper = h.propose('Second proposal')
  await waitFor(() => h.createdAsks.length === 2)
  h.cancelAsk(h.createdAsks[1]!.id!, 'superseded')
  assert.equal(((await pSuper).presentationMeta as { outcome?: string }).outcome, 'superseded')
  assert.equal(h.readSessionDoc(1).mode, 'planning')

  // AbortSignal cancels AskDoc
  const ac = new AbortController()
  const pAbort = h.propose('Abortable proposal', 1, ac.signal)
  await waitFor(() => h.createdAsks.length === 3)
  const ask3Id = h.createdAsks[2]!.id!
  ac.abort()
  const resAbort = await pAbort
  assert.ok(h.cancelledAsks.some((c) => c.askId === ask3Id && c.reason === 'cancelled'))
  assert.equal((resAbort.presentationMeta as { outcome?: string }).outcome, 'cancelled')
  assert.deepEqual({ mode: h.readSessionDoc(1).mode, awaitingApproval: h.readSessionDoc(1).awaitingApproval }, { mode: 'planning', awaitingApproval: false })
})

test('plan_propose: approve and approve_handoff with executionModel selection (success & error stay planning)', async (t) => {
  const h = await openPlanHarness(t, {
    initialConfig: { executionModel: 'tier/strong' },
    seedConversations: [makeConversationSummary({ id: 1, model: 'faux/fast', stateChangeSeq: 7 })],
  })
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('Feature X', '# Plan\nImplement Feature X with SECRET_TOKEN')

  // 1) model_disabled -> stays planning, creates NO artifact
  h.setRuntimeModelHandler(async () => { throw new HelmxError('model_disabled', 'Model tier/strong target is disabled', 409) })
  const pFail = h.propose('Try model handoff')
  await waitFor(() => h.createdAsks.length === 1)
  assert.equal(h.createdAsks[0]!.fields.find((f) => f.name === 'executionModel')?.defaultValue, 'tier/strong')
  h.answerAsk(h.createdAsks[0]!.id!, { decision: 'approve_handoff', executionModel: 'tier/strong', feedback: 'go fast' })
  const resFail = await pFail
  assert.equal(resFail.isError, true)
  assert.match(String(resFail.output), /model_disabled|disabled/i)
  assert.equal(resFail.control, undefined)
  assert.equal(h.createdArtifacts.length, 0)
  assert.deepEqual({ mode: h.readSessionDoc(1).mode, awaitingApproval: h.readSessionDoc(1).awaitingApproval }, { mode: 'planning', awaitingApproval: false })
  assert.deepEqual(resFail.presentationMeta, { kind: 'propose', title: 'Feature X', version: 1, outcome: 'error', executionModel: 'tier/strong' })

  // 2) approve_handoff + executionModel + executionThinkingLevel -> setConversationRuntimeModel FIRST, then createArtifact
  const callOrder: string[] = []
  h.setRuntimeModelHandler(async (id, target) => {
    callOrder.push('setConversationRuntimeModel')
    const updated = { ...h.conversations.get(id)!, model: target?.model ?? 'faux/strong', ...(target?.thinkingLevel !== undefined ? { thinkingLevel: target.thinkingLevel } : {}), runtimeModelOverride: target !== null }
    h.conversations.set(id, updated)
    return updated
  })
  h.setCreateArtifactHandler(async (conversationId, input) => {
    callOrder.push('createArtifact')
    const artifact: ArtifactMetadata = { id: 'art-handoff-1', conversationId, kind: 'upload', name: input.name, mimeType: input.mimeType ?? 'text/markdown', size: input.bytes.byteLength, path: `uploads/art-handoff-1-${input.name}`, createdAt: Date.now() }
    h.createdArtifacts.push({ conversationId, name: input.name, text: new TextDecoder().decode(input.bytes), artifact })
    return artifact
  })
  const pOk = h.propose('Handoff to tier/strong')
  await waitFor(() => h.createdAsks.length === 2)
  h.answerAsk(h.createdAsks[1]!.id!, { decision: 'approve_handoff', executionModel: 'tier/strong', executionThinkingLevel: 'high', feedback: 'Include tests for SECRET_TOKEN' })
  const resOk = await pOk
  assert.equal(resOk.isError, undefined)
  assert.deepEqual(callOrder, ['setConversationRuntimeModel', 'createArtifact'])
  assert.deepEqual(h.runtimeModelCalls.at(-1)?.target, { model: 'tier/strong', thinkingLevel: 'high', resetOnRunEnd: true })
  assert.equal(h.conversations.get(1)?.model, 'tier/strong')
  assert.equal(h.conversations.get(1)?.thinkingLevel, 'high')
  assert.equal(h.createdArtifacts[0]?.name, 'plan-v1.md')
  assert.deepEqual(
    { outcome: resOk.presentationMeta?.['outcome'], artId: resOk.presentationMeta?.['artifactId'], model: resOk.presentationMeta?.['executionModel'] },
    { outcome: 'approved_handoff', artId: 'art-handoff-1', model: 'tier/strong' },
  )
  assert.ok(typeof resOk.control?.handoff === 'string' && Buffer.byteLength(resOk.control.handoff, 'utf8') <= PLAN_HANDOFF_MAX_BYTES)
  assert.match(resOk.control!.handoff!, /art-handoff-1/)
  assert.match(resOk.control!.handoff!, /Implement Feature X with \[REDACTED\]/)
  assert.match(resOk.control!.handoff!, /Include tests for \[REDACTED\]/)
  assert.equal(h.readSessionDoc(1).mode, 'normal')
  assert.equal(h.readSessionDoc(1).approved?.handoffUsed, true)
  assert.equal(h.readSessionDoc(1).approved?.executionModel, 'tier/strong')
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'neutral')

  // 3) Plain approve (without model, and with model + blank thinkingLevel omitted) & huge feedback <= 128 KiB
  h.setRuntimeModelHandler(undefined)
  h.setCreateArtifactHandler(undefined)
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('Feature Y', 'a'.repeat(PLAN_MARKDOWN_MAX_BYTES))
  const pPlain = h.propose('Approve without handoff')
  await waitFor(() => h.createdAsks.length === 3)
  h.answerAsk(h.createdAsks[2]!.id!, { decision: 'approve', executionModel: '' })
  const resPlain = await pPlain
  assert.equal(resPlain.control, undefined)
  assert.deepEqual(
    { outcome: resPlain.presentationMeta?.['outcome'], name: resPlain.presentationMeta?.['artifactName'], model: resPlain.presentationMeta?.['executionModel'], handoff: h.readSessionDoc(1).approved?.handoffUsed },
    { outcome: 'approved', name: 'plan-v2.md', model: undefined, handoff: false },
  )

  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  const pSameModel = h.propose('Approve same session with model override')
  await waitFor(() => h.createdAsks.length === 4)
  h.answerAsk(h.createdAsks[3]!.id!, { decision: 'approve', executionModel: 'tier/balanced', executionThinkingLevel: '' })
  const resSameModel = await pSameModel
  assert.equal(resSameModel.control, undefined)
  assert.equal(resSameModel.presentationMeta?.['outcome'], 'approved')
  assert.equal(resSameModel.presentationMeta?.['executionModel'], 'tier/balanced')
  assert.deepEqual(h.runtimeModelCalls.at(-1)?.target, { model: 'tier/balanced', resetOnRunEnd: true })
  assert.equal(h.conversations.get(1)?.model, 'tier/balanced')
  assert.equal(h.readSessionDoc(1).approved?.executionModel, 'tier/balanced')

  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  const pHuge = h.propose('Handoff with huge feedback')
  await waitFor(() => h.createdAsks.length === 5)
  h.answerAsk(h.createdAsks[4]!.id!, { decision: 'approve_handoff', feedback: 'f'.repeat(60_000) })
  const resHuge = await pHuge
  assert.ok(typeof resHuge.control?.handoff === 'string' && Buffer.byteLength(resHuge.control.handoff, 'utf8') <= PLAN_HANDOFF_MAX_BYTES)
  assert.equal(resHuge.presentationMeta?.['outcome'], 'approved_handoff')
  assert.equal(resHuge.presentationMeta?.['executionModel'], undefined)
})

// ---------------------------------------------------------------------------
// 7. Lifecycle, update_draft CAS, conversation.entry & safety guards
// ---------------------------------------------------------------------------

test('lifecycle: start hydrates badges, reconcile supersedes orphaned asks, inUse guards disable, conversation.deleted cleans up, stop awaits waiters', async (t) => {
  const preseededSessionDocs = new MemorySessionDocStore()
  preseededSessionDocs.setParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1, {
    conversationId: 1, mode: 'planning', pendingAskId: 'orphan-ask-1',
    draft: { title: 'Restart Plan', markdown: '# Steps', version: 1, updatedAt: 100 },
  })
  preseededSessionDocs.setParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 2, {
    conversationId: 2, mode: 'normal',
    approved: { title: 'Old Plan', version: 1, artifactId: 'art-old', artifactName: 'plan-v1.md', approvedAt: 90, handoffUsed: false },
  })
  const h = await openPlanHarness(t, {
    deferServices: true,
    sessionDocStore: preseededSessionDocs,
    seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2 })],
  })
  h.pendingAsks.set('orphan-ask-1', {
    id: 'orphan-ask-1', status: 'pending', waiter: deferred<AskResult>(),
    spec: { id: 'orphan-ask-1', conversationId: 1, title: 'Orphan', fields: [{ name: 'decision', label: 'Decision', type: 'select', options: [{ label: 'Ok', value: 'approve' }] }] },
  })

  await h.host.start()
  assert.equal(h.readBadgesDoc().byConversation['1']?.tone, 'warn')
  assert.equal(h.readBadgesDoc().byConversation['2']?.tone, 'neutral')
  assert.equal(h.readSessionDoc(1).awaitingApproval, true)

  await h.host.reconcile()
  assert.ok(h.cancelledAsks.some((c) => c.askId === 'orphan-ask-1' && c.reason === 'superseded'))
  assert.deepEqual({ awaiting: h.readSessionDoc(1).awaitingApproval, mode: h.readSessionDoc(1).mode, tone: h.readBadgesDoc().byConversation['1']?.tone }, {
    awaiting: false, mode: 'planning', tone: 'accent',
  })
  assert.equal(preseededSessionDocs.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)?.pendingAskId, undefined)

  await assertRejectsCode(() => h.host.disable(PLAN_PLUGIN_ID), 'plugin_in_use')
  await h.host.enable(PLAN_PLUGIN_ID).catch(() => {})
  assert.equal(h.host.list().find((p) => p.id === PLAN_PLUGIN_ID)?.enabled, true)

  const pLive = h.propose('Delete while awaiting')
  await waitFor(() => h.createdAsks.length === 1)
  const liveAskId = h.createdAsks[0]!.id!
  h.conversations.delete(1)
  preseededSessionDocs.deleteConversation(1)
  await h.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
  await pLive
  assert.ok(h.cancelledAsks.some((c) => c.askId === liveAskId && c.reason === 'cancelled'))
  assert.equal(preseededSessionDocs.getParsed(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1), undefined)
  assert.equal(h.readBadgesDoc().byConversation['1'], undefined)

  await h.act('set_mode', { conversationId: 2, mode: 'planning' })
  await h.save('Stop Plan', '# Stop test', 2)
  const pStop = h.propose('Stop while awaiting', 2)
  await waitFor(() => h.createdAsks.length === 2)
  const stopAskId = h.createdAsks[1]!.id!
  await h.host.stop()
  const stopRes = await pStop
  assert.ok(h.cancelledAsks.some((c) => c.askId === stopAskId && c.reason === 'cancelled'))
  assert.equal((stopRes.presentationMeta as { outcome?: string }).outcome, 'cancelled')
  assert.equal(preseededSessionDocs.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 2)?.pendingAskId, undefined)
})

test('lifecycle: reconcile ignores 404/409 cancelAsk errors and force disable clears active planning inUse gate', async (t) => {
  const preseededSessionDocs = new MemorySessionDocStore()
  preseededSessionDocs.setParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1, {
    conversationId: 1, mode: 'planning', pendingAskId: 'missing-ask-404',
    draft: { title: 'Orphan', markdown: '# Steps', version: 1, updatedAt: 100 },
  })
  const h = await openPlanHarness(t, { deferServices: true, sessionDocStore: preseededSessionDocs, seedConversations: [makeConversationSummary({ id: 1 })] })
  await h.host.start()
  await h.host.reconcile()
  assert.equal(preseededSessionDocs.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)?.pendingAskId, undefined)
  assert.equal(h.readSessionDoc(1).awaitingApproval, false)

  await assertRejectsCode(() => h.host.disable(PLAN_PLUGIN_ID), 'plugin_in_use')
  await h.host.disable(PLAN_PLUGIN_ID, { force: true })
  assert.equal(h.host.list().find((p) => p.id === PLAN_PLUGIN_ID)?.enabled, false)
  await h.host.enable(PLAN_PLUGIN_ID)
  assert.equal(h.host.list().find((p) => p.id === PLAN_PLUGIN_ID)?.enabled, true)
  assert.equal(h.readSessionDoc(1).mode, 'planning')
})

test('update_draft: updates draft with redaction, enforces expectedVersion CAS 409, and reflects in pending plan_propose', async (t) => {
  const h = await openPlanHarness(t, {
    seedConversations: [makeConversationSummary({ id: 1, stateChangeSeq: 4 }), makeConversationSummary({ id: 2, parentConversationId: 1 })],
  })
  await assertRejectsCode(() => h.act('update_draft', { conversationId: 2, title: 'X', markdown: '# Y' }), 'plan_unsupported_conversation')
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('Initial Title', '# v1 body')
  await assertRejectsCode(
    () => h.act('update_draft', { conversationId: 1, title: 'Stale', markdown: '# Stale', expectedVersion: 0 }),
    'plan_draft_conflict',
  )

  const pPropose = h.propose('Ready for approval')
  await waitFor(() => h.createdAsks.length === 1)
  const updatedView = await h.act('update_draft', {
    conversationId: 1, title: 'Edited SECRET_TOKEN Title', markdown: '# Human Edited v2\nCheck SECRET_TOKEN', expectedVersion: 1,
  })
  assert.deepEqual({ ver: updatedView.draft?.version, title: updatedView.draft?.title, awaiting: updatedView.awaitingApproval }, {
    ver: 2, title: 'Edited [REDACTED] Title', awaiting: true,
  })

  h.answerAsk(h.createdAsks[0]!.id!, { decision: 'approve' })
  const res = await pPropose
  assert.equal(res.isError, undefined)
  assert.equal(h.createdArtifacts[0]?.name, 'plan-v2.md')
  assert.equal(h.createdArtifacts[0]?.text, '# Human Edited v2\nCheck [REDACTED]')
  assert.equal(res.presentationMeta?.['version'], 2)
  assert.equal(res.presentationMeta?.['title'], 'Edited [REDACTED] Title')
})

test('conversation.entry handles manual pi.reset, handoff pi.reset exemption, turn_settled cleanup, and helmx.rewind', async (t) => {
  const h = await openPlanHarness(t, { seedConversations: [makeConversationSummary({ id: 1, stateChangeSeq: 6 })] })
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('Reset Test Plan', '# Step 1')
  const pHandoff = h.propose('Handoff plan')
  await waitFor(() => h.createdAsks.length === 1)
  h.answerAsk(h.createdAsks[0]!.id!, { decision: 'approve_handoff' })
  await pHandoff

  const emitEntry = (kind: string) => h.dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { kind } })
  await emitEntry('pi.reset')
  assert.equal(h.readSessionDoc(1).approved?.title, 'Reset Test Plan')

  await emitEntry('pi.reset')
  assert.equal(h.sessionDocStore.get(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1), undefined)
  assert.deepEqual(h.readSessionDoc(1), { mode: 'normal', awaitingApproval: false })
  const afterClear = await h.act('get', { conversationId: 1 })
  assert.deepEqual({ mode: afterClear.mode, draft: afterClear.draft, approved: afterClear.approved }, { mode: 'normal', draft: undefined, approved: undefined })
  assert.equal(h.readBadgesDoc().byConversation['1'], undefined)

  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('Rewind Preserved Plan', '# Keep Me')
  const pRewind = h.propose('Will rewind')
  await waitFor(() => h.createdAsks.length === 2)
  await emitEntry('helmx.rewind')
  assert.equal(((await pRewind).presentationMeta as { outcome?: string }).outcome, 'superseded')
  assert.equal(h.readSessionDoc(1).mode, 'planning')
  assert.equal(h.readSessionDoc(1).draft?.title, 'Rewind Preserved Plan')

  await h.host.runHook('turn_settled', { conversation: h.conversations.get(1)!, inputs: [], outcome: 'completed', settledAt: Date.now() })
})

test('hydrateProjections bounds plan-badges while preserving active entries and pruning dead conversations', () => {
  const docMap = new Map<number, PlanConversationRecord>([
    [1, { conversationId: 1, mode: 'planning', pendingAskId: 'ask-1', draft: { title: 'Active Plan', markdown: '# A', version: 1, updatedAt: 10 } }],
  ])
  for (let id = 2; id <= MAX_PLAN_BADGE_ENTRIES + 15; id += 1) {
    docMap.set(id, {
      conversationId: id, mode: 'normal',
      approved: { title: `Approved ${id}`, version: 1, artifactId: `art-${id}`, artifactName: 'plan-v1.md', approvedAt: id, handoffUsed: false },
    })
  }
  docMap.set(99_999, {
    conversationId: 99_999, mode: 'planning',
    draft: { title: 'Dead Conv Plan', markdown: '# Dead', version: 1, updatedAt: 999 },
  })
  let badgeState: PlanBadgesDoc = { byConversation: {} }
  const state = createPlanStateManager({
    ctx: {
      host: {
        getConversation: (id: number) => {
          if (id === 99_999) throw new HelmxError('not_found', `Conversation ${id} not found`, 404)
          return makeConversationSummary({ id })
        },
        cancelAsk: async () => {},
      },
    } as unknown as Parameters<typeof createPlanStateManager>[0]['ctx'],
    recordDoc: {
      get: (cid: number) => docMap.get(cid) ?? null,
      set: (cid: number, v: PlanConversationRecord | null) => {
        if (v === null) docMap.delete(cid)
        else docMap.set(cid, v)
      },
      delete: (cid: number) => { docMap.delete(cid) },
      listConversationIds: () => [...docMap.keys()],
      flush: async () => {},
    } as unknown as Parameters<typeof createPlanStateManager>[0]['recordDoc'],
    planDoc: { set: () => {}, delete: () => {}, get: () => undefined } as unknown as Parameters<typeof createPlanStateManager>[0]['planDoc'],
    badgesDoc: { set: (doc: PlanBadgesDoc) => { badgeState = doc }, get: () => badgeState } as unknown as Parameters<typeof createPlanStateManager>[0]['badgesDoc'],
  })
  state.hydrateProjections()
  assert.equal(state.listAllRecords().length, MAX_PLAN_BADGE_ENTRIES + 15)
  assert.equal(docMap.has(99_999), false)
  assert.equal(badgeState.byConversation['99999'], undefined)
  assert.equal(Object.keys(badgeState.byConversation).length, MAX_PLAN_BADGE_ENTRIES)
  assert.equal(badgeState.byConversation['1']?.tone, 'warn')
  assert.equal(badgeState.byConversation['2'], undefined)
  assert.equal(badgeState.byConversation[String(MAX_PLAN_BADGE_ENTRIES + 15)]?.tone, 'neutral')
})

test('plan_propose rolls back in-memory sessionDoc record if flushStorage() throws during approval persistence', async (t) => {
  let failFlush = false
  const sessionDocStore = new MemorySessionDocStore({
    onFlush: () => {
      if (failFlush) throw new Error('simulated disk full')
    },
  })
  const h = await openPlanHarness(t, { sessionDocStore, seedConversations: [makeConversationSummary({ id: 1, stateChangeSeq: 4 })] })
  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  await h.save('Rollback Plan', '# Safe')
  const pPropose = h.propose('Rollback flush check')
  await waitFor(() => h.createdAsks.length === 1)

  failFlush = true
  h.answerAsk(h.createdAsks[0]!.id!, { decision: 'approve' })
  await assert.rejects(() => pPropose, /simulated disk full/)
  failFlush = false
  const rolledBack = sessionDocStore.getParsed<PlanConversationRecord>(PLAN_PLUGIN_ID, PLAN_RECORD_DOC, 1)
  assert.equal(rolledBack?.mode, 'planning')
  assert.equal(rolledBack?.approved, undefined)
  assert.equal(typeof rolledBack?.pendingAskId, 'string')
})

test('CONVERSATION_ACTION_GUARD_CAPABILITY_ID blocks non-idempotent run_action in planning mode while preserving idempotent actions and non-run_action toggling', async (t) => {
  const h = await openPlanHarness(t, { seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2 })] })
  const providers = h.host.consumeCapability<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID)
  assert.equal(providers.length, 1)
  assert.equal(providers[0]?.pluginId, PLAN_PLUGIN_ID)
  const guard = providers[0]!.impl
  const isReadOnlyErr = (err: unknown) => err instanceof HelmxError && err.code === 'action_read_only_violation' && err.status === 403

  const cronWrite = { conversationId: 1, pluginId: 'builtin:triggers', actionId: 'cron_create', idempotent: false, surface: 'run_action' as const }
  assert.doesNotThrow(() => guard.assertActionAllowed(cronWrite))

  await h.act('set_mode', { conversationId: 1, mode: 'planning' })
  for (const [req, blocked] of [
    [cronWrite, true],
    [{ ...cronWrite, surface: 'plugin' as const }, true],
    [{ conversationId: 1, pluginId: PLAN_PLUGIN_ID, actionId: 'get', idempotent: true, surface: 'plugin' as const }, false],
    [{ conversationId: 1, pluginId: PLAN_PLUGIN_ID, actionId: 'set_mode', idempotent: false, surface: 'run_action' as const }, true],
    [{ conversationId: 1, pluginId: PLAN_PLUGIN_ID, actionId: 'get', idempotent: true, surface: 'run_action' as const }, false],
    [{ ...cronWrite, conversationId: 2 }, false],
  ] as const) {
    if (blocked) assert.throws(() => guard.assertActionAllowed(req), isReadOnlyErr)
    else assert.doesNotThrow(() => guard.assertActionAllowed(req))
  }

  assert.equal((await h.act('toggle', { conversationId: 1 })).mode, 'normal')
  assert.doesNotThrow(() => guard.assertActionAllowed(cronWrite))
})
