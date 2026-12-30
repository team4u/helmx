import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { timelineModelLabels } from '../src/conversation/timeline-message-meta.js'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationDetail, ConversationEntry, ConversationLive, ConversationSummary, ExternalTurnTrace, HostModelEntry, ModelTierCatalogEntry } from '@helmx/protocol'
import {
  projectTimeline,
  buildSettledTimelinePrefix,
  buildTimelineItems,
  type AssistantTurn,
  type HumanInputItem,
  type PluginCardItem,
  type TimelineItem,
} from '../src/conversation/timeline-model.js'
import type { QualifiedRenderer } from '../src/conversation/timeline-plugins.js'
import { presentAssistantTurn } from '../src/conversation/turn-presentation.js'
import { collectTurnChanges, extractTurnTouchedFiles } from '../src/conversation/turn-touched-files.js'
import {
  parseExternalTurnArchiveDoc,
  parseExternalTurnLiveDoc,
  parseExternalTurnSteeredInput,
  parseExternalTurnTrace,
  resolveConversationTurnTraceSources,
} from '../src/conversation/external-turn-traces.js'
import { useConversationPaneTimeline } from '../src/conversation/conversation-pane/pane-hooks.js'
import { AssistantFixture as AssistantTurnView } from './helpers/timeline-fixture.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { collectToolTraces } from './helpers/timeline-entries.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders, withStoreRoot } from './helpers/host-store.js'
import type { SessionDocKey } from '../src/lib/session-docs.js'

ensureHappyDom()
const e = React.createElement
afterEach(() => resetHappyDom())

const T0 = 1_700_000_000_000
const makeSummary = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { cwd: '/srv/repo', model: 'ext-driver/worker/m1', thinkingLevel: 'off', createdAt: T0, updatedAt: T0, ...overrides })
const makeHuman = (id: number, text: string, extraData?: Record<string, unknown>, createdAt = T0): ConversationEntry => ({
  id, kind: 'helmx.input', data: { id: `in-${id}`, text, origin: 'human', ...extraData }, createdAt,
})
const makeAsst = (id: number, content: Array<Record<string, unknown>>, opts: { provider?: string; model?: string; responseId?: string; taskId?: number; timestamp?: number; durationMs?: number; stopReason?: string } = {}): ConversationEntry => ({
  id, kind: 'pi.assistant', ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}), createdAt: opts.timestamp ?? T0 + 1000,
  model: [{ role: 'assistant', provider: opts.provider ?? 'ext-driver', model: opts.model ?? 'worker/m1', ...(opts.responseId ? { responseId: opts.responseId } : {}), timestamp: opts.timestamp ?? T0 + 1000, ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}), content, stopReason: opts.stopReason ?? 'stop' }],
})
const itemOrder = (items: ReadonlyArray<TimelineItem>) => items.map((i) => ({ kind: i.kind, key: i.key }))
const toolIdsOf = (turn: AssistantTurn) => collectToolTraces([turn]).map(tool => tool.callId).filter(Boolean)

const VALID_EDIT_META = {
  path: '/srv/repo/src/app.ts', nodeId: 'local', replaced: true,
  diff: { rows: [{ kind: 'remove', oldLine: 1, text: 'const a = 1' }, { kind: 'add', newLine: 1, text: 'const a = 2' }, { kind: 'add', newLine: 2, text: 'export { a }' }], addedLines: 2, removedLines: 1, firstChangedLine: 1, truncated: false },
} as const

describe('external turn traces: settled & live splicing, parsing, source resolution', () => {
  test('settled splicing: interleaved thoughts and tools, timing breakdown, touched files, SSR direct copy button, and match priority (responseId -> latest attempt taskId -> <=5s timestamp)', () => {
    const entry = makeAsst(10, [
      { type: 'thinking', thinking: 'Plan step 0' },
      { type: 'text', text: 'Intermediate narration #1' },
      { type: 'thinking', thinking: 'Verify step 2' },
      { type: 'text', text: 'Final answer #3' },
    ], { responseId: 'ext-turn-10', taskId: 101, timestamp: T0 + 10_000, durationMs: 4_000 })
    const settledTrace: ExternalTurnTrace = {
      turnId: 'ext-turn-10', taskId: 101, attempt: 1, assistantTimestamp: T0 + 14_000,
      toolSteps: [
        { callId: 'ext-call-a', toolName: 'edit', input: { path: '/srv/repo/src/app.ts' }, resultText: 'Edited [Artifact] id=art_patch_1', status: 'done', startedAt: T0 + 10_200, endedAt: T0 + 11_200, durationMs: 1_000, afterContentIndex: 1, presentationMeta: VALID_EDIT_META },
        { callId: 'ext-call-b', toolName: 'write', input: { path: '/srv/repo/src/new.ts', content: 'line1\nline2\n' }, resultText: 'Wrote 2 lines', status: 'done', startedAt: T0 + 10_700, endedAt: T0 + 12_200, durationMs: 1_500, afterContentIndex: 2 },
      ],
    }
    const turn = buildTimelineItems([makeHuman(1, 'Ship it'), entry], { externalTraces: { settled: [settledTrace] } })[1] as AssistantTurn
    assert.deepEqual([turn.kind, turn.live, turn.segments.map((s) => s.kind), turn.toolDurationMs, turn.toolWallDurationMs], ['assistant', false, ['thinking', 'tool', 'text', 'tool', 'thinking', 'text'], 2_500, 2_000])
    assert.deepEqual(toolIdsOf(turn), ['ext-call-a', 'ext-call-b'])
    assert.ok(turn.segments[1]?.kind === 'tool')
    assert.equal(turn.segments[1].tool.artifactRef, 'art_patch_1')
    assert.deepEqual([turn.segments[1].tool.traceEntryId, turn.segments[1].tool.resultEntryId], [10, undefined])

    const touched = extractTurnTouchedFiles(turn, { conversationId: 7, conversationCwd: '/srv/repo' })
    assert.deepEqual(touched.map((f) => [f.path, f.addedLines, f.removedLines, f.kind]), [['src/app.ts', 2, 1, 'edit'], ['src/new.ts', undefined, undefined, 'write']])

    const conv = makeSummary(7)
    const html = renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: [conv] }) }, e(AssistantTurnView, { turn, conversation: conv, isLatestTurn: true, onForkFromHere: async () => {} })))
    for (const tok of ['src/app.ts', 'src/new.ts', 'Intermediate narration #1', 'Final answer #3', 'aria-label="Copy"']) assert.ok(html.includes(tok))
    // Multi-segment turn still renders a plain copy button for the final reply, never an options menu.
    assert.ok(!html.includes('aria-haspopup="menu"'))

    // Priority matching: attempt 2 wins over attempt 1, <=5000ms matches empty-content entry, >5000ms does not match
    const items = buildTimelineItems([
      makeHuman(1, 'u1'), makeAsst(2, [{ type: 'text', text: 'Turn 1' }], { taskId: 50, timestamp: T0 + 20_000 }),
      makeHuman(3, 'u2'), makeAsst(4, [], { timestamp: T0 + 50_000 }),
      makeHuman(5, 'u3'), makeAsst(6, [{ type: 'text', text: 'Turn 3' }], { timestamp: T0 + 90_000 }),
    ], {
      externalTraces: {
        settled: [
          { turnId: 'a1', taskId: 50, attempt: 1, toolSteps: [{ callId: 'stale', toolName: 'bash', status: 'error', afterContentIndex: 0 }] },
          { turnId: 'a2', taskId: 50, attempt: 2, toolSteps: [{ callId: 'lead', toolName: 'read', status: 'done', afterContentIndex: 0 }, { callId: 'trail', toolName: 'bash', status: 'done' }] },
          { turnId: 'ts-ok', assistantTimestamp: T0 + 54_500, toolSteps: [{ callId: 'empty-call', toolName: 'bash', status: 'done', afterContentIndex: 0 }] },
          { turnId: 'ts-far', assistantTimestamp: T0 + 96_000, toolSteps: [{ callId: 'far-call', toolName: 'bash', status: 'done', afterContentIndex: 0 }] },
        ],
      },
    })
    assert.deepEqual([(items[1] as AssistantTurn).segments.map((s) => s.kind), toolIdsOf(items[1] as AssistantTurn)], [['tool', 'text', 'tool'], ['lead', 'trail']])
    assert.deepEqual(toolIdsOf(items[3] as AssistantTurn), ['empty-call'])
    assert.deepEqual(toolIdsOf(items[5] as AssistantTurn), [])
  })

  test('a trailing newline after an answer view keeps the external reply visible and copyable', () => {
    const entry = makeAsst(2, [{ type: 'text', text: 'Final answer' }, { type: 'text', text: '\n' }], { responseId: 'with-card' })
    const turn = buildTimelineItems([makeHuman(1, 'Check'), entry], {
      toolViews: [{ pluginId: 'demo', spec: { id: 'offer', toolNames: ['offer'], placement: 'answer', client: { module: 'index.tsx', export: 'Card' } } }],
      externalTraces: { settled: [{ turnId: 'with-card', toolSteps: [{ callId: 'one', toolName: 'offer', status: 'done', afterContentIndex: 1 }] }] },
    })[1] as AssistantTurn
    const { answer, copyText } = presentAssistantTurn(turn)
    assert.deepEqual(answer.map(block => block.kind === 'tool' ? block.tool.callId : block.kind === 'text' ? block.text : block.key), ['Final answer', 'one'])
    assert.equal(copyText, 'Final answer')
  })

  test('live streaming splicing, trailing tool collapses thinking active, settled dedupe, taskId mismatch guard, and prefix stability', () => {
    const live: ConversationLive = {
      conversationId: 3, text: 'Intermediate #1Final #3', thinking: 'Plan #0Verify #2', tools: [], updatedAt: T0 + 20_000,
      generation: { taskId: 88, attempt: 1, message: { content: [{ type: 'thinking', thinking: 'Plan #0' }, { type: 'text', text: 'Intermediate #1' }, { type: 'thinking', thinking: 'Verify #2' }, { type: 'text', text: 'Final #3' }] } },
    }
    const liveTrace: ExternalTurnTrace = {
      turnId: 'live-turn-88', taskId: 88,
      toolSteps: [
        { callId: 'live-a', toolName: 'read', input: { path: 'README.md' }, resultText: 'contents', status: 'done', startedAt: T0 + 18_000, endedAt: T0 + 18_400, durationMs: 400, afterContentIndex: 1 },
        { callId: 'live-b', toolName: 'bash', input: { command: 'pnpm test' }, status: 'running', startedAt: T0 + 19_000, afterContentIndex: 2, presentationMeta: { cwd: '/srv/repo' } },
      ],
    }
    const turn = buildTimelineItems([makeHuman(1, 'Run')], { working: true, live, externalTraces: { live: liveTrace } })[1] as AssistantTurn
    assert.deepEqual([turn.live, turn.segments.map((s) => s.kind), toolIdsOf(turn)], [true, ['thinking', 'tool', 'text', 'tool', 'thinking', 'text'], ['live-a', 'live-b']])
    const step = turn.segments[3]
    assert.ok(step?.kind === 'tool')
    const { status, startedAt, presentationMeta } = step.tool
    assert.deepEqual([presentAssistantTurn(turn).busy, status, startedAt, presentationMeta], [true, 'running', T0 + 19_000, { cwd: '/srv/repo' }])

    // A trailing running tool ends thinking without ending the process.
    const trailing = buildTimelineItems([makeHuman(1, 'Check')], {
      working: true,
      live: { conversationId: 3, text: '', tools: [], updatedAt: T0 + 21_000, generation: { taskId: 89, attempt: 1, message: { content: [{ type: 'thinking', thinking: 'Decided' }] } } },
      externalTraces: { live: { turnId: 'live-89', taskId: 89, toolSteps: [{ callId: 'run-1', toolName: 'bash', status: 'running', startedAt: T0 + 20_500, afterContentIndex: 1 }] } },
    })[1] as AssistantTurn
    const first = trailing.segments[0]
    assert.ok(first?.kind === 'thinking')
    assert.deepEqual([presentAssistantTurn(trailing).busy, first.thinking.active], [true, false])

    // Settled + overlapping live dedupes callIds; mismatched taskId ignored
    const deduped = buildTimelineItems([makeHuman(1, 'Run'), makeAsst(2, [{ type: 'thinking', thinking: 'Plan #0' }, { type: 'text', text: 'Final #3' }], { responseId: 'live-turn-88', taskId: 88, timestamp: T0 + 20_500 })], {
      working: true, live, externalTraces: { settled: [{ ...liveTrace, toolSteps: liveTrace.toolSteps.map((s) => ({ ...s, status: 'done' as const })) }], live: liveTrace },
    })[1] as AssistantTurn
    assert.deepEqual(toolIdsOf(deduped), ['live-a', 'live-b'])
    assert.equal(presentAssistantTurn(deduped).copyText, 'Final #3')
    assert.deepEqual(toolIdsOf(buildTimelineItems([makeHuman(1, 'Run')], { working: true, live, externalTraces: { live: { ...liveTrace, taskId: 999 } } })[1] as AssistantTurn), [])

    // Settled prefix stays stable across live tail changes
    const settled: ExternalTurnTrace[] = [{ turnId: 'turn-1', toolSteps: [{ callId: 'c1', toolName: 'read', status: 'done', afterContentIndex: 0 }] }]
    const prefix = buildSettledTimelinePrefix([makeHuman(1, 'q1'), makeAsst(2, [{ type: 'text', text: 'a1' }], { responseId: 'turn-1', timestamp: T0 + 10_000 }), makeHuman(3, 'q2')], { externalTraces: { settled } })
    const frameA = projectTimeline(prefix, { working: true, externalLive: { turnId: 'turn-2', toolSteps: [{ callId: 'c2', toolName: 'bash', status: 'running', startedAt: T0 + 30_000, afterContentIndex: 0 }] } })
    const frameB = projectTimeline(prefix, { working: true, externalLive: { turnId: 'turn-2', toolSteps: [{ callId: 'c2', toolName: 'bash', status: 'done', durationMs: 500, afterContentIndex: 0 }, { callId: 'c3', toolName: 'edit', status: 'running', startedAt: T0 + 31_000, afterContentIndex: 0 }] } })
    assert.deepEqual([prefix.items.length, toolIdsOf(frameA[3] as AssistantTurn), toolIdsOf(frameB[3] as AssistantTurn)], [3, ['c2'], ['c2', 'c3']])
  })

  test('外部轨迹先归档再写入消息时，过程开关、步骤与正文跨事件保留', async () => {
    const conv = makeSummary(7, { status: 'working' })
    const entries = [makeHuman(1, 'check')]
    const content = [{ type: 'text' as const, text: 'Result' }]
    const generation = { taskId: 801, attempt: 2, message: { content } }
    const live = { conversationId: 7, generation, text: 'Result', tools: [], updatedAt: T0 }
    const trace: ExternalTurnTrace = { turnId: 'ext-801', taskId: 801, attempt: 2,
      toolSteps: [{ callId: 'read-1', toolName: 'read', status: 'done', afterContentIndex: 0 }] }
    const render = (stage: 'live' | 'archived' | 'settled') => {
      const working = stage !== 'settled'
      const detailEntries = working ? entries : [...entries, makeAsst(2, content, { responseId: trace.turnId, taskId: trace.taskId })]
      const timelineItems = buildTimelineItems(detailEntries, { working, live: working ? live : undefined,
        externalTraces: stage === 'live' ? { live: trace } : { settled: [trace], live: null } })
      return e(ConversationTimeline, { conversation: working ? conv : { ...conv, status: 'idle' }, detailEntries, timelineItems, onRequestEdit: () => {} })
    }
    await withStoreRoot(makeTestStore({ conversations: [conv] }), render('live'), async ({ host, rerender }) => {
      const shell = host.querySelector<HTMLButtonElement>('[data-process-toggle="shell"]')!
      const answer = host.querySelector('[data-answer-block]')!
      await act(() => shell.click())
      for (const stage of ['archived', 'settled'] as const) {
        await rerender(render(stage))
        assert.ok(host.contains(shell) && host.contains(answer))
        assert.equal(shell.getAttribute('aria-expanded'), 'true')
        assert.equal(host.querySelectorAll('.trace-group-steps button').length, 1)
      }
    })
    const previousAttempt = { ...trace, attempt: 1 }
    for (const externalTraces of [{ settled: [previousAttempt] }, { live: previousAttempt }]) {
      const otherAttempt = buildTimelineItems(entries, { working: true, live, externalTraces })
      assert.deepEqual(toolIdsOf(otherAttempt[1] as AssistantTurn), [])
    }
  })

  test('defensive parsing (archive/live/steeredInputs) & turnTrace source discovery', () => {
    assert.deepEqual([parseExternalTurnArchiveDoc(null), parseExternalTurnArchiveDoc({ turns: 'no' }), parseExternalTurnLiveDoc(null), parseExternalTurnLiveDoc({ activeTurn: null }), parseExternalTurnLiveDoc({ activeTurn: { turnId: '', toolSteps: [] } })], [[], [], null, null, null])
    const arch = parseExternalTurnArchiveDoc({ turns: [null, { turnId: '', toolSteps: [] }, { turnId: 'bad', toolSteps: 'no' }, { turnId: 'ok-1', taskId: 12, toolSteps: [{ callId: '', toolName: 'bash', status: 'done' }, { callId: 'bad-st', toolName: 'bash', status: 'bogus' }, { callId: 'good-1', toolName: 'bash', status: 'done', durationMs: 120, afterContentIndex: 1 }] }] })
    assert.deepEqual([arch.length, arch[0]?.turnId, arch[0]?.toolSteps.map((s) => s.callId)], [1, 'ok-1', ['good-1']])
    assert.equal(parseExternalTurnLiveDoc({ activeTurn: { turnId: 'live-1', toolSteps: [{ callId: 'c1', toolName: 'read', status: 'running', startedAt: T0 }] } })?.toolSteps[0]?.status, 'running')

    for (const bad of [null, { entryId: '   ', afterContentIndex: 0 }, { entryId: 0, afterContentIndex: 0 }, { entryId: 102, afterContentIndex: -1 }, { entryId: 102, afterContentIndex: 1.5 }, { entryId: 102, afterContentIndex: Number.NaN }, { entryId: 102, afterContentIndex: Number.POSITIVE_INFINITY }, { entryId: '102' }]) {
      assert.equal(parseExternalTurnSteeredInput(bad), null)
    }
    assert.deepEqual(parseExternalTurnSteeredInput({ entryId: 102, afterContentIndex: 0 }), { entryId: 102, afterContentIndex: 0 })
    const parsedSteer = parseExternalTurnTrace({ turnId: 't1', taskId: 42, toolSteps: [{ callId: 'c1', toolName: 'read', status: 'done', afterContentIndex: 0 }], steeredInputs: [null, { entryId: '', afterContentIndex: 0 }, { entryId: 'bad', afterContentIndex: -2 }, { entryId: 'bad', afterContentIndex: 2.25 }, { entryId: 'bad', afterContentIndex: '1' }, { entryId: 102, afterContentIndex: 1 }, { entryId: 103, afterContentIndex: 3 }] })!
    assert.deepEqual(parsedSteer.steeredInputs, [{ entryId: 102, afterContentIndex: 1 }, { entryId: 103, afterContentIndex: 3 }])
    assert.equal('steeredInputs' in parseExternalTurnTrace({ turnId: 't2', toolSteps: [], steeredInputs: [null, { entryId: '', afterContentIndex: 0 }] })!, false)
    assert.equal('steeredInputs' in parseExternalTurnTrace({ turnId: 't3', toolSteps: [], steeredInputs: '102' })!, false)

    const traceA = { pluginId: 'test:driver-a', liveDoc: 'live-a', archiveDoc: 'archive-a' }
    const traceB = { pluginId: 'test:driver-b', liveDoc: 'live-b', archiveDoc: 'archive-b' }
    const models: HostModelEntry[] = [
      { id: 'drv-a/m1', provider: 'drv-a', modelId: 'm1', available: true, thinkingLevels: ['off'], executionMode: 'agent_turn', turnTrace: traceA },
      { id: 'drv-b/m2', provider: 'drv-b', modelId: 'm2', available: true, thinkingLevels: ['off'], executionMode: 'agent_turn', turnTrace: traceB },
      { id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off'] },
    ]
    const tiers: ModelTierCatalogEntry[] = [{ id: 'coding', model: 'drv-b/m2', available: true, executionMode: 'agent_turn', turnTrace: traceB }]
    assert.deepEqual(resolveConversationTurnTraceSources({ detailEntries: [makeAsst(1, [{ type: 'text', text: 'hi' }], { provider: 'openai', model: 'gpt-4o' })], modelRefs: ['openai/gpt-4o'], models, modelTiers: tiers }), [])
    assert.deepEqual(resolveConversationTurnTraceSources({ detailEntries: [makeAsst(1, [{ type: 'text', text: 'old' }], { provider: 'drv-a', model: 'm1' })], modelRefs: ['tier/coding', 'drv-b/m2'], models, modelTiers: tiers }), [traceA, traceB])
  })

  test('useConversationPaneTimeline & ConversationTimeline reactive sessionDoc subscriptions, === stability, idle release, and SSR fallback', async () => {
    const traceSource = { pluginId: 'test:driver', liveDoc: 'turn-live', archiveDoc: 'turn-archive' }
    const conv = makeSummary(42, { status: 'working', model: 'ext-driver/worker/m1', effectiveModelRef: 'tier/coding' })
    const detail: ConversationDetail = { ...conv, entries: [makeHuman(1, 'Turn 1'), makeAsst(2, [{ type: 'text', text: 'Settled reply' }], { responseId: 'turn-1', timestamp: T0 + 10_000 }), makeHuman(3, 'Turn 2')] }

    const docValues = new Map<string, unknown>([
      ['test:driver/turn-archive#42', { turns: [{ turnId: 'turn-1', toolSteps: [{ callId: 'settled-call', toolName: 'read', status: 'done', afterContentIndex: 0 }] }] }],
      ['test:driver/turn-live#42', { activeTurn: { turnId: 'turn-2', toolSteps: [{ callId: 'live-call-1', toolName: 'bash', status: 'running', startedAt: T0 + 20_000, afterContentIndex: 0 }] } }],
    ])
    const listeners = new Map<string, Set<() => void>>()
    const activeSubs = new Map<string, number>()
    const subCalls = new Map<string, number>()
    const unsubCalls = new Map<string, number>()
    const keyOf = (k: SessionDocKey) => `${k.pluginId}/${k.docName}#${k.conversationId}`

    const store = makeTestStore({
      conversations: [conv], conversationDetails: { 42: detail },
      models: [{ id: 'ext-driver/worker/m1', provider: 'ext-driver', modelId: 'worker/m1', available: true, thinkingLevels: ['off'], executionMode: 'agent_turn', turnTrace: traceSource }],
      actionOverrides: {
        subscribeSessionDoc: (key, listener) => {
          const k = keyOf(key)
          activeSubs.set(k, (activeSubs.get(k) ?? 0) + 1)
          subCalls.set(k, (subCalls.get(k) ?? 0) + 1)
          const set = listeners.get(k) ?? listeners.set(k, new Set()).get(k)!
          set.add(listener)
          return () => {
            set.delete(listener)
            unsubCalls.set(k, (unsubCalls.get(k) ?? 0) + 1)
            const next = (activeSubs.get(k) ?? 1) - 1
            if (next <= 0) activeSubs.delete(k)
            else activeSubs.set(k, next)
          }
        },
        getSessionDocState: (key) => {
          const k = keyOf(key)
          return docValues.has(k) ? { value: docValues.get(k), hasValue: true, deleted: false, connected: true } : { hasValue: false, deleted: false, connected: true }
        },
      },
    })

    const snapshots: Array<ReadonlyArray<TimelineItem>> = []
    function Probe({ currentDetail, staged, working }: { currentDetail: ConversationDetail; staged: boolean; working: boolean }) {
      snapshots.push(useConversationPaneTimeline(42, currentDetail, staged, working, false).timelineItems)
      return null
    }

    await withStoreRoot(store, e(Probe, { currentDetail: detail, staged: true, working: true }), async ({ rerender }) => {
      assert.deepEqual([activeSubs.get('test:driver/turn-archive#42'), activeSubs.get('test:driver/turn-live#42')], [1, 1])
      assert.equal((snapshots.at(-1)![1] as AssistantTurn).segments.length, 2)

      // Appending entry for same source does not re-subscribe
      await rerender(e(Probe, { currentDetail: { ...detail, entries: [...detail.entries, makeAsst(4, [{ type: 'text', text: 'T2' }], { responseId: 'turn-2', timestamp: T0 + 22_000 })] }, staged: true, working: true }))
      assert.deepEqual([subCalls.get('test:driver/turn-archive#42'), subCalls.get('test:driver/turn-live#42'), unsubCalls.get('test:driver/turn-archive#42') ?? 0], [1, 1, 0])

      // Live doc update preserves === identity of settled turn
      await rerender(e(Probe, { currentDetail: detail, staged: true, working: true }))
      const settledBefore = snapshots.at(-1)![1]!
      await act(async () => {
        docValues.set('test:driver/turn-live#42', { activeTurn: { turnId: 'turn-2', toolSteps: [{ callId: 'live-call-1', toolName: 'bash', status: 'done', durationMs: 300, afterContentIndex: 0 }, { callId: 'live-call-2', toolName: 'edit', status: 'running', startedAt: T0 + 21_000, afterContentIndex: 0 }] } })
        for (const fn of listeners.get('test:driver/turn-live#42') ?? []) fn()
      })
      assert.strictEqual(snapshots.at(-1)![1], settledBefore)
      assert.deepEqual(toolIdsOf(snapshots.at(-1)![3] as AssistantTurn), ['live-call-1', 'live-call-2'])

      // Idle + unstaged releases liveDoc only
      await rerender(e(Probe, { currentDetail: detail, staged: false, working: false }))
      assert.deepEqual([activeSubs.get('test:driver/turn-archive#42'), activeSubs.has('test:driver/turn-live#42')], [1, false])
    })
    assert.equal(activeSubs.size, 0)

    const { ConversationActivityLine } = await import('../src/conversation/ConversationActivityLine.js')
    await withStoreRoot(store, e('button', null, e(ConversationActivityLine, { conversationId: 42, status: 'working' })), ({ container }) => {
      assert.equal(container.querySelector('.conv-activity-label')?.textContent, 'edit')
      assert.equal(container.querySelectorAll('button').length, 1)
      assert.equal(container.querySelector('.conv-activity-line')?.textContent?.includes('bash'), false)
    })
    assert.equal(activeSubs.size, 0)

    // Idle standalone ConversationTimeline subscribes archiveDoc only & renders the execution log in SSR
    const idleConv = makeSummary(42, { status: 'idle', model: 'ext-driver/worker/m1', effectiveModelRef: 'tier/coding' })
    await withStoreRoot(store, e(ConversationTimeline, { conversation: idleConv, detailEntries: detail.entries.slice(0, 2), onRequestEdit: () => {} }), async () => {
      assert.deepEqual([activeSubs.get('test:driver/turn-archive#42'), activeSubs.has('test:driver/turn-live#42')], [1, false])
    })
    assert.equal(activeSubs.size, 0)

    const html = renderToString(e(HostStoreProviders, { value: store }, e(ConversationTimeline, { conversation: idleConv, detailEntries: detail.entries.slice(0, 2), onRequestEdit: () => {} })))
    for (const tok of ['Settled reply', 'trace-group', 'data-process-toggle="shell"', 'data-latest-process-turn="true"']) assert.ok(html.includes(tok))
  })

  test('mid-turn steeredInputs splitting: live===settled order/keys, afterContentIndex=0 edge cases, multi-steer/plugin-card, prefix === & SSR DOM order', () => {
    // 1. Live vs settled single steer + metadata/attachments + stale queued suppression + no model-switch divider
    const u1 = makeHuman(101, 'Refactor module A')
    const steer = makeHuman(102, 'Actually switch to module B instead', { meta: { source: 'steer-meta' }, attachments: [{ id: 'att_1', name: 'spec.md', mimeType: 'text/markdown', size: 128 }] }, T0 + 5_000)
    const content = [
      { type: 'thinking' as const, thinking: 'Inspecting A' }, { type: 'text' as const, text: 'Started inspecting A.' },
      { type: 'thinking' as const, thinking: 'Pivoting B' }, { type: 'text' as const, text: 'Switched to B.' },
    ]
    const liveTrace: ExternalTurnTrace = {
      turnId: 'ext-steer-1', taskId: 77,
      toolSteps: [
        { callId: 'pre-read', toolName: 'read', status: 'done', durationMs: 300, startedAt: T0 + 2_000, endedAt: T0 + 2_300, afterContentIndex: 1 },
        { callId: 'post-edit', toolName: 'edit', status: 'running', startedAt: T0 + 6_000, afterContentIndex: 2 },
      ],
      steeredInputs: [{ entryId: 102, afterContentIndex: 2 }],
    }
    const liveItems = buildTimelineItems([u1, steer], {
      working: true,
      live: { conversationId: 9, text: 'Started inspecting A.Switched to B.', thinking: '', tools: [], updatedAt: T0 + 7_000, generation: { taskId: 77, attempt: 1, message: { content } }, queuedInputs: [{ id: 'in-102', submissionId: 102, text: 'Actually switch to module B instead', mode: 'steer', origin: 'human', createdAt: T0 + 5_000 }] },
      externalTraces: { live: liveTrace },
    })
    assert.deepEqual(itemOrder(liveItems), [{ kind: 'human', key: 'human:id:in-101' }, { kind: 'assistant', key: 'turn:human:id:in-101' }, { kind: 'human', key: 'human:id:in-102' }, { kind: 'assistant', key: 'turn:human:id:in-102' }])
    assert.deepEqual([(liveItems[1] as AssistantTurn).live, (liveItems[3] as AssistantTurn).live, (liveItems[1] as AssistantTurn).isFinalChunk, (liveItems[3] as AssistantTurn).isFinalChunk, toolIdsOf(liveItems[1] as AssistantTurn), toolIdsOf(liveItems[3] as AssistantTurn)], [false, true, false, true, ['pre-read'], ['post-edit']])
    const steerItem = liveItems[2] as HumanInputItem
    assert.deepEqual([steerItem.entryId, steerItem.queuedMode, steerItem.meta, steerItem.attachments?.length], [102, undefined, { source: 'steer-meta' }, 1])

    const settledTrace: ExternalTurnTrace = { ...liveTrace, assistantTimestamp: T0 + 8_000, toolSteps: liveTrace.toolSteps.map((s) => s.callId === 'post-edit' ? { ...s, status: 'done' as const, endedAt: T0 + 7_500, durationMs: 1_500 } : s) }
    const settledAsst = makeAsst(104, content, { responseId: 'ext-steer-1', taskId: 77, timestamp: T0 + 1_000, durationMs: 7_000 })
    const settledItems = buildTimelineItems([u1, steer, settledAsst], { externalTraces: { settled: [settledTrace] } })
    assert.deepEqual(itemOrder(settledItems), itemOrder(liveItems))
    assert.deepEqual([(settledItems[1] as AssistantTurn).durationMs, (settledItems[3] as AssistantTurn).toolDurationMs, timelineModelLabels(settledItems).boundaries.size], [undefined, 1_800, 0])
    assert.deepEqual(itemOrder(buildTimelineItems([u1, steer, settledAsst, makeHuman(105, 'Next'), makeAsst(106, [{ type: 'text', text: 'Next reply' }], { timestamp: T0 + 20_000 })], { externalTraces: { settled: [settledTrace] } }).slice(0, 4)), itemOrder(settledItems))

    // 2. afterContentIndex=0 cases: with pre-tools, with 0 tools (no phantom bubble), just-steered empty, pre+post tools split by timestamp
    const postContent = [{ type: 'text' as const, text: 'Pivoted.' }]
    const preToolsTrace: ExternalTurnTrace = { turnId: 'z1', taskId: 80, toolSteps: [{ callId: 'pre-t1', toolName: 'read', status: 'done', afterContentIndex: 0 }, { callId: 'pre-t2', toolName: 'bash', status: 'done', afterContentIndex: 0 }], steeredInputs: [{ entryId: 102, afterContentIndex: 0 }] }
    const liveZ1 = buildTimelineItems([u1, steer], { working: true, live: { conversationId: 10, text: 'Pivoted.', tools: [], updatedAt: T0 + 10_000, generation: { taskId: 80, attempt: 1, message: { content: postContent } } }, externalTraces: { live: preToolsTrace } })
    assert.deepEqual([liveZ1.map((i) => i.kind), toolIdsOf(liveZ1[1] as AssistantTurn)], [['human', 'assistant', 'human', 'assistant'], ['pre-t1', 'pre-t2']])
    assert.deepEqual(itemOrder(buildTimelineItems([u1, steer, makeAsst(104, postContent, { responseId: 'z1', taskId: 80 })], { externalTraces: { settled: [preToolsTrace] } })), itemOrder(liveZ1))

    const noToolsTrace: ExternalTurnTrace = { turnId: 'z2', taskId: 81, toolSteps: [], steeredInputs: [{ entryId: 102, afterContentIndex: 0 }] }
    const liveZ2 = buildTimelineItems([u1, steer], { working: true, live: { conversationId: 10, text: 'Pivoted.', tools: [], updatedAt: T0 + 11_000, generation: { taskId: 81, attempt: 1, message: { content: postContent } } }, externalTraces: { live: noToolsTrace } })
    assert.deepEqual(itemOrder(liveZ2), [{ kind: 'human', key: 'human:id:in-101' }, { kind: 'human', key: 'human:id:in-102' }, { kind: 'assistant', key: 'turn:human:id:in-102' }])
    assert.deepEqual(itemOrder(buildTimelineItems([u1, steer, makeAsst(104, postContent, { responseId: 'z2', taskId: 81 })], { externalTraces: { settled: [noToolsTrace] } })), itemOrder(liveZ2))
    assert.deepEqual(itemOrder(buildTimelineItems([u1, steer], { working: true, live: { conversationId: 10, text: '', tools: [], updatedAt: T0 + 11_500, generation: { taskId: 81, attempt: 1, message: { content: [] } } }, externalTraces: { live: noToolsTrace } })), [{ kind: 'human', key: 'human:id:in-101' }, { kind: 'human', key: 'human:id:in-102' }])

    const splitToolsTrace: ExternalTurnTrace = { turnId: 'z3', taskId: 82, toolSteps: [{ callId: 'before-tool', toolName: 'read', status: 'done', startedAt: T0 + 2_000, endedAt: T0 + 3_000, afterContentIndex: 0 }, { callId: 'after-tool', toolName: 'bash', status: 'running', startedAt: T0 + 6_000, afterContentIndex: 0 }], steeredInputs: [{ entryId: 102, afterContentIndex: 0 }] }
    const liveZ3 = buildTimelineItems([u1, steer], { working: true, live: { conversationId: 10, text: '', tools: [], updatedAt: T0 + 7_000, generation: { taskId: 82, attempt: 1, message: { content: [] } } }, externalTraces: { live: splitToolsTrace } })
    assert.deepEqual([toolIdsOf(liveZ3[1] as AssistantTurn), toolIdsOf(liveZ3[3] as AssistantTurn), (liveZ3[1] as AssistantTurn).live, (liveZ3[3] as AssistantTurn).live], [['before-tool'], ['after-tool'], false, true])

    // 3. Multiple steers (batched & distinct indices) + plugin-card steer
    const cardRenderer: QualifiedRenderer = { pluginId: 'test:cards', spec: { id: 'test-steer-card', kinds: ['helmx.input'], matchMeta: { renderer: 'test-steer-card' } } }
    const mEntries = [makeHuman(201, 'Init'), makeHuman(202, 'Batch A'), makeHuman(203, 'Batch B'), makeHuman(204, 'Card', { origin: 'agent', meta: { renderer: 'test-steer-card' } }, T0 + 8_000)]
    const mContent = [{ type: 'text' as const, text: 'S0' }, { type: 'text' as const, text: 'S1' }, { type: 'text' as const, text: 'S2' }]
    const mTrace: ExternalTurnTrace = {
      turnId: 'multi-steer', taskId: 90,
      toolSteps: [{ callId: 't0', toolName: 'read', status: 'done', afterContentIndex: 0 }, { callId: 't1', toolName: 'edit', status: 'done', afterContentIndex: 1 }, { callId: 't2', toolName: 'bash', status: 'done', afterContentIndex: 2 }, { callId: 't3', toolName: 'write', status: 'done', afterContentIndex: 3 }],
      steeredInputs: [{ entryId: 202, afterContentIndex: 1 }, { entryId: 203, afterContentIndex: 1 }, { entryId: 204, afterContentIndex: 2 }],
    }
    const mLive = buildTimelineItems(mEntries, { working: true, timelineRenderers: [cardRenderer], live: { conversationId: 11, text: 'S0S1S2', tools: [], updatedAt: T0 + 12_000, generation: { taskId: 90, attempt: 1, message: { content: mContent } } }, externalTraces: { live: mTrace } })
    assert.deepEqual(itemOrder(mLive), [
      { kind: 'human', key: 'human:id:in-201' }, { kind: 'assistant', key: 'turn:human:id:in-201' },
      { kind: 'human', key: 'human:id:in-202' }, { kind: 'human', key: 'human:id:in-203' }, { kind: 'assistant', key: 'turn:human:id:in-203' },
      { kind: 'plugin-card', key: 'card:id:in-204' }, { kind: 'assistant', key: 'turn:card:id:in-204' },
    ])
    assert.equal((mLive[5] as PluginCardItem).entryId, 204)
    assert.deepEqual(itemOrder(buildTimelineItems([...mEntries, makeAsst(205, mContent, { responseId: 'multi-steer', taskId: 90 })], { timelineRenderers: [cardRenderer], externalTraces: { settled: [mTrace] } })), itemOrder(mLive))

    // 4. Prefix === identity preservation + followUp untouched + SSR DOM order
    const pEntries = [makeHuman(1, 'Earlier'), makeAsst(2, [{ type: 'text', text: 'Answer' }], { provider: 'openai', model: 'gpt-4o', timestamp: T0 + 2_000 }), makeHuman(3, 'ACP job'), makeHuman(4, 'Change course')]
    const prefix = buildSettledTimelinePrefix(pEntries)
    const pLive: ConversationLive = {
      conversationId: 12, text: 'Before steerAfter steer', tools: [], updatedAt: T0 + 15_000,
      generation: { taskId: 95, attempt: 1, message: { content: [{ type: 'text', text: 'Before steer' }, { type: 'text', text: 'After steer' }] } },
      queuedInputs: [{ id: 'in-follow', submissionId: 99, text: 'Queued followUp waits at bottom', mode: 'followUp', origin: 'human', createdAt: T0 + 14_000 }],
    }
    const combined = projectTimeline(prefix, { working: true, live: pLive, externalLive: { turnId: 't95', taskId: 95, toolSteps: [], steeredInputs: [{ entryId: 4, afterContentIndex: 1 }] } })
    assert.ok(combined[0] === prefix.items[0] && combined[1] === prefix.items[1] && combined[2] === prefix.items[2] && combined[4] === prefix.items[3])
    assert.equal((combined[6] as HumanInputItem).queuedMode, 'followUp')
    const conv12 = makeSummary(12, { status: 'working' })
    const html = renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: [conv12] }) }, e(ConversationTimeline, { conversation: conv12, detailEntries: pEntries, live: pLive, timelineItems: combined, onRequestEdit: () => {} })))
    const [iPre, iSteer, iPost, iFollow] = ['Before steer', 'Change course', 'After steer', 'Queued followUp waits at bottom'].map((s) => html.indexOf(s)) as [number, number, number, number]
    assert.ok(iPre >= 0 && iSteer > iPre && iPost > iSteer && iFollow > iPost)
  })
})

test.each(['live', 'archive'])('%s 同一内容位置先按最早插话时间划分工具，再按声明顺序输出；尾部越界仍可见', source => {
  const content = [{ type: 'text' as const, text: 'before' }, { type: 'text' as const, text: 'after' }]
  // The kernel timestamps consumption on the user message. Input data records an earlier enqueue time.
  const steer = (id: number, timestamp: number): ConversationEntry => ({
    id, kind: 'helmx.input', data: { id: `in-${id}`, text: 'steer', origin: 'human', createdAt: T0 },
    model: [{ role: 'user', content: 'steer', timestamp }],
  })
  const entries = [makeHuman(1, 'start'), steer(2, T0 + 500), steer(3, T0 + 200)]
  const trace: ExternalTurnTrace = {
    turnId: 't', steeredInputs: [2, 3].map(entryId => ({ entryId, afterContentIndex: 1 })),
    toolSteps: [
      { callId: 'unplaced' }, { callId: 'same', startedAt: T0 + 200, afterContentIndex: 1 },
      { callId: 'first', startedAt: T0 + 199, afterContentIndex: 1 }, { callId: 'start', afterContentIndex: 0 },
      { callId: 'unknown-time', afterContentIndex: 1 }, { callId: 'overflow', afterContentIndex: 99 },
    ].map(step => ({ ...step, toolName: 'read', status: 'done' })),
  }
  const live = { conversationId: 1, text: '', tools: [], updatedAt: T0, generation: { taskId: 1, attempt: 1, message: { content } } }
  const items = source === 'live' ? buildTimelineItems(entries, { live, externalTraces: { live: trace } })
    : buildTimelineItems([...entries, makeAsst(4, content, { responseId: 't' })], { externalTraces: { settled: [trace] } })
  assert.deepEqual(items.map(item => item.kind === 'assistant' ? toolIdsOf(item) : item.key), [
    'human:id:in-1', ['start', 'first', 'unknown-time'], 'human:id:in-2', 'human:id:in-3', ['same', 'unplaced', 'overflow'],
  ])
})

test('插话分开的同一条外部回复按各自锚点检视，文件名按原样保留', () => {
  const entries = [makeHuman(1, 'start'), makeHuman(2, 'steer', {}, T0 + 200),
    makeAsst(3, [{ type: 'text', text: 'plan' }, { type: 'text', text: 'done' }], { responseId: 't', taskId: 8 })]
  const trace: ExternalTurnTrace = {
    turnId: 't', taskId: 8, steeredInputs: [{ entryId: 2, afterContentIndex: 1 }],
    toolSteps: ['docs/a#b.md', 'docs/a?b%20.md', '../outside.txt'].map((path, index) => ({
      callId: `w${index}`, toolName: 'write', input: { path }, status: 'done', startedAt: T0 + 100 + index * 200, afterContentIndex: 1,
    })),
  }
  const groups = collectTurnChanges(buildTimelineItems(entries, { externalTraces: { settled: [trace] } }), { conversationId: 7, conversationCwd: '/srv/repo' })
  assert.deepEqual(groups.map(g => [g.turnEntryId, g.files.map(f => [f.path, f.outsideCwd])]), [
    [3, [['docs/a#b.md', false]]], [2, [['docs/a?b%20.md', false], ['../outside.txt', true]]],
  ])
})

test('同一调用 ID 的不同工具跨实时、归档和落库保持顺序与身份，更新只作用于对应工具', () => {
  const entries = [makeHuman(1, 'start'), makeHuman(2, 'steer', {}, T0 + 200)]
  const content = [{ type: 'text' as const, text: 'plan' }, { type: 'text' as const, text: 'answer' }]
  const live = { conversationId: 1, updatedAt: T0 + 500, text: '', generation: { taskId: 8, attempt: 1, message: { content } }, tools: [] }
  const trace: ExternalTurnTrace = {
    turnId: 't', taskId: 8, attempt: 1, steeredInputs: [{ entryId: 2, afterContentIndex: 1 }],
    toolSteps: [
      { callId: 'same', toolName: 'read', status: 'done', startedAt: T0 + 100, durationMs: 50, afterContentIndex: 1 },
      { callId: 'same', toolName: 'bash', status: 'running', startedAt: T0 + 300, afterContentIndex: 1 },
    ],
  }
  const settled: ExternalTurnTrace = { ...trace, toolSteps: [trace.toolSteps[0]!, { ...trace.toolSteps[1]!, status: 'done', durationMs: 20, resultText: 'ok' }] }
  const prefix = buildSettledTimelinePrefix(entries)
  const first = projectTimeline(prefix, { live, externalLive: trace })
  const progress = projectTimeline(prefix, { externalLive: trace, live: { ...live, tools: [
    { callId: 'same', toolName: 'bash', status: 'running', result: '50%' },
  ] } })
  const archived = buildTimelineItems(entries, { live, externalTraces: { settled: [settled] } })
  const committed = buildTimelineItems([...entries, makeAsst(3, content, { responseId: 't', taskId: 8 })], { externalTraces: { settled: [settled] } })
  const keys = collectToolTraces(first).map(t => t.key)
  assert.equal(new Set(keys).size, 2)
  for (const items of [first, progress, archived, committed]) {
    assert.deepEqual(itemOrder(items), itemOrder(committed))
    assert.deepEqual(collectToolTraces(items).map(t => t.key), keys)
    assert.deepEqual(items.flatMap(item => item.kind === 'assistant' ? [collectToolTraces([item]).map(t => t.toolName)] : []), [['read'], ['bash']])
  }
  assert.deepEqual([first, progress, archived, committed].map(items => collectToolTraces(items)[1]?.resultText), [undefined, '50%', 'ok', 'ok'])
  assert.ok(committed[3]?.kind === 'assistant' && committed[3].toolDurationMs === 70)
})
