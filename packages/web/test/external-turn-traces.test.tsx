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
  buildAssistantModelBoundaries,
  buildLiveTimelineTail,
  buildSettledTimelinePrefix,
  buildTimelineItems,
  mergeTimelinePrefixAndTail,
  type AssistantTurn,
  type HumanInputItem,
  type PluginCardItem,
  type QualifiedRenderer,
  type TimelineItem,
} from '../src/conversation/timeline-model.js'
import { extractTurnTouchedFiles } from '../src/conversation/turn-touched-files.js'
import {
  parseExternalTurnArchiveDoc,
  parseExternalTurnLiveDoc,
  parseExternalTurnSteeredInput,
  parseExternalTurnTrace,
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

describe('external turn traces: mid-turn steeredInputs parsing & timeline anchor splitting', () => {
  test('parseExternalTurnTrace defensively parses valid steeredInputs and skips malformed entries cleanly', () => {
    assert.equal(parseExternalTurnSteeredInput(null), null)
    assert.equal(parseExternalTurnSteeredInput({ entryId: '   ', afterContentIndex: 0 }), null)
    assert.equal(parseExternalTurnSteeredInput({ entryId: 102, afterContentIndex: 0 }), null)
    assert.equal(parseExternalTurnSteeredInput({ entryId: '102', afterContentIndex: -1 }), null)
    assert.equal(parseExternalTurnSteeredInput({ entryId: '102', afterContentIndex: 1.5 }), null)
    assert.equal(parseExternalTurnSteeredInput({ entryId: '102', afterContentIndex: Number.NaN }), null)
    assert.equal(parseExternalTurnSteeredInput({ entryId: '102', afterContentIndex: Number.POSITIVE_INFINITY }), null)
    assert.equal(parseExternalTurnSteeredInput({ entryId: '102' }), null)
    assert.deepEqual(parseExternalTurnSteeredInput({ entryId: ' 102 ', afterContentIndex: 0 }), {
      entryId: '102',
      afterContentIndex: 0,
    })

    const parsed = parseExternalTurnTrace({
      turnId: 'turn-steer-1',
      taskId: 42,
      toolSteps: [{ callId: 'c1', toolName: 'read', status: 'done', afterContentIndex: 0 }],
      steeredInputs: [
        null,
        { entryId: '', afterContentIndex: 0 },
        { entryId: 'bad-neg', afterContentIndex: -2 },
        { entryId: 'bad-float', afterContentIndex: 2.25 },
        { entryId: 'bad-str', afterContentIndex: '1' },
        { entryId: ' 102 ', afterContentIndex: 1 },
        { entryId: '103', afterContentIndex: 3 },
      ],
    })
    assert.ok(parsed !== null)
    assert.deepEqual(parsed.steeredInputs, [
      { entryId: '102', afterContentIndex: 1 },
      { entryId: '103', afterContentIndex: 3 },
    ])

    // Empty or all-malformed steeredInputs are omitted cleanly
    const allBad = parseExternalTurnTrace({
      turnId: 'turn-steer-empty',
      toolSteps: [],
      steeredInputs: [null, { entryId: '', afterContentIndex: 0 }, { entryId: '102', afterContentIndex: -1 }],
    })
    assert.ok(allBad !== null)
    assert.equal('steeredInputs' in allBad, false)

    const nonArray = parseExternalTurnTrace({
      turnId: 'turn-steer-non-array',
      toolSteps: [],
      steeredInputs: '102',
    })
    assert.ok(nonArray !== null)
    assert.equal('steeredInputs' in nonArray, false)
  })

  test('live and settled mid-turn steer splitting produce identical visual order, stable keys, metadata preservation, and suppress duplicate queued pill', () => {
    const initialEntry = makeHumanEntry('101', 'Refactor module A')
    const steeredEntry: ConversationEntry = {
      id: '102',
      kind: 'helmx.input',
      data: {
        id: 'in-102',
        text: 'Actually switch to module B instead',
        origin: 'human',
        meta: { source: 'steer-meta' },
        attachments: [{ id: 'att_1', name: 'spec.md', mimeType: 'text/markdown', size: 128 }],
      },
      createdAt: 1_700_000_005_000,
    }

    const sharedContent = [
      { type: 'thinking' as const, thinking: 'Inspecting module A' },
      { type: 'text' as const, text: 'Started inspecting module A.' },
      { type: 'thinking' as const, thinking: 'Pivoting to module B' },
      { type: 'text' as const, text: 'Switched to module B and updated it.' },
    ]
    const liveTrace: ExternalTurnTrace = {
      turnId: 'ext-steer-1',
      taskId: 77,
      toolSteps: [
        { callId: 'pre-read', toolName: 'read', status: 'done', durationMs: 300, startedAt: 1_700_000_002_000, endedAt: 1_700_000_002_300, afterContentIndex: 1 },
        { callId: 'post-edit', toolName: 'edit', status: 'running', startedAt: 1_700_000_006_000, afterContentIndex: 2 },
      ],
      steeredInputs: [{ entryId: '102', afterContentIndex: 2 }],
    }
    const live: ConversationLive = {
      conversationId: 9,
      text: 'Started inspecting module A.Switched to module B and updated it.',
      thinking: 'Inspecting module APivoting to module B',
      tools: [],
      updatedAt: 1_700_000_007_000,
      generation: {
        taskId: 77,
        attempt: 1,
        message: { content: sharedContent },
      },
      // Simulate stale queuedInputs snapshot still containing in-102 right after placement
      queuedInputs: [
        {
          id: 'in-102',
          submissionId: 'sub-102',
          text: 'Actually switch to module B instead',
          mode: 'steer',
          origin: 'human',
          createdAt: 1_700_000_005_000,
        },
      ],
    }

    // 1. Live streaming state
    const liveItems = buildTimelineItems([initialEntry, steeredEntry], {
      working: true,
      live,
      externalTraces: { live: liveTrace },
    })
    assert.equal(liveItems.length, 4, 'expected [initial human, pre-steer assistant, steered human, post-steer live assistant]')
    assert.equal(liveItems[0]?.kind, 'human')
    assert.equal(liveItems[1]?.kind, 'assistant')
    assert.equal(liveItems[2]?.kind, 'human')
    assert.equal(liveItems[3]?.kind, 'assistant')

    const livePre = liveItems[1] as AssistantTurn
    const liveSteer = liveItems[2] as HumanInputItem
    const livePost = liveItems[3] as AssistantTurn
    assert.equal(livePre.key, 'turn:human:id:in-101')
    assert.equal(livePre.live, false, 'pre-steer segment must NOT be marked live')
    assert.equal(livePre.segments.length, 2)
    assert.equal(livePre.segments[0]?.kind, 'step-group')
    if (livePre.segments[0]?.kind === 'step-group') {
      assert.equal(livePre.segments[0].active, false)
      assert.equal(livePre.segments[0].steps.length, 2)
      assert.equal(livePre.segments[0].steps[0]?.kind, 'thinking')
      assert.equal(livePre.segments[0].steps[1]?.kind, 'tool')
      if (livePre.segments[0].steps[1]?.kind === 'tool') {
        assert.equal(livePre.segments[0].steps[1].tool.callId, 'pre-read')
      }
    }
    assert.equal(livePre.segments[1]?.kind, 'text')
    if (livePre.segments[1]?.kind === 'text') {
      assert.equal(livePre.segments[1].text, 'Started inspecting module A.')
    }

    assert.equal(liveSteer.key, 'human:id:in-102')
    assert.equal(liveSteer.entryId, '102')
    assert.equal(liveSteer.queuedMode, undefined)
    assert.equal(liveSteer.text, 'Actually switch to module B instead')
    assert.deepEqual(liveSteer.meta, { source: 'steer-meta' })
    assert.equal(liveSteer.attachments?.length, 1)

    assert.equal(livePost.key, 'turn:human:id:in-102')
    assert.equal(livePost.live, true, 'only the final segment of an active live turn is marked live')
    assert.equal(livePost.segments.length, 2)
    assert.equal(livePost.segments[0]?.kind, 'step-group')
    if (livePost.segments[0]?.kind === 'step-group') {
      assert.equal(livePost.segments[0].active, true)
      assert.equal(livePost.segments[0].steps.length, 2)
      assert.equal(livePost.segments[0].steps[0]?.kind, 'tool')
      if (livePost.segments[0].steps[0]?.kind === 'tool') {
        assert.equal(livePost.segments[0].steps[0].tool.callId, 'post-edit')
        assert.equal(livePost.segments[0].steps[0].tool.status, 'running')
      }
      assert.equal(livePost.segments[0].steps[1]?.kind, 'thinking')
    }
    assert.equal(livePost.segments[1]?.kind, 'text')
    if (livePost.segments[1]?.kind === 'text') {
      assert.equal(livePost.segments[1].text, 'Switched to module B and updated it.')
    }

    // 2. Settled trailing turn (right after settlement / page reload)
    const settledAssistant = makeAssistantEntry('104', sharedContent, {
      responseId: 'ext-steer-1',
      taskId: 77,
      timestamp: 1_700_000_001_000,
      durationMs: 7_000,
    })
    const settledTrace: ExternalTurnTrace = {
      ...liveTrace,
      assistantTimestamp: 1_700_000_008_000,
      toolSteps: liveTrace.toolSteps.map((s) =>
        s.callId === 'post-edit'
          ? { ...s, status: 'done' as const, endedAt: 1_700_000_007_500, durationMs: 1_500 }
          : s,
      ),
    }

    const settledTrailingItems = buildTimelineItems([initialEntry, steeredEntry, settledAssistant], {
      externalTraces: { settled: [settledTrace] },
    })
    assert.deepEqual(
      settledTrailingItems.map((i) => ({ kind: i.kind, key: i.key })),
      liveItems.map((i) => ({ kind: i.kind, key: i.key })),
      'settled trailing timeline must have exact same item order and React keys as live state',
    )
    const settledPre = settledTrailingItems[1] as AssistantTurn
    const settledPost = settledTrailingItems[3] as AssistantTurn
    assert.equal(settledPre.live, false)
    assert.equal(settledPost.live, false)
    assert.equal(settledPre.durationMs, undefined, 'pre-steer chunk must not duplicate total turn duration')
    assert.ok(settledPost.durationMs !== undefined && settledPost.durationMs > 0, 'final chunk owns turn timing')
    assert.equal(settledPost.toolDurationMs, 1_800)
    assert.equal(buildAssistantModelBoundaries(settledTrailingItems).size, 0, 'split chunks of same turn must not create model-switch divider')

    // 3. Historical closed settled turn (followed by another turn)
    const nextUser = makeHumanEntry('105', 'Follow up question')
    const nextAsst = makeAssistantEntry('106', [{ type: 'text', text: 'Next reply' }], {
      timestamp: 1_700_000_020_000,
    })
    const historicalItems = buildTimelineItems([initialEntry, steeredEntry, settledAssistant, nextUser, nextAsst], {
      externalTraces: { settled: [settledTrace] },
    })
    assert.equal(historicalItems.length, 6)
    assert.deepEqual(
      historicalItems.slice(0, 4).map((i) => ({ kind: i.kind, key: i.key })),
      settledTrailingItems.map((i) => ({ kind: i.kind, key: i.key })),
    )
    assert.equal(historicalItems[4]?.kind, 'human')
    assert.equal(historicalItems[5]?.kind, 'assistant')
  })

  test('afterContentIndex === 0 with pre-steer tools renders pre-steer tools above steer, while 0 tools emits no empty phantom assistant bubble', () => {
    const u1 = makeHumanEntry('101', 'Start task')
    const uSteer = makeHumanEntry('102', 'Pivot immediately')
    const postContent = [{ type: 'text' as const, text: 'Pivoted cleanly.' }]

    // Case A: afterContentIndex === 0 WITH 2 pre-steer tool steps (live & settled)
    const traceWithPreTools: ExternalTurnTrace = {
      turnId: 'turn-zero-with-tools',
      taskId: 80,
      toolSteps: [
        { callId: 'pre-t1', toolName: 'read', status: 'done', afterContentIndex: 0 },
        { callId: 'pre-t2', toolName: 'bash', status: 'done', afterContentIndex: 0 },
      ],
      steeredInputs: [{ entryId: '102', afterContentIndex: 0 }],
    }
    const liveWithPreTools = buildTimelineItems([u1, uSteer], {
      working: true,
      live: {
        conversationId: 10,
        text: 'Pivoted cleanly.',
        tools: [],
        updatedAt: 1_700_000_010_000,
        generation: { taskId: 80, attempt: 1, message: { content: postContent } },
      },
      externalTraces: { live: traceWithPreTools },
    })
    assert.deepEqual(
      liveWithPreTools.map((i) => i.kind),
      ['human', 'assistant', 'human', 'assistant'],
    )
    const preToolsTurn = liveWithPreTools[1] as AssistantTurn
    assert.equal(preToolsTurn.live, false)
    assert.equal(preToolsTurn.segments.length, 1)
    assert.equal(preToolsTurn.segments[0]?.kind, 'step-group')
    if (preToolsTurn.segments[0]?.kind === 'step-group') {
      assert.deepEqual(
        preToolsTurn.segments[0].steps.map((s) => (s.kind === 'tool' ? s.tool.callId : s.kind)),
        ['pre-t1', 'pre-t2'],
      )
    }
    assert.equal((liveWithPreTools[3] as AssistantTurn).live, true)

    const settledWithPreTools = buildTimelineItems(
      [u1, uSteer, makeAssistantEntry('104', postContent, { responseId: 'turn-zero-with-tools', taskId: 80 })],
      { externalTraces: { settled: [traceWithPreTools] } },
    )
    assert.deepEqual(
      settledWithPreTools.map((i) => ({ kind: i.kind, key: i.key })),
      liveWithPreTools.map((i) => ({ kind: i.kind, key: i.key })),
    )

    // Case B: afterContentIndex === 0 WITH ZERO pre-steer tool steps (live & settled) -> NO empty phantom bubble
    const traceNoPreTools: ExternalTurnTrace = {
      turnId: 'turn-zero-no-tools',
      taskId: 81,
      toolSteps: [],
      steeredInputs: [{ entryId: '102', afterContentIndex: 0 }],
    }
    const liveNoPreTools = buildTimelineItems([u1, uSteer], {
      working: true,
      live: {
        conversationId: 10,
        text: 'Pivoted cleanly.',
        tools: [],
        updatedAt: 1_700_000_011_000,
        generation: { taskId: 81, attempt: 1, message: { content: postContent } },
      },
      externalTraces: { live: traceNoPreTools },
    })
    assert.deepEqual(
      liveNoPreTools.map((i) => ({ kind: i.kind, key: i.key })),
      [
        { kind: 'human', key: 'human:id:in-101' },
        { kind: 'human', key: 'human:id:in-102' },
        { kind: 'assistant', key: 'turn:human:id:in-102' },
      ],
    )
    assert.equal((liveNoPreTools[2] as AssistantTurn).live, true)

    const settledNoPreTools = buildTimelineItems(
      [u1, uSteer, makeAssistantEntry('104', postContent, { responseId: 'turn-zero-no-tools', taskId: 81 })],
      { externalTraces: { settled: [traceNoPreTools] } },
    )
    assert.deepEqual(
      settledNoPreTools.map((i) => ({ kind: i.kind, key: i.key })),
      liveNoPreTools.map((i) => ({ kind: i.kind, key: i.key })),
    )

    // Case C: Live right after steer at afterContentIndex === 0 with 0 pre-steer tools and 0 post-steer content yet
    const liveJustSteered = buildTimelineItems([u1, uSteer], {
      working: true,
      live: {
        conversationId: 10,
        text: '',
        tools: [],
        updatedAt: 1_700_000_011_500,
        generation: { taskId: 81, attempt: 1, message: { content: [] } },
      },
      externalTraces: { live: traceNoPreTools },
    })
    assert.deepEqual(
      liveJustSteered.map((i) => ({ kind: i.kind, key: i.key })),
      [
        { kind: 'human', key: 'human:id:in-101' },
        { kind: 'human', key: 'human:id:in-102' },
      ],
    )

    // Case D: afterContentIndex === 0 with BOTH pre-steer tool (startedAt < steer placement) and post-steer tool (startedAt >= steer placement) before any text
    const uSteerTimed: ConversationEntry = {
      id: '102',
      kind: 'helmx.input',
      data: { id: 'in-102', text: 'Pivot before text', origin: 'human' },
      createdAt: 1_700_000_005_000,
    }
    const tracePreAndPostTools: ExternalTurnTrace = {
      turnId: 'turn-zero-pre-post',
      taskId: 82,
      toolSteps: [
        { callId: 'before-steer-tool', toolName: 'read', status: 'done', startedAt: 1_700_000_002_000, endedAt: 1_700_000_003_000, afterContentIndex: 0 },
        { callId: 'after-steer-tool', toolName: 'bash', status: 'running', startedAt: 1_700_000_006_000, afterContentIndex: 0 },
      ],
      steeredInputs: [{ entryId: '102', afterContentIndex: 0 }],
    }
    const livePrePost = buildTimelineItems([u1, uSteerTimed], {
      working: true,
      live: {
        conversationId: 10,
        text: '',
        tools: [],
        updatedAt: 1_700_000_007_000,
        generation: { taskId: 82, attempt: 1, message: { content: [] } },
      },
      externalTraces: { live: tracePreAndPostTools },
    })
    assert.deepEqual(
      livePrePost.map((i) => i.kind),
      ['human', 'assistant', 'human', 'assistant'],
    )
    const preGroup = (livePrePost[1] as AssistantTurn).segments[0]
    const postGroup = (livePrePost[3] as AssistantTurn).segments[0]
    assert.ok(preGroup?.kind === 'step-group' && preGroup.steps[0]?.kind === 'tool' && preGroup.steps[0].tool.callId === 'before-steer-tool')
    assert.ok(postGroup?.kind === 'step-group' && postGroup.steps[0]?.kind === 'tool' && postGroup.steps[0].tool.callId === 'after-steer-tool')
    assert.equal((livePrePost[1] as AssistantTurn).live, false)
    assert.equal((livePrePost[3] as AssistantTurn).live, true)
  })

  test('supports multiple steers in one turn (both distinct afterContentIndex and batched at the same index) plus plugin-card steered inputs', () => {
    const u1 = makeHumanEntry('201', 'Initial task')
    const s1 = makeHumanEntry('202', 'Batch steer A')
    const s2 = makeHumanEntry('203', 'Batch steer B')
    const s3: ConversationEntry = {
      id: '204',
      kind: 'helmx.input',
      data: { id: 'in-204', text: 'Plugin steer card', origin: 'agent', meta: { renderer: 'test-steer-card' } },
      createdAt: 1_700_000_008_000,
    }
    const cardRenderer: QualifiedRenderer = {
      pluginId: 'test:cards',
      spec: { id: 'test-steer-card', kinds: ['helmx.input'], matchMeta: { renderer: 'test-steer-card' } },
    }
    const content = [
      { type: 'text' as const, text: 'Segment 0 output' },
      { type: 'text' as const, text: 'Segment 1 output' },
      { type: 'text' as const, text: 'Segment 2 final' },
    ]
    const trace: ExternalTurnTrace = {
      turnId: 'turn-multi-steer',
      taskId: 90,
      toolSteps: [
        { callId: 't0', toolName: 'read', status: 'done', afterContentIndex: 0 },
        { callId: 't1', toolName: 'edit', status: 'done', afterContentIndex: 1 },
        { callId: 't2', toolName: 'bash', status: 'done', afterContentIndex: 2 },
        { callId: 't3', toolName: 'write', status: 'done', afterContentIndex: 3 },
      ],
      steeredInputs: [
        { entryId: '202', afterContentIndex: 1 },
        { entryId: '203', afterContentIndex: 1 },
        { entryId: '204', afterContentIndex: 2 },
      ],
    }

    const liveItems = buildTimelineItems([u1, s1, s2, s3], {
      working: true,
      timelineRenderers: [cardRenderer],
      live: {
        conversationId: 11,
        text: 'Segment 0 outputSegment 1 outputSegment 2 final',
        tools: [],
        updatedAt: 1_700_000_012_000,
        generation: { taskId: 90, attempt: 1, message: { content } },
      },
      externalTraces: { live: trace },
    })

    assert.deepEqual(
      liveItems.map((i) => ({ kind: i.kind, key: i.key })),
      [
        { kind: 'human', key: 'human:id:in-201' },
        { kind: 'assistant', key: 'turn:human:id:in-201' },
        { kind: 'human', key: 'human:id:in-202' },
        { kind: 'human', key: 'human:id:in-203' },
        { kind: 'assistant', key: 'turn:human:id:in-203' },
        { kind: 'plugin-card', key: 'card:id:in-204' },
        { kind: 'assistant', key: 'turn:card:id:in-204' },
      ],
    )
    assert.equal((liveItems[1] as AssistantTurn).live, false)
    assert.equal((liveItems[4] as AssistantTurn).live, false)
    assert.equal((liveItems[6] as AssistantTurn).live, true)
    assert.equal((liveItems[5] as PluginCardItem).entryId, '204')

    // Segment 0 owns t0 + text0 + t1; Segment 1 owns text1 + t2; Segment 2 owns text2 + t3
    const seg0 = liveItems[1] as AssistantTurn
    const seg1 = liveItems[4] as AssistantTurn
    const seg2 = liveItems[6] as AssistantTurn
    assert.equal(seg0.segments.length, 3)
    assert.equal(seg1.segments.length, 2)
    assert.equal(seg2.segments.length, 2)

    // Settled state matches live order & keys 1:1
    const settledItems = buildTimelineItems(
      [u1, s1, s2, s3, makeAssistantEntry('205', content, { responseId: 'turn-multi-steer', taskId: 90 })],
      {
        timelineRenderers: [cardRenderer],
        externalTraces: { settled: [trace] },
      },
    )
    assert.deepEqual(
      settledItems.map((i) => ({ kind: i.kind, key: i.key })),
      liveItems.map((i) => ({ kind: i.kind, key: i.key })),
    )
    assert.equal((settledItems[6] as AssistantTurn).live, false)
  })

  test('non-steered turns, ordinary LLM turns, and queued followUp inputs remain unaffected; prefix items keep === identity during live steer', async () => {
    const h1 = makeHumanEntry('1', 'Earlier question')
    const a1 = makeAssistantEntry('2', [{ type: 'text', text: 'Earlier answer' }], {
      provider: 'openai',
      model: 'gpt-4o',
      timestamp: 1_700_000_002_000,
    })
    const h2 = makeHumanEntry('3', 'Run ACP job')
    const hSteer = makeHumanEntry('4', 'Change course')

    const entries = [h1, a1, h2, hSteer]
    const prefix = buildSettledTimelinePrefix(entries)
    assert.equal(prefix.items.length, 4)

    const live: ConversationLive = {
      conversationId: 12,
      text: 'Before steerAfter steer',
      tools: [],
      updatedAt: 1_700_000_015_000,
      generation: {
        taskId: 95,
        attempt: 1,
        message: {
          content: [
            { type: 'text', text: 'Before steer' },
            { type: 'text', text: 'After steer' },
          ],
        },
      },
      queuedInputs: [
        {
          id: 'in-follow',
          submissionId: 'sub-follow',
          text: 'Queued followUp waits at bottom',
          mode: 'followUp',
          origin: 'human',
          createdAt: 1_700_000_014_000,
        },
      ],
    }

    const tail = buildLiveTimelineTail(prefix, {
      working: true,
      live,
      externalTraces: {
        live: {
          turnId: 'turn-95',
          taskId: 95,
          toolSteps: [],
          steeredInputs: [{ entryId: '4', afterContentIndex: 1 }],
        },
      },
    })
    const combined = mergeTimelinePrefixAndTail(prefix, tail)

    assert.deepEqual(
      combined.map((i) => ({ kind: i.kind, key: i.key })),
      [
        { kind: 'human', key: 'human:id:in-1' },
        { kind: 'assistant', key: 'turn:human:id:in-1' },
        { kind: 'human', key: 'human:id:in-3' },
        { kind: 'assistant', key: 'turn:human:id:in-3' },
        { kind: 'human', key: 'human:id:in-4' },
        { kind: 'assistant', key: 'turn:human:id:in-4' },
        { kind: 'human', key: 'human:id:in-follow' },
      ],
    )
    // Strict === reference identity preserved for historical settled items AND the lifted steer item
    assert.strictEqual(combined[0], prefix.items[0])
    assert.strictEqual(combined[1], prefix.items[1])
    assert.strictEqual(combined[2], prefix.items[2])
    assert.strictEqual(combined[4], prefix.items[3])
    assert.equal((combined[6] as HumanInputItem).queuedMode, 'followUp')

    // End-to-end ConversationTimeline SSR renders pre-steer -> steered user -> post-steer in DOM order
    const conv = makeSummary(12, { status: 'working', model: 'ext-driver/worker/m1' })
    const store = makeTestStore({ conversations: [conv] })
    const html = renderToString(
      e(
        HostStoreProviders,
        { value: store },
        e(ConversationTimeline, {
          conversation: conv,
          detailEntries: entries,
          live,
          timelineItems: combined,
          onRequestEdit: () => {},
        }),
      ),
    )
    const preIdx = html.indexOf('Before steer')
    const steerIdx = html.indexOf('Change course')
    const postIdx = html.indexOf('After steer')
    const followIdx = html.indexOf('Queued followUp waits at bottom')
    assert.ok(preIdx >= 0 && steerIdx > preIdx && postIdx > steerIdx && followIdx > postIdx, 'DOM must preserve pre-steer -> steer -> post-steer -> followUp order')
  })
})
