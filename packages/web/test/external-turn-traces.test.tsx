import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { Root } from 'react-dom/client'
import type {
  ConversationDetail,
  ConversationEntry,
  ConversationLive,
  ConversationSummary,
  ExternalTurnTrace,
  HostModelEntry,
  ModelTierCatalogEntry,
} from '@helmx/protocol'
import {
  buildLiveTimelineTail,
  buildSettledTimelinePrefix,
  buildTimelineItems,
  type AssistantTurn,
  type TimelineItem,
} from '../src/conversation/timeline-model.js'
import { extractTurnTouchedFiles } from '../src/conversation/turn-touched-files.js'
import {
  parseExternalTurnArchiveDoc,
  parseExternalTurnLiveDoc,
  resolveConversationTurnTraceSources,
} from '../src/conversation/external-turn-traces.js'
import { useConversationPaneTimeline } from '../src/conversation/conversation-pane/use-conversation-pane-timeline.js'
import { AssistantTurnView } from '../src/conversation/AssistantTurn.js'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import type { SessionDocKey } from '../src/lib/session-docs.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const e = React.createElement

let root: Root | undefined
let host: HTMLElement | undefined

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => {
      root?.unmount()
    })
    root = undefined
  }
  host?.remove()
  host = undefined
  resetHappyDom()
})

function makeSummary(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `conv-${id}`,
    profileId: 'assistant',
    tags: [],
    nodeId: 'local',
    cwd: '/srv/repo',
    model: 'ext-driver/worker/m1',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function makeHumanEntry(id: string, text: string): ConversationEntry {
  return {
    id,
    kind: 'helmx.input',
    data: { id: `in-${id}`, text, origin: 'human' },
    createdAt: 1_700_000_000_000,
  }
}

function makeAssistantEntry(
  id: string,
  content: Array<Record<string, unknown>>,
  opts: {
    provider?: string
    model?: string
    responseId?: string
    taskId?: number
    timestamp?: number
    durationMs?: number
    stopReason?: string
  } = {},
): ConversationEntry {
  return {
    id,
    kind: 'pi.assistant',
    ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
    createdAt: opts.timestamp ?? 1_700_000_001_000,
    model: [
      {
        role: 'assistant',
        provider: opts.provider ?? 'ext-driver',
        model: opts.model ?? 'worker/m1',
        ...(opts.responseId !== undefined ? { responseId: opts.responseId } : {}),
        timestamp: opts.timestamp ?? 1_700_000_001_000,
        ...(opts.durationMs !== undefined ? { durationMs: opts.durationMs } : {}),
        content,
        stopReason: opts.stopReason ?? 'stop',
      },
    ],
  }
}

const VALID_EDIT_META = {
  path: '/srv/repo/src/app.ts',
  nodeId: 'local',
  replaced: true,
  diff: {
    rows: [
      { kind: 'remove', oldLine: 1, text: 'const a = 1' },
      { kind: 'add', newLine: 1, text: 'const a = 2' },
      { kind: 'add', newLine: 2, text: 'export { a }' },
    ],
    addedLines: 2,
    removedLines: 1,
    firstChangedLine: 1,
    truncated: false,
  },
} as const

describe('external turn traces: timeline-model settled & live splicing', () => {
  test('settled turn splices external tool steps by afterContentIndex into interleaved StepGroups, timing breakdown, touched files, and final reply separation', () => {
    const entry = makeAssistantEntry(
      '10',
      [
        { type: 'thinking', thinking: 'Plan step 0' },
        { type: 'text', text: 'Intermediate narration #1' },
        { type: 'thinking', thinking: 'Verify step 2' },
        { type: 'text', text: 'Final answer #3' },
      ],
      {
        responseId: 'ext-turn-10',
        taskId: 101,
        timestamp: 1_700_000_010_000,
        durationMs: 4_000,
      },
    )

    // Tool A (1000ms: [10_200, 11_200]) overlaps with Tool B (1500ms: [10_700, 12_200])
    // Cumulative = 2500ms, wall union = [10_200, 12_200] = 2000ms.
    const settledTrace: ExternalTurnTrace = {
      turnId: 'ext-turn-10',
      taskId: 101,
      attempt: 1,
      assistantTimestamp: 1_700_000_014_000,
      toolSteps: [
        {
          callId: 'ext-call-a',
          toolName: 'edit',
          input: { path: '/srv/repo/src/app.ts' },
          resultText: 'Edited file [Artifact] id=art_patch_1',
          status: 'done',
          startedAt: 1_700_000_010_200,
          endedAt: 1_700_000_011_200,
          durationMs: 1_000,
          afterContentIndex: 1,
          presentationMeta: VALID_EDIT_META,
        },
        {
          callId: 'ext-call-b',
          toolName: 'write',
          input: { path: '/srv/repo/src/new.ts', content: 'line1\nline2\n' },
          resultText: 'Wrote 2 lines',
          status: 'done',
          startedAt: 1_700_000_010_700,
          endedAt: 1_700_000_012_200,
          durationMs: 1_500,
          afterContentIndex: 2,
        },
      ],
    }

    const items = buildTimelineItems([makeHumanEntry('1', 'Ship it'), entry], {
      externalTraces: { settled: [settledTrace] },
    })
    const turn = items[1] as AssistantTurn
    assert.equal(turn.kind, 'assistant')
    assert.equal(turn.live, false)

    // Exact interleaved folding: [step-group(thinking#0, tool A), text#1, step-group(tool B, thinking#2), text#3]
    assert.equal(turn.segments.length, 4)
    assert.equal(turn.segments[0]?.kind, 'step-group')
    assert.equal(turn.segments[1]?.kind, 'text')
    assert.equal(turn.segments[2]?.kind, 'step-group')
    assert.equal(turn.segments[3]?.kind, 'text')

    if (turn.segments[0]?.kind === 'step-group') {
      assert.equal(turn.segments[0].steps.length, 2)
      assert.equal(turn.segments[0].steps[0]?.kind, 'thinking')
      assert.equal(turn.segments[0].steps[1]?.kind, 'tool')
      if (turn.segments[0].steps[1]?.kind === 'tool') {
        assert.equal(turn.segments[0].steps[1].tool.callId, 'ext-call-a')
        assert.equal(turn.segments[0].steps[1].tool.toolName, 'edit')
        assert.equal(turn.segments[0].steps[1].tool.artifactRef, 'art_patch_1')
        assert.equal(turn.segments[0].steps[1].tool.durationMs, 1_000)
      }
    }
    if (turn.segments[1]?.kind === 'text') {
      assert.equal(turn.segments[1].text, 'Intermediate narration #1')
    }
    if (turn.segments[2]?.kind === 'step-group') {
      assert.equal(turn.segments[2].steps.length, 2)
      assert.equal(turn.segments[2].steps[0]?.kind, 'tool')
      assert.equal(turn.segments[2].steps[1]?.kind, 'thinking')
      if (turn.segments[2].steps[0]?.kind === 'tool') {
        assert.equal(turn.segments[2].steps[0].tool.callId, 'ext-call-b')
        assert.equal(turn.segments[2].steps[0].tool.toolName, 'write')
        assert.equal(turn.segments[2].steps[0].tool.durationMs, 1_500)
      }
    }
    if (turn.segments[3]?.kind === 'text') {
      assert.equal(turn.segments[3].text, 'Final answer #3')
    }

    // Tool duration breakdown (cumulative vs wall union)
    assert.equal(turn.toolDurationMs, 2_500)
    assert.equal(turn.toolWallDurationMs, 2_000)

    // TurnTouchedFilesBar extracts both edit (with diff stats) and write files from folded external steps
    const touched = extractTurnTouchedFiles(turn, {
      conversationId: 7,
      conversationCwd: '/srv/repo',
    })
    assert.equal(touched.length, 2)
    assert.equal(touched[0]?.path, 'src/app.ts')
    assert.equal(touched[0]?.addedLines, 2)
    assert.equal(touched[0]?.removedLines, 1)
    assert.equal(touched[0]?.edits?.length, 1)
    assert.equal(touched[1]?.path, 'src/new.ts')
    assert.equal(touched[1]?.kind, 'write')

    // AssistantTurn renders touched files and exposes multi-option copy menu (copyFinalReply vs copyFullResponse)
    const conv = makeSummary(7)
    const store = makeTestStore({ conversations: [conv] })
    const html = renderToString(
      e(
        HostStoreProviders,
        { value: store },
        e(AssistantTurnView, {
          turn,
          conversation: conv,
          isLatestTurn: true,
          onForkFromHere: async () => {},
        }),
      ),
    )
    assert.ok(html.includes('src/app.ts'), 'TurnTouchedFilesBar must render modified edit file')
    assert.ok(html.includes('src/new.ts'), 'TurnTouchedFilesBar must render modified write file')
    assert.ok(html.includes('Intermediate narration #1'))
    assert.ok(html.includes('Final answer #3'))
    // CopyButton with options renders a dropdown trigger (split/menu button) rather than single-text copy
    assert.ok(html.includes('aria-haspopup="menu"'), 'Multi-text turn must expose copyFinalReply / copyFullResponse options menu')
  })

  test('settled trace matching obeys priority: responseId -> taskId (latest attempt) -> assistantTimestamp <= 5000ms, and supports leading/trailing/empty-content splicing', () => {
    const t1Entry = makeAssistantEntry('2', [{ type: 'text', text: 'Turn 1' }], {
      taskId: 50,
      timestamp: 1_700_000_020_000,
    })
    const t2Entry = makeAssistantEntry('4', [], {
      timestamp: 1_700_000_050_000,
    })
    const t3Entry = makeAssistantEntry('6', [{ type: 'text', text: 'Turn 3' }], {
      timestamp: 1_700_000_090_000,
    })

    const settled: ExternalTurnTrace[] = [
      // Attempt 1 superseded by attempt 2 on same taskId=50
      {
        turnId: 'attempt-1',
        taskId: 50,
        attempt: 1,
        toolSteps: [{ callId: 'stale-call', toolName: 'bash', status: 'error', afterContentIndex: 0 }],
      },
      {
        turnId: 'attempt-2',
        taskId: 50,
        attempt: 2,
        toolSteps: [
          { callId: 'lead-call', toolName: 'read', status: 'done', afterContentIndex: 0 },
          { callId: 'trail-call', toolName: 'bash', status: 'done' },
        ],
      },
      // Timestamp fallback within 5000ms for empty-content entry t2Entry
      {
        turnId: 'ts-match',
        assistantTimestamp: 1_700_000_054_500,
        toolSteps: [{ callId: 'empty-content-call', toolName: 'bash', status: 'done', afterContentIndex: 0 }],
      },
      // Timestamp > 5000ms away must NOT match t3Entry
      {
        turnId: 'ts-too-far',
        assistantTimestamp: 1_700_000_096_000,
        toolSteps: [{ callId: 'far-call', toolName: 'bash', status: 'done', afterContentIndex: 0 }],
      },
    ]

    const items = buildTimelineItems(
      [
        makeHumanEntry('1', 'u1'),
        t1Entry,
        makeHumanEntry('3', 'u2'),
        t2Entry,
        makeHumanEntry('5', 'u3'),
        t3Entry,
      ],
      { externalTraces: { settled } },
    )

    // Turn 1: [step-group(lead-call), text('Turn 1'), step-group(trail-call)]
    const turn1 = items[1] as AssistantTurn
    assert.equal(turn1.segments.length, 3)
    assert.equal(turn1.segments[0]?.kind, 'step-group')
    assert.equal(turn1.segments[1]?.kind, 'text')
    assert.equal(turn1.segments[2]?.kind, 'step-group')
    if (turn1.segments[0]?.kind === 'step-group' && turn1.segments[0].steps[0]?.kind === 'tool') {
      assert.equal(turn1.segments[0].steps[0].tool.callId, 'lead-call')
    }
    if (turn1.segments[2]?.kind === 'step-group' && turn1.segments[2].steps[0]?.kind === 'tool') {
      assert.equal(turn1.segments[2].steps[0].tool.callId, 'trail-call')
    }

    // Turn 2 (empty content array): still renders matched tool step
    const turn2 = items[3] as AssistantTurn
    assert.equal(turn2.segments.length, 1)
    assert.equal(turn2.segments[0]?.kind, 'step-group')
    if (turn2.segments[0]?.kind === 'step-group' && turn2.segments[0].steps[0]?.kind === 'tool') {
      assert.equal(turn2.segments[0].steps[0].tool.callId, 'empty-content-call')
    }

    // Turn 3 (>5000ms): no spurious tool steps
    const turn3 = items[5] as AssistantTurn
    assert.equal(turn3.segments.length, 1)
    assert.equal(turn3.segments[0]?.kind, 'text')
  })

  test('live streaming mergeLiveIntoTurn splices multi-segment genContent and external live steps in chronological order, preserves running stopwatch metadata, and guards against settled duplicates', () => {
    const live: ConversationLive = {
      conversationId: 3,
      text: 'Intermediate #1Final #3',
      thinking: 'Plan #0Verify #2',
      tools: [],
      updatedAt: 1_700_000_020_000,
      generation: {
        taskId: 88,
        attempt: 1,
        message: {
          content: [
            { type: 'thinking', thinking: 'Plan #0' },
            { type: 'text', text: 'Intermediate #1' },
            { type: 'thinking', thinking: 'Verify #2' },
            { type: 'text', text: 'Final #3' },
          ],
        },
      },
    }
    const liveTrace: ExternalTurnTrace = {
      turnId: 'live-turn-88',
      taskId: 88,
      toolSteps: [
        {
          callId: 'live-a',
          toolName: 'read',
          input: { path: 'README.md' },
          resultText: 'contents',
          status: 'done',
          startedAt: 1_700_000_018_000,
          endedAt: 1_700_000_018_400,
          durationMs: 400,
          afterContentIndex: 1,
        },
        {
          callId: 'live-b',
          toolName: 'bash',
          input: { command: 'pnpm test' },
          status: 'running',
          startedAt: 1_700_000_019_000,
          afterContentIndex: 2,
          presentationMeta: { cwd: '/srv/repo' },
        },
      ],
    }

    const items = buildTimelineItems([makeHumanEntry('1', 'Run checks')], {
      working: true,
      live,
      externalTraces: { live: liveTrace },
    })
    const turn = items[1] as AssistantTurn
    assert.equal(turn.kind, 'assistant')
    assert.equal(turn.live, true)
    assert.equal(turn.segments.length, 4)
    assert.equal(turn.segments[0]?.kind, 'step-group')
    assert.equal(turn.segments[1]?.kind, 'text')
    assert.equal(turn.segments[2]?.kind, 'step-group')
    assert.equal(turn.segments[3]?.kind, 'text')
    if (turn.segments[1]?.kind === 'text') assert.equal(turn.segments[1].text, 'Intermediate #1')
    if (turn.segments[3]?.kind === 'text') assert.equal(turn.segments[3].text, 'Final #3')
    if (turn.segments[2]?.kind === 'step-group') {
      assert.equal(turn.segments[2].active, true, 'group with running external tool stays active')
      assert.equal(turn.segments[2].steps[0]?.kind, 'tool')
      if (turn.segments[2].steps[0]?.kind === 'tool') {
        assert.equal(turn.segments[2].steps[0].tool.status, 'running')
        assert.equal(turn.segments[2].steps[0].tool.startedAt, 1_700_000_019_000)
        assert.deepEqual(turn.segments[2].steps[0].tool.presentationMeta, { cwd: '/srv/repo' })
      }
    }

    // Trailing running external tool after thinking#0 collapses thinking#0 active flag while keeping step-group active
    const trailingLive = buildTimelineItems([makeHumanEntry('1', 'Check')], {
      working: true,
      live: {
        conversationId: 3,
        text: '',
        tools: [],
        updatedAt: 1_700_000_021_000,
        generation: {
          taskId: 89,
          attempt: 1,
          message: { content: [{ type: 'thinking', thinking: 'Decided to run tool' }] },
        },
      },
      externalTraces: {
        live: {
          turnId: 'live-turn-89',
          taskId: 89,
          toolSteps: [
            { callId: 'run-1', toolName: 'bash', status: 'running', startedAt: 1_700_000_020_500, afterContentIndex: 1 },
          ],
        },
      },
    })
    const trailingTurn = trailingLive[1] as AssistantTurn
    assert.equal(trailingTurn.segments.length, 1)
    assert.equal(trailingTurn.segments[0]?.kind, 'step-group')
    if (trailingTurn.segments[0]?.kind === 'step-group') {
      assert.equal(trailingTurn.segments[0].active, true)
      assert.equal(trailingTurn.segments[0].steps[0]?.kind, 'thinking')
      if (trailingTurn.segments[0].steps[0]?.kind === 'thinking') {
        assert.equal(trailingTurn.segments[0].steps[0].thinking.active, false)
      }
    }

    // Dedupe guard: when tailTurnEntries already settled the same turn, live trace must NOT duplicate tools
    const settledTailEntry = makeAssistantEntry(
      '2',
      [{ type: 'thinking', thinking: 'Plan #0' }, { type: 'text', text: 'Final #3' }],
      { responseId: 'live-turn-88', taskId: 88, timestamp: 1_700_000_020_500 },
    )
    const deduped = buildTimelineItems([makeHumanEntry('1', 'Run checks'), settledTailEntry], {
      working: true,
      live,
      externalTraces: {
        settled: [{ ...liveTrace, toolSteps: liveTrace.toolSteps.map((s) => ({ ...s, status: 'done' as const })) }],
        live: liveTrace,
      },
    })
    const dedupedTurn = deduped[1] as AssistantTurn
    const allToolCallIds: string[] = []
    for (const seg of dedupedTurn.segments) {
      if (seg.kind === 'tool' && seg.tool.callId) allToolCallIds.push(seg.tool.callId)
      if (seg.kind === 'step-group') {
        for (const step of seg.steps) {
          if (step.kind === 'tool' && step.tool.callId) allToolCallIds.push(step.tool.callId)
        }
      }
    }
    assert.deepEqual(allToolCallIds, ['live-a', 'live-b'], 'settled + overlapping live trace must emit each callId exactly once')

    // Mismatched taskId live trace is ignored
    const mismatched = buildTimelineItems([makeHumanEntry('1', 'Run')], {
      working: true,
      live,
      externalTraces: { live: { ...liveTrace, taskId: 999 } },
    })
    const mismatchedTurn = mismatched[1] as AssistantTurn
    assert.equal(
      mismatchedTurn.segments.some((s) => s.kind === 'tool' || (s.kind === 'step-group' && s.steps.some((st) => st.kind === 'tool'))),
      false,
    )
  })

  test('buildSettledTimelinePrefix stays === stable while live trace changes', () => {
    const entries = [
      makeHumanEntry('1', 'First question'),
      makeAssistantEntry('2', [{ type: 'text', text: 'First answer' }], {
        responseId: 'turn-1',
        timestamp: 1_700_000_010_000,
      }),
      makeHumanEntry('3', 'Second question'),
    ]
    const settled: ExternalTurnTrace[] = [
      {
        turnId: 'turn-1',
        toolSteps: [{ callId: 'c1', toolName: 'read', status: 'done', afterContentIndex: 0 }],
      },
    ]
    const prefix = buildSettledTimelinePrefix(entries, { externalTraces: { settled } })
    assert.equal(prefix.items.length, 3)

    const tailA = buildLiveTimelineTail(prefix, {
      working: true,
      externalTraces: {
        settled,
        live: {
          turnId: 'turn-2',
          toolSteps: [{ callId: 'c2', toolName: 'bash', status: 'running', startedAt: 1_700_000_030_000, afterContentIndex: 0 }],
        },
      },
    })
    const tailB = buildLiveTimelineTail(prefix, {
      working: true,
      externalTraces: {
        settled,
        live: {
          turnId: 'turn-2',
          toolSteps: [
            { callId: 'c2', toolName: 'bash', status: 'done', durationMs: 500, afterContentIndex: 0 },
            { callId: 'c3', toolName: 'edit', status: 'running', startedAt: 1_700_000_031_000, afterContentIndex: 0 },
          ],
        },
      },
    })
    assert.equal(tailA.length, 1)
    assert.equal(tailB.length, 1)
    assert.equal((tailA[0] as AssistantTurn).segments.length, 1)
    const groupB = (tailB[0] as AssistantTurn).segments[0]
    assert.ok(groupB?.kind === 'step-group' && groupB.steps.length === 2)
  })
})

describe('external turn traces: defensive parsing & source resolution', () => {
  test('parseExternalTurnArchiveDoc and parseExternalTurnLiveDoc ignore malformed payloads cleanly', () => {
    assert.deepEqual(parseExternalTurnArchiveDoc(null), [])
    assert.deepEqual(parseExternalTurnArchiveDoc({ turns: 'not-array' }), [])
    assert.equal(parseExternalTurnLiveDoc(null), null)
    assert.equal(parseExternalTurnLiveDoc({ activeTurn: null }), null)
    assert.equal(parseExternalTurnLiveDoc({ activeTurn: { turnId: '', toolSteps: [] } }), null)

    const parsedArchive = parseExternalTurnArchiveDoc({
      turns: [
        null,
        { turnId: '', toolSteps: [] },
        { turnId: 'bad-steps', toolSteps: 'nope' },
        {
          turnId: 'ok-1',
          taskId: 12,
          toolSteps: [
            { callId: '', toolName: 'bash', status: 'done' },
            { callId: 'bad-status', toolName: 'bash', status: 'bogus' },
            { callId: 'good-1', toolName: 'bash', status: 'done', durationMs: 120, afterContentIndex: 1 },
          ],
        },
      ],
    })
    assert.equal(parsedArchive.length, 1)
    assert.equal(parsedArchive[0]?.turnId, 'ok-1')
    assert.equal(parsedArchive[0]?.toolSteps.length, 1)
    assert.equal(parsedArchive[0]?.toolSteps[0]?.callId, 'good-1')

    const parsedLive = parseExternalTurnLiveDoc({
      activeTurn: {
        turnId: 'live-1',
        toolSteps: [{ callId: 'c1', toolName: 'read', status: 'running', startedAt: 1_700_000_000_000 }],
      },
    })
    assert.equal(parsedLive?.turnId, 'live-1')
    assert.equal(parsedLive?.toolSteps[0]?.status, 'running')
  })

  test('resolveConversationTurnTraceSources discovers distinct sources from detailEntries, model/effectiveModel, and modelTiers', () => {
    const traceA = { pluginId: 'test:driver-a', liveDoc: 'live-a', archiveDoc: 'archive-a' }
    const traceB = { pluginId: 'test:driver-b', liveDoc: 'live-b', archiveDoc: 'archive-b' }
    const models: HostModelEntry[] = [
      { id: 'drv-a/m1', provider: 'drv-a', modelId: 'm1', available: true, thinkingLevels: ['off'], executionMode: 'agent_turn', turnTrace: traceA },
      { id: 'drv-b/m2', provider: 'drv-b', modelId: 'm2', available: true, thinkingLevels: ['off'], executionMode: 'agent_turn', turnTrace: traceB },
      { id: 'openai/gpt-4o', provider: 'openai', modelId: 'gpt-4o', available: true, thinkingLevels: ['off'] },
    ]
    const modelTiers: ModelTierCatalogEntry[] = [
      { id: 'coding', model: 'drv-b/m2', available: true, executionMode: 'agent_turn', turnTrace: traceB },
    ]

    // Normal LLM conversation -> empty (zero subscriptions)
    assert.deepEqual(
      resolveConversationTurnTraceSources({
        detailEntries: [makeAssistantEntry('1', [{ type: 'text', text: 'hi' }], { provider: 'openai', model: 'gpt-4o' })],
        modelRefs: ['openai/gpt-4o'],
        models,
        modelTiers,
      }),
      [],
    )

    // Historical drv-a entry + current tier/coding (drv-b) -> both distinct sources resolved & sorted
    const resolved = resolveConversationTurnTraceSources({
      detailEntries: [makeAssistantEntry('1', [{ type: 'text', text: 'old' }], { provider: 'drv-a', model: 'm1' })],
      modelRefs: ['tier/coding', 'drv-b/m2'],
      models,
      modelTiers,
    })
    assert.deepEqual(resolved, [traceA, traceB])
  })
})

describe('useConversationPaneTimeline & ConversationTimeline: reactive sessionDoc integration', () => {
  test('keeps settled TimelineItems === stable while liveDoc streams updates, skips liveDoc when idle+unstaged, and unsubscribes on unmount', async () => {
    const traceSource = { pluginId: 'test:driver', liveDoc: 'turn-live', archiveDoc: 'turn-archive' }
    const conv = makeSummary(42, { status: 'working', model: 'ext-driver/worker/m1', effectiveModelRef: 'tier/coding' })
    const detail: ConversationDetail = {
      ...conv,
      entries: [
        makeHumanEntry('1', 'Turn 1'),
        makeAssistantEntry('2', [{ type: 'text', text: 'Settled reply' }], {
          responseId: 'turn-1',
          timestamp: 1_700_000_010_000,
        }),
        makeHumanEntry('3', 'Turn 2'),
      ],
    }

    const docValues = new Map<string, unknown>()
    const listeners = new Map<string, Set<() => void>>()
    const activeSubs = new Map<string, number>()
    const totalSubCalls = new Map<string, number>()
    const totalUnsubCalls = new Map<string, number>()
    const keyOf = (k: SessionDocKey) => `${k.pluginId}/${k.docName}#${k.conversationId}`

    const emitDoc = (pluginId: string, docName: string, conversationId: number, value: unknown): void => {
      const k = `${pluginId}/${docName}#${conversationId}`
      docValues.set(k, value)
      for (const fn of listeners.get(k) ?? []) fn()
    }

    docValues.set('test:driver/turn-archive#42', {
      turns: [
        {
          turnId: 'turn-1',
          toolSteps: [{ callId: 'settled-call', toolName: 'read', status: 'done', afterContentIndex: 0 }],
        },
      ],
    })
    docValues.set('test:driver/turn-live#42', {
      activeTurn: {
        turnId: 'turn-2',
        toolSteps: [{ callId: 'live-call-1', toolName: 'bash', status: 'running', startedAt: 1_700_000_020_000, afterContentIndex: 0 }],
      },
    })

    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 42: detail },
      models: [
        {
          id: 'ext-driver/worker/m1',
          provider: 'ext-driver',
          modelId: 'worker/m1',
          available: true,
          thinkingLevels: ['off'],
          executionMode: 'agent_turn',
          turnTrace: traceSource,
        },
      ],
    })
    store.actions.subscribeSessionDoc = (key, listener) => {
      const k = keyOf(key)
      activeSubs.set(k, (activeSubs.get(k) ?? 0) + 1)
      totalSubCalls.set(k, (totalSubCalls.get(k) ?? 0) + 1)
      let set = listeners.get(k)
      if (set === undefined) {
        set = new Set()
        listeners.set(k, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
        totalUnsubCalls.set(k, (totalUnsubCalls.get(k) ?? 0) + 1)
        const next = (activeSubs.get(k) ?? 1) - 1
        if (next <= 0) activeSubs.delete(k)
        else activeSubs.set(k, next)
      }
    }
    store.actions.getSessionDocState = (key) => {
      const k = keyOf(key)
      if (!docValues.has(k)) return { hasValue: false, deleted: false, connected: true }
      return { value: docValues.get(k), hasValue: true, deleted: false, connected: true }
    }

    const snapshots: Array<ReadonlyArray<TimelineItem>> = []
    function Probe({ currentDetail, staged, working }: { currentDetail: ConversationDetail; staged: boolean; working: boolean }) {
      const { timelineItems } = useConversationPaneTimeline(42, currentDetail, staged, working, false)
      snapshots.push(timelineItems)
      return null
    }

    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)

    await act(async () => {
      root!.render(e(HostStoreProviders, { value: store }, e(Probe, { currentDetail: detail, staged: true, working: true })))
    })

    assert.equal(activeSubs.get('test:driver/turn-archive#42'), 1)
    assert.equal(activeSubs.get('test:driver/turn-live#42'), 1)
    assert.equal(totalSubCalls.get('test:driver/turn-archive#42'), 1)
    assert.equal(totalSubCalls.get('test:driver/turn-live#42'), 1)
    assert.equal(totalUnsubCalls.get('test:driver/turn-archive#42') ?? 0, 0)
    const firstItems = snapshots[snapshots.length - 1]!
    assert.equal(firstItems.length, 4)
    const settledTurnBefore = firstItems[1]!
    assert.equal(settledTurnBefore.kind, 'assistant')
    assert.equal((settledTurnBefore as AssistantTurn).segments.length, 2, 'settled turn includes archive tool + text')
    assert.equal((firstItems[3] as AssistantTurn).live, true)

    // Appending a new detail entry for the same trace source must NOT tear down / re-subscribe sessionDocs
    const appendedDetail: ConversationDetail = {
      ...detail,
      entries: [
        ...detail.entries,
        makeAssistantEntry('4', [{ type: 'text', text: 'Turn 2 reply' }], {
          responseId: 'turn-2',
          timestamp: 1_700_000_022_000,
        }),
      ],
    }
    await act(async () => {
      root!.render(e(HostStoreProviders, { value: store }, e(Probe, { currentDetail: appendedDetail, staged: true, working: true })))
    })
    assert.equal(totalSubCalls.get('test:driver/turn-archive#42'), 1, 'archiveDoc must not re-subscribe when detailEntries appends same source')
    assert.equal(totalSubCalls.get('test:driver/turn-live#42'), 1, 'liveDoc must not re-subscribe when detailEntries appends same source')
    assert.equal(totalUnsubCalls.get('test:driver/turn-archive#42') ?? 0, 0, 'archiveDoc must not tear down on detailEntries append')
    assert.equal(totalUnsubCalls.get('test:driver/turn-live#42') ?? 0, 0, 'liveDoc must not tear down on detailEntries append')

    // Restore original detail so Turn 2 is live tail again, then stream liveDoc ONLY
    await act(async () => {
      root!.render(e(HostStoreProviders, { value: store }, e(Probe, { currentDetail: detail, staged: true, working: true })))
    })
    const settledTurnBeforeLive = snapshots[snapshots.length - 1]![1]!

    // Stream an update to liveDoc ONLY: tail updates while settledTurn keeps strict === reference identity!
    await act(async () => {
      emitDoc('test:driver', 'turn-live', 42, {
        activeTurn: {
          turnId: 'turn-2',
          toolSteps: [
            { callId: 'live-call-1', toolName: 'bash', status: 'done', durationMs: 300, afterContentIndex: 0 },
            { callId: 'live-call-2', toolName: 'edit', status: 'running', startedAt: 1_700_000_021_000, afterContentIndex: 0 },
          ],
        },
      })
    })

    const secondItems = snapshots[snapshots.length - 1]!
    assert.equal(secondItems.length, 4)
    assert.strictEqual(secondItems[1], settledTurnBeforeLive, 'settled historical item must keep === identity across liveDoc updates')
    const liveGroup = (secondItems[3] as AssistantTurn).segments[0]
    assert.ok(liveGroup?.kind === 'step-group' && liveGroup.steps.length === 2)

    // Hidden (staged=false) & idle (working=false) releases liveDoc subscription while keeping archiveDoc
    await act(async () => {
      root!.render(e(HostStoreProviders, { value: store }, e(Probe, { currentDetail: detail, staged: false, working: false })))
    })
    assert.equal(activeSubs.get('test:driver/turn-archive#42'), 1)
    assert.equal(activeSubs.has('test:driver/turn-live#42'), false, 'idle + unstaged pane must not hold liveDoc subscription')

    // Unmount releases all subscriptions cleanly
    await act(async () => {
      root!.unmount()
    })
    root = undefined
    assert.equal(activeSubs.size, 0, 'unmount must release all sessionDoc subscriptions')

    // Idle standalone ConversationTimeline (fallback path without timelineItems) subscribes archiveDoc ONLY (not liveDoc)
    const fallbackHost = document.createElement('div')
    document.body.appendChild(fallbackHost)
    const fallbackRoot = createRoot(fallbackHost)
    await act(async () => {
      fallbackRoot.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ConversationTimeline, {
            conversation: makeSummary(42, { status: 'idle', model: 'ext-driver/worker/m1', effectiveModelRef: 'tier/coding' }),
            detailEntries: detail.entries.slice(0, 2),
            onRequestEdit: () => {},
          }),
        ),
      )
    })
    assert.equal(activeSubs.get('test:driver/turn-archive#42'), 1, 'idle fallback ConversationTimeline must subscribe archiveDoc')
    assert.equal(activeSubs.has('test:driver/turn-live#42'), false, 'idle fallback ConversationTimeline must NOT subscribe liveDoc')
    await act(async () => {
      fallbackRoot.unmount()
    })
    fallbackHost.remove()
    assert.equal(activeSubs.size, 0)

    // Standalone ConversationTimeline fallback path (without timelineItems prop) also renders external archive tools inline
    const html = renderToString(
      e(
        HostStoreProviders,
        { value: store },
        e(ConversationTimeline, {
          conversation: makeSummary(42, { status: 'idle', model: 'ext-driver/worker/m1', effectiveModelRef: 'tier/coding' }),
          detailEntries: detail.entries.slice(0, 2),
          onRequestEdit: () => {},
        }),
      ),
    )
    assert.ok(html.includes('Settled reply'))
    assert.ok(html.includes('trace-group'), 'fallback ConversationTimeline path must render archive external tool in native StepGroup')
    assert.ok(html.includes('data-process-toggle="root"'), 'fallback ConversationTimeline path must expose native StepGroup toggle')
    assert.ok(html.includes('data-latest-process-turn="true"'), 'fallback ConversationTimeline path must mark turn as process turn')
  })
})
