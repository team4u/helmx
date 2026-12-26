/**
 * 会话失败诊断展示与 status tooltip 回归测试。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { conversationStatusTooltip } from '../src/shell/conversation-status-model.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'

const enT = createWebTranslator('en')
;(globalThis as Record<string, unknown>).React = React
const { timelineTree } = await import('./helpers/timeline-tree.js')

const conv = (overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id: 1, title: '测试会话', profileId: 'assistant', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', ...overrides })

function renderTimelineHtml(conversation: ConversationSummary, entries: ConversationEntry[]): string {
  return renderToString(timelineTree(conversation, entries, { conversationDetails: { 1: { ...conversation, entries } } }))
}

test('timeline SSR：error 展示 lastError/缺省兜底文案，非 error 不渲染诊断块', () => {
  const humanEntry = [makeUserEntry('人类提问', { id: 1 })]
  for (const [error, message] of [
    [{ lastError: 'model_error: provider 503 quota exceeded' }, /model_error: provider 503 quota exceeded/],
    [{}, /The model or service request failed/],
  ] as const) {
    const html = renderTimelineHtml(conv({ status: 'error', ...error }), humanEntry)
    for (const pattern of [/role="alert"/, /This turn failed/, message]) assert.match(html, pattern)
  }
  const done = renderTimelineHtml(conv({ status: 'done' }), humanEntry)
  assert.doesNotMatch(done, /This turn failed/)
  assert.doesNotMatch(done, /role="alert"/)
})

test('acknowledged failure remains available in turn history without an active error banner', () => {
  const html = renderTimelineHtml(conv({ status: 'idle' }), [
    makeUserEntry('Run the task', { id: 1 }),
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'quota exhausted' }] },
  ])
  assert.match(html, /This turn failed/)
  assert.match(html, />quota exhausted<\/span>/)
  assert.doesNotMatch(html, /role="alert"/)
})

test('timeline SSR：失败卡提供续跑重试与忽略；仅存在可编辑 human 输入时展示编辑并重发', () => {
  const withHuman = renderTimelineHtml(conv({ status: 'error', lastError: 'model_error: boom' }), [makeUserEntry('想重发的问题', { id: 5 })])
  for (const re of [/Retry/, /Continue retrying from the current progress/, /Edit and resend the latest message/, /Ignore/]) {
    assert.match(withHuman, re)
  }

  const withoutHuman = renderTimelineHtml(conv({ status: 'error', lastError: 'model_error: boom' }), [
    makeUserEntry('Worker 已完成', { id: 5, data: { text: 'Worker 已完成', origin: 'agent' } }),
  ])
  for (const re of [/Retry/, /Ignore/, /role="alert"/]) assert.match(withoutHuman, re)
  assert.doesNotMatch(withoutHuman, /Edit and resend the latest message/)
})

test('timeline SSR：最新已完成助手回复展示重新生成；运行中隐藏', () => {
  const entries = [makeUserEntry('帮我总结', { id: 1 }), makeAssistantEntry('这是回复。', { id: 2 })]
  assert.match(renderTimelineHtml(conv({ status: 'done' }), entries), /aria-label="Regenerate response"/)
  assert.doesNotMatch(renderTimelineHtml(conv({ status: 'working' }), entries), /aria-label="Regenerate response"/)
})

test('conversationStatusTooltip：error 附带 lastError 诊断摘要，非 error 与空白不拼接', () => {
  const cases: Array<[ConversationSummary['status'], string | undefined, string]> = [
    ['error', undefined, 'Error'],
    ['error', 'model_error: provider 503', 'Error: model_error: provider 503'],
    ['idle', 'model_error: x', 'Idle'],
    ['working', 'model_error: x', 'Running'],
    ['error', '   ', 'Error'],
  ]
  for (const [status, lastError, expected] of cases) {
    assert.equal(conversationStatusTooltip(status, lastError, enT), expected)
  }
})
