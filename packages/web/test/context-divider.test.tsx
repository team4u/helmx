import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import type { ConversationEntry } from '@helmx/protocol'
import { ConversationTimeline } from '../src/conversation/ConversationTimeline.js'
import { actClick, withMountedRoot } from './helpers/dom-harness.js'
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
  const expandButtons = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('.context-divider-summary button.helmx-timeline-row-body')]
  const mountEntries = (entries: ConversationEntry[], fn: (host: HTMLElement) => Promise<void> | void) => {
    const store = makeTestStore({ conversations: [conv], conversationDetails: { 1: { ...conv, entries } } })
    return withMountedRoot(
      e(HostStoreProviders, { value: store }, e(ConversationTimeline, { conversation: conv, detailEntries: entries, onRequestEdit: () => {} })),
      ({ host }) => fn(host),
    )
  }

  test('pi.compaction 与 pi.reset：可展开/收起、空摘要省略按钮、使用宿主 MarkdownView', async () => {
    await mountEntries([
      { id: '1', kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '旧上下文' }] }] },
      { id: '2', kind: 'pi.compaction', model: [{ role: 'user', content: '本阶段完成了三件事：甲、乙、丙。' }] },
      { id: '3', kind: 'pi.compaction', model: [{ role: 'user', content: '' }] },
    ], async (host) => {
      const btns = expandButtons(host)
      assert.ok(btns.length === 1 && /Expand Compaction summary/.test(btns[0]!.textContent ?? ''))
      await actClick(btns[0]!)
      assert.ok(/本阶段完成了三件事：甲、乙、丙。/.test(host.textContent ?? '') && /Collapse Compaction summary/.test(expandButtons(host)[0]!.textContent ?? ''))
      await actClick(expandButtons(host)[0]!)
      assert.ok(!(host.textContent ?? '').includes('本阶段完成了三件事'))
    })

    await mountEntries([{ id: '1', kind: 'pi.reset', data: { handoff: 'Handoff summary正文' } }], async (host) => {
      const btns = expandButtons(host)
      assert.ok(btns.length === 1 && /Expand Handoff summary/.test(btns[0]!.textContent ?? '') && btns[0]!.getAttribute('aria-expanded') === 'false')
      await actClick(btns[0]!)
      assert.ok(btns[0]!.getAttribute('aria-expanded') === 'true' && /Handoff summary正文/.test(host.textContent ?? '') && /Context reset/.test(host.textContent ?? ''))
    })

    await mountEntries([
      { id: '1', kind: 'pi.compaction', model: [{ role: 'user', content: '## 阶段总结\n\n- **完成项** 与 `code`' }] },
      { id: '2', kind: 'pi.reset', data: { handoff: '### 交接计划\n\n1. 验证 **回归**' } },
    ], async (host) => {
      const btns = expandButtons(host)
      assert.equal(btns.length, 2)
      await actClick(btns[0]!); await actClick(btns[1]!)
      const panels = [...host.querySelectorAll('.context-divider-expanded')]
      assert.equal(panels.length, 2)
      const b0 = panels[0]!.querySelector('.msg-ai-body')!, b1 = panels[1]!.querySelector('.msg-ai-body')!
      assert.ok(b0.querySelector('h2')?.textContent === '阶段总结' && b0.querySelector('strong')?.textContent === '完成项' && b0.querySelector('code')?.textContent === 'code' && !panels[0]!.querySelector('pre.code-block-pre'))
      assert.ok(b1.querySelector('h3')?.textContent === '交接计划' && b1.querySelector('li strong')?.textContent === '回归' && !panels[1]!.querySelector('pre.code-block-pre'))
    })
  })
})
