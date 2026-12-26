/**
 * 时间线 Markdown 渲染契约测试（HumanMessage / ThinkingRow / 思考生命周期 / StepGroup 耗时）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { makeConversation, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { actClick, withMountedRoot } from './helpers/dom-harness.js'
import { HostStoreProviders } from './helpers/host-store.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).React = React
const { TimelineFixture: ConversationTimeline } = await import('./helpers/timeline-fixture.js')
const { StepGroup } = await import('../src/conversation/TimelineRows.js')

const render = (el: React.ReactElement, convs: ConversationSummary[] = []) =>
  renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: convs }) }, el))
const mkConv = (overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(1, { profileId: 'assistant', title: '测试', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', ...overrides })
const renderTimeline = (conv: ConversationSummary, detailEntries: ConversationEntry[], live?: ConversationLive) =>
  render(e(ConversationTimeline, { conversation: conv, detailEntries, ...(live ? { live } : {}), onRequestEdit: () => {} }), [conv])

test('HumanMessage 胶囊与思考详情渲染 Markdown，等待态显示生成提示', async () => {
  const humanHtml = renderTimeline(mkConv(), [
    makeUserEntry('**加粗** 与 `code`，见 [链接](https://example.com)\n第二行续写', { id: 21, data: { id: 'h-1', text: '**加粗** 与 `code`，见 [链接](https://example.com)\n第二行续写', origin: 'human', createdAt: 1 } }),
  ])
  for (const re of [/msg-human-pill[^>]*>[\s\S]*?<div class="msg-ai-body">/, /<strong>加粗<\/strong>/, /<code>code<\/code>/, /href="https:\/\/example\.com"/, /第二行续写/, /<br\s*\/?>/]) {
    assert.match(humanHtml, re)
  }

  const steps = [{ kind: 'thinking' as const, thinking: { key: 'think', text: '# Deep thinking\n\n- 步骤一\n- 步骤二', active: true } }]
  await withMountedRoot(e(HostStoreProviders, { value: makeTestStore({}) }, e(StepGroup, { steps, active: true, conversationId: 1 })), async ({ host }) => {
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup=dialog]')!
    assert.ok(trigger.querySelector('.spin-slow') && !trigger.querySelector('.helmx-timeline-row-chevron'))
    assert.ok(!document.querySelector('.thinking-expanded-body'))
    await actClick(trigger)
    const detail = document.querySelector('.helmx-timeline-detail .thinking-expanded-body')!
    assert.equal(detail.querySelector('h1')?.textContent, 'Deep thinking')
    assert.deepEqual([...detail.querySelectorAll('li')].map((li) => li.textContent), ['步骤一', '步骤二'])
  })

  const waiting = renderTimeline(mkConv({ status: 'working' }), [])
  assert.match(waiting, /msg-live-dots/)
  assert.match(waiting, /role="status"[^>]*>Generating<\//)
})

test('会话时间线思考生命周期（执行时保持精简，结算后保留详情入口）与 StepGroup 耗时契约', () => {
  const working = mkConv({ thinkingLevel: 'medium', status: 'working' })
  const thinking = renderTimeline(working, [], { conversationId: 1, text: '', thinking: '正在 **Deep thinking** 方案…', tools: [], updatedAt: 1 })
  assert.match(thinking, /aria-expanded="false"/)
  assert.match(thinking, /Running process/)
  assert.match(thinking, /aria-haspopup="dialog"/)
  assert.doesNotMatch(thinking, /thinking-expanded-body|Deep thinking/)

  const streaming = renderTimeline(working, [], { conversationId: 1, text: '这是最终生成的回复内容', thinking: '正在 **Deep thinking** 方案…', tools: [], updatedAt: 2 })
  assert.ok(/Thinking/.test(streaming) && /这是最终生成的回复内容/.test(streaming) && !/thinking-expanded-body/.test(streaming))

  const settled = renderTimeline(mkConv({ status: 'idle' }), [{
    id: 100, kind: 'pi.assistant', createdAt: 1000,
    model: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '历史沉淀的思考细节' }, { type: 'text', text: '历史正文' }] }],
  }])
  assert.ok(/Thinking/.test(settled) && /历史正文/.test(settled) && !/thinking-expanded-body/.test(settled))

  // StepGroup 耗时：单模型、模型+并行工具累计、进行中/缺耗时隐藏
  const sgSingle = render(e(StepGroup, { steps: [{ kind: 'thinking', thinking: { key: 't1', text: '决策', responseDurationMs: 3200 } }], active: false, conversationId: 1 }))
  assert.ok(/aria-haspopup="dialog"/.test(sgSingle) && /helmx-timeline-row-trailing[^>]*>3\.2s<\/span>/.test(sgSingle) && /aria-labelledby="[^"]*-title [^"]*-trailing"/.test(sgSingle))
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
