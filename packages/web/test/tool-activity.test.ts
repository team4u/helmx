import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, createElement as e, type ReactNode } from 'react'
import type { ConversationEntry, ConversationLive, ConversationSummary } from '@helmx/protocol'
import { TimelineFixture as ConversationTimeline } from './helpers/timeline-fixture.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { actKey, flushMicrotasks, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'

afterEach(() => resetHappyDom())

test('后台任务状态不影响已结算的回复操作、耗时和模型，主会话生成中或阻塞时隐藏页脚', async () => {
  const conversation = makeConversation({ id: 1, title: '通用插件活动', profileId: 'default', cwd: '/tmp', model: '', createdAt: 1, updatedAt: 2 })
  const makeTurnEntries = (callId: string, start: number, startedAt?: number): ConversationEntry[] => {
    const idMeta = startedAt !== undefined ? { provider: 'sample', model: 'demo-model' } : {}
    return [
      { id: start, kind: 'helmx.input', data: { text: '启动后台任务', origin: 'human' } },
      { id: start + 1, kind: 'pi.assistant', model: [{ role: 'assistant', ...idMeta, ...(startedAt !== undefined ? { timestamp: startedAt, durationMs: 200 } : {}), content: [{ type: 'toolCall', id: callId, name: 'background_job', arguments: {} }] }] },
      { id: start + 2, ...(startedAt !== undefined ? { createdAt: startedAt + 400 } : {}), kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: callId, toolName: 'background_job', ...(startedAt !== undefined ? { durationMs: 200 } : {}), content: [{ type: 'text', text: '已启动' }] }] },
      { id: start + 3, kind: 'pi.assistant', model: [{ role: 'assistant', ...idMeta, ...(startedAt !== undefined ? { timestamp: startedAt + 400, durationMs: 1_500 } : { stopReason: 'stop' }), content: [{ type: 'text', text: '已提交后台执行' }] }] },
    ]
  }
  const REGEN = '重新生成回复'
  // 历史轮只留一个「消息操作」入口（复制/分叉在菜单内，永不含重新生成）；最新轮保留内联复制/重新生成/分叉。
  const inlineActions = (root: ParentNode) => [...root.querySelectorAll('.msg-hover-bar button')].map((el) => el.getAttribute('aria-label') ?? '')
  const historyActions = (root: ParentNode) => assert.deepEqual(inlineActions(root), ['消息操作'])
  const openMoreMenu = async (root: ParentNode) => {
    const btn = root.querySelector<HTMLButtonElement>('.msg-more-trigger')!
    await act(async () => { btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
    await flushMicrotasks()
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())
    await actKey(document.body.querySelector<HTMLElement>('[role="menu"]')!, 'Escape')
    await flushMicrotasks()
    return items
  }

  const mounted = await mountDomRoot(e('div'))
  const render = (content: ReactNode, store: HelmxExternalStore) => mounted.rerender(e(HostStoreProviders, { value: store }, content))
  const storeFor = (conv: ConversationSummary, status: ConversationSummary['status']) => makeTestStore({
    conversations: [conv, makeConversation({ id: 2, parentConversationId: 1, parentToolCallId: 'call-b', status })], locale: 'zh-CN',
  })
  try {
    const timeline = e(ConversationTimeline, { conversation, detailEntries: [...makeTurnEntries('call-a', 1), ...makeTurnEntries('call-b', 5)], onRequestEdit: () => {} })
    const turns = () => [...mounted.host.querySelectorAll('.msg-ai-block')]

    for (const status of ['working', 'blocked', 'error', 'idle'] as const) {
      await render(timeline, storeFor(conversation, status))
      historyActions(turns()[0]!)
      assert.deepEqual(inlineActions(turns()[1]!), ['复制', REGEN, '从此处分叉新会话'])
    }
    assert.deepEqual(await openMoreMenu(turns()[0]!), ['复制回复', '从此处分叉新会话'])

    // Timed settled footer + working/blocked suppression
    const startedAt = Date.UTC(2025, 0, 15, 10, 0, 0)
    const timed = makeTurnEntries('call-bg', 1, startedAt)
    const renderTimed = (conv: ConversationSummary, live?: ConversationLive) =>
      render(e(ConversationTimeline, { conversation: conv, detailEntries: timed, ...(live !== undefined ? { live } : {}), onRequestEdit: () => {} }), storeFor(conv, 'working'))
    const footer = () => mounted.host.querySelector('.msg-ai-block .msg-ai-footer')
    const hoverBar = () => mounted.host.querySelector('.msg-ai-block .msg-hover-bar')
    const labels = () => [...(hoverBar()?.querySelectorAll('button') ?? [])].map((el) => el.getAttribute('aria-label') ?? '')
    const titles = () => [...(footer()?.querySelectorAll('.msg-time-meta[title]') ?? [])].map((el) => el.getAttribute('title') ?? '')

    await renderTimed(conversation)
    assert.ok(footer() !== null && /耗时 1\.9s/.test(footer()!.textContent ?? '') && /demo-model/.test(footer()!.textContent ?? ''))
    assert.ok(titles().some((t) => /^完成于 .+ · 耗时 1\.9s/.test(t)) && titles().some((t) => t === '实际生成模型：sample/demo-model'))
    assert.deepEqual(labels(), ['复制', REGEN, '从此处分叉新会话'])

    await renderTimed({ ...conversation, status: 'working' }, { conversationId: 1, text: '正在输出', tools: [], updatedAt: startedAt + 2_000 })
    assert.ok(mounted.host.querySelector('.msg-live-indicator') !== null && footer() === null && hoverBar() === null)

    await renderTimed({ ...conversation, status: 'blocked', pendingAskCount: 1 })
    assert.ok(footer() === null && hoverBar() === null)
  } finally { mounted.unmount() }
})
