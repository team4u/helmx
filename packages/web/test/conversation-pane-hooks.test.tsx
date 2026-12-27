/**
 * ConversationPane 子 hook（useConversationPaneOutline / useConversationPaneActions）与顶栏操作焦点测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { act, useState } from 'react'
import { conversationHooks } from './helpers/conversation-hooks.js'
import { actClick, flushMacrotask, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'
import { conversationsApi } from '../src/lib/api.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { useTimelineView } from '../src/conversation/use-timeline-view.js'
import { useConversationPaneActions, useConversationPaneOutline } from '../src/conversation/conversation-pane/pane-hooks.js'
import { ConversationPaneActions as PaneActionsBar } from '../src/conversation/conversation-pane/ConversationPaneActions.js'

const { mountHook, unmountHooks } = conversationHooks()
afterEach(() => {
  vi.restoreAllMocks()
  unmountHooks()
  resetHappyDom()
})

const conv = (id: number, title = '会话') => makeConversation({ id, title, profileId: 'coder', cwd: '/w', model: 'p/m' })

test('useConversationPaneOutline 与 useConversationPaneActions 完整生命周期', async () => {
  const conversation = conv(1, '旧标题')
  const store = makeTestStore({ conversations: [conversation] })
  const items = buildTimelineItems([makeUserEntry('第一问', { id: 1 }), makeAssistantEntry('# 标题\n回答', { id: 2 }), makeUserEntry('第二问', { id: 3 }), makeAssistantEntry('回答二', { id: 4 })])
  const h = await mountHook(store, () => ({
    outline: useConversationPaneOutline(conversation.id, useTimelineView(items, conversation, { tailTrimmed: false }), false, conversation.status),
    actions: useConversationPaneActions(conversation.id, conversation),
  }))
  // 1. Outline hook
  assert.deepEqual([h.api().outline.open, h.api().outline.nodes.length], [false, 0])
  act(() => h.api().outline.onOpenChange(true))
  assert.ok(h.api().outline.nodes.length > 0 && h.api().outline.activeNodeKey === undefined)
  act(() => h.api().outline.onSelectTarget({ entryId: '3' }))
  assert.deepEqual([h.api().outline.scrollRequest?.entryId, h.api().outline.scrollRequest?.tick], ['3', 1])
  act(() => h.api().outline.onSelectTarget({ entryId: '3' }))
  assert.equal(h.api().outline.scrollRequest?.tick, 2)
  act(() => h.api().outline.onActiveAnchorChange({ entryId: '3' }))
  assert.notEqual(h.api().outline.activeNodeKey, undefined)
  assert.equal(h.api().outline.source?.paged, false)
  act(() => h.api().outline.close())
  assert.deepEqual([h.api().outline.open, h.api().outline.scrollRequest, h.api().outline.activeNodeKey], [false, null, undefined])

  // 2. Actions hook: saveTitle / resetContext / deleteConversation
  const patch = vi.spyOn(conversationsApi, 'patch').mockImplementation(async (id, { title }) => conv(id, title))
  const reset = vi.spyOn(conversationsApi, 'reset').mockImplementation(async id => conv(id))
  const remove = vi.spyOn(conversationsApi, 'remove').mockRejectedValue(new Error('denied'))
  await act(async () => { await h.api().actions.saveTitle('  '); await h.api().actions.saveTitle('旧标题') })
  assert.equal(patch.mock.calls.length, 0)
  await act(async () => { await h.api().actions.saveTitle('  新标题  ') })
  assert.deepEqual(patch.mock.calls, [[1, { title: '新标题' }]])
  assert.ok(h.notices().at(-1)!.level === 'success' && h.api().actions.actionPending === null)

  await act(async () => { await h.api().actions.resetContext() })
  assert.ok(reset.mock.calls.length === 1 && h.notices().at(-1)!.level === 'success')
  await act(async () => { await h.api().actions.deleteConversation() })
  assert.ok(remove.mock.calls.length === 1 && h.notices().at(-1)!.level === 'error' && /denied/.test(String(h.notices().at(-1)!.body)))

  patch.mockRejectedValueOnce(new Error('offline'))
  await act(async () => { await h.api().actions.saveTitle('再改') })
  assert.ok(h.notices().at(-1)!.level === 'error' && /offline/.test(String(h.notices().at(-1)!.body)))
})

test('未载入的定位等待窗口就绪，后一次选择和切换会话取消前一次定位', async () => {
  const conversation = conv(1)
  const first = deferred<'ready'>(), second = deferred<'ready'>()
  const signals: Array<AbortSignal | undefined> = []
  const store = makeTestStore({ conversations: [conversation], actionOverrides: {
    loadConversationAroundEntry: async (_id, entryId, options) => {
      signals.push(options?.signal)
      return entryId === 10 ? first.promise : second.promise
    },
  } })
  const items = buildTimelineItems([makeUserEntry('最近一问', { id: 90 })])
  const h = await mountHook(store, () => useConversationPaneOutline(1, useTimelineView(items, conversation, { tailTrimmed: false }), true, 'idle'))
  act(() => h.api().onSelectTarget({ entryId: '10' }))
  assert.equal(h.api().scrollRequest, null)
  act(() => h.api().onSelectTarget({ entryId: '20', headingIndex: 3 }))
  assert.ok(signals[0]?.aborted)
  await act(async () => first.resolve('ready'))
  assert.equal(h.api().scrollRequest, null)
  await act(async () => second.resolve('ready'))
  assert.deepEqual(h.api().scrollRequest, { entryId: '20', headingIndex: 3, tick: 1 })
  act(() => h.api().close())
  assert.ok(signals[1]?.aborted)
  assert.equal(h.api().scrollRequest, null)
})

test.each(['重命名', '新建话题'])('ConversationPaneActions：%s关闭菜单时不把焦点抢回更多按钮', async action => {
  const store = makeTestStore({ conversations: [conv(1, '原标题')] })
  const noop = () => {}
  let newThreads = 0
  const HarnessPane = () => {
    const [moreOpen, setMoreOpen] = useState(false)
    const [renaming, setRenaming] = useState(false)
    return (
      <HostStoreProviders value={store}>
        <div>
          {renaming ? <input className="pane-title-rename-input" autoFocus defaultValue="原标题" /> : null}
          <PaneActionsBar
            conversation={conv(1, '原标题')} isCompacting={false} compactPending={false} actionPending={null}
            archived={false} canManageArchive={false} timelineHasItems={false}
            outline={{ open: false, onOpenChange: noop, nodes: [], activeNodeKey: undefined, scrollRequest: null, onActiveAnchorChange: noop, source: undefined, paged: false, onSelectTarget: noop, close: noop }}
            workbench={{ tabs: [], active: false }}
            moreOpen={moreOpen} onMoreOpenChange={setMoreOpen} runAction={async () => {}}
            onToggleArchive={noop} onRename={() => setRenaming(true)}
            onNewThread={() => { newThreads++ }} onOpenWorkbench={noop} onRequestReset={noop} onRequestDelete={noop}
          />
        </div>
      </HostStoreProviders>
    )
  }
  await withMountedRoot(<HarnessPane />, async ({ host }) => {
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')!
    await act(async () => { moreBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); moreBtn.click() })
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    if (action === '重命名') {
      await clickMenuItem(items.find(el => el.textContent?.includes('Rename conversation'))!)
      await flushMacrotask(20)
      assert.ok(document.activeElement === host.querySelector<HTMLInputElement>('.pane-title-rename-input'))
      return
    }
    assert.equal(items[0]?.textContent, 'New topic (/new)')
    await actClick(items[0]!)
    await flushMacrotask(20)
    assert.equal(newThreads, 1)
    // The pane navigates to the standby page (which takes the focus ticket), so the closed menu leaves focus alone.
    assert.ok(document.activeElement !== moreBtn)
  })
})
