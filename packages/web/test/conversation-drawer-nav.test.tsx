import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationSummary } from '@helmx/protocol'
import { flushMacrotask, flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { SPLIT_RATIO_STORAGE_KEY } from '../src/shell/split-ratio-model.js'
import {
  isInlineRightStageViewport,
  RIGHT_STAGE_INLINE_MIN_WIDTH,
  type ActiveModal,
  type ResolvedTarget,
  type RightStageFrame,
} from '../src/lib/types.js'

/**
 * 统一右舞台（RightStageShell）与内联多表面工作台回归：
 * - 单一有序栈（`rightStack` + `?right=`）同时承载工作台、右舞台会话与双栏目标；
 * - 桌面端 `>= 1024px` 流内双栏（`.helmx-right-pane`）与 `< 1024px` 唯一模态 Dialog（`.right-stage-overlay-dialog`）同构；
 * - 右舞台会话自带内联 `[Chat | ...workbench]` 表面切换，经 React 19 `<Activity>` 保活草稿；
 * - 宿主统一提供 `[Move to main]`（保留进行中工作台页签）与 `[Expand/Restore right panel]` + `Esc` 还原；
 * - 深度 2 在 `.conversation-topbar` 显示唯一返回键，深度 >= 3 收敛至 `.right-stage-subbar` 面包屑且无重复返回键；
 * - 智能初始宽度：紧凑工作台 `0.58`（42%）、宽工作台 / 会话 / 视图 `0.5`（50/50），自动放宽不自动缩窄且不覆盖手动比例；
 * - 与可停靠检视窗 `ModalDockStageSlot` 双向互斥。
 */
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { App: RealApp } = await import('../src/App.js')
const e = React.createElement
const originalFetch = globalThis.fetch
const originalMatchMedia = window.matchMedia
let root: Root | undefined
let host: HTMLElement | undefined
let observed: {
  primary: ResolvedTarget
  rightTarget: ResolvedTarget | null
  rightStack: RightStageFrame[]
  rightOpen: boolean
  rightMaximized: boolean
  workbenchOpen: boolean
  workbenchTab: string
  modal: ActiveModal
} | undefined

function summary(id: number, parentConversationId?: number, title = `会话 ${id}`): ConversationSummary {
  return {
    id,
    title,
    profileId: 'assistant',
    tags: [],
    ownedBy: 'human',
    cwd: '/tmp',
    model: 'faux/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id,
    updatedAt: id,
    ...(parentConversationId !== undefined ? { parentConversationId } : {}),
  }
}

// 祖谱：1 <- 11 <- 111（两层派生）；999 为无关根会话。
const conversations = [summary(1), summary(11, 1), summary(111, 11), summary(999)]

let storeHandle: ReturnType<typeof useHelmxStore> | undefined
let sendSseEvent: ((chunk: Uint8Array) => void) | undefined

interface FetchFixture {
  list?: ConversationSummary[]
  detailMap?: Record<number, ConversationSummary>
  ui?: unknown[]
}

function mockViewportWidth(minWidthInline: boolean): void {
  window.matchMedia = ((query: string) => ({
    matches: minWidthInline && query === `(min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px)`,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() {
      return false
    },
  })) as typeof window.matchMedia
}

function installFetch(fixture: FetchFixture = {}): void {
  const list = fixture.list ?? conversations
  const detailMap = fixture.detailMap ?? {}
  const ui = fixture.ui ?? []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/auth/status') {
      return new Response(JSON.stringify({ configured: true, authenticated: true }), { status: 200 })
    }
    if (url === '/api/profiles') {
      return new Response(JSON.stringify([{ id: 'assistant', name: 'Assistant' }]), { status: 200 })
    }
    if (url === '/api/events') {
      return new Response(
        hangingEventStream(
          (send) => {
            sendSseEvent = send
            send(
              new TextEncoder().encode(
                `event: snapshot\ndata: ${JSON.stringify({
                  bootId: 'test-boot',
                  seq: 1,
                  conversations: list,
                  pendingAsks: [],
                  plugins: [],
                  ui,
                })}\n\n`,
              ),
            )
          },
          { signal: init?.signal },
        ),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    if (/^\/api\/conversations\/(\d+)\/artifacts$/.exec(url)) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (/^\/api\/conversations\/(\d+)\/files\/content/.exec(url)) {
      return new Response('export const x = 1\n', { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    const detailMatch = /^\/api\/conversations\/(\d+)/.exec(url)
    if (detailMatch && (init?.method ?? 'GET') === 'GET') {
      const id = Number(detailMatch[1])
      const found = detailMap[id] ?? list.find((item) => item.id === id)
      return new Response(JSON.stringify({ ...(found ?? summary(id)), entries: [] }), { status: 200 })
    }
    if ((init?.method ?? 'GET') === 'GET') return new Response(JSON.stringify([]), { status: 200 })
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}

function NavigationShell({ stubPanes }: { stubPanes: boolean }): React.ReactNode {
  const store = useHelmxStore()
  observed = {
    primary: store.primaryTarget,
    rightTarget: store.rightTarget,
    rightStack: store.rightStack,
    rightOpen: store.rightOpen,
    rightMaximized: store.rightMaximized,
    workbenchOpen: store.workbenchOpen,
    workbenchTab: store.workbenchTab,
    modal: store.activeModal,
  }
  storeHandle = store
  const primary = store.primaryTarget.kind === 'conversation' ? store.primaryTarget : null
  const activeConversationId = primary?.conversationId
  const inline = isInlineRightStageViewport()
  return e(
    'div',
    { className: `helmx-panes${inline && store.rightOpen ? ' has-right' : ''}` },
    e(
      'div',
      { className: 'helmx-primary-pane', 'data-helmx-panel': 'primary' },
      primary !== null
        ? stubPanes
          ? e('div', { className: 'helmx-pane-stub', 'data-conv-id': String(primary.conversationId) })
          : e(ConversationPane, { key: `primary:${primary.conversationId}`, conversationId: primary.conversationId })
        : null,
    ),
    store.rightOpen
      ? inline
        ? e(
            'div',
            { className: 'helmx-right-pane', 'data-helmx-panel': 'split' },
            e(RightStageShell, {
              inline: true,
              activeConversationId,
              renderTargetPane: () => null,
            }),
          )
        : e(RightStageShell, {
            inline: false,
            activeConversationId,
            renderTargetPane: () => null,
          })
      : null,
  )
}

function App(): React.ReactNode {
  return e(NavigationShell, { stubPanes: false })
}

function MemoryApp(): React.ReactNode {
  return e(NavigationShell, { stubPanes: true })
}

async function settle(): Promise<void> {
  await flushMicrotasks()
}

async function mountWithRootComponent(
  Component: () => React.ReactNode,
  hash: string,
  fixture?: FetchFixture,
): Promise<void> {
  if (root !== undefined) reset()
  window.history.replaceState(null, '', hash)
  host = document.createElement('div')
  document.body.appendChild(host)
  installFetch(fixture)
  await act(async () => {
    root = createRoot(host!)
    root.render(e(HelmxStoreProvider, null, e(Component)))
  })
  await waitForCondition(() => {
    if (storeHandle === undefined || !storeHandle.authReady || !storeHandle.sseConnected) return false
    if (!storeHandle.rightOpen) return true
    const inline = isInlineRightStageViewport()
    const shell = document.querySelector(inline ? '.right-stage-shell.is-inline' : '.right-stage-overlay-dialog')
    if (shell === null) return false
    const top = storeHandle.rightStack[storeHandle.rightStack.length - 1]
    if (top?.kind === 'workbench') {
      return document.querySelector('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view') !== null
    }
    return document.querySelector('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame') !== null
  })
}

async function mount(hash: string, fixture?: FetchFixture): Promise<void> {
  return mountWithRootComponent(App, hash, fixture)
}

async function mountMemory(hash: string, fixture?: FetchFixture): Promise<void> {
  return mountWithRootComponent(MemoryApp, hash, fixture)
}

async function mountReal(hash: string, fixture?: FetchFixture): Promise<void> {
  if (root !== undefined) reset()
  window.history.replaceState(null, '', hash)
  host = document.createElement('div')
  document.body.appendChild(host)
  installFetch(fixture)
  await act(async () => {
    root = createRoot(host!)
    root.render(e(RealApp))
  })
  await waitForCondition(
    () =>
      host?.querySelector('.helmx-shell') !== null &&
      document.querySelector('.right-stage-shell.is-inline, .right-stage-overlay-dialog') !== null,
  )
}

function reset(): void {
  if (root !== undefined) act(() => root?.unmount())
  root = undefined
  host?.remove()
  host = undefined
  document.body.innerHTML = ''
  window.history.replaceState(null, '', '/')
  window.localStorage.removeItem(SPLIT_RATIO_STORAGE_KEY)
  globalThis.fetch = originalFetch
  observed = undefined
  storeHandle = undefined
  sendSseEvent = undefined
}

const COMPACT_PANEL = {
  pluginId: 'sample',
  surface: 'workbench.panel',
  spec: {
    id: 'drawer-only',
    label: '专属紧凑面板',
    order: 5,
    scope: { tags: ['drawer-tagged'] },
  },
}

const WIDE_PANEL = {
  pluginId: 'sample',
  surface: 'workbench.panel',
  spec: {
    id: 'wide-inspector',
    label: '宽舞台检视',
    order: 6,
    layout: 'full-bleed',
    preferredWidth: 'wide',
  },
}

function rightWorkbenchFixture(): FetchFixture {
  return {
    list: [summary(1), { ...summary(11, 1), tags: ['drawer-tagged'] }, summary(111, 11)],
    ui: [COMPACT_PANEL],
  }
}

function visibleRightSurfaceTabTexts(): string[] {
  return [
    ...document.querySelectorAll(
      '.right-stage-frame[data-right-frame-visible="true"] .tabs-bar .tab-btn',
    ),
  ].map((el) => el.textContent ?? '')
}

describe('conversation-right-stage-nav', () => {
  afterEach(() => {
    reset()
    window.matchMedia = originalMatchMedia
  }, { timeout: 60_000 })

  test('窄屏覆盖右舞台栈逐层打开与关闭：返回按钮、面包屑、Escape 只剥顶层，[×] 一键关闭全栈', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }])
    const overlayDialog = document.querySelector<HTMLElement>('.right-stage-overlay-dialog')
    const overlayCloseBtn = overlayDialog?.querySelector<HTMLButtonElement>('.right-stage-close-btn') ?? null
    assert.ok(overlayDialog !== null, '< 1024px 应以单模态 Dialog 渲染')
    assert.ok(overlayCloseBtn !== null, '右舞台关闭按钮应存在')
    assert.ok(document.activeElement === overlayDialog, '打开窄屏右舞台工作台时应聚焦 Dialog 容器本身')
    assert.ok(document.activeElement !== overlayCloseBtn, '不得自动聚焦右上角关闭按钮')
    assert.ok(document.querySelector('.helmx-tooltip-content') === null, '打开工作台时不得默认弹出关闭按钮 Tooltip 浮层')
    assert.ok(document.querySelector('.right-stage-back-btn') === null, '第 1 层不显示返回按钮')

    // 工作台 -> 子会话 #11（深度 2，顶栏内单一返回键，无 subbar）
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.equal(
      document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-subbar').length,
      0,
      '深度 2 不重复渲染 subbar',
    )
    assert.equal(
      document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-back-btn').length,
      1,
      '深度 2 仅显示 1 个返回按钮',
    )

    // 再压入 #111（深度 3，仅 subbar 面包屑含 1 个返回按钮，顶栏不重复渲染）
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
      { kind: 'conversation', conversationId: 111 },
    ])
    const crumbs = [...document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-crumb-item')]
    assert.equal(crumbs.length, 3, '深度 3 面包屑应展示全部 3 层路径')
    assert.equal(
      document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-back-btn').length,
      1,
      '深度 3 不得在 subbar 与顶栏重复渲染返回按钮',
    )

    // 点返回按钮：只剥 #111，回到 #11
    const backBtn = document.querySelector<HTMLButtonElement>(
      '.right-stage-frame[data-right-frame-visible="true"] .right-stage-back-btn',
    )
    assert.ok(backBtn !== null)
    await act(async () => {
      backBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])

    // 再压回 #111，按 Escape 只剥顶层 #111
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await settle()
    assert.deepEqual(
      observed?.rightStack,
      [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ],
      'Escape 应只剥顶层 #111',
    )

    // 点击面包屑（或退回后验证面包屑截断）——先压到 3 层再点第 0 项面包屑直跳回最底层工作台
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    const firstCrumbBtn = document.querySelector<HTMLButtonElement>(
      '.right-stage-frame[data-right-frame-visible="true"] .right-stage-crumb-btn',
    )
    assert.ok(firstCrumbBtn !== null)
    await act(async () => {
      firstCrumbBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }], '点击面包屑应截断回第 0 层')
    assert.equal(observed?.workbenchOpen, true)

    // 再压一层后点右上角 [×]：一次性收起整栈
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    const closeAllBtn = document.querySelector<HTMLButtonElement>(
      '.right-stage-frame[data-right-frame-visible="true"] .split-close-btn',
    )
    assert.ok(closeAllBtn !== null)
    await act(async () => {
      closeAllBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [], '[×] 应一次性收起整个右舞台栈')
  })

  test('浏览器后退严格逐层退栈（工作台 -> #11 -> 后退回工作台）', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.equal(observed?.workbenchOpen, true)
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    await act(async () => {
      window.history.back()
    })
    await waitForCondition(() => observed?.rightStack.length === 1)
    assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }], '后退应只关 #11 并保留工作台')
    assert.equal(observed?.workbenchOpen, true)
  })

  test('下层帧通过 <Activity> 保活：打开更深一层再返回，草稿输入不丢失', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11')
    const textarea11 = document.querySelector<HTMLTextAreaElement>(
      '.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame textarea',
    )
    assert.ok(textarea11 !== null, '右舞台 #11 应渲染输入框')
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      nativeSetter?.call(textarea11, '保留草稿内容')
      textarea11!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle()

    // 再压入 #111，然后退回 #11
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    assert.equal(
      document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame').length,
      1,
      '仅栈顶帧可见',
    )
    await act(async () => {
      storeHandle!.popRightFrame()
    })
    await settle()
    const restoredTextarea = document.querySelector<HTMLTextAreaElement>(
      '.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame textarea',
    )
    assert.equal(restoredTextarea?.value, '保留草稿内容', '退回下层时输入框草稿应经 <Activity> 完整保留')
  })

  test('右舞台会话内联表面页签 [Chat | 工作台]、[Move to main] 保留工作台页签、草稿保活与零嵌套按钮', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11', rightWorkbenchFixture())

    const convFrame = document.querySelector('.right-stage-conv-frame')
    assert.ok(convFrame !== null)
    // 右舞台会话顶栏不渲染嵌套的 Workbench 弹出按钮，而是直接提供 36px 内联表面切换条
    assert.ok(
      convFrame.querySelector('.pane-actions button[aria-label^="Workbench"]') === null,
      '右舞台内不再渲染嵌套工作台按钮',
    )
    const surfaceTabs = visibleRightSurfaceTabTexts()
    assert.ok(surfaceTabs.some((text) => text.includes('Chat')), `应包含 Chat 表面: ${JSON.stringify(surfaceTabs)}`)
    assert.ok(surfaceTabs.some((text) => text.includes('Artifacts')))
    assert.ok(surfaceTabs.some((text) => text.includes('专属紧凑面板')))

    // 在 Chat 表面输入草稿 -> 原位切换工作台页签 -> 切回 Chat 草稿完整保留
    const chatTextarea = document.querySelector<HTMLTextAreaElement>('.right-conv-chat-surface textarea')
    assert.ok(chatTextarea !== null)
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      nativeSetter?.call(chatTextarea, '表面切换草稿保活')
      chatTextarea!.dispatchEvent(new Event('input', { bubbles: true }))
    })

    const panelBtn = [...document.querySelectorAll<HTMLButtonElement>('.right-conv-surface-bar .tab-btn')].find((b) =>
      (b.textContent ?? '').includes('专属紧凑面板'),
    )
    assert.ok(panelBtn !== undefined)
    await act(async () => {
      panelBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [
      { kind: 'conversation', conversationId: 11, tab: 'plugin:sample/drawer-only' },
    ])
    assert.equal(observed?.workbenchOpen, true)
    assert.ok(document.querySelector('.right-conv-wb-surface.helmx-workbench-view') !== null)
    assert.match(window.location.hash, /right=c%2F11%40plugin%3Asample%2Fdrawer-only/)

    const chatBtn = [...document.querySelectorAll<HTMLButtonElement>('.right-conv-surface-bar .tab-btn')].find((b) =>
      (b.textContent ?? '').includes('Chat'),
    )
    assert.ok(chatBtn !== undefined)
    await act(async () => {
      chatBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [{ kind: 'conversation', conversationId: 11 }])
    assert.equal(document.querySelector<HTMLTextAreaElement>('.right-conv-chat-surface textarea')?.value, '表面切换草稿保活')

    // 切到 Artifacts 后点击 [Move to main]：#11 移至主屏，且右舞台继续保留 Artifacts 工作台
    await act(async () => {
      storeHandle!.openRightWorkbench({ tab: 'artifacts', conversationId: 11 })
    })
    await settle()
    assert.deepEqual(observed?.rightStack, [{ kind: 'conversation', conversationId: 11, tab: 'artifacts' }])
    const promoteBtn = document.querySelector<HTMLButtonElement>('.right-stage-promote-btn')
    assert.ok(promoteBtn !== null, '右舞台会话顶栏应提供 Move to main 按钮')
    await act(async () => {
      promoteBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 11 })
    assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }], '移至主屏时应保留正在看的工作台页签')

    // 若右舞台停留在 Chat 表面，点击 [Move to main] 后右舞台收起（无记忆工作台时）
    await act(async () => {
      storeHandle!.closeRightStage()
      storeHandle!.openRightConversation(999)
    })
    await settle()
    const promote999 = document.querySelector<HTMLButtonElement>('.right-stage-promote-btn')
    assert.ok(promote999 !== null)
    await act(async () => {
      promote999!.click()
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
    assert.deepEqual(observed?.rightStack, [])
  })

  test('顶层预览弹窗（文件预览）与右舞台正交：打开与关闭预览不破坏右舞台栈', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mountReal('#/c/1?right=wb/artifacts&right=c/11')
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '右舞台应打开')

    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts&right=c/11&modal=file&conv=11&path=src/app.ts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => document.querySelector('.preview-modal-body') !== null)
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '文件预览打开时右舞台应保留在下方')
    assert.ok(document.querySelector('.preview-modal-body') !== null)

    const rightZ = Number(document.querySelector<HTMLElement>('.right-stage-overlay-dialog')?.style.zIndex || 0)
    const modalZ = Number(document.querySelector<HTMLElement>('.helmx-modal')?.style.zIndex || 0)
    assert.ok(modalZ > rightZ, `预览弹窗 zIndex(${modalZ}) 应高于右舞台(${rightZ})`)

    const previewClose = document.querySelector<HTMLButtonElement>('.helmx-modal-header button[aria-label="Close preview"]')
    assert.ok(previewClose !== null)
    await act(async () => {
      previewClose!.click()
    })
    await waitForCondition(() => document.querySelector('.preview-modal-body') === null)
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '关预览后右舞台栈完整保留')
    assert.equal(document.querySelector('.right-stage-overlay-dialog')?.getAttribute('data-right-depth'), '2')
  })

  test('右舞台 aria-label 展示有意义的会话标题，占位标题与空白回退标准文案', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=c/11', {
      list: [
        summary(1),
        summary(11, 1, '排查构建失败'),
        summary(12, 1, 'Subagent 12'),
        summary(13, 1, '子代理 13'),
        summary(14, 1, '子会话 14'),
        summary(15, 1, '   '),
      ],
      detailMap: { 20: summary(20, 1, '详情兜底标题') },
    })
    const dialog = document.querySelector('.right-stage-overlay-dialog')
    assert.ok(dialog !== null)
    assert.equal(dialog!.getAttribute('aria-label'), 'Conversation #11 · 排查构建失败')

    for (const id of [12, 13, 14, 15] as const) {
      await act(async () => {
        storeHandle!.closeRightStage()
        storeHandle!.openRightConversation(id)
      })
      const dlg = document.querySelector('.right-stage-overlay-dialog')
      assert.ok(dlg !== null)
      assert.equal(dlg!.getAttribute('aria-label'), `Conversation #${id}`)
    }

    await act(async () => {
      storeHandle!.closeRightStage()
      storeHandle!.openRightConversation(20)
    })
    await waitForCondition(
      () => document.querySelector('.right-stage-overlay-dialog')?.getAttribute('aria-label') === 'Conversation #20 · 详情兜底标题',
    )
    assert.equal(
      document.querySelector('.right-stage-overlay-dialog')?.getAttribute('aria-label'),
      'Conversation #20 · 详情兜底标题',
    )
  })

  test('伴随式右舞台随主屏切换切换记忆；独立右舞台（非伴随）不收起', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=wb/artifacts&right=c/11')
    assert.equal(observed?.rightStack.length, 2)

    // 切换主屏到干净Root会话 #999：伴随式工作台+子会话收起
    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
    assert.deepEqual(observed?.rightStack, [], '离开 #1 切换到干净 #999 时伴随右舞台应收起')

    // 若右侧打开独立 root 会话（split 行为），主屏导航不关闭它
    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true })
    })
    await settle()
    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 2 }, { history: 'push' })
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 2 })
    assert.deepEqual(observed?.rightStack, [{ kind: 'conversation', conversationId: 1 }], '独立 root 对照右舞台应在切换主屏时保持打开')
  })

  test('桌面端 (>= 1024px) 流内双栏：智能宽度 (0.58/0.5 不缩窄、手动比例优先)、[Maximize/Restore]+Esc、双向 Dock 互斥与单新话题入口', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mountReal('#/c/1?right=wb/artifacts', {
      list: conversations,
      ui: [WIDE_PANEL],
    })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-panes.has-right .helmx-right-pane .right-stage-shell.is-inline') !== null &&
        host!.querySelector('[data-helmx-panel="primary"] textarea.composer-textarea') !== null,
    )

    const mainStage = host!.querySelector<HTMLElement>('main.helmx-main-stage')!
    const panesEl = host!.querySelector<HTMLElement>('.helmx-panes')!
    const primaryPane = host!.querySelector<HTMLElement>('.helmx-primary-pane')!
    const rightPane = host!.querySelector<HTMLElement>('.helmx-right-pane')!
    assert.ok(document.querySelector('.right-stage-overlay-backdrop') === null, '流内右舞台不应带模态遮罩')
    assert.equal(mainStage.hasAttribute('inert'), false)
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.58', '紧凑工作台初始应 0.58 (右侧 42%)')

    // 切到 wide 插件工作台面板或压入子会话：自动放宽到 0.5 (50/50)
    window.history.replaceState(null, '', '#/c/1?right=wb/plugin%3Asample%2Fwide-inspector')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => panesEl.style.getPropertyValue('--helmx-split-ratio') === '0.5')
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.5', 'wide 工作台应自动放宽为 0.5 (50/50)')

    // 返回紧凑 Artifacts 时在同一次会话内不自动缩窄回 0.58
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await settle()
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.5', '回切紧凑工作台时不应突兀缩窄')

    // 最大化右侧舞台与 Esc 还原
    const maxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')
    assert.ok(maxBtn !== null, '桌面流内右舞台应提供最大化按钮')
    assert.equal(maxBtn!.getAttribute('aria-pressed'), 'false')
    await act(async () => {
      maxBtn!.click()
    })
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), true, '最大化右舞台后主屏应 inert')
    assert.equal(maxBtn!.getAttribute('aria-pressed'), 'true')

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), false, '按 Escape 应还原分栏而不是关闭或中止')

    // 用户手动保存分栏比例后优先尊重存储值
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, '0.62')
    window.history.replaceState(null, '', '#/c/1')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => host!.querySelector('.helmx-right-pane') === null)
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => panesEl.style.getPropertyValue('--helmx-split-ratio') === '0.62')
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.62', '用户手动比例应覆盖自动建议比例')

    // 双向互斥 1：打开可停靠文件预览并在侧边停靠 -> 自动关闭右舞台
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts&modal=file&conv=1&path=src/app.ts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => document.querySelector('button[aria-label="Dock to side"]') !== null)
    const dockBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Dock to side"]')!
    await act(async () => {
      dockBtn.click()
    })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-shell.has-modal-dock') !== null &&
        host!.querySelector('.helmx-right-pane') === null,
    )

    // 双向互斥 2：停靠态下通过地址栏重新打开右舞台 -> 自动最小化已停靠预览弹窗
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts&modal=file&conv=1&path=src/app.ts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-right-pane') !== null &&
        !host!.querySelector('.helmx-shell')!.classList.contains('has-modal-dock'),
    )

    // 右舞台子会话顶栏不渲染 [New topic]，主屏保留入口
    window.history.replaceState(null, '', '#/c/999?right=c/111')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => host!.querySelector('.helmx-right-pane .right-stage-conv-frame .pane-topbar') !== null)
    const freshRightPane = host!.querySelector<HTMLElement>('.helmx-right-pane')!
    const countNewTopic = (scope: Element | null): number =>
      scope === null
        ? 0
        : [...scope.querySelectorAll<HTMLButtonElement>('button')].filter(
            (b) =>
              b.getAttribute('aria-label') === 'New topic' &&
              b.closest('[hidden]') === null &&
              window.getComputedStyle(b).display !== 'none' &&
              b.closest('.helmx-pane')?.getAttribute('style')?.includes('display: none') !== true &&
              b.closest('[style*="display: none"]') === null,
          ).length
    assert.equal(countNewTopic(freshRightPane), 0, '右舞台会话不得渲染新话题按钮')
    assert.equal(countNewTopic(primaryPane.querySelector('.conversation-window-stage')), 1, '主屏保留新话题入口')
  })

  test('桌面端 (>= 1024px) 按会话独立记忆与恢复伴随右舞台栈；< 1024px 窄屏切走保持收起不误弹窗', { timeout: 60_000 }, async () => {
    try {
      mockViewportWidth(true)
      await mountMemory('#/c/1?right=wb/artifacts&right=c/11')
      assert.deepEqual(observed?.rightStack, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])
      assert.ok(document.querySelector('.right-stage-shell.is-inline') !== null, '桌面端初始即应流内渲染')

      // 1. 切到 #999（干净打开），切回 #1 自动恢复 [wb/artifacts, c/11]
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
      assert.deepEqual(observed?.rightStack, [], '#999 无记忆时应保持干净')
      assert.equal(window.location.hash, '#/c/999')

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(
        observed?.rightStack,
        [
          { kind: 'workbench', tab: 'artifacts' },
          { kind: 'conversation', conversationId: 11 },
        ],
        '切回 #1 应自动恢复其伴随右舞台栈',
      )
      assert.match(window.location.hash, /right=wb%2Fartifacts&right=c%2F11/)
      assert.ok(document.querySelector('.right-stage-shell.is-inline') !== null)

      // 2. 各会话独立记忆：#999 打开工作台后，#999 <-> #1 各自独立恢复
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openRightWorkbench({ tab: 'artifacts' })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }])

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }])

      // 3. 切往设置页后经 openSpace('conversations') 返回 #1，仍自动恢复记忆右舞台栈
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'profiles' })
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'profiles' })
      assert.deepEqual(observed?.rightStack, [], '离开会话进入设置页应收起伴随右舞台')

      await act(async () => {
        storeHandle!.openSpace('conversations')
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
      assert.deepEqual(observed?.rightStack, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      // 4. 在 #1 再次点击 #1 自身，右舞台保持打开
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      // 5. popRightFrame 更新记忆、closeRightStage 清空记忆
      await act(async () => {
        storeHandle!.popRightFrame()
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }], 'popRightFrame 退层后切换回来应保持更新后的栈')

      await act(async () => {
        storeHandle!.openRightConversation(11)
      })
      await settle()
      await act(async () => {
        storeHandle!.closeRightStage()
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [], 'closeRightStage 显式关闭后切换回来不得自动复活')

      // 6. 在 #999 浏览期间后台删除子会话 #11（SSE conversation.deleted），切回 #1 时不应复活已删 #11
      await act(async () => {
        storeHandle!.openRightWorkbench({ tab: 'artifacts' })
        storeHandle!.openRightConversation(11)
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      assert.ok(sendSseEvent !== undefined)
      await act(async () => {
        sendSseEvent!(
          new TextEncoder().encode(
            `event: message\ndata: ${JSON.stringify({
              seq: 2,
              event: { type: 'conversation.deleted', conversationId: 11 },
            })}\n\n`,
          ),
        )
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }], '已删除的子会话 #11 应从 #1 记忆中裁剪')

      // 7. URL 外链真源：hashchange 跳转到无 right 的 #/c/1 时关闭并清空 #1 记忆
      window.history.replaceState(null, '', '#/c/1')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [], '外部无 right 导航后 #1 记忆应已清空')

      // 8. 窄屏守卫（< 1024px）：覆盖弹窗下切走再切回保持收起，不自动弹出
      mockViewportWidth(false)
      await mountMemory('#/c/1?right=wb/artifacts')
      assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '窄屏应为模态右舞台')
      assert.deepEqual(observed?.rightStack, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStack, [], '窄屏切走再切回不得自动弹出模态右舞台')
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
})
