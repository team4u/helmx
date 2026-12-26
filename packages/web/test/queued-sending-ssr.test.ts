import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, ConversationStatus, ConversationSummary } from '@helmx/protocol'
import { sendingPendingVisible } from '../src/conversation/composer-model.js'
import { buildTimelineItems, type HumanInputItem } from '../src/conversation/timeline-model.js'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'

function renderTimeline(
  status: ConversationStatus,
  options: { sending?: boolean; entries?: ConversationEntry[]; live?: ConversationLive } = {},
): string {
  const entries = options.entries ?? []
  const conversation: ConversationSummary = makeConversation(1, {
    title: '测试会话', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', status,
    pendingAskCount: status === 'blocked' ? 1 : 0, createdAt: 1, updatedAt: 1,
  })
  const store = makeTestStore({ conversations: [conversation], conversationDetails: { 1: { ...conversation, entries } } })
  return renderToString(React.createElement(
    HostStoreProviders, { value: store },
    React.createElement(ConversationTimeline, {
      conversation, detailEntries: entries,
      ...(options.sending !== undefined ? { sendingPending: sendingPendingVisible(options.sending, status) } : {}),
      ...(options.live !== undefined ? { live: options.live } : {}),
      onRequestEdit: () => {},
    }),
  ))
}
const waitingCount = (html: string) => (html.match(/class="msg-origin-tag msg-live-(?:waiting|indicator)"/g) ?? []).length

const transitionQueued: NonNullable<ConversationLive['queuedInputs']>[number] = {
  id: 'queued-1', submissionId: 10, text: '补充说明', mode: 'followUp', origin: 'human', createdAt: 1,
}
const transitionEntry: ConversationEntry = { id: 11, kind: 'helmx.input', data: { ...transitionQueued } }

test('排队转正、去重、插件接管与稳定 key 契约', () => {
  const withLive = renderTimeline('working', { live: { conversationId: 1, text: '当前回复', tools: [], queuedInputs: [transitionQueued], updatedAt: 1 } })
  assert.ok(waitingCount(withLive) === 1 && !/正在等待响应…/.test(withLive) && /Withdraw queue and edit/.test(withLive))

  const emptyLive = renderTimeline('working', { live: { conversationId: 1, text: '', tools: [], queuedInputs: [transitionQueued], updatedAt: 1 } })
  assert.ok(waitingCount(emptyLive) === 1 && !/正在等待响应…/.test(emptyLive))

  const pluginItems = buildTimelineItems([transitionEntry], {
    live: { conversationId: 1, text: '', tools: [], queuedInputs: [transitionQueued], updatedAt: 1 },
    timelineRenderers: [{ pluginId: 'test:render', spec: { id: 'input-card', kinds: ['helmx.input'], client: { module: 'index.tsx', export: 'InputCard' } } }],
  })
  assert.ok(pluginItems.filter((i) => i.kind === 'plugin-card').length === 1 && pluginItems.filter((i) => i.kind === 'human').length === 0)

  const failedItems = buildTimelineItems(
    [{ id: 9, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '此前回答' }] }] }],
    { working: false, live: { conversationId: 1, text: '', tools: [], queuedInputs: [transitionQueued], updatedAt: 1 } },
  )
  assert.ok(failedItems.find((i) => i.kind === 'assistant')?.live === false && failedItems.filter((i) => i.kind === 'human').length === 1)

  const live: ConversationLive = { conversationId: 1, text: '', tools: [], queuedInputs: [transitionQueued], updatedAt: 1 }
  const [before, during, after] = [buildTimelineItems([], { live }), buildTimelineItems([transitionEntry], { live }), buildTimelineItems([transitionEntry])]
  assert.ok(before[0]?.key === during[0]?.key && during[0]?.key === after[0]?.key && during.length === 1)
  assert.equal(buildTimelineItems([transitionEntry], { live: { ...live, queuedInputs: [{ ...transitionQueued, id: 'another-input', submissionId: 12 }] } }).filter((i) => i.kind === 'human').length, 2)

  // Queued metadata & dedup & legacy key
  const queuedItems = buildTimelineItems([], {
    live: {
      conversationId: 1, text: '', tools: [], updatedAt: 99,
      queuedInputs: [
        { id: 'fu-1', submissionId: 31, text: '排队的消息', mode: 'followUp', origin: 'human', createdAt: 2 },
        { id: 'st-1', submissionId: 32, text: '插话的消息', mode: 'steer', origin: 'trigger', createdAt: 3 },
      ],
    },
  }).filter((i): i is HumanInputItem => i.kind === 'human')
  assert.ok(queuedItems.length === 2 && queuedItems[0]!.queuedMode === 'followUp' && queuedItems[0]!.key === 'human:id:fu-1' && queuedItems[0]!.entryId === undefined && queuedItems[0]!.queuedSubmissionId === 31 && queuedItems[0]!.inputId === 'fu-1' && !queuedItems[0]!.fallback)
  assert.ok(queuedItems[1]!.queuedMode === 'steer' && queuedItems[1]!.origin === 'trigger')

  const promoted = buildTimelineItems(
    [{ id: 41, kind: 'helmx.input', data: { id: 'q-1', text: '已转正的排队消息', origin: 'human', createdAt: 2 } }],
    { live: { conversationId: 1, text: '', tools: [], updatedAt: 99, queuedInputs: [{ id: 'q-1', submissionId: 40, text: '已转正的排队消息', mode: 'steer', origin: 'human', createdAt: 2 }] } },
  ).filter((i): i is HumanInputItem => i.kind === 'human')
  assert.ok(promoted.length === 1 && promoted[0]!.key === 'human:id:q-1' && promoted[0]!.queuedMode === undefined && promoted[0]!.entryId === 41)

  const legacy = buildTimelineItems([{ id: 7, kind: 'helmx.input', data: { text: '旧输入', origin: 'human' } }], {}).filter((i): i is HumanInputItem => i.kind === 'human')
  assert.ok(legacy.length === 1 && legacy[0]!.key === 'human:7' && legacy[0]!.inputId === undefined)
})

test('发送等待态、流式正文、胶囊文案、外部来源与空闲暂停横幅 SSR 契约', () => {
  const firstSend = renderTimeline('idle', { sending: true })
  assert.ok(waitingCount(firstSend) === 1 && /role="status"/.test(firstSend) && /msg-live-waiting/.test(firstSend) && /msg-live-dots/.test(firstSend) && /msg-live-label[^>]*>Generating</.test(firstSend))
  assert.ok(!/spin-slow|正在等待响应…|向助理描述目标|timeline-center-slot|msg-human-pill/.test(firstSend))

  assert.ok(waitingCount(renderTimeline('working', { sending: true })) === 1 && waitingCount(renderTimeline('working', { sending: false })) === 1 && waitingCount(renderTimeline('blocked', { sending: true })) === 0)
  for (const s of ['idle', 'done', 'error'] as const) assert.equal(waitingCount(renderTimeline(s, { sending: false })), 0, s)

  const toolEntries: ConversationEntry[] = [
    { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'pwd' } }] }] },
    { id: 2, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'call-1', toolName: 'bash', content: [{ type: 'text', text: '/tmp' }], isError: false }] },
  ]
  const running = renderTimeline('working', { sending: false, entries: toolEntries })
  assert.ok(waitingCount(running) === 0 && running.includes('Running process') && running.includes('bash'))
  const settled = renderTimeline('done', { sending: false, entries: toolEntries })
  assert.ok(waitingCount(settled) === 0 && settled.includes('Execution process'))

  const streamed = renderTimeline('working', { sending: true, live: { conversationId: 1, text: '已收到的完整流式正文', tools: [], updatedAt: 1 } })
  assert.ok(/已收到的完整流式正文/.test(streamed) && waitingCount(streamed) === 1 && /msg-live-indicator/.test(streamed) && /msg-live-dots/.test(streamed) && !/spin-slow|msg-live-waiting/.test(streamed))

  const queuedHtml = renderTimeline('working', {
    live: {
      conversationId: 1, text: '流式中', tools: [{ callId: 'c1', toolName: 'bash', status: 'running' }], updatedAt: 5,
      queuedInputs: [
        { id: 'st-1', submissionId: 10, text: '先看这个报错', mode: 'steer', origin: 'human', createdAt: 1 },
        { id: 'fu-1', submissionId: 11, text: '顺便再跑一次测试', mode: 'followUp', origin: 'human', createdAt: 2 },
      ],
    },
  })
  assert.ok(/Steer · injected at the next step boundary/.test(queuedHtml) && /Queued · sent after the current turn ends/.test(queuedHtml) && /msg-human-pill-queued/.test(queuedHtml) && /先看这个报错/.test(queuedHtml) && /顺便再跑一次测试/.test(queuedHtml) && !/Fork a new conversation from this message/.test(queuedHtml))

  const normalHtml = renderTimeline('idle', { entries: [{ id: 9, kind: 'helmx.input', data: { id: 'k-1', text: '正式消息', origin: 'human', createdAt: 1 } }] })
  // 正式历史消息只有「更多」入口（分叉在菜单内），排队消息才保留内联按钮。
  assert.ok(!/msg-human-pill-queued|msg-human-row-external/.test(normalHtml) && /正式消息/.test(normalHtml) && /aria-label="Message actions"/.test(normalHtml) && !/Fork a new conversation from this message/.test(normalHtml))

  const extHtml = renderTimeline('idle', {
    entries: [
      { id: 10, kind: 'helmx.input', data: { id: 't-1', text: '定时任务触发', origin: 'trigger', createdAt: 1 } },
      { id: 11, kind: 'helmx.input', data: { id: 'a-1', text: '智能体汇报内容', origin: 'agent', createdAt: 2 } },
    ],
  })
  assert.ok((extHtml.match(/msg-human-row-external/g) ?? []).length === 2 && /From trigger/.test(extHtml) && /From agent report/.test(extHtml) && /msg-human-pill/.test(extHtml) && /msg-human-footer/.test(extHtml) && /msg-origin-tag/.test(extHtml))

  const pausedLive: ConversationLive = {
    conversationId: 1, text: '', tools: [], updatedAt: 5,
    queuedInputs: [
      { id: 'h-1', submissionId: 21, text: '保留的人类消息', mode: 'steer', origin: 'human', createdAt: 1 },
      { id: 'a-1', submissionId: 22, text: '保留的子代理汇报', mode: 'steer', origin: 'agent', createdAt: 2 },
    ],
  }
  const idleHtml = renderTimeline('idle', { live: pausedLive })
  assert.ok(/Queued · paused until next send/.test(idleHtml) && /Paused with 2 queued message\(s\)\./.test(idleHtml) && /Send queued/.test(idleHtml))
  assert.equal((idleHtml.match(/aria-label="Discard queued message"/g) ?? []).length, 2)
  assert.equal((idleHtml.match(/aria-label="Withdraw queue and edit"/g) ?? []).length, 2)
  assert.equal((idleHtml.match(/msg-human-row-external/g) ?? []).length, 1)
  for (const s of ['working', 'blocked', 'error'] as const) assert.doesNotMatch(renderTimeline(s, { live: pausedLive }), /Send queued/, s)
})
