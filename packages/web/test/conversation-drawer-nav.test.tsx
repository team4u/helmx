import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationSummary } from '@helmx/protocol'
import { flushMacrotask, flushMicrotasks, waitForCondition } from './helpers/dom-harness.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { SPLIT_RATIO_STORAGE_KEY } from '../src/shell/split-ratio-model.js'
import { activeRightStageFrame } from '../src/lib/right-stage-model.js'
import {
  isInlineRightStageViewport,
  RIGHT_STAGE_INLINE_MIN_WIDTH,
  type ActiveModal,
  type ResolvedTarget,
  type RightStageState,
} from '../src/lib/types.js'

/**
 * 统一右舞台（RightStageShell）与内联多表面工作台回归：
 * - 标签组模型（`rightStage` + `?right=`）同时承载工作台、右舞台会话、扁平工作台面板、预览标签与双栏目标；
 * - 桌面端 `>= 1024px` 流内双栏（`.helmx-right-pane`）与 `< 1024px` 唯一模态 Dialog（`.right-stage-overlay-dialog`）同构；
 * - 右舞台会话自带内联 `[Chat | ...workbench]` 表面切换，经 React 19 `<Activity>` 保活草稿；
 * - 宿主统一提供 `[Move to main]`（保留进行中工作台页签）与 `[Expand/Restore right panel]` + `Esc` 还原；
 * - 深度 2 在 `.conversation-topbar` 显示唯一返回键，深度 >= 3 收敛至 `.right-stage-subbar` 面包屑且无重复返回键；
 * - 智能初始宽度：紧凑工作台 `0.58`（42%）、宽工作台 / 会话 / 视图 `0.5`（50/50），自动放宽不自动缩窄且不覆盖手动比例；
 * - 与可停靠检视窗 `ModalDockStageSlot` 双向互斥。
 */
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { TooltipProvider } = await import('@helmx/ui')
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
  rightStage: RightStageState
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
  detailMap?: Record<number, ConversationSummary & { entries?: unknown[] }>
  ui?: unknown[]
  onFetch?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined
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
    const handled = await fixture.onFetch?.(url, init)
    if (handled !== undefined) return handled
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
      return new Response(JSON.stringify({ entries: [], ...(found ?? summary(id)) }), { status: 200 })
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
    rightStage: store.rightStage,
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
              renderTargetPane: (target) =>
                e('div', {
                  className: 'helmx-pane right-stage-stub-target',
                  'data-stub-target': target.kind,
                }),
            }),
          )
        : e(RightStageShell, {
            inline: false,
            activeConversationId,
            renderTargetPane: (target) =>
              e('div', {
                className: 'helmx-pane right-stage-stub-target',
                'data-stub-target': target.kind,
              }),
          })
      : null,
  )
}

function App(): React.ReactNode {
  return e(TooltipProvider, null, e(NavigationShell, { stubPanes: false }))
}

function MemoryApp(): React.ReactNode {
  return e(TooltipProvider, null, e(NavigationShell, { stubPanes: true }))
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
    const active = activeRightStageFrame(storeHandle.rightStage)
    if (active?.kind === 'workbench') {
      return document.querySelector('.right-stage-frame[data-right-frame-visible="true"] .helmx-workbench-view') !== null
    }
    if (active?.kind === 'file' || active?.kind === 'artifact') {
      return document.querySelector(`.right-stage-frame[data-right-frame-visible="true"] [data-right-frame-kind="${active.kind}"]`) !== null
    }
    if (active !== undefined && active.kind !== 'conversation') {
      return document.querySelector('.right-stage-frame[data-right-frame-visible="true"] .right-stage-target-frame') !== null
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

async function mountReal(
  hash: string,
  fixture?: FetchFixture,
  opts: { waitForRightStage?: boolean } = {},
): Promise<void> {
  if (root !== undefined) reset()
  window.history.replaceState(null, '', hash)
  host = document.createElement('div')
  document.body.appendChild(host)
  installFetch(fixture)
  await act(async () => {
    root = createRoot(host!)
    root.render(e(RealApp))
  })
  const waitForRightStage = opts.waitForRightStage !== false
  await waitForCondition(
    () =>
      host?.querySelector('.helmx-shell') !== null &&
      (!waitForRightStage ||
        document.querySelector('.right-stage-shell.is-inline, .right-stage-overlay-dialog') !== null),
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
  clearWindowUiStateStorage()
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

describe('conversation-right-stage-nav', () => {
  afterEach(() => {
    reset()
    window.matchMedia = originalMatchMedia
  }, { timeout: 60_000 })

  test('窄屏覆盖右舞台标签组：TabStrip 打开、激活、关闭单项、[收起] 无损折叠与桌面斜体预览', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
    const overlayDialog = document.querySelector<HTMLElement>('.right-stage-overlay-dialog')
    const overlayCollapseBtn = overlayDialog?.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-collapse-btn') ?? null
    assert.ok(overlayDialog !== null, '< 1024px 应以单模态 Dialog 渲染')
    assert.ok(overlayDialog.querySelector('.right-stage-tab-bar') !== null, '顶部应挂载 <RightStageTabBar>')
    assert.ok(overlayCollapseBtn !== null, '右舞台收起按钮应位于标签栏尾部')
    assert.ok(document.activeElement === overlayDialog, '打开窄屏右舞台工作台时应聚焦 Dialog 容器本身')
    assert.ok(document.activeElement !== overlayCollapseBtn, '不得自动聚焦右上角收起按钮')
    assert.ok(document.querySelector('.helmx-tooltip-content') === null, '打开工作台时不得默认弹出收起按钮 Tooltip 浮层')

    // 工作台 -> 子会话 #11：同行平级追加页签而不替换已有工作台
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    assert.equal(document.querySelectorAll('.right-stage-tab-bar [role="tab"]').length, 2)

    // 再打开 #111 -> 通过标签页切换激活回 wb:primary:artifacts（非重排）
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
      { kind: 'conversation', conversationId: 111 },
    ])
    const tabBtns = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')]
    await act(async () => {
      tabBtns[0]!.click()
    })
    await settle()
    assert.equal(observed?.rightStage.activeKey, 'wb:primary:artifacts')
    assert.equal(observed?.rightStage.tabs.length, 3, '点击标签切换不得关闭或重排同行标签')

    // 溢出「全部标签」浮层在 zh-CN 下使用本地化 openTabsCount 文案
    await act(async () => {
      storeHandle!.setLocale('zh-CN')
    })
    await settle()
    const overflowBtn = document.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-overflow-btn')
    assert.ok(overflowBtn !== null, '多标签右舞台应渲染溢出标签按钮')
    await act(async () => {
      overflowBtn!.click()
    })
    await waitForCondition(() => document.querySelector('.helmx-tab-strip-popover') !== null)
    assert.match(document.querySelector('.helmx-tab-strip-popover')?.textContent ?? '', /3 个已打开标签页/)
    await act(async () => {
      overflowBtn!.click()
      storeHandle!.setLocale('en')
    })
    await settle()

    // closeOtherRightTabs / closeRightTabsToRight 契约
    await act(async () => {
      storeHandle!.closeRightTabsToRight('c:11')
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    await act(async () => {
      storeHandle!.closeRightTab('c:11')
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

    // 点击尾部 [⇥ 收起] 无损折叠右舞台（保留内部标签组），再展开/关闭全部清理
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    const collapseBtn = document.querySelector<HTMLButtonElement>(
      '.right-stage-overlay-dialog .right-stage-tab-trailing .right-stage-collapse-btn',
    )
    assert.ok(collapseBtn !== null)
    await act(async () => {
      collapseBtn!.click()
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, false, '收起应隐藏右舞台')
    assert.equal(storeHandle!.rightCollapsed, true)
    assert.equal(observed?.rightStage.tabs.length, 2, '无损收起必须保留内部标签组')
    await act(async () => {
      storeHandle!.expandRightStage()
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, true, 'expandRightStage 应原样重新展开保存的标签组')
    await act(async () => {
      storeHandle!.closeRightStage()
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [], 'closeRightStage 应彻底清空右舞台标签组')

    // 桌面端斜体预览标签（openFilePreview / openArtifactPreview）复用预览槽与 pinRightTab 固定，窄屏退回 modal
    mockViewportWidth(true)
    await act(async () => {
      storeHandle!.openFilePreview({ conversationId: 1, path: 'src/App.tsx', startLine: 12 })
    })
    await settle()
    assert.equal(observed?.rightStage.previewKey, 'file:1:src/App.tsx')
    assert.ok(document.querySelector('.helmx-tab-strip-item.is-preview') !== null, '预览标签应带 is-preview 斜体类名')
    assert.ok(document.querySelector('[data-right-frame-kind="file"]') !== null)
    await act(async () => {
      storeHandle!.openArtifactPreview({ artifactId: 'art-55', conversationId: 1 })
    })
    await settle()
    assert.equal(observed?.rightStage.previewKey, 'artifact:art-55')
    assert.equal(observed?.rightStage.tabs.length, 1, '再次预览应原地复用单一预览槽位')
    assert.ok(document.querySelector('[data-right-frame-kind="artifact"]') !== null)
    await act(async () => {
      storeHandle!.pinRightTab('artifact:art-55')
    })
    await settle()
    assert.equal(observed?.rightStage.previewKey, undefined, 'pinRightTab 固定后预览槽清空')
    await act(async () => {
      storeHandle!.closeRightStage()
    })
    await settle()
    mockViewportWidth(false)
    await act(async () => {
      storeHandle!.openFilePreview({ conversationId: 1, path: 'src/narrow.ts', startLine: 3 })
    })
    assert.deepEqual(observed?.modal, { kind: 'workspace-file', conversationId: 1, path: 'src/narrow.ts', startLine: 3 })
    await act(async () => {
      storeHandle!.setActiveModal(null)
    })
  })

  test('浏览器后退同主屏切换激活右侧帧时保留同行背景页签', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.equal(observed?.workbenchOpen, true)
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    await act(async () => {
      window.history.back()
    })
    await waitForCondition(() => observed?.rightStage.activeKey === 'wb:primary:artifacts')
    assert.deepEqual(
      observed?.rightStage.tabs,
      [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ],
      '同主屏历史回退仅切回激活页签，保留背景页签 #11',
    )
    assert.equal(observed?.workbenchOpen, true)
  })

  test('下层帧通过 <Activity> 保活：切换同行标签再切回，草稿输入不丢失', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11')
    const frame11 = document.querySelector<HTMLElement>('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame')
    assert.ok(frame11 !== null, '右舞台 #11 帧应存在')
    const editor11 = await waitForComposerEditor(frame11)
    await act(async () => {
      setComposerText(editor11, '保留草稿内容')
    })
    await settle()

    // 打开 #111 为同行页签，再关闭/切回 #11
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    assert.equal(
      document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame').length,
      1,
      '仅激活帧可见',
    )
    await act(async () => {
      storeHandle!.closeRightTab('c:111')
    })
    await settle()
    const restoredFrame = document.querySelector<HTMLElement>('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame')!
    const restoredEditor = await waitForComposerEditor(restoredFrame)
    assert.equal(readComposerText(restoredEditor), '保留草稿内容', '切回同行页签时输入框草稿应经 <Activity> 完整保留')
  })

  test('右舞台平级标签（c:11 与 #11 · 工作台）、草稿保活、零嵌套条与 [Move to main]', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11', rightWorkbenchFixture())

    const convFrame = document.querySelector<HTMLElement>('.right-stage-conv-frame')
    assert.ok(convFrame !== null)
    assert.ok(
      convFrame.querySelector('.pane-actions button[aria-label^="Workbench"]') === null,
      '右舞台内不再渲染嵌套工作台按钮',
    )
    assert.ok(
      document.querySelector('.right-conv-surface-bar') === null,
      '右舞台会话不再渲染内联二级表面页签条',
    )

    // 在右侧会话输入草稿 -> 通过面板选择器/动作打开同会话工作台页签 -> 切回 c:11 草稿完整保留
    const chatEditor = await waitForComposerEditor(convFrame)
    await act(async () => {
      setComposerText(chatEditor, '平级标签切换草稿保活')
    })

    const pickerBtn = document.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')
    assert.ok(pickerBtn !== null, '右舞台标签栏尾部应提供面板选择器')
    await act(async () => {
      storeHandle!.openRightWorkbench({ tab: 'plugin:sample/drawer-only', conversationId: 11 })
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'conversation', conversationId: 11 },
      { kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' },
    ])
    assert.equal(observed?.workbenchOpen, true)
    assert.match(window.location.hash, /right=wb%4011%2Fplugin%3Asample%2Fdrawer-only/)
    const wbTabLabel = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')]
      .find((el) => el.textContent?.includes('专属紧凑面板'))
      ?.textContent
    assert.ok(wbTabLabel?.includes('#11 · 专属紧凑面板'), `非主会话工作台标签应带 #11 上下文前缀，实际: ${wbTabLabel}`)

    // 切回 c:11：草稿完整保留
    const convTabBtn = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')]
      .find((el) => el.getAttribute('data-tab-key') === 'c:11' || el.textContent?.includes('#11'))
    assert.ok(convTabBtn !== undefined)
    await act(async () => {
      convTabBtn!.click()
    })
    await settle()
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    const restoredChatEditor = await waitForComposerEditor(document.querySelector<HTMLElement>('.right-stage-conv-frame')!)
    assert.equal(
      readComposerText(restoredChatEditor),
      '平级标签切换草稿保活',
    )

    // 点击 [Move to main] 将 #11 移至主屏；剩余右侧标签保存在原主会话 #1 的记忆中，切回 #1 可见
    const promoteBtn = document.querySelector<HTMLButtonElement>('.right-stage-promote-btn')
    assert.ok(promoteBtn !== null, '右舞台会话顶栏应提供 Move to main 按钮')
    await act(async () => {
      promoteBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 11 })
    assert.deepEqual(observed?.rightStage.tabs, [])

    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' },
    ])
  })

  test('顶层预览弹窗（文件预览）与右舞台正交：打开与关闭预览不破坏右舞台标签组', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mountReal('#/c/1?right=wb/artifacts')
    window.history.replaceState(null, '', '#/c/1?right=c/11')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => document.querySelector('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count') === '2')
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '右舞台应打开')

    window.history.replaceState(null, '', '#/c/1?right=c/11&modal=file&conv=11&path=src/app.ts')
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
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '关预览后右舞台标签组完整保留')
    assert.equal(document.querySelector('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count'), '2')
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

  test('每会话独立记忆右侧标签组与折叠状态，主屏往返切换无损恢复', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=wb/artifacts')
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.equal(observed?.rightStage.tabs.length, 2)

    // 切换主屏到干净 Root 会话 #999：右侧切换为 #999 的独立记忆（空）
    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
    assert.deepEqual(observed?.rightStage.tabs, [], '离开 #1 切换到无记忆的 #999 时右舞台应为空')

    // 在 #999 下对照打开 #1 后无损收起，切回 #1 恢复 #1 的工作台+c:11，再切回 #999 恢复已折叠的 c:1
    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true })
    })
    await settle()
    await act(async () => {
      storeHandle!.collapseRightStage()
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, false)
    assert.equal(storeHandle!.rightCollapsed, true)

    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { history: 'push' })
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, true)
    assert.equal(storeHandle!.rightCollapsed, false)
    assert.deepEqual(
      observed?.rightStage.tabs,
      [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ],
      '切回 #1 应恢复 #1 原先展开的工作台与 c:11 标签',
    )

    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 }, { history: 'push' })
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, false, '切回 #999 应保留其收起态')
    assert.equal(storeHandle!.rightCollapsed, true)
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'conversation', conversationId: 1 }], '且后台 c:1 标签仍在')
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
        host!.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null,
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

    // 最大化右侧舞台：显式渲染 [← 退出放大] 并支持点击或 Esc 还原
    const maxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')
    assert.ok(maxBtn !== null, '桌面流内右舞台应提供最大化按钮')
    assert.equal(maxBtn!.getAttribute('aria-pressed'), 'false')
    assert.ok(rightPane.querySelector('.right-stage-exit-maximize-btn') === null)
    await act(async () => {
      maxBtn!.click()
    })
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), true, '最大化右舞台后主屏应 inert')
    assert.equal(maxBtn!.getAttribute('aria-pressed'), 'true')
    const exitMaxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-exit-maximize-btn')
    assert.ok(exitMaxBtn !== null, '最大化时应在标签条左侧显式展示退出放大按钮')
    await act(async () => {
      exitMaxBtn!.click()
    })
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

    await act(async () => {
      maxBtn!.click()
    })
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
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
    await waitForCondition(() => host!.querySelector('.helmx-right-pane:not([hidden])') === null)
    assert.ok(host!.querySelector('.helmx-panes.has-right') === null, '折叠后 .helmx-panes 卸载 has-right 归还全宽')
    assert.ok(host!.querySelector('.helmx-right-pane[hidden]') !== null, '折叠后桌面右舞台隐藏保活不卸载')
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => panesEl.style.getPropertyValue('--helmx-split-ratio') === '0.62')
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.62', '用户手动比例应覆盖自动建议比例')

    // 双向互斥 1：打开可停靠文件预览并在侧边停靠 -> 自动折叠右舞台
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
        host!.querySelector('.helmx-right-pane:not([hidden])') === null,
    )

    // 双向互斥 2：停靠态下通过地址栏重新打开右舞台 -> 自动最小化已停靠预览弹窗
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts&modal=file&conv=1&path=src/app.ts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-right-pane:not([hidden])') !== null &&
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

  test('桌面端 (>= 1024px) 按会话独立记忆与恢复完整伴随右舞台标签组；< 1024px 窄屏切走保持收起不误弹窗', { timeout: 60_000 }, async () => {
    try {
      mockViewportWidth(true)
      await mountMemory('#/c/1?right=wb/artifacts')
      await act(async () => {
        storeHandle!.openRightConversation(11)
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [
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
      assert.deepEqual(observed?.rightStage.tabs, [], '#999 无记忆时应保持干净')
      assert.equal(window.location.hash, '#/c/999')

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(
        observed?.rightStage.tabs,
        [
          { kind: 'workbench', tab: 'artifacts' },
          { kind: 'conversation', conversationId: 11 },
        ],
        '切回 #1 应自动恢复其完整伴随右舞台标签组',
      )
      assert.match(window.location.hash, /right=c%2F11/)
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
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

      // 3. 切往设置页后经 openSpace('conversations') 返回 #1，仍自动恢复记忆右舞台标签组
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'profiles' })
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'profiles' })
      assert.deepEqual(observed?.rightStage.tabs, [], '离开会话进入设置页应收起伴随右舞台')

      await act(async () => {
        storeHandle!.openSpace('conversations')
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
      assert.deepEqual(observed?.rightStage.tabs, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      // 4. 在 #1 再次点击 #1 自身，右舞台保持打开
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      // 5. closeRightTab 更新记忆、closeRightStage 清空记忆
      await act(async () => {
        storeHandle!.closeRightTab('c:11')
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }], 'closeRightTab 关闭标签后切换回来应保持更新后的标签组')

      await act(async () => {
        storeHandle!.openRightConversation(11)
      })
      await settle()
      await act(async () => {
        storeHandle!.closeRightStage()
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [], 'closeRightStage 显式关闭后切换回来不得自动复活')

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
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }], '已删除的子会话 #11 应从 #1 记忆中裁剪')

      // 7. URL 外链真源：在同主会话 #1 下 hashchange 跳转到无 right 的 #/c/1 时无损收起并保留记忆（可随时按展开找回）
      window.history.replaceState(null, '', '#/c/1')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await settle()
      assert.equal(storeHandle!.rightOpen, false)
      assert.equal(storeHandle!.rightCollapsed, true)
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.equal(storeHandle!.rightOpen, false, '外部无 right 导航收起后 #1 记忆保留收起态')
      assert.equal(storeHandle!.rightCollapsed, true)
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

      // 8. 窄屏守卫（< 1024px）：覆盖弹窗下切走再切回无损保留标签但保持收起，绝不自动弹出模态右舞台
      mockViewportWidth(false)
      await mountMemory('#/c/1?right=wb/artifacts')
      assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '窄屏应为模态右舞台')
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.equal(storeHandle!.rightOpen, false, '窄屏切走再切回不得自动弹出模态右舞台')
      assert.equal(storeHandle!.rightCollapsed, true, '窄屏切回时保留标签组并保持折叠态')
      assert.ok(document.querySelector('.right-stage-overlay-dialog') === null, '窄屏切回时不得弹出覆盖弹窗')
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }], '窄屏切回无损保留已开标签')
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  test('端到端集成：桌面文件/产物点击挂载真实 PreviewSurface、预览槽复用与双击固定、active 保活切换及窄屏弹窗/深链回退', { timeout: 60_000 }, async () => {
    const origCreateObjectUrl = URL.createObjectURL
    const origRevokeObjectUrl = URL.revokeObjectURL
    let urlSeq = 0
    const liveUrls = new Set<string>()
    URL.createObjectURL = (() => {
      urlSeq += 1
      const url = `blob:e2e-preview-${urlSeq}`
      liveUrls.add(url)
      return url
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = ((url: string) => {
      liveUrls.delete(url)
    }) as typeof URL.revokeObjectURL

    const fileFetches = new Map<string, number>()
    let secondFileBody = '# Second File v1\n\nInitial content'
    const artifactBody = '# Artifact Report\n\nDelivered output'
    const artifactMeta = {
      id: 'art-e2e-1',
      conversationId: 1,
      kind: 'upload',
      name: 'report.md',
      path: 'artifacts/1/report.md',
      mimeType: 'text/markdown',
      size: artifactBody.length,
      createdAt: 1767225600000,
    }
    const conv1Detail = {
      ...summary(1, undefined, 'E2E Preview Topic'),
      cwd: '/repo',
      entries: [
        {
          id: '10',
          kind: 'helmx.input',
          data: {
            id: 'in-10',
            text: 'Check workspace previews',
            origin: 'human',
            attachments: [artifactMeta],
          },
          createdAt: 1000,
        },
        {
          id: '11',
          kind: 'pi.assistant',
          model: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: 'Inspect [first.ts](src/first.ts#L3) and [second.ts](src/second.ts) plus [report](artifact:art-e2e-1).',
                },
              ],
            },
          ],
          createdAt: 2000,
        },
      ],
    }

    try {
      mockViewportWidth(true)
      await mountReal(
        '#/c/1',
        {
          list: [summary(1, undefined, 'E2E Preview Topic'), summary(11, 1, 'Child Topic')],
          detailMap: { 1: conv1Detail },
          onFetch: (url) => {
            if (url === '/api/conversations/1/artifacts') {
              return new Response(JSON.stringify([artifactMeta]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (url.includes('/api/artifacts/art-e2e-1/content')) {
              return new Response(new Blob([artifactBody], { type: 'text/markdown' }), { status: 200 })
            }
            if (url.includes('/api/conversations/1/files/content')) {
              const parsed = new URL(url, 'http://localhost')
              const filePath = parsed.searchParams.get('path') ?? ''
              fileFetches.set(filePath, (fileFetches.get(filePath) ?? 0) + 1)
              if (filePath === 'src/first.ts') {
                return new Response(
                  new Blob(['const a = 1\nconst b = 2\nconst target = 3\n'], { type: 'text/plain' }),
                  { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } },
                )
              }
              if (filePath === 'src/second.ts') {
                return new Response(new Blob([secondFileBody], { type: 'text/markdown' }), {
                  status: 200,
                  headers: { 'content-type': 'text/markdown; charset=utf-8' },
                })
              }
            }
            return undefined
          },
        },
        { waitForRightStage: false },
      )

      await waitForCondition(
        () => host!.querySelectorAll('.msg-ai-body button.attachment-chip').length >= 2,
      )

      // 1. 桌面端点击 Markdown 工作区文件链接 -> 打开真实 <WorkspaceFileSurface> 且标签为斜体预览槽
      const firstChip = [...host!.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.attachment-chip')].find(
        (btn) => btn.textContent?.includes('first.ts'),
      )
      assert.ok(firstChip !== undefined, '应渲染 first.ts 文件链接按钮')
      await act(async () => {
        firstChip.click()
      })

      await waitForCondition(
        () =>
          host!.querySelector(
            '.helmx-right-pane [data-preview-surface="file"] .preview-modal-code .code-line[data-line="3"]',
          ) !== null,
      )
      const tabStrip = host!.querySelector<HTMLElement>('.right-stage-tab-bar')!
      assert.ok(tabStrip !== null, '右舞台应挂载 TabStrip')
      assert.ok(host!.querySelector('main.helmx-main-stage > .workspace-tab-bar') !== null, '顶层工作区标签栏应跨越整个主舞台')
      assert.ok(
        host!.querySelector('.helmx-right-pane [data-preview-surface="file"] .preview-surface-toolbar') !== null,
        '右侧文件表面应渲染紧凑 .preview-surface-toolbar',
      )
      const firstTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="file:1:src/first.ts"]')
      assert.ok(firstTabItem !== null && firstTabItem.getAttribute('data-preview') === 'true', '首次点击文件应为斜体预览标签')
      assert.ok(firstTabItem.classList.contains('is-preview'))
      assert.equal(
        host!.querySelector('.helmx-right-pane .code-line[data-line="3"]')?.getAttribute('data-highlighted'),
        'true',
        '文件预览表面应高亮 #L3 目标行',
      )

      // 2. 点击第二个文件 -> 原地复用单一预览槽位并切换真实 <WorkspaceFileSurface> 内容
      const secondChip = [...host!.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.attachment-chip')].find(
        (btn) => btn.textContent?.includes('second.ts'),
      )
      assert.ok(secondChip !== undefined)
      await act(async () => {
        secondChip.click()
      })
      await waitForCondition(
        () =>
          (host!.querySelector('.helmx-right-pane [data-preview-surface="file"] .artifact-markdown-preview')?.textContent ?? '').includes(
            'Second File v1',
          ),
      )
      assert.equal(tabStrip.querySelectorAll('[role="tab"]').length, 1, '再次预览文件应原地复用预览槽位')
      assert.ok(tabStrip.querySelector('[data-tab-key="file:1:src/first.ts"]') === null)
      const secondTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="file:1:src/second.ts"]')!
      assert.ok(secondTabItem !== null && secondTabItem.getAttribute('data-preview') === 'true')

      // 3. 双击预览标签将其固定（退出斜体预览态）
      const secondTabTrigger = secondTabItem.querySelector<HTMLButtonElement>('[role="tab"]')!
      await act(async () => {
        secondTabTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => secondTabItem.getAttribute('data-preview') === null)
      assert.equal(secondTabItem.classList.contains('is-preview'), false, '双击后应固定标签页')

      // 4. 点击产物链接 -> 新增斜体预览标签并挂载真实 <ArtifactPreviewSurface>；隐藏的 file 表面 active=false 不触发 focus 刷新
      const artifactChip = [...host!.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.attachment-chip')].find(
        (btn) => btn.textContent?.includes('report'),
      )
      assert.ok(artifactChip !== undefined)
      await act(async () => {
        artifactChip.click()
      })
      await waitForCondition(
        () =>
          (host!.querySelector('.helmx-right-pane [data-preview-surface="artifact"] .artifact-markdown-preview')?.textContent ?? '').includes(
            'Artifact Report',
          ),
      )
      assert.equal(tabStrip.querySelectorAll('[role="tab"]').length, 2, '已固定文件标签旁应新增产物预览标签')
      const artifactTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="artifact:art-e2e-1"]')!
      assert.ok(artifactTabItem.getAttribute('data-preview') === 'true')

      const secondFetchCountBeforeHiddenFocus = fileFetches.get('src/second.ts') ?? 0
      secondFileBody = '# Second File v2\n\nRevalidated on activate'
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await flushMacrotask(10)
      assert.equal(
        fileFetches.get('src/second.ts'),
        secondFetchCountBeforeHiddenFocus,
        '隐藏中的 WorkspaceFileSurface (active=false) 不得响应 focus 后台重验',
      )

      // 5. 切回 src/second.ts 标签 -> active 翻转为 true 并触发重验刷新正文
      await act(async () => {
        secondTabTrigger.click()
      })
      await waitForCondition(
        () =>
          (fileFetches.get('src/second.ts') ?? 0) > secondFetchCountBeforeHiddenFocus &&
          (
            host!.querySelector(
              '.right-stage-frame[data-right-frame-visible="true"] [data-preview-surface="file"] .artifact-markdown-preview',
            )?.textContent ?? ''
          ).includes('Second File v2'),
      )

      // 6. 窄屏 (< 1024px) 下点击文件/产物打开 activeModal；?modal=file 与 ?modal=artifact 深链仍渲染弹窗
      const collapseAllRight = host!.querySelector<HTMLButtonElement>('.right-stage-collapse-btn')!
      await act(async () => {
        collapseAllRight.click()
      })
      await waitForCondition(() => host!.querySelector('.helmx-right-pane:not([hidden])') === null)

      mockViewportWidth(false)
      await act(async () => {
        firstChip.click()
      })
      await waitForCondition(
        () =>
          document.querySelector('[role="dialog"].preview-modal .code-line[data-line="3"]') !== null,
      )
      assert.ok(document.querySelector('.right-stage-overlay-dialog') === null, '窄屏点击文件不得打开右舞台')
      assert.match(document.querySelector('[role="dialog"].preview-modal')?.textContent ?? '', /L3/)
      const closeFileModalBtn = document.querySelector<HTMLButtonElement>(
        '[role="dialog"].preview-modal button[aria-label="Close preview"]',
      )!
      await act(async () => {
        closeFileModalBtn.click()
      })
      await waitForCondition(() => document.querySelector('[role="dialog"].preview-modal') === null)

      await act(async () => {
        artifactChip.click()
      })
      await waitForCondition(
        () =>
          (document.querySelector('[role="dialog"].preview-modal .artifact-markdown-preview')?.textContent ?? '').includes(
            'Artifact Report',
          ),
      )
      const closeArtModalBtn = document.querySelector<HTMLButtonElement>(
        '[role="dialog"].preview-modal button[aria-label="Close preview"]',
      )!
      await act(async () => {
        closeArtModalBtn.click()
      })
      await waitForCondition(() => document.querySelector('[role="dialog"].preview-modal') === null)

      // 深链 ?modal=file 与 ?modal=artifact
      window.history.replaceState(null, '', '#/c/1?modal=file&conv=1&path=src%2Ffirst.ts&line=2')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await waitForCondition(
        () =>
          document.querySelector('[role="dialog"].preview-modal .code-line[data-line="2"]')?.getAttribute('data-highlighted') === 'true',
      )

      window.history.replaceState(null, '', '#/c/1?modal=artifact&conv=1&id=art-e2e-1')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await waitForCondition(
        () =>
          (document.querySelector('[role="dialog"].preview-modal .artifact-markdown-preview')?.textContent ?? '').includes(
            'Artifact Report',
          ),
      )
    } finally {
      reset()
      URL.createObjectURL = origCreateObjectUrl
      URL.revokeObjectURL = origRevokeObjectUrl
      window.matchMedia = originalMatchMedia
    }
  })

  test('右舞台 TabStrip 动作菜单（···）：screen/conversation 显示 Move to main 并晋升为主视图，workbench/file/artifact 不显示 Move to main', { timeout: 60_000 }, async () => {
    const screenUi = {
      pluginId: 'sample',
      surface: 'screen',
      spec: {
        id: 'board',
        label: 'Sample Board',
        title: 'Sample Board',
      },
    }
    mockViewportWidth(true)
    try {
      await mount('#/c/1?right=wb/artifacts', {
        list: conversations,
        ui: [screenUi],
      })
      await act(async () => {
        storeHandle!.openFilePreview({ conversationId: 1, path: 'src/app.ts' })
      })
      await act(async () => {
        storeHandle!.pinRightTab('file:1:src/app.ts')
        storeHandle!.openArtifactPreview({ artifactId: 'art-ctx-1', conversationId: 1 })
      })
      await act(async () => {
        storeHandle!.openTarget({ kind: 'screen', pluginId: 'sample', screenId: 'board' }, { split: true })
        storeHandle!.openRightConversation(11)
      })
      await settle()

      const openMenuForTab = async (tabKey: string): Promise<HTMLElement[]> => {
        const tabItem = document.querySelector<HTMLElement>(
          `.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${tabKey}"]`,
        )
        assert.ok(tabItem !== null, `应存在右舞台页签 ${tabKey}`)
        const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 64, clientY: 16 })
        await act(async () => {
          tabItem.dispatchEvent(ctxEv)
        })
        assert.equal(ctxEv.defaultPrevented, false, '右舞台页签不得拦截 contextmenu')

        const trigger = tabItem.querySelector<HTMLButtonElement>('[role="tab"]')
        assert.ok(trigger !== null)
        await act(async () => {
          trigger.click()
        })
        await settle()

        const menuBtn = document.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-menu-btn')
        assert.ok(menuBtn !== null, `右舞台激活页签 ${tabKey} 时应显示 ··· 动作菜单按钮`)
        await act(async () => {
          menuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        })
        await waitForCondition(() => document.body.querySelector('[role="menu"]') !== null)
        return [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
      }

      const dismissMenu = async (): Promise<void> => {
        const menu = document.body.querySelector<HTMLElement>('[role="menu"]')
        if (menu === null) return
        await act(async () => {
          menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
        // Flush Radix FocusScope deferred onCloseAutoFocus timer before opening the next non-modal menu.
        await flushMacrotask(0)
      }

      // 1. workbench / file / artifact 页签动作菜单不得包含 Move to main
      for (const nonPromotableKey of ['wb:primary:artifacts', 'file:1:src/app.ts', 'artifact:art-ctx-1']) {
        const items = await openMenuForTab(nonPromotableKey)
        assert.ok(items.length > 0, `${nonPromotableKey} 应渲染内置页签菜单项`)
        assert.equal(
          items.some((el) => el.textContent?.trim() === 'Move to main'),
          false,
          `${nonPromotableKey} 不得显示 Move to main`,
        )
        await dismissMenu()
      }

      // 2. screen 页签动作菜单显示 Move to main，点击后晋升为主视图；c/1 保留其伴生右舞台，screen 启用独立伴生右舞台
      const screenItems = await openMenuForTab('views:sample/board')
      const promoteScreenItem = screenItems.find((el) => el.textContent?.trim() === 'Move to main')
      assert.ok(promoteScreenItem !== undefined, 'screen 页签动作菜单应显示 Move to main')
      await act(async () => {
        promoteScreenItem.click()
      })
      await waitForCondition(() => observed?.primary.kind === 'screen')
      await flushMacrotask(0)
      assert.deepEqual(observed?.primary, { kind: 'screen', pluginId: 'sample', screenId: 'board' })
      assert.deepEqual(
        observed?.rightStage.tabs,
        [],
        '移至主屏后该 screen 使用自身独立伴生右舞台（初始为空，不混入 c/1 的右舞台）',
      )

      // 3. 切回 c/1 恢复其保留的右舞台（不含已移走的 screen），对 conversation 页签执行 Move to main 晋升为主视图
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 1)
      await settle()
      assert.equal(
        storeHandle!.rightStage.tabs.some((frame) => frame.kind === 'screen'),
        false,
        'c/1 记忆中已移走的 screen 页签已被移除',
      )
      const convItems = await openMenuForTab('c:11')
      const promoteConvItem = convItems.find((el) => el.textContent?.trim() === 'Move to main')
      assert.ok(promoteConvItem !== undefined, 'conversation 页签动作菜单应显示 Move to main')
      await act(async () => {
        promoteConvItem.click()
      })
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 11)
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 11 })
      assert.equal(
        storeHandle!.rightStage.tabs.some((frame) => frame.kind === 'conversation' && frame.conversationId === 11),
        false,
        '移至主屏后该会话页签应从右舞台移除',
      )
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
})
