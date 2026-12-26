import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import type { ConversationEntry } from '@helmx/protocol'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import { actClick, actKey, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

const e = React.createElement
class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }

describe('context-divider', () => {
  let savedRO: unknown
  beforeEach(() => { savedRO = globalThis.ResizeObserver; (globalThis as { ResizeObserver?: unknown }).ResizeObserver = NoopResizeObserver })
  afterEach(() => { document.body.innerHTML = ''; (globalThis as { ResizeObserver?: unknown }).ResizeObserver = savedRO })

  const conv = makeConversation(1, { title: '会话 1', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: '', createdAt: 0, updatedAt: 0 })
  const expandButtons = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('.context-divider button.helmx-timeline-row-body')]
  const mountEntries = (entries: ConversationEntry[], fn: (host: HTMLElement) => Promise<void> | void) => {
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 1: { ...conv, entries } } })
    return withMountedRoot(
      e(HostStoreProviders, { value: store }, e(ConversationTimeline, { conversation: conv, detailEntries: entries, onRequestEdit: () => {} })),
      ({ host }) => fn(host),
    )
  }

  test('pi.compaction 与 pi.reset：独立详情、空摘要省略按钮、使用宿主 MarkdownView', async () => {
    await mountEntries([
      { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '旧上下文' }] }] },
      { id: 2, kind: 'pi.compaction', model: [{ role: 'user', content: '本阶段完成了三件事：甲、乙、丙。' }] },
      { id: 3, kind: 'pi.compaction', model: [{ role: 'user', content: '' }] },
    ], async (host) => {
      const btns = expandButtons(host)
      assert.ok(btns.length === 1 && /Context compacted/.test(btns[0]!.textContent ?? '') && btns[0]!.title === 'Compaction summary')
      await actClick(btns[0]!)
      const detail = document.querySelector<HTMLElement>('.helmx-timeline-detail[role=dialog]')!
      assert.match(detail.textContent ?? '', /本阶段完成了三件事：甲、乙、丙。/)
      assert.ok(!host.querySelector('.context-divider-expanded') && !btns[0]!.querySelector('.helmx-timeline-row-chevron'))
      await actKey(detail, 'Escape')
      await waitForCondition(() => document.activeElement === btns[0])
    })

    await mountEntries([{ id: 1, kind: 'pi.reset', data: { handoff: 'Handoff summary正文' } }], async (host) => {
      const btns = expandButtons(host)
      assert.ok(btns.length === 1 && btns[0]!.title === 'Handoff summary' && btns[0]!.getAttribute('aria-haspopup') === 'dialog')
      await actClick(btns[0]!)
      assert.ok(/Handoff summary正文/.test(document.querySelector('.helmx-timeline-detail')?.textContent ?? '') && /Context reset/.test(host.textContent ?? ''))
    })

    await mountEntries([
      { id: 1, kind: 'pi.compaction', model: [{ role: 'user', content: '## 阶段总结\n\n- **完成项** 与 `code`' }] },
      { id: 2, kind: 'pi.reset', data: { handoff: '### 交接计划\n\n1. 验证 **回归**' } },
    ], async (host) => {
      const btns = expandButtons(host)
      assert.equal(btns.length, 2)
      await actClick(btns[0]!)
      const first = document.querySelector('.context-divider-expanded')!
      const b0 = first.querySelector('.msg-ai-body')!
      assert.ok(b0.querySelector('h2')?.textContent === '阶段总结' && b0.querySelector('strong')?.textContent === '完成项' && b0.querySelector('code')?.textContent === 'code' && !first.querySelector('pre.code-block-pre'))
      await actKey(first, 'Escape')
      await actClick(btns[1]!)
      const second = document.querySelector('.context-divider-expanded')!
      const b1 = second.querySelector('.msg-ai-body')!
      assert.ok(b1.querySelector('h3')?.textContent === '交接计划' && b1.querySelector('li strong')?.textContent === '回归' && !second.querySelector('pre.code-block-pre'))
    })
  })
})
