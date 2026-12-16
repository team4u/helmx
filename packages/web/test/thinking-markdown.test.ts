/**
 * 时间线 Markdown 渲染契约测试（HumanMessage / ThinkingRow / 思考生命周期 / StepGroup 耗时）。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { makeConversation, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React
const { ConversationTimeline } = await import('../src/conversation/ConversationTimeline.js')
const { StepGroup, ThinkingRow } = await import('../src/conversation/TimelineRows.js')

const render = (el: React.ReactElement, convs: ConversationSummary[] = []) =>
  renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: convs }) }, el))
const mkConv = (overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(1, { profileId: 'assistant', title: '测试', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', ...overrides })
const renderTimeline = (conv: ConversationSummary, detailEntries: ConversationEntry[], live?: ConversationLive) =>
  render(e(ConversationTimeline, { conversation: conv, detailEntries, ...(live ? { live } : {}), onRequestEdit: () => {} }), [conv])

test('HumanMessage 胶囊 Markdown 渲染、ThinkingRow 展开/折叠/active 与等待态 spinner', () => {
  const humanHtml = renderTimeline(mkConv(), [
    makeUserEntry('**加粗** 与 `code`，见 [链接](https://example.com)\n第二行续写', { id: '21', data: { id: 'h-1', text: '**加粗** 与 `code`，见 [链接](https://example.com)\n第二行续写', origin: 'human', createdAt: 1 } }),
  ])
  for (const re of [/msg-human-pill[^>]*>[\s\S]*?<div class="msg-ai-body">/, /<strong>加粗<\/strong>/, /<code>code<\/code>/, /href="https:\/\/example\.com"/, /第二行续写/, /<br\s*\/?>/]) {
    assert.match(humanHtml, re)
  }

  const expanded = render(e(ThinkingRow, { text: '# Deep thinking\n\n- 步骤一\n- 步骤二', conversationId: 1, defaultOpen: true }))
  for (const re of [/trace-expanded-body[^"]*thinking-expanded-body/, /<h1[^>]*>Deep thinking<\/h1>/, /<li>步骤一<\/li>/, /<li>步骤二<\/li>/]) assert.match(expanded, re)
  assert.doesNotMatch(expanded, /code-block-pre-flush/)

  const collapsed = render(e(ThinkingRow, { text: '# 思考内容\n\n已完成', conversationId: 1 }))
  assert.ok(/Thinking/.test(collapsed) && /title="Expand thinking"/.test(collapsed) && !/Thinking…|thinking-expanded-body|<h1[^>]*>思考内容<\/h1>/.test(collapsed))

  const active = render(e(ThinkingRow, { text: '# 思考中…', conversationId: 1, active: true }))
  for (const re of [/Thinking…/, /spin-slow/, /thinking-expanded-body/, /title="Collapse thinking"/]) assert.match(active, re)

  const waiting = renderTimeline(mkConv({ status: 'working' }), [])
  assert.ok(/aria-label="Generating"/.test(waiting) && /spin-slow/.test(waiting) && !/正在等待响应…/.test(waiting))
})

test('会话时间线思考生命周期（思考中折叠预览 -> 出正文收起预览 -> 结算折叠）与 StepGroup 耗时契约', () => {
  const working = mkConv({ thinkingLevel: 'medium', status: 'working' })
  const thinking = renderTimeline(working, [], { conversationId: 1, text: '', thinking: '正在 **Deep thinking** 方案…', tools: [], updatedAt: 1 })
  assert.ok(/spin-slow/.test(thinking) && /aria-expanded="false"/.test(thinking) && !/thinking-expanded-body/.test(thinking))
  assert.match(thinking, /<blockquote class="trace-live-thought"><div><p[^>]*>正在 Deep thinking 方案…<\/p>/)

  const streaming = renderTimeline(working, [], { conversationId: 1, text: '这是最终生成的回复内容', thinking: '正在 **Deep thinking** 方案…', tools: [], updatedAt: 2 })
  assert.ok(/Thinking/.test(streaming) && /这是最终生成的回复内容/.test(streaming) && !/thinking-expanded-body|trace-live-thought|Thinking…/.test(streaming))

  const settled = renderTimeline(mkConv({ status: 'idle' }), [{
    id: '100', kind: 'pi.assistant', createdAt: 1000,
    model: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '历史沉淀的思考细节' }, { type: 'text', text: '历史正文' }] }],
  }])
  assert.ok(/Thinking/.test(settled) && /历史正文/.test(settled) && !/thinking-expanded-body/.test(settled))

  // StepGroup 耗时：单模型、模型+并行工具累计、进行中/缺耗时隐藏
  const sgSingle = render(e(StepGroup, { steps: [{ kind: 'thinking', thinking: { key: 't1', text: '决策', responseDurationMs: 3200 } }], active: false, conversationId: 1 }))
  assert.ok(/Thinking \(1 steps\)/.test(sgSingle) && /helmx-timeline-row-trailing[^>]*>3\.2s<\/span>/.test(sgSingle) && /aria-labelledby="[^"]*-title [^"]*-trailing"/.test(sgSingle))
  assert.doesNotMatch(sgSingle, /Model |Tools |role="tooltip"|Thinking3\.2s/)

  const sgSum = render(e(StepGroup, {
    steps: [
      { kind: 'thinking', thinking: { key: 't1', text: '决策', responseDurationMs: 3200 } },
      { kind: 'tool', tool: { key: 'c1', toolName: 'bash', status: 'done', isError: false, durationMs: 5000 } },
      { kind: 'tool', tool: { key: 'c2', toolName: 'read', status: 'done', isError: false, durationMs: 5000 } },
    ],
    active: false, conversationId: 1,
  }))
  assert.match(sgSum, /helmx-timeline-row-trailing[^>]*>13\.2s<\/span>/)
  assert.doesNotMatch(sgSum.replace(/aria-label="[^"]*"/g, ''), /Model |Tools |role="tooltip"/)

  for (const activeFlag of [true, false]) {
    const html = render(e(StepGroup, {
      steps: [{ kind: 'thinking', thinking: { key: 't1', text: '无耗时' } }, { kind: 'tool', tool: { key: 'c1', toolName: 'bash', status: activeFlag ? 'running' : 'done', isError: false } }],
      active: activeFlag, conversationId: 1,
    }))
    assert.doesNotMatch(html, /Model |Tools |helmx-timeline-row-trailing/)
  }
})
