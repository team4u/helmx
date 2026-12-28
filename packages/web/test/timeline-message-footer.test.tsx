/**
 * 消息页脚操作与长按/右键菜单、等待秒表去重、模型标签去重（B1）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { act, createElement as e } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { publishedReplyEntries } from './helpers/timeline-entries.js'
import { conversationsApi } from '../src/lib/api.js'
import { serverNow } from '../src/lib/server-clock.js'
import { actClick, actEvent, actKey, flushMacrotask, flushMicrotasks, waitForCondition, withMockClipboard, withMountedRoot } from './helpers/dom-harness.js'
import { actHover, actPointerDown, clickMenuItem, findByRole, getByRole, queryAllByRole } from './helpers/dom-interactions.js'
import { deferred, makeAsk, makeConversation, makeTestStore, makeUserEntry } from './helpers/fixtures.js'

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { timelineTree: tree } = await import('./helpers/timeline-tree.js')
const { TimelineHumanMessage } = await import('../src/conversation/TimelineHumanMessage.js')
const { timelineModelLabels } = await import('../src/conversation/timeline-message-meta.js')
const { buildTimelineItems } = await import('../src/conversation/timeline-model.js')

afterEach(() => { vi.useRealTimers() })

const T0 = new Date(2026, 10, 10, 14, 28, 30).getTime()
const conv = (overrides: Partial<ConversationSummary> = {}) => makeConversation(1, { title: '页脚降噪', profileId: 'default', model: '', thinkingLevel: '', status: 'idle', createdAt: 1, updatedAt: 2, ...overrides })
const aiEntry = (id: number, text: string, spec: { at: number; durationMs?: number; model?: string; content?: unknown[] } = { at: T0 }): ConversationEntry => ({
  id, kind: 'pi.assistant',
  model: [{ role: 'assistant', stopReason: 'stop', timestamp: spec.at, ...(spec.durationMs !== undefined ? { durationMs: spec.durationMs } : {}), ...(spec.model !== undefined ? { provider: 'faux', model: spec.model } : {}), content: spec.content ?? [{ type: 'text', text }] }],
})
const humanAt = (id: number, text: string, at: number) => makeUserEntry(text, { id, createdAt: at })
const twoTurns = () => [
  humanAt(1, '第一问', T0 - 5_000), aiEntry(2, '第一答', { at: T0, durationMs: 3_200, model: 'glm-4.6' }),
  humanAt(3, '第二问', T0 + 60_000), aiEntry(4, '第二答', { at: T0 + 61_500, durationMs: 1_500, model: 'glm-4.6' }),
]
const turnBlocks = (host: ParentNode) => [...host.querySelectorAll<HTMLElement>('.msg-ai-block')]
const menuLabels = () => queryAllByRole(document.body, 'menuitem').map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())
const actionLabels = (scope: Element) => [...scope.querySelectorAll('.msg-hover-bar button')].map(b => b.getAttribute('aria-label'))
const openContextMenu = async (footer: Element) => {
  await actEvent(footer, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 160 }))
  await findByRole(document.body, 'menu')
}
const dismissMenu = async () => {
  await actKey(document.body.querySelector<HTMLElement>('[role="menu"]'), 'Escape')
  await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
  await flushMacrotask(0)
}
const pressTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
/** Arms the press under fake timers first, so the timer created by the app is the one we advance. */
const armLongPress = async (target: Element) => {
  await actPointerDown(target, { pointerType: 'touch', isPrimary: true, pointerId: 7, clientX: 40, clientY: 160 })
  await flushMicrotasks()
}
const advance = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms) }) }
const touchPress = async (target: Element) => { pressTimers(); await armLongPress(target) }
const advanceLongPress = async () => { await advance(600); vi.useRealTimers(); await flushMicrotasks() }
const expectMenuSoon = async () => { await findByRole(document.body, 'menu'); await flushMicrotasks() }

test('timelineModelLabels：仅首个已知模型轮（分隔线后重新计数），未知模型不占位', () => {
  const entries = [
    humanAt(1, 'q', T0), { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: '旧格式' }] }] },
    humanAt(3, 'q', T0 + 1), aiEntry(4, 'A', { at: T0, model: 'm-a' }), aiEntry(5, 'B', { at: T0 + 1, model: 'm-a' }),
    { id: 6, kind: 'pi.reset', data: { handoff: 'h' } }, aiEntry(7, 'C', { at: T0 + 2, model: 'm-b' }), aiEntry(8, 'D', { at: T0 + 3, model: 'm-b' }),
  ]
  const items = buildTimelineItems(entries)
  const turns = items.filter((i) => i.kind === 'assistant')
  // 未知模型轮（旧格式）不占「已见过已知模型」的名额：A 仍算首个，分隔线后 C 重新计数。
  assert.deepEqual([turns.length, turns[0]!.model, [...timelineModelLabels(items).tags]], [3, undefined, [turns[1]!.key, turns[2]!.key]])
})

test('已发送消息直接复制、分叉、编辑并重发，快捷菜单顺序一致并显示发送时间', async () => {
  const item = { kind: 'human' as const, key: 'h:1', entryId: 1, text: '请检查 staged diff', origin: 'human' as const, fallback: false, createdAt: T0 }
  const edits: unknown[] = [], forks: number[] = []
  await withMockClipboard(async ({ copied }) => {
    const store = makeTestStore({ conversations: [conv()] })
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(TimelineHumanMessage, {
      item, conversation: conv(), onRequestEdit: (t) => edits.push(t), onForkFromHere: async (id) => { forks.push(id) }, onWithdrawQueuedEdit: async () => {},
    })), async ({ host }) => {
      const footer = host.querySelector<HTMLElement>('.msg-human-footer')!
      assert.match(footer.querySelector('.msg-time-meta')?.textContent ?? '', /14:28$/)
      assert.deepEqual(actionLabels(footer), ['Copy', 'Fork a new conversation from this message', 'Edit and resend'])
      await actClick(getByRole(footer, 'button', { name: 'Copy' }))
      assert.deepEqual(copied, ['请检查 staged diff'])
      await actClick(getByRole(footer, 'button', { name: 'Fork a new conversation from this message' }))
      assert.deepEqual(forks, [1])
      await actClick(getByRole(footer, 'button', { name: 'Edit and resend' }))
      assert.deepEqual(edits, [{ text: '请检查 staged diff', entryId: 1 }])

      await openContextMenu(footer)
      assert.equal(document.body.querySelector('[role="menu"] .helmx-dropdown-label')?.textContent, 'Sent at 2026-11-10 14:28:30')
      assert.deepEqual(menuLabels(), ['Copy message', 'Fork a new conversation from this message', 'Edit and resend'])
      await clickMenuItem(getByRole(document.body, 'menuitem', { name: 'Copy message', exact: true })); await flushMacrotask(0)
      assert.deepEqual(copied, ['请检查 staged diff', '请检查 staged diff'])
      assert.ok(store.getNotices().some((n) => n.title === 'Copied'))
    })
  })
})

test('已送达的智能体消息和触发器详情可读取完整记录并复制原文', async () => {
  const trigger = '<external_event id="evt" source="webhook:build" untrusted="true">\nBuild &lt;passed&gt; &amp; archived\n</external_event>'
  const entries: ConversationEntry[] = [
    { id: 8, kind: 'helmx.input', data: { text: '摘要预览', origin: 'agent', truncated: true } },
    { id: 9, kind: 'helmx.input', data: { text: trigger, origin: 'trigger' } },
  ]
  const calls: number[] = []
  const original = conversationsApi.getEntry
  conversationsApi.getEntry = (async (_conversationId, entryId) => {
    calls.push(entryId)
    return { id: entryId, kind: 'helmx.input', data: { text: '/skill:git-commit 完整的智能体消息', origin: 'agent' } }
  }) as typeof conversationsApi.getEntry
  try {
    await withMockClipboard(async ({ copied }) => {
      await withMountedRoot(tree(conv(), entries), async ({ host }) => {
        const rows = host.querySelectorAll('.timeline-incoming button[aria-haspopup="dialog"]')
        assert.equal(rows.length, 2)
        assert.deepEqual(calls, [])
        await actClick(rows[0]!)
        const modal = await findByRole(document.body, 'dialog', { name: 'Agent message' })
        await waitForCondition(() => modal.textContent?.includes('完整的智能体消息') === true)
        assert.deepEqual(calls, [8])
        assert.match(modal.textContent ?? '', /\/skill:git-commit 完整的智能体消息/)
        assert.ok(modal.querySelector('.msg-human-skill-chip') === null)
        assert.ok(getByRole(modal, 'button', { name: 'Fork a new conversation from this message' }))
        await actClick(getByRole(modal, 'button', { name: 'Copy' }))
        await actClick(getByRole(modal, 'button', { name: 'Next record' }))
        const triggerModal = await findByRole(document.body, 'dialog', { name: 'Trigger' })
        assert.match(triggerModal.textContent ?? '', /Build <passed> & archived/)
        assert.match(rows[1]!.textContent ?? '', /webhook:build · Build <passed>/)
        await actClick(getByRole(triggerModal, 'button', { name: 'Copy' }))
        assert.deepEqual(copied, ['/skill:git-commit 完整的智能体消息', trigger])
      })
    })
  } finally { conversationsApi.getEntry = original }
})

test('按每轮实际引用显示目录名称，切换同名模型时消歧，目录更新不改写历史', async () => {
  const c = conv({ model: 'faux/current' })
  const model = (modelId: string, label: string) => ({ id: `faux/${modelId}`, modelId, provider: 'faux', label, available: true, thinkingLevels: ['off'] })
  const models = [model('current', 'Current'), model('ValetVipImageModel1', 'DeepSeek-V4.1-Flash'), model('m/auto/sol', 'GPT-6.2 Sol'), model('other', 'GPT-6.2 Sol')]
  const entries = models.slice(1).flatMap(({ modelId }, i) => [humanAt(i * 2 + 1, 'q', T0), aiEntry(i * 2 + 2, 'reply', { at: T0, model: modelId })])
  await withMountedRoot(tree(c, entries, { models }), async ({ host, rerender }) => {
    const tag = () => host.querySelector('.msg-ai-footer .msg-time-meta .mono')?.textContent
    assert.equal(tag(), 'DeepSeek-V4.1-Flash')
    assert.deepEqual([...host.querySelectorAll('.model-boundary-label .mono')].map((el) => el.textContent), ['GPT-6.2 Sol', 'GPT-6.2 Sol (faux/other)'])
    assert.ok(host.querySelector('.model-boundary')?.getAttribute('title')?.includes('GPT-6.2 Sol (faux/m/auto/sol)'))
    await actClick(turnBlocks(host)[1]!.querySelector<HTMLButtonElement>('button.msg-meta-trigger')!)
    await waitForCondition(() => document.body.querySelector('.msg-meta-popover')?.textContent?.includes('GPT-6.2 Sol (faux/m/auto/sol)') === true)
    await rerender(tree(c, entries, { models: [] }))
    assert.equal(tag(), 'ValetVipImageModel1')
    await rerender(tree(c, entries, { models: [model('ValetVipImageModel1', 'Updated / Flash')] }))
    assert.equal(tag(), 'Updated / Flash')
  })
})

test('AI 各轮共用复制和分叉，仅最新轮追加重新生成，模型标签仅首轮', async () => {
  const entries = twoTurns()
  await withMockClipboard(async ({ copied }) => {
    await withMountedRoot(tree(conv(), entries), async ({ host }) => {
      const [first, latest] = turnBlocks(host)
      const firstFooter = first!.querySelector<HTMLElement>('.msg-ai-footer')!
      const latestFooter = latest!.querySelector<HTMLElement>('.msg-ai-footer')!
      // First known-model turn keeps the tag; the same-model turn below does not repeat it.
      assert.equal(firstFooter.querySelector('.msg-time-meta .mono')?.textContent, 'glm-4.6')
      assert.ok(latestFooter.querySelector('.msg-time-meta .mono') === null)
      // Resident line: duration only (the clock time duplicates the human message above); tooltip and popover keep the time.
      const metas = [...latestFooter.querySelectorAll<HTMLElement>('.msg-time-meta')]
      assert.deepEqual(metas.map((m) => m.textContent), ['Took 1.5s'])
      assert.equal(metas[0]!.getAttribute('title'), 'Completed at 2026-11-10 14:29:33 · took 1.5s')
      assert.deepEqual(actionLabels(firstFooter), ['Copy', 'Fork a new conversation from here'])
      assert.deepEqual(actionLabels(latestFooter), ['Copy', 'Fork a new conversation from here', 'Regenerate response'])
      const regenerate = getByRole(latestFooter, 'button', { name: 'Regenerate response' })
      await actHover(regenerate)
      const tooltip = await findByRole(document.body, 'tooltip', { name: 'Regenerate response' })
      assert.equal(regenerate.getAttribute('aria-describedby'), tooltip.id)

      await actClick(getByRole(firstFooter, 'button', { name: 'Copy' }))
      assert.deepEqual(copied, ['第一答'])
      await openContextMenu(latestFooter)
      assert.deepEqual(menuLabels(), ['Copy reply', 'Fork a new conversation from here', 'Regenerate response'])
      await dismissMenu()

      // Meta popover of the untagged turn still reports the real model.
      await actClick(latestFooter.querySelector<HTMLButtonElement>('button.msg-meta-trigger')!)
      await waitForCondition(() => document.body.querySelector('.msg-meta-popover') !== null)
      assert.match(document.body.querySelector('.msg-meta-popover')?.textContent ?? '', /Model.*faux\/glm-4\.6/)
    })

    // Multi-segment history turn copies the final reply only, exactly like the latest-turn copy button.
    const multi: ConversationEntry[] = [
      humanAt(1, 'q', T0 - 5_000),
      aiEntry(2, '', { at: T0, durationMs: 3_000, model: 'glm-4.6', content: [{ type: 'text', text: '先看配置' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] }),
      { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: 'ok', isError: false }] },
      aiEntry(4, '最终结论', { at: T0 + 4_000, durationMs: 1_000, model: 'glm-4.6' }),
      humanAt(5, 'q2', T0 + 60_000), aiEntry(6, '最新', { at: T0 + 61_000, durationMs: 800, model: 'glm-4.6' }),
    ]
    await withMockClipboard(async ({ copied }) => {
      await withMountedRoot(tree(conv(), multi), async ({ host }) => {
        const history = turnBlocks(host)[0]!.querySelector<HTMLElement>('.msg-ai-footer')!
        await openContextMenu(history)
        assert.deepEqual(menuLabels(), ['Copy reply', 'Fork a new conversation from here'])
        await clickMenuItem(getByRole(document.body, 'menuitem', { name: 'Copy reply', exact: true })); await flushMacrotask(0)
        assert.equal(copied.at(-1), '最终结论')
      })
    })

    // Model switch: boundary announces the new model, no repeated tag on that turn.
    const switched: ConversationEntry[] = [humanAt(1, 'q', T0 - 5_000), aiEntry(2, 'A', { at: T0, durationMs: 1_000, model: 'glm-4.6' }), humanAt(3, 'q2', T0 + 60_000), aiEntry(4, 'B', { at: T0 + 61_000, durationMs: 1_000, model: 'glm-4.7' })]
    await withMountedRoot(tree(conv(), switched), async ({ host }) => {
      const [, latest] = turnBlocks(host)
      assert.ok(host.querySelector('.model-boundary-label .mono')?.textContent === 'glm-4.7')
      assert.ok(latest!.querySelector('.msg-ai-footer .msg-time-meta .mono') === null)
      assert.deepEqual([...latest!.querySelectorAll<HTMLElement>('.msg-time-meta')].map((m) => m.textContent), ['Took 1.0s'])
    })
  })
})

test('同一回复转为历史后仍从回合末尾分叉，按钮和快捷菜单共享进行中状态', async () => {
  const { AssistantFixture } = await import('./helpers/timeline-fixture.js')
  const turn = buildTimelineItems([aiEntry(2, '前段'), aiEntry(3, '后段')]).find(item => item.kind === 'assistant')!
  const request = deferred<void>()
  const fork = vi.fn(() => request.promise)
  const store = makeTestStore({ conversations: [conv()] })
  const render = (isLatestTurn: boolean) => e(HostStoreProviders, { value: store }, e(AssistantFixture, {
    turn, conversation: conv(), isLatestTurn, onRegenerate: async () => {}, onForkFromHere: fork,
  }))
  await withMountedRoot(render(true), async ({ host, rerender }) => {
    const button = getByRole<HTMLButtonElement>(host, 'button', { name: 'Fork a new conversation from here' })
    await rerender(render(false))
    assert.ok(button === getByRole(host, 'button', { name: 'Fork a new conversation from here' }))
    await actClick(button)
    assert.deepEqual(fork.mock.calls, [[3]])
    assert.ok(button.disabled)
    await openContextMenu(host.querySelector('.msg-ai-footer')!)
    assert.equal(getByRole(document.body, 'menuitem', { name: 'Fork a new conversation from here' }).getAttribute('aria-disabled'), 'true')
    await dismissMenu()
    await act(async () => request.resolve())
    assert.ok(!button.disabled)
  })
})

test('provider 重试成功后，失败保留在折叠过程，正文可独立阅读和复制', async () => {
  const failureMessage = 'Provider finish_reason: error'
  const reply = '重试后的完整正文'
  const entries: ConversationEntry[] = [
    humanAt(1, 'q', T0 - 5_000),
    { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'error', errorMessage: failureMessage, content: [{ type: 'text', text: '失败尝试的半截输出' }] }] },
    aiEntry(3, reply),
    humanAt(4, 'q2', T0 + 60_000),
    aiEntry(5, '下一轮回答', { at: T0 + 61_000 }),
  ]
  await withMockClipboard(async ({ copied }) => {
    await withMountedRoot(tree(conv(), entries), async ({ host }) => {
      const [recovered] = turnBlocks(host)
      assert.ok(recovered)
      const process = recovered.querySelector<HTMLElement>('.msg-ai-process-body')
      assert.ok(process?.hidden)
      assert.ok(process.textContent?.includes(failureMessage))
      assert.ok(!process.textContent?.includes(reply))
      const answer = [...recovered.querySelectorAll('p')].find((p) => p.textContent === reply)
      assert.ok(answer && answer.closest('[hidden]') === null)

      await actClick(getByRole(recovered.querySelector('.msg-ai-footer')!, 'button', { name: 'Copy' }))
      await flushMacrotask(0)
      assert.deepEqual(copied, [reply])
    })
  })
})

test('长按仅限消息外围（页脚）：正文/已有选区不触发；同手势平台重复事件被消费，Shift+右键/选区/正文照常放行；Esc 回焦', async () => {
  const fire = async (target: Element, init: MouseEventInit) => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, ...init })
    await actEvent(target, ev); await flushMicrotasks(); return ev
  }
  await withMountedRoot(tree(conv(), twoTurns()), async ({ host }) => {
    const history = turnBlocks(host)[0]!
    const footer = history.querySelector<HTMLElement>('.msg-ai-footer')!
    const prose = history.querySelector<HTMLElement>('.msg-ai-body p') ?? history.querySelector<HTMLElement>('.msg-ai-body')!
    // Prose keeps the native context menu and never arms the long-press.
    assert.equal((await fire(prose, { button: 2, clientX: 60, clientY: 120 })).defaultPrevented, false)
    await touchPress(prose); await advanceLongPress()
    assert.ok(document.body.querySelector('[role="menu"]') === null)

    // Long-press on chrome opens the shared point menu at the touch point (40,160).
    await touchPress(footer); await advanceLongPress(); await expectMenuSoon()
    assert.ok(history.getAttribute('data-context-menu-open') === 'true')
    assert.deepEqual(menuLabels(), ['Copy reply', 'Fork a new conversation from here'])
    const openedMenu = document.body.querySelector<HTMLElement>('[role="menu"]')!
    // Android then fires its own contextmenu on the same target for the same touch point: it is consumed so the
    // platform menu never opens, and ours stays the only one without re-mounting.
    const platformDuplicate = await fire(footer, { button: 0, clientX: 43, clientY: 158 })
    assert.ok(platformDuplicate.defaultPrevented === true)
    assert.ok(document.body.querySelectorAll('[role="menu"]').length === 1 && document.body.querySelector('[role="menu"]') === openedMenu)
    await dismissMenu()
    assert.ok(history.getAttribute('data-context-menu-open') === null && document.activeElement === getByRole(footer, 'button', { name: 'Copy' }))
    // The claimed gesture never swallows what the shared guards let through: Shift+right-click on the very same point...
    const shifted = await fire(footer, { button: 2, shiftKey: true, clientX: 43, clientY: 158 })
    assert.ok(shifted.defaultPrevented === false && document.body.querySelector('[role="menu"]') === null)
    // ...a press on prose...
    const onProse = await fire(prose, { button: 2, clientX: 60, clientY: 120 })
    assert.ok(onProse.defaultPrevented === false && document.body.querySelector('[role="menu"]') === null)
    // ...and a contextmenu on the claimed point while a text selection exists inside the message (selection-ask flow).
    const range = document.createRange(); range.selectNodeContents(prose)
    const sel = document.getSelection()!; sel.removeAllRanges(); sel.addRange(range)
    const withSelection = await fire(footer, { button: 0, clientX: 43, clientY: 158 })
    assert.ok(withSelection.defaultPrevented === false && document.body.querySelector('[role="menu"]') === null)
    await touchPress(footer); await advanceLongPress()
    assert.ok(document.body.querySelector('[role="menu"]') === null)
    sel.removeAllRanges()

    // Race: the platform's own contextmenu arrives first and opens the menu; our synthetic one is then the duplicate.
    pressTimers(); await armLongPress(footer)
    const platformFirst = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 0, clientX: 40, clientY: 160 })
    await act(async () => { footer.dispatchEvent(platformFirst) })
    await advance(50)
    const raceMenu = document.body.querySelector<HTMLElement>('[role="menu"]')
    assert.ok(platformFirst.defaultPrevented === true && raceMenu !== null)
    await advance(600); vi.useRealTimers(); await flushMicrotasks()
    assert.ok(document.body.querySelectorAll('[role="menu"]').length === 1 && document.body.querySelector('[role="menu"]') === raceMenu)
    await dismissMenu()

    // Movement cancels the press.
    await touchPress(footer)
    await actEvent(footer, new PointerEvent('pointermove', { bubbles: true, pointerType: 'touch', pointerId: 7, clientX: 70, clientY: 170 }))
    await advanceLongPress()
    assert.ok(document.body.querySelector('[role="menu"]') === null)

    // Desktop right-click on chrome opens the same menu.
    assert.equal((await fire(footer, { button: 2, clientX: 40, clientY: 160 })).defaultPrevented, true)
    assert.deepEqual(menuLabels(), ['Copy reply', 'Fork a new conversation from here'])
    await dismissMenu()
  })
})

test('等待审批秒表只认会话自身状态：本会话待决时照常显示（输入区重复计时由 Composer 侧去重），子会话待决不误标父会话', async () => {
  const now = serverNow()
  const blocked = conv({ status: 'blocked', pendingAskCount: 1, pendingAskSince: now - 15_400 })
  const entries = [humanAt(1, 'q', now - 20_000), aiEntry(2, '请确认后继续', { at: now - 16_000, durationMs: 500 })]
  // #16/#23：当前会话自身的等待计时单处保留在尾轮，AskDock 卡片可见时也不隐藏。
  await withMountedRoot(tree(blocked, entries, { pendingAsks: [makeAsk({ id: 'ask-1', conversationId: 1, createdAt: now - 15_400 })] }), async ({ host }) => {
    assert.match(host.querySelector('.msg-live-indicator-warn')?.textContent ?? '', /Waiting for approval · 15s/)
    assert.ok(host.querySelector('.msg-ai-footer') === null)
  })
  // 卡片尚未同步进 store 时同样不静默。
  await withMountedRoot(tree(blocked, entries), async ({ host }) => {
    assert.match(host.querySelector('.msg-live-indicator-warn')?.textContent ?? '', /Waiting for approval · 15s/)
  })
  // 子会话的待决卡只出现在父会话 AskDock（来自 #id）：父会话不是等待，仍显示自己的生成计时。
  const parent = conv({ status: 'working', runStartedAt: now - 12_400 })
  await withMountedRoot(tree(parent, entries, { pendingAsks: [makeAsk({ id: 'ask-child', conversationId: 2, createdAt: now - 15_400 })] }), async ({ host }) => {
    assert.match(host.querySelector('.msg-live-indicator, .msg-live-waiting')?.textContent ?? '', /Generating · 12s/)
    assert.ok(host.querySelector('.msg-live-indicator-warn') === null)
  })
})

test('quiet streaming leaves the public timeline in place and a later unmarked final reply is visible', async () => {
  const working = { ...conv({ status: 'working' }), quiet: true as const }
  const wake = { ...humanAt(3, 'Internal trigger', T0), quiet: true as const }
  const before = [humanAt(1, 'Task', T0), aiEntry(2, 'Prior visible answer'), wake]
  const live = { conversationId: 1, text: 'Internal stream', thinking: 'Internal thinking', tools: [], updatedAt: T0 }
  await withMountedRoot(tree(working, before, {}, { live }), async ({ host, rerender }) => {
    assert.match(host.textContent!, /Prior visible answer/)
    assert.doesNotMatch(host.textContent!, /Internal/)
    const entries = [...before, { ...aiEntry(4, 'Internal tool pass'), quiet: true as const }, aiEntry(5, 'Final delivery')]
    await rerender(tree(conv({ status: 'done' }), entries))
    assert.match(host.textContent!, /Prior visible answer.*Final delivery/)
    assert.doesNotMatch(host.textContent!, /Internal/)
    assert.equal(turnBlocks(host).length, 2)
  })
})

test('公开结果只加一行纯文本来源，独立复制和分叉，菜单不会重新生成上一问', async () => {
  const entries = publishedReplyEntries()
  const fork = vi.spyOn(conversationsApi, 'fork').mockResolvedValue(conv({ id: 2 }))
  try {
    await withMockClipboard(async ({ copied }) => {
      await withMountedRoot(tree(conv(), entries), async ({ host, rerender }) => {
        assert.equal(host.querySelectorAll('.msg-human-pill').length, 1)
        const blocks = turnBlocks(host)
        assert.deepEqual(blocks.map(block => block.querySelector('.msg-ai-footer .tabular-nums')?.textContent), ['Took 39.9s', 'Took 13.6s'])
        const label = blocks[1]!.querySelector('.msg-origin-tag')!
        assert.equal(label.textContent, '工作完成 · #297141')
        assert.equal(host.querySelectorAll('.msg-origin-tag').length, 1)
        for (const block of blocks) {
          assert.deepEqual(actionLabels(block), ['Copy', 'Fork a new conversation from here'])
          await actClick(getByRole(block, 'button', { name: 'Copy' }))
        }
        assert.deepEqual(copied, ['已检查。', '验收通过。\n## 验收记录\n构建成功。'])
        await actClick(getByRole(blocks[0]!, 'button', { name: 'Fork a new conversation from here' }))
        await openContextMenu(label)
        assert.deepEqual(menuLabels(), ['Copy reply', 'Fork a new conversation from here'])
        await clickMenuItem(getByRole(document.body, 'menuitem', { name: 'Fork a new conversation from here' }))
        assert.deepEqual(fork.mock.calls, [[1, 305741], [1, 306023]])
        await rerender(tree(conv({ status: 'blocked' }), entries))
        assert.equal(turnBlocks(host)[1]?.querySelector('.msg-ai-body')?.textContent?.includes('验收通过。'), true)
      })
    })
  } finally { fork.mockRestore() }
})
