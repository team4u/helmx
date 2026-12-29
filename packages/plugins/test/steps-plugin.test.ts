import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import {
  COMPOSER_DOCK_SLOT, HelmxError, assertBoundedPresentationMeta, parseNonEmptyLocalizedText,
  type ConversationDetail, type ConversationEntry, type ConversationSummary, type LocalizedText, type PluginToolResultEnvelope,
} from '@helmx/protocol'
import type { PluginHostBackend } from '@helmx/kernel'
import {
  STEPS_MAX_ITEMS, STEPS_PLUGIN_ID, STEPS_PRESENTATION_META_SCHEMA, STEPS_RECORD_DOC, STEPS_SESSION_DOC, STEPS_TITLE_MAX_CHARS, STEPS_TOOL_UPDATE,
  buildStepsPresentationMeta, createEmptyStepsSessionView, createStepsPlugin, formatStepsToolOutput, isStepsAllCompleted, isStepsAllTerminal,
  isStepsConversationEligible, normalizeStepItems, parseStepsToolPresentationMeta,
  type StepsConversationRecord, type StepsPluginOptions, type StepsSessionView,
} from '../src/steps.js'
import { MemorySessionDocStore, assertRejectsCode, deferred, makeConversationSummary, openPluginHostHarness } from './helpers/plugin-test-env.js'

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
const HAN_RE = /[\u4e00-\u9fff]/

async function openStepsHarness(t: TestContext, opts: {
  pluginOptions?: StepsPluginOptions
  sessionDocs?: MemorySessionDocStore
  seedConversations?: ConversationSummary[]
  getConversationDetail?: PluginHostBackend['getConversationDetail']
} = {}) {
  const detailPages = new Map<number, ConversationEntry[][]>()
  const { host, conversations, dispatchEvent, backend } = await openPluginHostHarness(t, {
    prefix: 'helmx-steps-unit-', sessionDocs: opts.sessionDocs,
    seedConversations: opts.seedConversations ?? [makeConversationSummary({ id: 1, stateChangeSeq: 1 })],
    redact: text => text.replaceAll('SECRET_KEY', '[REDACTED]'),
    backend: {
      getConversationDetail: opts.getConversationDetail ?? (async (id, options): Promise<ConversationDetail> => {
        const pages = detailPages.get(id) ?? [[]]
        const idx = Number(options?.cursor ?? 0)
        return { ...backend.getConversation(id), entries: structuredClone(pages[idx] ?? []), ...(idx + 1 < pages.length ? { nextCursor: String(idx + 1) } : {}) }
      }),
    },
  })
  await host.register(createStepsPlugin(opts.pluginOptions))
  return {
    host, conversations, detailPages, dispatchEvent,
    entry: (id: number, kind: string) => dispatchEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { id, kind } }),
    readSessionDoc: (cid: number) => host.getPublicSessionDoc(STEPS_PLUGIN_ID, STEPS_SESSION_DOC, cid).value as StepsSessionView | null,
    updateSteps: (steps: Array<{ title: string; status: string }>, conversationId = 1) => host.executeTool(STEPS_TOOL_UPDATE, { steps }, { conversationId }) as Promise<PluginToolResultEnvelope>,
    settleTurn: (outcome: 'completed' | 'aborted' | 'failed', cid = 1) => host.runHook('turn_settled', { conversation: conversations.get(cid)!, inputs: [], outcome, settledAt: Date.now() }),
  }
}

test('contracts, pure helpers & manifest registration', async t => {
  assert.deepEqual([STEPS_MAX_ITEMS, STEPS_TITLE_MAX_CHARS], [12, 120])
  assert.deepEqual([
    isStepsConversationEligible(undefined), isStepsConversationEligible(makeConversationSummary({ id: 1 })),
    isStepsConversationEligible(makeConversationSummary({ id: 2, ownedBy: 'helmx' })), isStepsConversationEligible(makeConversationSummary({ id: 3, parentConversationId: 1 })),
  ], [false, true, true, false])
  assert.deepEqual(normalizeStepItems([]), [])
  assert.deepEqual(
    normalizeStepItems([{ title: '  Inspect   schema with SECRET_TOKEN  ', status: 'in_progress' }, { title: 'Run verification', status: 'pending' }], (s) => s.replaceAll('SECRET_TOKEN', '[REDACTED]')),
    [{ title: 'Inspect   schema with [REDACTED]', status: 'in_progress' }, { title: 'Run verification', status: 'pending' }],
  )
  for (const bad of ['bad', Array.from({ length: STEPS_MAX_ITEMS + 1 }, (_, i) => ({ title: `S${i}`, status: 'pending' })), [{ title: '   ', status: 'pending' }], [{ title: 'A\nB', status: 'pending' }], [{ title: 'x'.repeat(STEPS_TITLE_MAX_CHARS + 1), status: 'pending' }], [{ title: 'S', status: 'invalid' }], [{ title: 'S', status: 'pending', extra: true }]]) {
    assert.throws(() => normalizeStepItems(bad), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error')
  }
  assert.deepEqual([
    isStepsAllTerminal([]), isStepsAllTerminal([{ status: 'done' }, { status: 'in_progress' }]), isStepsAllTerminal([{ status: 'done' }, { status: 'skipped' }, { status: 'failed' }]),
    isStepsAllCompleted([]), isStepsAllCompleted([{ status: 'done' }, { status: 'skipped' }]),
    ...(['failed', 'in_progress', 'pending'] as const).map((s) => isStepsAllCompleted([{ status: 'done' }, { status: s }])),
  ], [false, false, true, false, true, false, false, false])

  const meta = buildStepsPresentationMeta([{ title: 'Read files', status: 'done' }, { title: 'Implement plugin', status: 'in_progress' }, { title: 'Run tests', status: 'pending' }], 2)
  assert.deepEqual(parseStepsToolPresentationMeta(assertBoundedPresentationMeta(meta, { schema: STEPS_PRESENTATION_META_SCHEMA })), meta)
  assert.equal(formatStepsToolOutput(meta), 'Updated steps: 1/3 done, current: Implement plugin.')
  assert.equal(formatStepsToolOutput(buildStepsPresentationMeta([], 3)), 'Cleared steps.')
  assert.equal(formatStepsToolOutput(buildStepsPresentationMeta([{ title: 'A', status: 'done' }], 4)), 'Updated steps: 1/1 completed.')
  assert.equal(EMOJI_RE.test(formatStepsToolOutput(meta)), false)

  const h = await openStepsHarness(t)
  const m = h.host.getManifest(STEPS_PLUGIN_ID)
  assert.ok(parseNonEmptyLocalizedText(m.name as LocalizedText) && parseNonEmptyLocalizedText(m.description as LocalizedText) && m.icon === 'check-square')
  const tool = h.host.listTools().find((t) => t.name === STEPS_TOOL_UPDATE)!
  assert.ok(tool.replay === 'safe' && tool.promptSnippet === undefined && !HAN_RE.test(tool.description) && !HAN_RE.test(JSON.stringify(tool.promptGuidelines)))
  assert.deepEqual(tool.scope, { topLevelOnly: true })
  assert.equal(m.ui.find((u) => u.surface === 'plugin.slot')?.spec['target'], COMPOSER_DOCK_SLOT)
  const tv = m.ui.find((u) => u.surface === 'tool.view')?.spec
  assert.deepEqual(tv, {
    id: 'steps-tool-row', toolNames: [STEPS_TOOL_UPDATE], title: { en: 'Update steps', 'zh-CN': '更新步骤' },
    placement: 'log', line: [{ source: 'meta', summary: 'summary' }],
    detailClient: { module: 'index.tsx', export: 'StepsToolDetail' },
  })
  assert.deepEqual([m.actions.find((a) => a.id === 'get')?.idempotent, m.actions.find((a) => a.id === 'dismiss')?.visibility, m.actions.every((a) => a.exposeToPrompt === false)], [true, 'public', true])
})

test('update_steps tool, actions, redaction, scope guards & lifecycle convergence (turn_settled, input, reset, rewind, hydrate)', async t => {
  let clock = 1_700_000_000_000
  const sharedDocs = new MemorySessionDocStore()
  const h = await openStepsHarness(t, {
    pluginOptions: { clientAssets: {}, now: () => (clock += 100) }, sessionDocs: sharedDocs,
    seedConversations: [makeConversationSummary({ id: 1 }), makeConversationSummary({ id: 2, parentConversationId: 1 }), makeConversationSummary({ id: 3, ownedBy: 'helmx' })],
  })
  assert.deepEqual(await h.host.invokeAction(STEPS_PLUGIN_ID, 'get', { conversationId: 1 }), createEmptyStepsSessionView())
  assert.equal(h.readSessionDoc(1), null)

  const res1 = await h.updateSteps([{ title: 'Inspect SECRET_KEY setup', status: 'done' }, { title: 'Write plugin core', status: 'in_progress' }, { title: 'Run verify', status: 'pending' }])
  assert.equal(res1.output, 'Updated steps: 1/3 done, current: Write plugin core.')
  assert.deepEqual(res1.presentationMeta?.['summary'], { en: '1/3 done', 'zh-CN': '已完成 1/3' })
  assert.deepEqual(parseStepsToolPresentationMeta(res1.presentationMeta), {
    summary: { en: '1/3 done', 'zh-CN': '已完成 1/3' },
    version: 1, total: 3, done: 1, inProgressCount: 1, failedCount: 0, skippedCount: 0, allTerminal: false, cleared: false, inProgressTitle: 'Write plugin core',
    steps: [{ title: 'Inspect [REDACTED] setup', status: 'done' }, { title: 'Write plugin core', status: 'in_progress' }, { title: 'Run verify', status: 'pending' }],
  })
  const d1 = h.readSessionDoc(1)!
  assert.deepEqual([d1.version, d1.dismissed, d1.allTerminal, d1.steps[0]?.title], [1, false, false, 'Inspect [REDACTED] setup'])

  assert.equal(((await h.host.invokeAction(STEPS_PLUGIN_ID, 'dismiss', { conversationId: 1 }, { conversationId: 2 }, { surface: 'run_action' })) as StepsSessionView).dismissed, true)
  assert.equal(h.readSessionDoc(1)?.dismissed, true)
  await h.updateSteps([{ title: 'Inspect [REDACTED] setup', status: 'done' }, { title: 'Write plugin core', status: 'done' }, { title: 'Run verify', status: 'done' }])
  assert.deepEqual([h.readSessionDoc(1)!.version, h.readSessionDoc(1)!.dismissed, h.readSessionDoc(1)!.allTerminal], [2, false, true])

  const resClear = await h.updateSteps([])
  assert.deepEqual(resClear.presentationMeta?.['summary'], { en: 'Cleared checklist', 'zh-CN': '已清空清单' })
  assert.deepEqual([resClear.output, parseStepsToolPresentationMeta(resClear.presentationMeta)?.cleared, sharedDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), h.readSessionDoc(1)], ['Cleared steps.', true, undefined, null])
  await h.updateSteps([{ title: 'Step A', status: 'in_progress' }])
  assert.deepEqual(await h.host.invokeAction(STEPS_PLUGIN_ID, 'clear', { conversationId: 1 }), createEmptyStepsSessionView())
  assert.equal(h.readSessionDoc(1), null)

  await assertRejectsCode(() => h.updateSteps([{ title: 'X', status: 'pending' }], 2), 'conversation_scope_violation')
  await assertRejectsCode(() => h.host.invokeAction(STEPS_PLUGIN_ID, 'clear', { conversationId: 2 }), 'steps_unsupported_conversation')
  await assertRejectsCode(() => h.host.invokeAction(STEPS_PLUGIN_ID, 'dismiss', { conversationId: 2 }), 'steps_unsupported_conversation')
  await h.updateSteps([{ title: 'Top-level auto step', status: 'in_progress' }], 3)
  assert.equal(((await h.host.invokeAction(STEPS_PLUGIN_ID, 'dismiss', { conversationId: 3 })) as StepsSessionView).dismissed, true)

  // Lifecycle convergence
  await h.updateSteps([{ title: 'Prepare', status: 'done' }, { title: 'Edit', status: 'in_progress' }, { title: 'Verify', status: 'pending' }])
  await h.settleTurn('aborted')
  assert.deepEqual([h.readSessionDoc(1)?.settledOutcome, h.readSessionDoc(1)?.steps[1]?.status], ['aborted', 'in_progress'])
  await h.host.runHook('input', { conversationId: 1, input: { id: 'in-1', text: 'continue', origin: 'human', createdAt: Date.now() } })
  assert.deepEqual([h.readSessionDoc(1)?.settledOutcome, h.readSessionDoc(1)?.steps.length], [undefined, 3])

  await h.updateSteps([{ title: 'Prepare', status: 'done' }, { title: 'Edit', status: 'done' }, { title: 'Verify', status: 'skipped' }])
  assert.equal(h.readSessionDoc(1)?.allTerminal, true)
  await h.settleTurn('completed')
  assert.deepEqual([h.readSessionDoc(1), sharedDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1)], [null, undefined])

  await h.updateSteps([{ title: 'Prepare', status: 'done' }, { title: 'Verify', status: 'failed' }])
  await h.settleTurn('completed')
  assert.deepEqual([h.readSessionDoc(1)?.allTerminal, h.readSessionDoc(1)?.settledOutcome], [true, undefined])
  await h.host.runHook('input', { conversationId: 1, input: { id: 'in-2', text: 'bg', origin: 'agent', createdAt: Date.now() } })
  await h.host.runHook('input', { conversationId: 1, input: { id: 'in-3', text: 'rej', origin: 'human', whenBusy: 'reject', createdAt: Date.now() } })
  assert.equal(h.readSessionDoc(1)?.allTerminal, true)
  await h.host.runHook('input', { conversationId: 1, input: { id: 'in-4', text: 'new topic', origin: 'human', createdAt: Date.now() } })
  assert.equal(h.readSessionDoc(1), null)

  await h.updateSteps([{ title: 'Active', status: 'in_progress' }])
  await h.entry(10, 'pi.reset')
  assert.equal(h.readSessionDoc(1), null)

  await h.updateSteps([{ title: 'Future', status: 'in_progress' }])
  const targetMeta = buildStepsPresentationMeta([{ title: 'R1', status: 'done' }, { title: 'R2', status: 'in_progress' }], 1)
  h.detailPages.set(1, [
    [{ id: 20, kind: 'helmx.rewind' }, { id: 21, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: true, details: { version: 99, steps: [{ title: 'Bad', status: 'done' }] } }] }],
    [{ id: 5, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: false, details: targetMeta }] }],
  ])
  await h.entry(20, 'helmx.rewind')
  assert.equal(h.readSessionDoc(1)?.steps[1]?.title, 'R2')

  h.detailPages.set(1, [[{ id: 15, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: false, details: targetMeta }] }, { id: 18, kind: 'pi.reset' }, { id: 25, kind: 'helmx.rewind' }]])
  await h.entry(25, 'helmx.rewind')
  assert.equal(h.readSessionDoc(1), null)
  await h.updateSteps([{ title: 'Survive restart', status: 'in_progress' }])
  await h.host.dispose()

  // Restart hydration & deletion + corrupt/deep/cyclic rewind guards
  const h2 = await openStepsHarness(t, { sessionDocs: sharedDocs })
  assert.equal(h2.readSessionDoc(1)?.steps[0]?.title, 'Survive restart')
  h2.conversations.delete(1); sharedDocs.deleteConversation(1)
  await h2.dispatchEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 1 })
  assert.equal(sharedDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), undefined)
  await h2.host.dispose()

  const corruptDocs = new MemorySessionDocStore()
  corruptDocs.setParsed(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1, { steps: [{ title: '', status: 'bogus' }] })
  corruptDocs.setParsed<StepsConversationRecord>(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 999, { steps: [{ title: 'Dead', status: 'pending' }], version: 1, updatedAt: 1000 })
  const h3 = await openStepsHarness(t, { sessionDocs: corruptDocs })
  assert.deepEqual([corruptDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 1), corruptDocs.get(STEPS_PLUGIN_ID, STEPS_RECORD_DOC, 999), h3.readSessionDoc(1)], [undefined, undefined, null])
  await h3.updateSteps([{ title: 'Stale', status: 'in_progress' }])
  const deepMeta = buildStepsPresentationMeta([{ title: 'D1', status: 'done' }, { title: 'D2', status: 'in_progress' }], 1)
  h3.detailPages.set(1, [[{ id: 100, kind: 'helmx.rewind' }], ...[90, 80, 70, 60, 50].map((id) => [{ id, kind: 'pi.assistant' }]), [{ id: 40, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: STEPS_TOOL_UPDATE, isError: false, details: deepMeta }] }]])
  await h3.entry(100, 'helmx.rewind')
  assert.equal(h3.readSessionDoc(1)?.steps[1]?.title, 'D2')
  await h3.host.dispose()

  let cycleCalls = 0
  const conv1 = makeConversationSummary({ id: 1, stateChangeSeq: 1 })
  const cyclic = await openStepsHarness(t, {
    seedConversations: [conv1],
    getConversationDetail: async (_id, o) => {
      cycleCalls += 1
      return { ...structuredClone(conv1), entries: [{ id: 100 - cycleCalls, kind: 'pi.assistant' }], nextCursor: o?.cursor === undefined ? 'c1' : o.cursor === 'c1' ? 'c2' : 'c1' }
    },
  })
  await cyclic.updateSteps([{ title: 'Active', status: 'in_progress' }])
  await cyclic.entry(200, 'helmx.rewind')
  assert.deepEqual([cycleCalls, cyclic.readSessionDoc(1)], [3, null])
})

test('a failed flush rolls back before a queued dismissal and never publishes the failed revision', async t => {
  const flushing = deferred<void>()
  const release = deferred<void>()
  const sessionDocs = new MemorySessionDocStore({ async onFlush() {
    if (sessionDocs.flushCount !== 2) return
    flushing.resolve()
    await release.promise
    throw new Error('steps flush failed')
  } })
  const h = await openStepsHarness(t, { sessionDocs })
  await h.updateSteps([{ title: 'Keep', status: 'pending' }])
  const original = h.readSessionDoc(1)!
  const failed = assert.rejects(h.updateSteps([{ title: 'Discard', status: 'done' }]), /steps flush failed/)
  await flushing.promise
  const queued = h.host.invokeAction(STEPS_PLUGIN_ID, 'dismiss', {}, { conversationId: 1 })
  try { assert.deepEqual(h.readSessionDoc(1), original) }
  finally { release.resolve() }
  await failed
  const dismissed = await queued
  assert.deepEqual(dismissed, { ...original, dismissed: true })
  assert.deepEqual(h.readSessionDoc(1), dismissed)
})
