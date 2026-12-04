/**
 * Shared RightStageShell / App navigation DOM harness for conversation-drawer-nav tests.
 */
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import type { ConversationSummary } from '@helmx/protocol'
import { flushMacrotask, flushMicrotasks, waitForCondition } from './dom-harness.js'
import { clearWindowUiStateStorage } from './store.js'
import { hangingEventStream } from './sse-stream.js'
import { readComposerText, setComposerText, waitForComposerEditor } from './composer-editor-harness.js'
import { SPLIT_RATIO_STORAGE_KEY } from '../../src/shell/split-ratio-model.js'
import { activeRightStageFrame } from '../../src/lib/right-stage-model.js'
import {
  isInlineRightStageViewport,
  RIGHT_STAGE_INLINE_MIN_WIDTH,
  type ActiveModal,
  type ResolvedTarget,
  type RightStageState,
} from '../../src/lib/types.js'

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
const { ConversationPane } = await import('../../src/conversation/ConversationPane.js')
const { RightStageShell } = await import('../../src/conversation/RightStageShell.js')
const { HelmxStoreProvider } = await import('../../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../../src/lib/store-context.js')
const { App: RealApp } = await import('../../src/App.js')
export const e = React.createElement
const originalFetch = globalThis.fetch
export const originalMatchMedia = window.matchMedia
let root: Root | undefined
export let host: HTMLElement | undefined
export let observed: {
  primary: ResolvedTarget
  rightTarget: ResolvedTarget | null
  rightStage: RightStageState
  rightOpen: boolean
  rightMaximized: boolean
  workbenchOpen: boolean
  workbenchTab: string
  modal: ActiveModal
} | undefined

export function summary(id: number, parentConversationId?: number, title = `会话 ${id}`): ConversationSummary {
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
export const conversations = [summary(1), summary(11, 1), summary(111, 11), summary(999)]

export let storeHandle: ReturnType<typeof useHelmxStore> | undefined
export let sendSseEvent: ((chunk: Uint8Array) => void) | undefined

export interface FetchFixture {
  list?: ConversationSummary[]
  detailMap?: Record<number, ConversationSummary & { entries?: unknown[] }>
  ui?: unknown[]
  onFetch?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined
}

export function mockViewportWidth(minWidthInline: boolean): void {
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

export async function settle(): Promise<void> {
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

export async function mount(hash: string, fixture?: FetchFixture): Promise<void> {
  return mountWithRootComponent(App, hash, fixture)
}

export async function mountMemory(hash: string, fixture?: FetchFixture): Promise<void> {
  return mountWithRootComponent(MemoryApp, hash, fixture)
}

export async function mountReal(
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

export function reset(): void {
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

export const COMPACT_PANEL = {
  pluginId: 'sample',
  surface: 'workbench.panel',
  spec: {
    id: 'drawer-only',
    label: '专属紧凑面板',
    order: 5,
    scope: { tags: ['drawer-tagged'] },
  },
}

export const WIDE_PANEL = {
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

export function rightWorkbenchFixture(): FetchFixture {
  return {
    list: [summary(1), { ...summary(11, 1), tags: ['drawer-tagged'] }, summary(111, 11)],
    ui: [COMPACT_PANEL],
  }
}

