/**
 * Shared RightStageShell / App navigation DOM harness for right-stage & drawer-nav tests.
 */
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginSummary, PluginUiContribution, ScreenSpec } from '@helmx/protocol'
import { flushMicrotasks, mockMatchMedia, mountDomRoot, waitForCondition, type MockMatchMediaHandle, type MountedDomRoot } from './dom-harness.js'
import { jsonOk, stubFetch } from './fetch-stub.js'
import { makeConversation, makePlugin } from './fixtures.js'
import { clearWindowUiStateStorage } from './store.js'
import { snapshotRoute } from './shell-api.js'
import { seedPluginClientModule } from '../../src/lib/plugin-client.js'
import { SPLIT_RATIO_STORAGE_KEY } from '../../src/shell/split-ratio-model.js'
import { activeRightStageFrame } from '../../src/lib/right-stage-model.js'
import { isInlineRightStageViewport, RIGHT_STAGE_INLINE_MIN_WIDTH, RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH, type ActiveModal, type ResolvedTarget, type RightStageState } from '../../src/lib/types.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { TooltipProvider } = await import('@helmx/ui')
const { ConversationPane } = await import('../../src/conversation/ConversationPane.js')
const { RightStageShell } = await import('../../src/conversation/RightStageShell.js')
const { HelmxStoreProvider } = await import('../../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../../src/lib/store-context.js')
const { App: RealApp } = await import('../../src/App.js')

export const e = React.createElement
export const originalMatchMedia = window.matchMedia
let mounted: MountedDomRoot | undefined
let restoreFetch: (() => void) | undefined
let mediaHandle: MockMatchMediaHandle | undefined
// Every mock ever installed in this file: live `matchMedia` subscribers keep listening on the mock
// they subscribed with, so a viewport switch must notify all of them.
const mediaHandles: MockMatchMediaHandle[] = []
export let host: HTMLElement | undefined
export let observed: {
  primary: ResolvedTarget; rightTarget: ResolvedTarget | null; rightStage: RightStageState
  rightOpen: boolean; rightMaximized: boolean; workbenchOpen: boolean; workbenchTab: string; modal: ActiveModal
} | undefined
export let storeHandle: ReturnType<typeof useHelmxStore> | undefined
export let sendSseEvent: ((chunk: Uint8Array) => void) | undefined

export const summary = (id: number, parentConversationId?: number, title = `会话 ${id}`): ConversationSummary =>
  makeConversation({ id, title, profileId: 'assistant', cwd: '/tmp', model: 'faux/model', thinkingLevel: '', createdAt: id, updatedAt: id, ...(parentConversationId !== undefined ? { parentConversationId } : {}) })

// 祖谱：1 <- 11 <- 111（两层派生）；999 为无关根会话。
export const conversations = [summary(1), summary(11, 1), summary(111, 11), summary(999)]

export interface FetchFixture {
  list?: ConversationSummary[]
  /** Active plugins advertised by the boot snapshot (`clientHashes` keep seeded client modules cached). */
  plugins?: PluginSummary[]
  detailMap?: Record<number, ConversationSummary & { entries?: unknown[] }>
  ui?: PluginUiContribution[]
  onFetch?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined
}

/** `true` → desktop inline (>= 1024px); `false` → a phone: narrow overlay that merges its topbar. */
export function mockViewportWidth(minWidthInline: boolean): void {
  const prev = mediaHandle
  prev?.restore()
  mediaHandle = mockMatchMedia((q) => minWidthInline
    ? q === `(min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px)`
    : q === `(max-width: ${RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH}px)`)
  // Live `matchMedia` subscribers re-read `matches` against the new viewport (wrapped in act).
  mediaHandles.push(mediaHandle)
  for (const handle of mediaHandles) void handle.notify()
}

function installFetch(fixture: FetchFixture = {}): void {
  restoreFetch?.()
  const list = fixture.list ?? conversations, detailMap = fixture.detailMap ?? {}, ui = fixture.ui ?? []
  const events = snapshotRoute({ bootId: 'test-boot', conversations: list, ui, ...(fixture.plugins ? { plugins: fixture.plugins } : {}) },
    send => { sendSseEvent = send })
  restoreFetch = stubFetch(async (input, init) => {
    const url = String(input)
    const handled = await fixture.onFetch?.(url, init)
    if (handled !== undefined) return handled
    if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (url === '/api/profiles') return jsonOk([{ id: 'assistant', name: 'Assistant' }])
    if (url === events.match) return events.respond({ signal: init?.signal })
    if (/^\/api\/conversations\/(\d+)\/artifacts$/.test(url)) return jsonOk([])
    if (/^\/api\/conversations\/(\d+)\/files\/content/.test(url)) return new Response('export const x = 1\n', { status: 200, headers: { 'content-type': 'text/plain' } })
    const dm = /^\/api\/conversations\/(\d+)/.exec(url)
    if (dm && (init?.method ?? 'GET') === 'GET') {
      const id = Number(dm[1])
      return jsonOk({ entries: [], ...(detailMap[id] ?? list.find((item) => item.id === id) ?? summary(id)) })
    }
    return jsonOk((init?.method ?? 'GET') === 'GET' ? [] : {})
  })
}

const renderStubTarget = (t: ResolvedTarget) => e('div', { className: 'helmx-pane right-stage-stub-target', 'data-stub-target': t.kind })

function NavigationShell({ stubPanes }: { stubPanes: boolean }): React.ReactNode {
  const store = useHelmxStore()
  observed = { primary: store.primaryTarget, rightTarget: store.rightTarget, rightStage: store.rightStage, rightOpen: store.rightOpen, rightMaximized: store.rightMaximized, workbenchOpen: store.workbenchOpen, workbenchTab: store.workbenchTab, modal: store.activeModal }
  storeHandle = store
  const primary = store.primaryTarget.kind === 'conversation' ? store.primaryTarget : null
  const inline = isInlineRightStageViewport()
  const rightNode = store.rightOpen ? e(RightStageShell, { inline, activeConversationId: primary?.conversationId, renderTargetPane: renderStubTarget }) : null
  return e(
    'div', { className: `helmx-panes${inline && store.rightOpen ? ' has-right' : ''}` },
    e('div', { className: 'helmx-primary-pane', 'data-helmx-panel': 'primary' },
      primary === null ? null : stubPanes ? e('div', { className: 'helmx-pane-stub', 'data-conv-id': String(primary.conversationId) }) : e(ConversationPane, { key: `primary:${primary.conversationId}`, conversationId: primary.conversationId }),
    ),
    inline && rightNode !== null ? e('div', { className: 'helmx-right-pane', 'data-helmx-panel': 'split' }, rightNode) : rightNode,
  )
}

export const settle = (): Promise<void> => flushMicrotasks()
export async function navHash(hash: string): Promise<void> {
  window.history.replaceState(null, '', hash)
  await act(async () => { window.dispatchEvent(new HashChangeEvent('hashchange')) })
}
export async function doAndSettle(fn: () => void, ready?: () => boolean): Promise<void> {
  await act(async () => fn())
  await settle()
  if (ready) await waitForCondition(ready)
}

async function mountWith(element: React.ReactElement, hash: string, fixture?: FetchFixture): Promise<void> {
  if (mounted !== undefined) reset()
  window.history.replaceState(null, '', hash)
  installFetch(fixture)
  mounted = await mountDomRoot(element)
  host = mounted.host
}

async function mountShell(stubPanes: boolean, hash: string, fixture?: FetchFixture): Promise<void> {
  await mountWith(e(HelmxStoreProvider, null, e(TooltipProvider, null, e(NavigationShell, { stubPanes }))), hash, fixture)
  await waitForCondition(() => {
    if (!storeHandle?.authReady || !storeHandle.sseConnected) return false
    if (!storeHandle.rightOpen) return true
    if (!document.querySelector(isInlineRightStageViewport() ? '.right-stage-shell.is-inline' : '.right-stage-overlay-dialog')) return false
    const active = activeRightStageFrame(storeHandle.rightStage)
    const sel = active?.kind === 'workbench' ? '.helmx-workbench-view' : active?.kind === 'file' || active?.kind === 'artifact' ? `[data-right-frame-kind="${active.kind}"]` : active && active.kind !== 'conversation' ? '.right-stage-target-frame' : '.right-stage-conv-frame'
    return document.querySelector(`.right-stage-frame[data-right-frame-visible="true"] ${sel}`) !== null
  })
}

export const mount = (hash: string, fixture?: FetchFixture) => mountShell(false, hash, fixture)
export const mountMemory = (hash: string, fixture?: FetchFixture) => mountShell(true, hash, fixture)
export async function mountReal(hash: string, fixture?: FetchFixture, opts: { waitForRightStage?: boolean } = {}): Promise<void> {
  await mountWith(e(RealApp), hash, fixture)
  const waitRight = opts.waitForRightStage !== false
  await waitForCondition(() => host?.querySelector('.helmx-shell') !== null && (!waitRight || document.querySelector('.right-stage-shell.is-inline, .right-stage-overlay-dialog') !== null))
}

export async function mountDocumentApp(hash: string, screen: {
  pluginId: string; screenId: string; label: string; version: string; clientHash: string
  component: React.ComponentType; exportName: string; workspaceTabs: NonNullable<ScreenSpec['workspaceTabs']>
}) {
  const { pluginId, screenId, label, version, clientHash, component, exportName, workspaceTabs } = screen
  const client = { module: 'docs.tsx', export: exportName }
  seedPluginClientModule(pluginId, client.module, { [exportName]: component }, clientHash)
  await mountReal(hash, {
    ui: [{ pluginId, surface: 'screen', spec: { id: screenId, label, client, workspaceTabs } }],
    plugins: [makePlugin({ id: pluginId, name: label, version, clientHashes: { [client.module]: clientHash } })],
    onFetch: url => url.includes(`/api/plugins/${pluginId}/client.mjs`)
      ? new Response('', { headers: { 'x-helmx-client-hash': clientHash } }) : undefined,
  }, { waitForRightStage: false })
}

export function reset(): void {
  mounted?.unmount(); mounted = undefined; host = undefined
  restoreFetch?.(); restoreFetch = undefined
  document.body.innerHTML = ''
  window.history.replaceState(null, '', '/')
  window.localStorage.removeItem(SPLIT_RATIO_STORAGE_KEY)
  clearWindowUiStateStorage()
  observed = storeHandle = sendSseEvent = undefined
  mediaHandles.length = 0
}

export const COMPACT_PANEL = { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'drawer-only', label: '专属紧凑面板', order: 5, scope: { tags: ['drawer-tagged'] } } }
export const WIDE_PANEL = { pluginId: 'sample', surface: 'workbench.panel', spec: { id: 'wide-inspector', label: '宽舞台检视', order: 6, layout: 'full-bleed', preferredWidth: 'wide' } }
export const rightWorkbenchFixture = (): FetchFixture => ({ list: [summary(1), { ...summary(11, 1), tags: ['drawer-tagged'] }, summary(111, 11)], ui: [COMPACT_PANEL] })
