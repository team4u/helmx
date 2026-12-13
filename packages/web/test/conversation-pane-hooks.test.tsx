/**
 * ConversationPane 拆分出的 conversation-pane/ 子 hook 测试（直接挂载 hook 宿主）：
 * - useConversationPaneOutline：关闭时不构建大纲节点；打开后按时间线构建、徽标计数为人类提问轮数；
 *   跳转请求携带递增 tick；close 收起浮层并清空滚动 / 锚点状态；无更早历史时 loadEarlier 为空操作；
 * - useConversationPaneActions：saveTitle 空 / 同名不发请求，改名成功推送 info 通知，失败推送 error 通知；
 *   resetContext 与 deleteConversation 走对应 API；ConversationPaneActions 关闭更多菜单时不抢回重命名焦点。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import {
  actClick,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeConversation } from './helpers/fixtures.js'
import { conversationsApi } from '../src/lib/api.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ToastNotice } from '../src/lib/types.js'
import { buildTimelineItems } from '../src/conversation/timeline-model.js'
import {
  useConversationPaneActions,
  type ConversationPaneActions,
} from '../src/conversation/conversation-pane/use-conversation-pane-actions.js'
import {
  useConversationPaneOutline,
  type ConversationPaneOutline,
} from '../src/conversation/conversation-pane/use-conversation-pane-outline.js'
import { ConversationPaneActions as PaneActionsBar } from '../src/conversation/conversation-pane/ConversationPaneActions.js'

afterEach(() => resetHappyDom())

const conv = (id: number, title = '会话'): ConversationSummary =>
  makeConversation({ id, title, profileId: 'coder', cwd: '/w', model: 'p/m' })

const human = (id: string, text: string): ConversationEntry =>
  ({ id, kind: 'helmx.input', createdAt: 1, data: { text, origin: 'human' } }) as ConversationEntry

const assistantText = (id: string, text: string): ConversationEntry =>
  ({
    id,
    kind: 'pi.assistant',
    createdAt: 2,
    model: [{ role: 'assistant', provider: 'p', model: 'm', content: [{ type: 'text', text }] }],
  }) as unknown as ConversationEntry

interface Harness {
  store: HelmxExternalStore
  outline: () => ConversationPaneOutline
  actions: () => ConversationPaneActions
  notices: () => ToastNotice[]
  unmount: () => Promise<void>
}

async function mountHarness(conversation: ConversationSummary): Promise<Harness> {
  const store = makeTestStore({ conversations: [conversation] })
  const items = buildTimelineItems([
    human('1', '第一问'),
    assistantText('2', '# 标题\n回答'),
    human('3', '第二问'),
    assistantText('4', '回答二'),
  ])
  let outline: ConversationPaneOutline | null = null
  let actions: ConversationPaneActions | null = null
  const Probe = (): React.ReactNode => {
    outline = useConversationPaneOutline(conversation.id, items, false, conversation.status)
    actions = useConversationPaneActions(conversation.id, conversation)
    return null
  }
  const mounted = await mountDomRoot(
    React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe)),
  )
  return {
    store,
    outline: () => outline!,
    actions: () => actions!,
    notices: () => store.getNotices(),
    unmount: async () => mounted.unmount(),
  }
}

function stubApi(opts?: { patchError?: Error; removeError?: Error }) {
  const original = {
    patch: conversationsApi.patch,
    remove: conversationsApi.remove,
    reset: conversationsApi.reset,
  }
  const patches: Array<{ id: number; body: Record<string, unknown> }> = []
  const removes: number[] = []
  const resets: number[] = []
  conversationsApi.patch = (async (id: number, body: Record<string, unknown>) => {
    patches.push({ id, body })
    if (opts?.patchError !== undefined) throw opts.patchError
    return { ...conv(id), ...(body as Partial<ConversationSummary>) }
  }) as unknown as typeof conversationsApi.patch
  conversationsApi.remove = (async (id: number) => {
    removes.push(id)
    if (opts?.removeError !== undefined) throw opts.removeError
  }) as unknown as typeof conversationsApi.remove
  conversationsApi.reset = (async (id: number) => {
    resets.push(id)
    return conv(id)
  }) as typeof conversationsApi.reset
  return {
    patches,
    removes,
    resets,
    restore: () => {
      conversationsApi.patch = original.patch
      conversationsApi.remove = original.remove
      conversationsApi.reset = original.reset
    },
  }
}

test('useConversationPaneOutline：关闭时不建节点、打开后构建并计数人类轮数；跳转 tick 递增；close 清空状态', async () => {
  const h = await mountHarness(conv(1))
  try {
    const o = h.outline()
    assert.equal(o.open, false)
    assert.equal(o.nodes.length, 0)
    assert.equal(o.badgeCount, 2)
    act(() => o.onOpenChange(true))
    assert.ok(h.outline().nodes.length > 0)
    assert.equal(h.outline().activeNodeKey, undefined)
    act(() => h.outline().onSelectTarget({ entryId: '3' }))
    const first = h.outline().scrollRequest
    assert.ok(first !== null && first.entryId === '3' && first.tick === 1)
    act(() => h.outline().onSelectTarget({ entryId: '3' }))
    assert.equal(h.outline().scrollRequest!.tick, 2)
    act(() => h.outline().onActiveAnchorChange({ entryId: '3' }))
    assert.notEqual(h.outline().activeNodeKey, undefined)
    act(() => h.outline().loadEarlierHistory())
    assert.equal(h.outline().loadingEarlierHistory, false)
    act(() => h.outline().close())
    assert.equal(h.outline().open, false)
    assert.equal(h.outline().scrollRequest, null)
    assert.equal(h.outline().activeNodeKey, undefined)
  } finally {
    await h.unmount()
  }
})

test('useConversationPaneActions：saveTitle 空 / 同名不发请求，改名成功与失败分别推送 info / error 通知', async () => {
  const api = stubApi()
  const h = await mountHarness(conv(1, '旧标题'))
  try {
    await act(async () => { await h.actions().saveTitle('  ') })
    await act(async () => { await h.actions().saveTitle('旧标题') })
    assert.equal(api.patches.length, 0)
    await act(async () => { await h.actions().saveTitle('  新标题  ') })
    assert.deepEqual(api.patches, [{ id: 1, body: { title: '新标题' } }])
    assert.equal(h.notices().at(-1)!.level, 'info')
    assert.equal(h.actions().actionPending, null)
    api.restore()
    const failing = stubApi({ patchError: new Error('offline') })
    try {
      await act(async () => { await h.actions().saveTitle('再改') })
      assert.equal(h.notices().at(-1)!.level, 'error')
      assert.match(String(h.notices().at(-1)!.body), /offline/)
    } finally {
      failing.restore()
    }
  } finally {
    api.restore()
    await h.unmount()
  }
})

test('useConversationPaneActions：resetContext 与 deleteConversation 走对应 API；删除失败推送 error 通知', async () => {
  const api = stubApi({ removeError: new Error('denied') })
  const h = await mountHarness(conv(1))
  try {
    await act(async () => { await h.actions().resetContext() })
    assert.deepEqual(api.resets, [1])
    assert.equal(h.notices().at(-1)!.level, 'info')
    await act(async () => { await h.actions().deleteConversation() })
    assert.deepEqual(api.removes, [1])
    assert.equal(h.notices().at(-1)!.level, 'error')
    assert.match(String(h.notices().at(-1)!.body), /denied/)
  } finally {
    api.restore()
    await h.unmount()
  }
})

test('ConversationPaneActions：点击重命名关闭更多菜单时不把焦点抢回更多按钮，保留重命名输入框焦点', async () => {
  const store = makeTestStore({ conversations: [conv(1, '原标题')] })
  const noop = () => {}
  const HarnessPane = (): React.ReactNode => {
    const [moreOpen, setMoreOpen] = React.useState(false)
    const [renaming, setRenaming] = React.useState(false)
    return (
      <HostStoreProviders value={store}>
        <div>
          {renaming ? <input className="pane-title-rename-input" autoFocus defaultValue="原标题" /> : null}
          <PaneActionsBar
            conversation={conv(1, '原标题')}
            isCompacting={false}
            compactPending={false}
            actionPending={null}
            canCreateThread={false}
            archived={false}
            canManageArchive={false}
            outline={{
              open: false,
              onOpenChange: noop,
              nodes: [],
              activeNodeKey: undefined,
              badgeCount: 0,
              scrollRequest: null,
              onActiveAnchorChange: noop,
              hasEarlierHistory: false,
              loadingEarlierHistory: false,
              loadEarlierHistory: noop,
              onSelectTarget: noop,
              close: noop,
            }}
            timelineHasItems={false}
            workbench={{
              tabs: [],
              badge: { totalCount: 0, tone: 'neutral' },
              hasPanel: false,
              active: false,
              hasAnyArtifacts: false,
            }}
            moreOpen={moreOpen}
            onMoreOpenChange={setMoreOpen}
            runAction={async () => {}}
            onToggleArchive={noop}
            onRename={() => setRenaming(true)}
            onNewThread={noop}
            onOpenWorkbench={noop}
            onPromoteToPrimary={noop}
            onRequestReset={noop}
            onRequestDelete={noop}
          />
        </div>
      </HostStoreProviders>
    )
  }
  await withMountedRoot(<HarnessPane />, async ({ host }) => {
    const moreBtn = host.querySelector<HTMLButtonElement>('button[aria-label="More conversation actions"]')
    assert.ok(moreBtn)
    await act(async () => {
      moreBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      moreBtn.click()
    })
    const renameItem = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('Rename conversation'),
    )
    assert.ok(renameItem)
    await actClick(renameItem)
    await flushMacrotask(20)
    const input = host.querySelector<HTMLInputElement>('.pane-title-rename-input')
    assert.ok(input)
    assert.ok(document.activeElement === input, '重命名输入框必须保留焦点，不得被更多按钮抢走')
  })
})
