/**
 * builtin:steps unit & PluginHost behavior tests:
 * contracts/bounds/redaction, manifest/UI specs, tool/action/scope guards,
 * lifecycle convergence (turn_settled, input auto-clear, pi.reset, multi-page rewind, delete & KV hydrate).
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import {
  COMPOSER_DOCK_SLOT,
  HelmxError,
  assertBoundedPresentationMeta,
  parseNonEmptyLocalizedText,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationSummary,
  type LocalizedText,
  type PluginToolResultEnvelope,
} from '@helmx/protocol'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  STEPS_MAX_ITEMS,
  STEPS_PLUGIN_ID,
  STEPS_PRESENTATION_META_SCHEMA,
  STEPS_RECORD_DOC,
  STEPS_SESSION_DOC,
  STEPS_TITLE_MAX_CHARS,
  STEPS_TOOL_UPDATE,
  buildStepsPresentationMeta,
  createEmptyStepsSessionView,
  createStepsPlugin,
  formatStepsToolOutput,
  isStepsAllCompleted,
  isStepsAllTerminal,
  isStepsConversationEligible,
  normalizeStepItems,
  parseStepsToolPresentationMeta,
  type StepsConversationRecord,
  type StepsPluginOptions,
  type StepsSessionView,
} from '../src/steps.js'
import {
  MemoryConfigStore,
  MemoryDocStore,
  MemoryKvStore,
  MemorySessionDocStore,
  assertRejectsCode,
  cleanupDir,
  makeConversationSummary,
  makeTempDir,
} from './helpers/plugin-test-env.js'

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
const HAN_RE = /[\u4e00-\u9fff]/

interface StepsHarness {
  host: PluginHost
  kvStore: MemoryKvStore
  sessionDocStore: MemorySessionDocStore
  conversations: Map<number, ConversationSummary>
  emittedEvents: Array<{ type: string; payload: unknown }>
  detailPages: Map<number, ConversationEntry[][]>
  dispatchEvent(type: string, payload: unknown): Promise<void>
  readSessionDoc(conversationId: number): StepsSessionView | null
  close(): Promise<void>
}

async function openStepsHarness(options: {
  pluginOptions?: StepsPluginOptions
  kvStore?: MemoryKvStore
  sessionDocStore?: MemorySessionDocStore
  deferServices?: boolean
  skipClientRoot?: boolean
  seedConversations?: ConversationSummary[]
  getConversationDetail?: PluginHostBackend['getConversationDetail']
} = {}): Promise<StepsHarness> {
  const dataDir = await makeTempDir('helmx-steps-unit-')
  const clientDir = options.skipClientRoot ? undefined : await makeTempDir('helmx-steps-client-')
  if (clientDir !== undefined) {
    writeFileSync(join(clientDir, 'index.tsx'), 'export function StepsActiveTray() { return null }\nexport function StepsToolRow() { return null }\n', 'utf8')
  }

  const kvStore = options.kvStore ?? new MemoryKvStore()
  const sessionDocStore = options.sessionDocStore ?? new MemorySessionDocStore()
  const conversations = new Map<number, ConversationSummary>()
  for (const conv of options.seedConversations ?? [makeConversationSummary({ id: 1, stateChangeSeq: 1 })]) {
    conversations.set(conv.id, conv)
  }
  const detailPages = new Map<number, ConversationEntry[][]>()
  const listeners = new Map<string, Set<(payload: unknown) => Promise<void> | void>>()
  const emittedEvents: Array<{ type: string; payload: unknown }> = []

  const backend: PluginHostBackend = {
    ...createPluginHostBackendFixture(),
    redact: (text) => text.replaceAll('SECRET_KEY', '[REDACTED]'),
    listConversations: () => [...conversations.values()].map((c) => structuredClone(c)),
    getConversation: (id) => {
      const conv = conversations.get(id)
      if (!conv) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      return structuredClone(conv)
    },
    getConversationDetail: async (id, opts) => {
      if (options.getConversationDetail !== undefined) return await options.getConversationDetail(id, opts)
      const conv = conversations.get(id)
      if (!conv) throw new HelmxError('not_found', `Conversation ${id} not found`, 404, { conversationId: id })
      const pages = detailPages.get(id) ?? [[]]
      const pageIdx = opts?.cursor !== undefined ? Number(opts.cursor) : 0
      const nextCursor = pageIdx + 1 < pages.length ? String(pageIdx + 1) : undefined
      return {
        ...structuredClone(conv),
        entries: structuredClone(pages[pageIdx] ?? []),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      } satisfies ConversationDetail
    },
    onEvent(type: string, listener: (payload: unknown) => Promise<void> | void) {
      const set = listeners.get(type) ?? new Set()
      listeners.set(type, set)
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
    docs: new MemoryDocStore(),
    sessionDocs: sessionDocStore,
    kv: kvStore,
    config: new MemoryConfigStore(),
    buildProvider: createPluginBuildProvider(),
    deferServices: options.deferServices ?? false,
  })
  await host.register(createStepsPlugin(options.pluginOptions ?? (clientDir ? { clientAssets: { clientRoot: clientDir } } : { clientAssets: {} })))

  return {
    host,
    kvStore,
    sessionDocStore,
    conversations,
    emittedEvents,
    detailPages,
    async dispatchEvent(type, payload) {
      for (const fn of [...(listeners.get(type) ?? [])]) await fn(payload)
    },
    readSessionDoc: (conversationId) => host.getPublicSessionDoc(STEPS_PLUGIN_ID, STEPS_SESSION_DOC, conversationId).value as StepsSessionView | null,
    async close() {
      await host.dispose().catch(() => {})
      await cleanupDir(dataDir)
      if (clientDir !== undefined) await cleanupDir(clientDir)
    },
  }
}

const updateSteps = (h: StepsHarness, steps: Array<{ title: string; status: string }>, conversationId = 1) =>
  h.host.executeTool(STEPS_TOOL_UPDATE, { steps }, { conversationId }) as Promise<PluginToolResultEnvelope>

const settleTurn = (h: StepsHarness, outcome: 'completed' | 'aborted' | 'failed', conversationId = 1) =>
  h.host.runHook('turn_settled', { conversation: h.conversations.get(conversationId)!, inputs: [], outcome, settledAt: Date.now() })

test('contracts & pure helpers: normalizeStepItems, bounds, redaction, and presentationMeta validation', () => {
  assert.equal(STEPS_MAX_ITEMS, 12)
  assert.equal(STEPS_TITLE_MAX_CHARS, 120)

  assert.equal(isStepsConversationEligible(undefined), false)
  assert.equal(isStepsConversationEligible(makeConversationSummary({ id: 1 })), true)
  assert.equal(isStepsConversationEligible(makeConversationSummary({ id: 2, ownedBy: 'helmx' })), true)
  assert.equal(isStepsConversationEligible(makeConversationSummary({ id: 3, parentConversationId: 1 })), false)

  assert.deepEqual(normalizeStepItems([]), [])
  assert.deepEqual(
    normalizeStepItems(
      [{ title: '  Inspect   schema with SECRET_TOKEN  ', status: 'in_progress' }, { title: 'Run verification', status: 'pending' }],
      (s) => s.replaceAll('SECRET_TOKEN', '[REDACTED]'),
    ),
    [{ title: 'Inspect   schema with [REDACTED]', status: 'in_progress' }, { title: 'Run verification', status: 'pending' }],
  )

  const invalidInputs: unknown[] = [
    'bad',
    Array.from({ length: STEPS_MAX_ITEMS + 1 }, (_, i) => ({ title: `Step ${i}`, status: 'pending' })),
    [{ title: '   ', status: 'pending' }],
    [{ title: 'Line 1\nLine 2', status: 'pending' }],
    [{ title: 'x'.repeat(STEPS_TITLE_MAX_CHARS + 1), status: 'pending' }],
    [{ title: 'Step', status: 'invalid' }],
    [{ title: 'Step', status: 'pending', extra: true }],
  ]
  for (const bad of invalidInputs) {
    assert.throws(() => normalizeStepItems(bad), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')
  }

  assert.equal(isStepsAllTerminal([]), false)
  assert.equal(isStepsAllTerminal([{ status: 'done' }, { status: 'in_progress' }]), false)
  assert.equal(isStepsAllTerminal([{ status: 'done' }, { status: 'skipped' }, { status: 'failed' }]), true)
  assert.equal(isStepsAllCompleted([]), false)
  assert.equal(isStepsAllCompleted([{ status: 'done' }, { status: 'skipped' }]), true)
  for (const s of ['failed', 'in_progress', 'pending'] as const) {
    assert.equal(isStepsAllCompleted([{ status: 'done' }, { status: s }]), false)
  }

  const meta = buildStepsPresentationMeta(
    [{ title: 'Read files', status: 'done' }, { title: 'Implement plugin', status: 'in_progress' }, { title: 'Run tests', status: 'pending' }],
    2,
  )
  assert.deepEqual(parseStepsToolPresentationMeta(assertBoundedPresentationMeta(meta, { schema: STEPS_PRESENTATION_META_SCHEMA })), meta)
  assert.equal(formatStepsToolOutput(meta), 'Updated steps: 1/3 done, current: Implement plugin.')
  assert.equal(formatStepsToolOutput(buildStepsPresentationMeta([], 3)), 'Cleared steps.')
  assert.equal(formatStepsToolOutput(buildStepsPresentationMeta([{ title: 'A', status: 'done' }], 4)), 'Updated steps: 1/1 completed.')
  assert.equal(EMOJI_RE.test(formatStepsToolOutput(meta)), false)
})

test('registration & manifest: bilingual UI copy, English tool schemas, replay=safe, dock slot & toolView', async () => {
  const h = await openStepsHarness()
  try {
    const manifest = h.host.getManifest(STEPS_PLUGIN_ID)
    assert.ok(parseNonEmptyLocalizedText(manifest.name as LocalizedText))
    assert.ok(parseNonEmptyLocalizedText(manifest.description as LocalizedText))
    assert.equal(manifest.icon, 'check-square')

    const tool = h.host.listTools().find((t) => t.name === STEPS_TOOL_UPDATE)
    assert.ok(tool && tool.replay === 'safe' && tool.promptSnippet === undefined)
    assert.equal(HAN_RE.test(tool.description), false)
    assert.equal(HAN_RE.test(JSON.stringify(tool.promptGuidelines)), false)
    assert.deepEqual(tool.scope, { topLevelOnly: true })

    assert.equal(manifest.ui.find((u) => u.surface === 'plugin.slot')?.spec['target'], COMPOSER_DOCK_SLOT)
    const toolView = manifest.ui.find((u) => u.surface === 'tool.view')
    assert.deepEqual(toolView?.spec['toolNames'], [STEPS_TOOL_UPDATE])
    assert.equal(toolView?.spec['replaceRow'], true)
    assert.equal(toolView?.spec['foldable'], true)

    assert.equal(manifest.actions.find((a) => a.id === 'get')?.idempotent, true)
    assert.equal(manifest.actions.find((a) => a.id === 'dismiss')?.visibility, 'ui')
    assert.ok(manifest.actions.every((a) => a.exposeToPrompt === false))
  } finally {
    await h.close()
  }
})

test('update_steps tool, actions (get/clear/dismiss), redaction, and ineligible conversation guards', async () => {
  let clock = 1_700_000_000_000
  const h = await openStepsHarness({
    pluginOptions: { clientAssets: {}, now: () => (clock += 100) },
    seedConversations: [
      makeConversationSummary({ id: 1 }),
      makeConversationSummary({ id: 2, parentConversationId: 1 }),
      makeConversationSummary({ id: 3, ownedBy: 'helmx' }),
    ],
  })
  try {
    assert.deepEqual(await h.host.invokeAction(STEPS_PLUGIN_ID, 'get', { conversationId: 1 }), createEmptyStepsSessionView())
    assert.equal(h.readSessionDoc(1), null)

    const res1 = await updateSteps(h, [
      { title: 'Inspect SECRET_KEY setup', status: 'done' },
      { title: 'Write plugin core', status: 'in_progress' },
      { title: 'Run verify', status: 'pending' },
    ])
    assert.equal(res1.output, 'Updated steps: 1/3 done, current: Write plugin core.')
    assert.deepEqual(parseStepsToolPresentationMeta(res1.presentationMeta), {
      version: 1, total: 3, done: 1, inProgressCount: 1, failedCount: 0, skippedCount: 0,
      allTerminal: false, cleared: false, inProgressTitle: 'Write plugin core',
      steps: [
        { title: 'Inspect [REDACTED] setup', status: 'done' },
        { title: 'Write plugin core', status: 'in_progress' },
        { title: 'Run verify', status: 'pending' },
      ],
    })
    const doc1 = h.readSessionDoc(1)!
    assert.equal(doc1.version, 1)
    assert.equal(doc1.dismissed, false)
    assert.equal(doc1.allTerminal, false)
    assert.equal(doc1.steps[0]?.title, 'Inspect [REDACTED] setup')

    // dismiss hides v1; v2 auto-unhides
    assert.equal(((await h.host.invokeAction(STEPS_PLUGIN_ID, 'dismiss', { conversationId: 1 })) as StepsSessionView).dismissed, true)
    assert.equal(h.readSessionDoc(1)?.dismissed, true)

    await updateSteps(h, [
      { title: 'Inspect [REDACTED] setup', status: 'done' },
      { title: 'Write plugin core', status: 'done' },
      { title: 'Run verify', status: 'done' },
    ])
    const doc2 = h.readSessionDoc(1)!
    assert.equal(doc2.version, 2)
    assert.equal(doc2.dismissed, false)
    assert.equal(doc2.allTerminal, true)

    // empty array clears durable sessionDoc and public sessionDoc
    const resClear = await updateSteps(h, [])
    assert.equal(resClear.output, 'Cleared steps.')
    assert.equal(parseStepsToolPresentationMeta(resClear.presentationMeta)?.cleared, true)
    assert.equal(h.sessionDocStore.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), undefined)
    assert.equal(h.readSessionDoc(1), null)

    // clear action
    await updateSteps(h, [{ title: 'Step A', status: 'in_progress' }])
    assert.deepEqual(await h.host.invokeAction(STEPS_PLUGIN_ID, 'clear', { conversationId: 1 }), createEmptyStepsSessionView())
    assert.equal(h.readSessionDoc(1), null)

    // scope guards: subagent excluded; top-level helmx eligible
    await assertRejectsCode(() => updateSteps(h, [{ title: 'X', status: 'pending' }], 2), 'conversation_scope_violation')
    await assertRejectsCode(() => h.host.invokeAction(STEPS_PLUGIN_ID, 'clear', { conversationId: 2 }), 'steps_unsupported_conversation')
    await assertRejectsCode(() => h.host.invokeAction(STEPS_PLUGIN_ID, 'dismiss', { conversationId: 2 }), 'steps_unsupported_conversation')
    await updateSteps(h, [{ title: 'Top-level auto step', status: 'in_progress' }], 3)
    assert.equal(((await h.host.invokeAction(STEPS_PLUGIN_ID, 'dismiss', { conversationId: 3 })) as StepsSessionView).dismissed, true)
  } finally {
    await h.close()
  }
})

test('lifecycle convergence: turn_settled, human input auto-clear, pi.reset, multi-page rewind recovery, delete & hydrate', async () => {
  const sharedSessionDocs = new MemorySessionDocStore()
  const h = await openStepsHarness({ sessionDocStore: sharedSessionDocs })
  try {
    // 1. Aborted turn preserves incomplete steps + sets settledOutcome
    await updateSteps(h, [{ title: 'Prepare files', status: 'done' }, { title: 'Edit handler', status: 'in_progress' }, { title: 'Verify', status: 'pending' }])
    await settleTurn(h, 'aborted')
    assert.equal(h.readSessionDoc(1)?.settledOutcome, 'aborted')
    assert.equal(h.readSessionDoc(1)?.steps[1]?.status, 'in_progress')

    // 2. Human input clears settledOutcome while keeping incomplete steps
    await h.host.runHook('input', { conversationId: 1, input: { id: 'in-1', text: 'continue', origin: 'human', createdAt: Date.now() } })
    assert.equal(h.readSessionDoc(1)?.settledOutcome, undefined)
    assert.equal(h.readSessionDoc(1)?.steps.length, 3)

    // 3. Cleanly completed checklist (done/skipped only) clears on turn_settled
    await updateSteps(h, [{ title: 'Prepare files', status: 'done' }, { title: 'Edit handler', status: 'done' }, { title: 'Verify', status: 'skipped' }])
    assert.equal(h.readSessionDoc(1)?.allTerminal, true)
    await settleTurn(h, 'completed')
    assert.equal(h.readSessionDoc(1), null)
    assert.equal(h.sessionDocStore.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), undefined)

    // 3b. Failed terminal checklist survives turn_settled & non-human/reject inputs; clears on next regular human input
    await updateSteps(h, [{ title: 'Prepare files', status: 'done' }, { title: 'Run verify', status: 'failed' }])
    await settleTurn(h, 'completed')
    assert.equal(h.readSessionDoc(1)?.allTerminal, true)
    assert.equal(h.readSessionDoc(1)?.settledOutcome, undefined)
    await h.host.runHook('input', { conversationId: 1, input: { id: 'in-2', text: 'bg ping', origin: 'agent', createdAt: Date.now() } })
    await h.host.runHook('input', { conversationId: 1, input: { id: 'in-3', text: 'rejected', origin: 'human', whenBusy: 'reject', createdAt: Date.now() } })
    assert.equal(h.readSessionDoc(1)?.allTerminal, true)
    await h.host.runHook('input', { conversationId: 1, input: { id: 'in-4', text: 'new topic', origin: 'human', createdAt: Date.now() } })
    assert.equal(h.readSessionDoc(1), null)

    // 4. pi.reset clears immediately
    await updateSteps(h, [{ title: 'Active task', status: 'in_progress' }])
    await h.dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { id: '10', kind: 'pi.reset' } })
    assert.equal(h.readSessionDoc(1), null)

    // 5. helmx.rewind restores across detail pages & stops at pi.reset
    await updateSteps(h, [{ title: 'Future step', status: 'in_progress' }])
    const targetMeta = buildStepsPresentationMeta([{ title: 'Restored step 1', status: 'done' }, { title: 'Restored step 2', status: 'in_progress' }], 1)
    h.detailPages.set(1, [
      [{ id: '20', kind: 'helmx.rewind' }, { id: '21', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: true, details: { version: 99, steps: [{ title: 'Bad', status: 'done' }] } }] }],
      [{ id: '5', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: false, details: targetMeta }] }],
    ])
    await h.dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { id: '20', kind: 'helmx.rewind' } })
    assert.equal(h.readSessionDoc(1)?.steps[1]?.title, 'Restored step 2')

    h.detailPages.set(1, [[
      { id: '15', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: false, details: targetMeta }] },
      { id: '18', kind: 'pi.reset' },
      { id: '25', kind: 'helmx.rewind' },
    ]])
    await h.dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { id: '25', kind: 'helmx.rewind' } })
    assert.equal(h.readSessionDoc(1), null)

    // 6. Persist for restart hydration check
    await updateSteps(h, [{ title: 'Survive restart', status: 'in_progress' }])
  } finally {
    await h.close()
  }

  const h2 = await openStepsHarness({ sessionDocStore: sharedSessionDocs })
  try {
    assert.equal(h2.readSessionDoc(1)?.steps[0]?.title, 'Survive restart')
    h2.conversations.delete(1)
    sharedSessionDocs.deleteConversation(1)
    await h2.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
    assert.equal(sharedSessionDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), undefined)
  } finally {
    await h2.close()
  }
})

test('sessionDoc hydrate ignores corrupt records/missing conversations; helmx.rewind scans past 5 pages and terminates on cyclic cursors', async () => {
  const sharedSessionDocs = new MemorySessionDocStore()
  sharedSessionDocs.setParsed(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1, { steps: [{ title: '', status: 'bogus' }] })
  sharedSessionDocs.setParsed<StepsConversationRecord>(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 999, { steps: [{ title: 'Dead conv', status: 'pending' }], version: 1, updatedAt: 1000 })
  const h = await openStepsHarness({ sessionDocStore: sharedSessionDocs })
  try {
    assert.equal(sharedSessionDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), undefined)
    assert.equal(sharedSessionDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 999), undefined)
    assert.equal(h.readSessionDoc(1), null)

    await updateSteps(h, [{ title: 'Stale newer step', status: 'in_progress' }])
    const deepMeta = buildStepsPresentationMeta([{ title: 'Deep step 1', status: 'done' }, { title: 'Deep step 2', status: 'in_progress' }], 1)
    h.detailPages.set(1, [
      [{ id: '100', kind: 'helmx.rewind' }],
      ...['90', '80', '70', '60', '50'].map((id) => [{ id, kind: 'pi.assistant' }]),
      [{ id: '40', kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: false, details: deepMeta }] }],
    ])
    await h.dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { id: '100', kind: 'helmx.rewind' } })
    assert.equal(h.readSessionDoc(1)?.steps[1]?.title, 'Deep step 2')
  } finally {
    await h.close()
  }

  let cycleCalls = 0
  const conv1 = makeConversationSummary({ id: 1, stateChangeSeq: 1 })
  const cyclic = await openStepsHarness({
    seedConversations: [conv1],
    getConversationDetail: async (_id, opts) => {
      cycleCalls += 1
      const nextCursor = opts?.cursor === undefined ? 'c1' : opts.cursor === 'c1' ? 'c2' : 'c1'
      return { ...structuredClone(conv1), entries: [{ id: String(100 - cycleCalls), kind: 'pi.assistant' }], nextCursor }
    },
  })
  try {
    await updateSteps(cyclic, [{ title: 'Active step', status: 'in_progress' }])
    await cyclic.dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { id: '200', kind: 'helmx.rewind' } })
    assert.equal(cycleCalls, 3)
    assert.equal(cyclic.readSessionDoc(1), null)
  } finally {
    await cyclic.close()
  }
})
