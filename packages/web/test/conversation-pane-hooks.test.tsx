/**
 * ConversationPane 子 hook（useConversationPaneOutline / useConversationPaneActions）与顶栏操作焦点测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { actClick, flushMacrotask, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'
import { conversationsApi } from '../src/lib/api.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import { useConversationPaneActions, type ConversationPaneActions } from '../src/conversation/conversation-pane/use-conversation-pane-actions.js'
import { useConversationPaneOutline, type ConversationPaneOutline } from '../src/conversation/conversation-pane/use-conversation-pane-outline.js'
import { ConversationPaneActions as PaneActionsBar } from '../src/conversation/conversation-pane/ConversationPaneActions.js'

afterEach(() => resetHappyDom())

const conv = (id: number, title = '会话') => makeConversation({ id, title, profileId: 'coder', cwd: '/w', model: 'p/m' })

function stubApi(opts?: { patchError?: Error; removeError?: Error }) {
  const orig = { patch: conversationsApi.patch, remove: conversationsApi.remove, reset: conversationsApi.reset }
  const patches: Array<{ id: number; body: Record<string, unknown> }> = [], removes: number[] = [], resets: number[] = []
  conversationsApi.patch = (async (id: number, body: Record<string, unknown>) => {
    patches.push({ id, body })
    if (opts?.patchError) throw opts.patchError
    return { ...conv(id), ...(body as Partial<ConversationSummary>) }
  }) as unknown as typeof conversationsApi.patch
  conversationsApi.remove = (async (id: number) => { removes.push(id); if (opts?.removeError) throw opts.removeError }) as unknown as typeof conversationsApi.remove
  conversationsApi.reset = (async (id: number) => { resets.push(id); return conv(id) }) as typeof conversationsApi.reset
  return {
    patches, removes, resets,
    restore: () => { conversationsApi.patch = orig.patch; conversationsApi.remove = orig.remove; conversationsApi.reset = orig.reset },
  }
}

async function withHarness(conversation: ConversationSummary, fn: (h: { outline: () => ConversationPaneOutline; actions: () => ConversationPaneActions; notices: () => ReturnType<ReturnType<typeof makeTestStore>['getNotices']> }) => Promise<void>) {
  const store = makeTestStore({ conversations: [conversation] })
  const items = buildTimelineItems([makeUserEntry('第一问', { id: 1 }), makeAssistantEntry('# 标题\n回答', { id: 2 }), makeUserEntry('第二问', { id: 3 }), makeAssistantEntry('回答二', { id: 4 })])
  let outline!: ConversationPaneOutline, actions!: ConversationPaneActions
  const Probe = () => { outline = useConversationPaneOutline(conversation.id, items, false, conversation.status); actions = useConversationPaneActions(conversation.id, conversation); return null }
  await withMountedRoot(React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe)), () =>
    fn({ outline: () => outline, actions: () => actions, notices: () => store.getNotices() }))
}

test('useConversationPaneOutline 与 useConversationPaneActions 完整生命周期', async () => {
  await withHarness(conv(1, '旧标题'), async (h) => {
    // 1. Outline hook
    assert.deepEqual([h.outline().open, h.outline().nodes.length], [false, 0])
    act(() => h.outline().onOpenChange(true))
    assert.ok(h.outline().nodes.length > 0 && h.outline().activeNodeKey === undefined)
    act(() => h.outline().onSelectTarget({ entryId: '3' }))
    assert.deepEqual([h.outline().scrollRequest?.entryId, h.outline().scrollRequest?.tick], ['3', 1])
    act(() => h.outline().onSelectTarget({ entryId: '3' }))
    assert.equal(h.outline().scrollRequest?.tick, 2)
    act(() => h.outline().onActiveAnchorChange({ entryId: '3' }))
    assert.notEqual(h.outline().activeNodeKey, undefined)
    act(() => h.outline().loadEarlierHistory())
    assert.equal(h.outline().loadingEarlierHistory, false)
    act(() => h.outline().close())
    assert.deepEqual([h.outline().open, h.outline().scrollRequest, h.outline().activeNodeKey], [false, null, undefined])

    // 2. Actions hook: saveTitle / resetContext / deleteConversation
    const api = stubApi({ removeError: new Error('denied') })
    try {
      await act(async () => { await h.actions().saveTitle('  '); await h.actions().saveTitle('旧标题') })
      assert.equal(api.patches.length, 0)
      await act(async () => { await h.actions().saveTitle('  新标题  ') })
      assert.deepEqual(api.patches, [{ id: 1, body: { title: '新标题' } }])
      assert.ok(h.notices().at(-1)!.level === 'info' && h.actions().actionPending === null)

      await act(async () => { await h.actions().resetContext() })
      assert.ok(api.resets.length === 1 && h.notices().at(-1)!.level === 'info')
      await act(async () => { await h.actions().deleteConversation() })
      assert.ok(api.removes.length === 1 && h.notices().at(-1)!.level === 'error' && /denied/.test(String(h.notices().at(-1)!.body)))
    } finally { api.restore() }

    const failing = stubApi({ patchError: new Error('offline') })
    try {
      await act(async () => { await h.actions().saveTitle('再改') })
      assert.ok(h.notices().at(-1)!.level === 'error' && /offline/.test(String(h.notices().at(-1)!.body)))
    } finally { failing.restore() }
  })
})

test('ConversationPaneActions：点击重命名关闭更多菜单时不把焦点抢回更多按钮', async () => {
  const store = makeTestStore({ conversations: [conv(1, '原标题')] })
  const noop = () => {}
  const HarnessPane = () => {
    const [moreOpen, setMoreOpen] = React.useState(false)
    const [renaming, setRenaming] = React.useState(false)
    return (
      <HostStoreProviders value={store}>
        <div>
          {renaming ? <input className="pane-title-rename-input" autoFocus defaultValue="原标题" /> : null}
          <PaneActionsBar
            conversation={conv(1, '原标题')} isCompacting={false} compactPending={false} actionPending={null}
            archived={false} canManageArchive={false} timelineHasItems={false}
            outline={{ open: false, onOpenChange: noop, nodes: [], activeNodeKey: undefined, scrollRequest: null, onActiveAnchorChange: noop, hasEarlierHistory: false, loadingEarlierHistory: false, loadEarlierHistory: noop, onSelectTarget: noop, close: noop }}
            workbench={{ tabs: [], active: false }}
            moreOpen={moreOpen} onMoreOpenChange={setMoreOpen} runAction={async () => {}}
            onToggleArchive={noop} onRename={() => setRenaming(true)}
            onNewThread={noop} onOpenWorkbench={noop} onPromoteToPrimary={noop} onRequestReset={noop} onRequestDelete={noop}
          />
        </div>
      </HostStoreProviders>
    )
  }
  await withMountedRoot(<HarnessPane />, async ({ host }) => {
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')!
    await act(async () => { moreBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); moreBtn.click() })
    await actClick([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Rename conversation'))!)
    await flushMacrotask(20)
    assert.ok(document.activeElement === host.querySelector<HTMLInputElement>('.pane-title-rename-input'))
  })
})

test('ConversationPaneActions：更多菜单首项「新建话题 (/new)」走 onNewThread，关闭菜单时不把焦点抢回更多按钮', async () => {
  const store = makeTestStore({ conversations: [conv(1, '原标题')] })
  const noop = () => {}
  let newThreads = 0
  const HarnessPane = () => {
    const [moreOpen, setMoreOpen] = React.useState(false)
    return (
      <HostStoreProviders value={store}>
        <div>
          <PaneActionsBar
            conversation={conv(1, '原标题')} isCompacting={false} compactPending={false} actionPending={null}
            archived={false} canManageArchive={false} timelineHasItems={false}
            outline={{ open: false, onOpenChange: noop, nodes: [], activeNodeKey: undefined, scrollRequest: null, onActiveAnchorChange: noop, hasEarlierHistory: false, loadingEarlierHistory: false, loadEarlierHistory: noop, onSelectTarget: noop, close: noop }}
            workbench={{ tabs: [], active: false }}
            moreOpen={moreOpen} onMoreOpenChange={setMoreOpen} runAction={async () => {}}
            onToggleArchive={noop} onRename={noop} onNewThread={() => { newThreads += 1 }}
            onOpenWorkbench={noop} onPromoteToPrimary={noop} onRequestReset={noop} onRequestDelete={noop}
          />
        </div>
      </HostStoreProviders>
    )
  }
  await withMountedRoot(<HarnessPane />, async ({ host }) => {
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')!
    await act(async () => { moreBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); moreBtn.click() })
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
    assert.equal(items[0]?.textContent, 'New topic (/new)')
    await actClick(items[0]!)
    await flushMacrotask(20)
    assert.equal(newThreads, 1)
    // The pane navigates to the standby page (which takes the focus ticket), so the closed menu leaves focus alone.
    assert.ok(document.activeElement !== moreBtn)
  })
})
