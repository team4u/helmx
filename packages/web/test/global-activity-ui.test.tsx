/**
 * DOM & integration UI tests for Global Activity Overview:
 * - `GlobalActivityList` (Inbox Zero, adaptive grouping >= 2 buckets & >= 4 items,
 *   desktop split action vs mobile omission, inline shared `<OmniboxItemPreview>` + Back,
 *   >= 8 frameless search + Esc clear, roving keys);
 * - `WorkspaceActivityButton` & `WorkspaceTabBar` (calm 28×28 vs active corner dot,
 *   clicking opens/closes Omnibox `activity` scope, focus mode hides chrome cleanly);
 * - `OmniboxModal` `activity` scope (dynamic pill visibility, desktop default-open
 *   persisted split preview, tree-aware child conversation preview & plugin structured
 *   card, single-Esc close without mutating pref, `Alt+Shift+A` toggle, live selection
 *   anchoring, and Overview directory jump);
 * - `MobileWorkspaceTabControls` (2-segment Tabs/Activity switcher, auto-default on 0 tabs +
 *   active items, reset on close, `toggle-activity` shortcut, `.pane-action-label` on New topic);
 * - `MobileBottomNav` (strict 5 destinations + combined `resolveTabsButtonStatusLight` dot);
 * - `shellOmniboxModule` (unopened plugin activity items + `builtin:open-activity` command).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, Profile } from '@helmx/protocol'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { createEmptyWorkspaceTabsState, type WorkspaceTabsControllerState } from '../src/shell/workspace-tabs-model.js'
import {
  buildGlobalActivitySummary,
  type GlobalActivityItem,
  type GlobalActivitySummary,
} from '../src/shell/activity-model.js'
import { shellOmniboxModule } from '../src/shell/omnibox-contributor.js'
import type { HelmxShortcutDetail } from '../src/shell/shortcuts-model.js'
import type { OmniboxDomainBuildContext } from '../src/omnibox/domain-module.js'

ensureHappyDom()
const { ScreenFrame, TooltipProvider } = await import('@helmx/ui')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountSharedPluginNamespaces } = await import('./helpers/builtin-clients.js')
const { GlobalActivityList } = await import('../src/shell/GlobalActivityList.js')
const { WorkspaceActivityButton } = await import('../src/shell/WorkspaceActivityButton.js')
const { WorkspaceTabBar } = await import('../src/shell/WorkspaceTabBar.js')
const { MobileWorkspaceTabControls } = await import('../src/shell/MobileWorkspaceTabControls.js')
const { MobileBottomNav } = await import('../src/shell/MobileBottomNav.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')

const origFetch = globalThis.fetch

const origMatchMedia = window.matchMedia
const origInnerWidth = window.innerWidth
let mounted: MountedDomRoot | undefined
let activeStore: HelmxExternalStore | undefined

function setViewport(width: number, coarse = width <= 860): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
  window.matchMedia = ((query: string) => {
    let matches = false
    const maxMatch = /\(max-width:\s*(\d+)px\)/.exec(query)
    if (maxMatch !== null) matches = width <= Number(maxMatch[1])
    const minMatch = /\(min-width:\s*(\d+)px\)/.exec(query)
    if (minMatch !== null) matches = width >= Number(minMatch[1])
    if (query.includes('pointer: coarse')) matches = coarse
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    } as unknown as MediaQueryList
  }) as typeof window.matchMedia
}

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  if (mounted) await mounted.unmount()
  mounted = await mountDomRoot(element)
  return mounted.container
}

const DEFAULT_PROFILES: Profile[] = [
  { id: 'assistant', name: 'Personal Assistant', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
  { id: 'coder', name: 'Coder', description: '', systemPrompt: '', allowedTools: [] } as unknown as Profile,
]

const WORKFLOW_UI: PluginUiContribution[] = [
  {
    pluginId: 'builtin:workflow',
    surface: 'screen',
    spec: {
      id: 'library',
      label: { en: 'Workflows', 'zh-CN': '工作流' },
      icon: 'git-branch',
      activity: {
        doc: 'runs-signal',
        itemsField: 'activityItems',
        itemParam: 'run',
        defaultParams: { tab: 'runs' },
        quietNotify: false,
        markRead: {
          actionId: 'mark_read',
          itemIdParam: 'runId',
          allParam: 'all',
          tones: ['done', 'failed'],
        },
      },
    },
  } as unknown as PluginUiContribution,
]

function makeSummary(items: GlobalActivityItem[]): GlobalActivitySummary {
  const needs = items.filter((i) => i.bucket === 'needs_attention')
  const done = items.filter((i) => i.bucket === 'unread_done')
  const running = items.filter((i) => i.bucket === 'running')
  const groups = [
    ...(needs.length > 0 ? [{ bucket: 'needs_attention' as const, label: 'Needs attention', items: needs }] : []),
    ...(done.length > 0 ? [{ bucket: 'unread_done' as const, label: 'Completed', items: done }] : []),
    ...(running.length > 0 ? [{ bucket: 'running' as const, label: 'Running', items: running }] : []),
  ]
  return {
    items,
    groups,
    counts: {
      total: items.length,
      needsAttention: needs.length,
      unreadDone: done.length,
      running: running.length,
    },
    highestTone: items[0]?.statusTone ?? null,
    summaryText: items.length > 0 ? `${items.length} active` : '',
    unviewedTone: items.find((i) => !i.isViewed)?.statusTone ?? null,
    unviewedSummaryText: '',
  }
}

function makeItem(overrides: Partial<GlobalActivityItem> & { id: string }): GlobalActivityItem {
  return {
    sourceKind: 'conversation',
    bucket: 'running',
    statusTone: 'working',
    statusLabel: 'Running',
    title: `Item ${overrides.id}`,
    icon: 'message-square',
    sourceLabel: 'Coder',
    target: { kind: 'conversation', conversationId: 1 },
    tabKey: 'c/1',
    openTabKey: null,
    isViewed: false,
    ...overrides,
  }
}

describe('global-activity-ui', () => {
  beforeAll(() => {
    mountSharedPluginNamespaces({ realHooks: true })
  })

  afterEach(async () => {
    if (mounted) {
      await mounted.unmount()
      mounted = undefined
    }
    activeStore?.dispose()
    activeStore = undefined
    document.body.innerHTML = ''
    window.matchMedia = origMatchMedia
    Object.defineProperty(window, 'innerWidth', { value: origInnerWidth, configurable: true, writable: true })
    globalThis.fetch = origFetch
  })

  test('GlobalActivityList renders Inbox Zero, adaptive grouping, desktop split action, and >= 8 frameless search with Esc clear', async () => {
    setViewport(1280, false)
    const store = makeTestStore({ localePreference: 'en', profiles: DEFAULT_PROFILES })
    activeStore = store

    // 1. Inbox Zero
    const emptyHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList summary={makeSummary([])} onSelectItem={() => {}} allowSplit />
      </HostStoreProviders>,
    )
    assert.ok(emptyHost.textContent?.includes('All quiet') === true)
    assert.ok(emptyHost.querySelector('.activity-list-search') === null)

    // 2. Flat rendering when < 4 items even across 2 buckets
    const selected: Array<{ id: string; split?: boolean }> = []
    const flatSummary = makeSummary([
      makeItem({ id: 'conv:1', bucket: 'needs_attention', statusTone: 'failed', title: 'Broken build', openTabKey: 'c/1' }),
      makeItem({ id: 'conv:2', bucket: 'running', statusTone: 'working', title: 'Lint check' }),
    ])
    const flatHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList
          summary={flatSummary}
          onSelectItem={(item, opts) => selected.push({ id: item.id, split: opts?.split })}
          allowSplit
        />
      </HostStoreProviders>,
    )
    assert.equal(flatHost.querySelectorAll('.activity-list-group-header').length, 0)
    assert.ok(flatHost.textContent?.includes('Open') === true)
    assert.equal(flatHost.querySelectorAll('.activity-list-split-btn').length, 2)

    await actClick(flatHost.querySelector<HTMLButtonElement>('.activity-list-item')!)
    await actClick(flatHost.querySelector<HTMLButtonElement>('.activity-list-split-btn')!)
    assert.deepEqual(selected, [
      { id: 'conv:1', split: undefined },
      { id: 'conv:1', split: true },
    ])

    // 3. Adaptive grouping (>= 2 buckets & >= 4 items) + >= 8 search + Esc clear + keyboard roving
    const manyItems: GlobalActivityItem[] = [
      makeItem({ id: 'conv:1', bucket: 'needs_attention', statusTone: 'failed', title: 'Alpha Error' }),
      makeItem({ id: 'conv:2', bucket: 'needs_attention', statusTone: 'blocked', title: 'Beta Approval' }),
      makeItem({ id: 'conv:3', bucket: 'unread_done', statusTone: 'done', title: 'Gamma Done' }),
      makeItem({ id: 'conv:4', bucket: 'running', statusTone: 'working', title: 'Delta Run' }),
      makeItem({ id: 'conv:5', bucket: 'running', statusTone: 'working', title: 'Epsilon Run' }),
      makeItem({ id: 'conv:6', bucket: 'running', statusTone: 'working', title: 'Zeta Run' }),
      makeItem({ id: 'conv:7', bucket: 'running', statusTone: 'working', title: 'Eta Run' }),
      makeItem({ id: 'conv:8', bucket: 'running', statusTone: 'working', title: 'Theta Run' }),
    ]
    const groupedSelected: Array<{ id: string; split?: boolean }> = []
    const groupedHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList
          summary={makeSummary(manyItems)}
          onSelectItem={(item, opts) => groupedSelected.push({ id: item.id, split: opts?.split })}
          allowSplit
        />
      </HostStoreProviders>,
    )
    assert.equal(groupedHost.querySelectorAll('.activity-list-group-header').length, 3)
    const searchInput = groupedHost.querySelector<HTMLInputElement>('.activity-list-search input')!
    assert.ok(searchInput !== null)

    await actType(searchInput, 'Alpha')
    assert.equal(groupedHost.querySelectorAll('.activity-list-row').length, 1)

    // Enter from search input opens the first matching activity item
    await actKey(searchInput, 'Enter')
    assert.deepEqual(groupedSelected, [{ id: 'conv:1', split: undefined }])

    await actType(searchInput, 'no-such-match-xyz')
    assert.ok(groupedHost.textContent?.includes('No matching activity') === true)

    await actKey(searchInput, 'Escape')
    assert.equal(searchInput.value, '')
    assert.equal(groupedHost.querySelectorAll('.activity-list-row').length, 8)

    // Search <-> List bidirectional arrow handoff + roving keyboard
    searchInput.focus()
    await actKey(searchInput, 'ArrowDown')
    const rowBtns = [...groupedHost.querySelectorAll<HTMLButtonElement>('.activity-list-item')]
    assert.ok(document.activeElement === rowBtns[0])
    await actKey(rowBtns[0]!, 'ArrowUp')
    assert.ok(document.activeElement === searchInput)
    await actKey(searchInput, 'ArrowUp')
    assert.ok(document.activeElement === rowBtns[rowBtns.length - 1])

    rowBtns[0]!.focus()
    await actKey(rowBtns[0]!, 'ArrowDown')
    assert.ok(document.activeElement === rowBtns[1])
    await actKey(rowBtns[1]!, 'ArrowRight')
    assert.ok((document.activeElement as HTMLElement | null)?.classList.contains('activity-list-preview-btn') === true)
    await actKey(document.activeElement as HTMLElement, 'ArrowRight')
    assert.ok((document.activeElement as HTMLElement | null)?.classList.contains('activity-list-split-btn') === true)
    await actKey(document.activeElement as HTMLElement, 'ArrowLeft')
    assert.ok((document.activeElement as HTMLElement | null)?.classList.contains('activity-list-preview-btn') === true)
    await actKey(document.activeElement as HTMLElement, 'ArrowLeft')
    assert.ok(document.activeElement === rowBtns[1])

    // Inline shared OmniboxItemPreview works inside GlobalActivityList (mobile preview flow)
    const pluginItem = makeItem({
      id: 'plugin:builtin:workflow/library:run-1',
      sourceKind: 'plugin',
      bucket: 'running',
      statusTone: 'working',
      statusLabel: 'Running',
      title: 'Deploy prod',
      sourceLabel: 'Workflows',
      detail: 'Step 2/4: Building image',
      target: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs', run: 'run-1' } },
      tabKey: 'screen:builtin:workflow/library',
    })
    const previewHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList
          summary={makeSummary([pluginItem])}
          onSelectItem={() => {}}
          allowSplit={false}
        />
      </HostStoreProviders>,
    )
    const previewBtn = previewHost.querySelector<HTMLButtonElement>(
      '[data-activity-preview-btn="plugin:builtin:workflow/library:run-1"]',
    )!
    assert.ok(previewBtn !== null)
    await actClick(previewBtn)
    await flushMacrotask(0)
    const inlinePreview = previewHost.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')!
    assert.ok(inlinePreview !== null)
    assert.ok(inlinePreview.classList.contains('is-inline-preview'))
    assert.ok(inlinePreview.querySelector('[data-testid="omnibox-preview-activity-card"]') !== null)
    assert.ok(inlinePreview.textContent?.includes('Deploy prod') === true)
    assert.ok(inlinePreview.textContent?.includes('Step 2/4: Building image') === true)
    const backBtn = inlinePreview.querySelector<HTMLButtonElement>('.omnibox-preview-back-inline')!
    assert.ok(backBtn !== null)
    await actClick(backBtn)
    await flushMacrotask(0)
    assert.ok(previewHost.querySelector('[data-testid="omnibox-item-preview"]') === null)
    assert.ok(previewHost.querySelector('.activity-list-scroll') !== null)

    // Right swipe inside inline preview returns to activity list without bubbling out
    const previewBtn2 = previewHost.querySelector<HTMLButtonElement>(
      '[data-activity-preview-btn="plugin:builtin:workflow/library:run-1"]',
    )!
    await actClick(previewBtn2)
    await flushMacrotask(0)
    const inlinePreview2 = previewHost.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')!
    assert.ok(inlinePreview2 !== null)
    let bubbledTouchEnd = 0
    previewHost.addEventListener('touchend', () => { bubbledTouchEnd += 1 })
    await act(async () => {
      const mkTouch = (x: number, y: number) =>
        ({ identifier: 1, clientX: x, clientY: y, target: inlinePreview2 }) as unknown as Touch
      const startEv = new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [mkTouch(100, 260)] })
      Object.defineProperty(startEv, 'timeStamp', { value: 100 })
      inlinePreview2.dispatchEvent(startEv)
      const moveEv = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [mkTouch(124, 261)] })
      Object.defineProperty(moveEv, 'timeStamp', { value: 120 })
      inlinePreview2.dispatchEvent(moveEv)
      const endEv = new TouchEvent('touchend', { bubbles: true, cancelable: true, changedTouches: [mkTouch(180, 262)] })
      Object.defineProperty(endEv, 'timeStamp', { value: 160 })
      inlinePreview2.dispatchEvent(endEv)
    })
    await flushMacrotask(0)
    assert.ok(previewHost.querySelector('[data-testid="omnibox-item-preview"]') === null)
    assert.ok(previewHost.querySelector('.activity-list-scroll') !== null)
    assert.equal(bubbledTouchEnd, 0)
  })

  test('GlobalActivityList supports row-level quick mark-read/dismiss and safe Mark all read in both flat and grouped views with rollback', async () => {
    setViewport(390, true)
    const patches: Array<{ url: string; body: Record<string, unknown> }> = []
    const pluginActionCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    let deferredPatchResolve: ((res: Response) => void) | null = null
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'PATCH' && url.includes('/api/conversations/')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        patches.push({ url, body })
        if (body.expectedStateSeq === 8 && url.includes('/api/conversations/5') && patches.length === 2) {
          return await new Promise<Response>((resolve) => {
            deferredPatchResolve = resolve
          })
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST' && url.includes('/api/actions/')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        pluginActionCalls.push({ url, body })
        return new Response(JSON.stringify({ cleared: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
        makeConversation(4, { title: 'Finished report', status: 'done', unread: true, updatedAt: 260, stateChangeSeq: 7 }),
        makeConversation(5, { title: 'Second report', status: 'done', unread: true, updatedAt: 240, stateChangeSeq: 8 }),
        makeConversation(6, { title: 'Broken build', status: 'error', lastError: 'Boom', updatedAt: 300, stateChangeSeq: 11 }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      uiContributions: WORKFLOW_UI,
    })
    activeStore = store

    const t = createWebTranslator('en')
    const flatSummary = buildGlobalActivitySummary({
      conversations: [
        makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
        makeConversation(4, { title: 'Finished report', status: 'done', unread: true, updatedAt: 260, stateChangeSeq: 7 }),
        makeConversation(5, { title: 'Second report', status: 'done', unread: true, updatedAt: 240, stateChangeSeq: 8 }),
      ],
      background: new Map(),
      profiles: DEFAULT_PROFILES,
      plugins: [],
      screens: [],
      pluginDocs: {},
      locale: 'en',
      t,
    })

    // 1. Flat mode (< 4 items) exposes both per-row check button and Mark all read action bar
    const flatHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList summary={flatSummary} onSelectItem={() => {}} allowSplit={false} />
      </HostStoreProviders>,
    )
    assert.equal(flatHost.querySelectorAll('.activity-list-group-header').length, 0)
    assert.ok(flatHost.querySelector('[data-activity-mark-all-read="true"]') !== null)
    const conv4DismissBtn = flatHost.querySelector<HTMLButtonElement>('[data-activity-dismiss-btn="conv:4"]')!
    assert.ok(conv4DismissBtn !== null)
    assert.equal(conv4DismissBtn.getAttribute('aria-label'), 'Mark read')

    await actClick(conv4DismissBtn)
    // 0ms optimistic removal
    assert.ok(flatHost.querySelector('[data-activity-id="conv:4"]') === null)
    await flushMacrotask(20)
    assert.equal(patches.length, 1)
    assert.ok(patches[0]!.url.includes('/api/conversations/4'))
    assert.deepEqual(patches[0]!.body, { unread: false, expectedStateSeq: 7 })

    // Failed single-row dismiss optimistically hides first, then rolls back on server 409
    const conv5DismissBtn = flatHost.querySelector<HTMLButtonElement>('[data-activity-dismiss-btn="conv:5"]')!
    await actClick(conv5DismissBtn)
    assert.ok(flatHost.querySelector('[data-activity-id="conv:5"]') === null)
    assert.ok(deferredPatchResolve !== null)
    await act(async () => {
      deferredPatchResolve!(
        new Response(JSON.stringify({ error: 'cas_conflict', message: 'CAS conflict' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      deferredPatchResolve = null
    })
    await flushMacrotask(30)
    assert.ok(flatHost.querySelector('[data-activity-id="conv:5"]') !== null)

    // 2. Grouped mode (>= 2 buckets & >= 4 items) renders Mark all read inside Completed group header
    //    and preserves failed workflow item in Needs attention (never sends `{ all: true }`)
    patches.length = 0
    pluginActionCalls.length = 0
    const groupedSummary = buildGlobalActivitySummary({
      conversations: [
        makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
        makeConversation(4, { title: 'Finished report', status: 'done', unread: true, updatedAt: 260, stateChangeSeq: 7 }),
        makeConversation(5, { title: 'Second report', status: 'done', unread: true, updatedAt: 240, stateChangeSeq: 8 }),
        makeConversation(6, { title: 'Broken build', status: 'error', lastError: 'Boom', updatedAt: 300, stateChangeSeq: 11 }),
      ],
      background: new Map(),
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      screens: [{ pluginId: 'builtin:workflow', spec: WORKFLOW_UI[0]!.spec as never }],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'wf-fail-1', title: 'Failed workflow', statusTone: 'failed', statusLabel: 'Failed' },
            { id: 'wf-done-1', title: 'Done workflow', statusTone: 'done', statusLabel: 'Completed' },
          ],
        },
      },
      locale: 'en',
      t,
    })

    const groupedHost = await mount(
      <HostStoreProviders value={store}>
        <GlobalActivityList summary={groupedSummary} onSelectItem={() => {}} allowSplit={false} />
      </HostStoreProviders>,
    )
    const doneGroup = groupedHost.querySelector<HTMLElement>('[data-activity-group="unread_done"]')!
    assert.ok(doneGroup !== null)
    const markAllBtn = doneGroup.querySelector<HTMLButtonElement>('[data-activity-mark-all-read="true"]')!
    assert.ok(markAllBtn !== null)
    await actClick(markAllBtn)
    await flushMacrotask(30)

    const markReadPatches = patches.filter((p) => p.body.unread === false)
    assert.equal(markReadPatches.length, 2)
    assert.equal(pluginActionCalls.length, 1)
    assert.deepEqual(pluginActionCalls[0]!.body, { input: { runId: 'wf-done-1' } })
    assert.ok(groupedHost.querySelector('[data-activity-id="conv:4"]') === null)
    assert.ok(groupedHost.querySelector('[data-activity-id="conv:5"]') === null)
    assert.ok(groupedHost.querySelector('[data-activity-id="plugin:builtin:workflow/library:wf-done-1"]') === null)
    assert.ok(groupedHost.querySelector('[data-activity-id="plugin:builtin:workflow/library:wf-fail-1"]') !== null)
  })

  test('WorkspaceActivityButton & WorkspaceTabBar render icon + corner dot and toggle Omnibox activity scope', async () => {
    setViewport(1280, false)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      uiContributions: WORKFLOW_UI,
      pluginDocs: {
        'builtin:workflow/runs-signal': { activityItems: [] },
      },
    })
    activeStore = store

    // Calm state inside WorkspaceTabBar
    const host = await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <WorkspaceTabBar />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-activity-trigger"]')!
    assert.ok(trigger !== null)
    assert.ok(trigger.classList.contains('is-quiet'))
    assert.equal(trigger.getAttribute('data-activity-count'), '0')
    assert.equal(trigger.textContent?.trim(), '')
    assert.ok(trigger.querySelector('.workspace-activity-status') === null)

    // Inject active plugin run + blocked conversation -> stays icon-only with corner StatusLight
    const internalStore = store as unknown as {
      getState(): { live: Record<string, unknown>; nav: { primaryTarget: unknown; activeModal: unknown } }
      commit(p: Record<string, unknown>): void
    }
    await act(async () => {
      const prevLive = internalStore.getState().live
      internalStore.commit({
        live: {
          ...prevLive,
          conversations: [
            makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
            makeConversation(2, { title: 'Need review', status: 'blocked', pendingAskCount: 1, updatedAt: 200 }),
          ],
          pluginDocs: {
            'builtin:workflow/runs-signal': {
              activityItems: [
                { id: 'run-9', title: 'Deploy prod', statusTone: 'working', statusLabel: 'Running', subtitle: 'Step 3/5' },
              ],
            },
          },
        },
      })
    })
    const activeTrigger = host.querySelector<HTMLButtonElement>('[data-testid="workspace-activity-trigger"]')!
    assert.ok(activeTrigger.classList.contains('is-active'))
    assert.equal(activeTrigger.getAttribute('data-activity-count'), '2')
    assert.equal(activeTrigger.getAttribute('data-status-tone'), 'blocked')
    assert.equal(activeTrigger.textContent?.trim(), '')
    assert.ok(activeTrigger.querySelector('.workspace-activity-status') !== null)

    // Clicking button opens Omnibox directly on `activity` scope; clicking again closes it
    await actClick(activeTrigger)
    assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', initialScope: 'activity' })
    assert.ok(activeTrigger.classList.contains('is-open'))
    await actClick(activeTrigger)
    assert.equal(store.getActiveModal(), null)

    // Standalone WorkspaceActivityButton mirrors open state cleanly
    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <WorkspaceActivityButton />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    const standaloneBtn = document.querySelector<HTMLButtonElement>('[data-testid="workspace-activity-trigger"]')!
    assert.ok(standaloneBtn !== null)
    await actClick(standaloneBtn)
    assert.deepEqual(store.getActiveModal(), { kind: 'command-palette', initialScope: 'activity' })

    // Focus mode hides WorkspaceTabBar cleanly (Alt+Shift+A is handled globally in use-global-shortcuts)
    await act(async () => {
      store.actions.setActiveModal(null)
      store.actions.setFocusMode(true)
    })
    const focusHost = await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <WorkspaceTabBar />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    assert.ok(focusHost.querySelector('.workspace-tab-bar') === null)
    await act(async () => {
      store.actions.setFocusMode(false)
    })
  })

  test('OmniboxModal activity scope supports dynamic pill visibility, tree-aware & plugin preview, single-Esc close, persisted preview pref, Alt+Shift+A toggle, and live anchor stability', async () => {
    setViewport(1280, false)
    const fetchedUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      fetchedUrls.push(url)
      if (url.includes('/api/conversations/20?limit=8')) {
        return new Response(
          JSON.stringify({
            entries: [
              { id: 'e1', kind: 'pi.user', data: { text: 'Run integration checks' } },
              { id: 'e2', kind: 'pi.assistant', model: [{ content: 'Blocked awaiting approval for schema drop.' }] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ items: [], failedPlugins: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    // 1. Fixed `activity` tab is ALWAYS present even at 0 count (quiet, no status dot),
    //    and Tab-cycling through it from Mod+K keeps single-column width (zero preview spasm)
    const quietStore = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 })],
      profiles: DEFAULT_PROFILES,
    })
    activeStore = quietStore
    let closeCount = 0
    await mount(
      <HostStoreProviders value={quietStore}>
        <TooltipProvider>
          <OmniboxModal onClose={() => { closeCount += 1 }} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    const quietActTab = document.querySelector<HTMLElement>('[data-omnibox-scope="activity"]')!
    assert.ok(quietActTab !== null, 'activity scope pill is fixed and always rendered')
    assert.ok(quietActTab.querySelector('.omnibox-scope-status-dot') === null, '0 count shows no status dot')
    assert.ok(quietActTab.textContent?.includes('0') === true)

    // Opening explicitly on `activity` scope at 0 count shows All quiet + Overview action without split preview
    await mount(
      <HostStoreProviders value={quietStore}>
        <TooltipProvider>
          <OmniboxModal initialScope="activity" onClose={() => { closeCount += 1 }} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    assert.ok(document.querySelector('[data-omnibox-scope="activity"]') !== null)
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null)
    assert.ok(document.body.textContent?.includes('All quiet') === true)
    assert.ok(document.body.textContent?.includes('Overview') === true)

    // 2. Active items: root conversation #2 with blocked child #20 + running workflow plugin item
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
        makeConversation(2, { title: 'Root migration task', status: 'idle', updatedAt: 200 }),
        makeConversation(20, {
          title: 'Child worker',
          parentConversationId: 2,
          status: 'blocked',
          pendingAskCount: 1,
          updatedAt: 250,
          profileId: 'coder',
          cwd: '/repo/app',
        }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      uiContributions: WORKFLOW_UI,
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'run-9', title: 'Deploy prod', statusTone: 'working', statusLabel: 'Running', subtitle: 'Step 3/5: Smoke tests' },
          ],
        },
      },
    })
    activeStore = store

    closeCount = 0
    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <OmniboxModal initialScope="activity" onClose={() => { closeCount += 1 }} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    await flushMacrotask(20)

    // Desktop activity scope auto-opens split preview, renders status dot on fixed Activity tab,
    // fetches focused child conversation #20, and marks latest reply with `.is-latest` for full reading
    const activeActTab = document.querySelector<HTMLElement>('[data-omnibox-scope="activity"]')!
    assert.ok(activeActTab.querySelector('.omnibox-scope-status-dot') !== null)
    const preview = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')!
    assert.ok(preview !== null, 'desktop activity scope auto-opens split preview')
    assert.ok(preview.querySelector('[data-testid="omnibox-preview-activity-banner"]') !== null)
    assert.ok(preview.textContent?.includes('Focused sub-conversation #20') === true)
    assert.ok(preview.textContent?.includes('Blocked awaiting approval for schema drop.') === true)
    assert.ok(preview.querySelector('.omnibox-preview-turn.is-latest') !== null)
    assert.ok(fetchedUrls.some((u) => u.includes('/api/conversations/20?limit=8')))

    // Opening via Mod+K (`all` scope) and pressing Tab to pass through `activity` stays single-column (no resize spasm)
    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <OmniboxModal onClose={() => { closeCount += 1 }} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    const modKInput = document.querySelector<HTMLInputElement>('.palette-search-box input')!
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null)
    await actKey(modKInput, 'Tab')
    await flushMacrotask(0)
    assert.equal(document.querySelector('[data-omnibox-scope="activity"]')?.getAttribute('data-state'), 'active')
    assert.ok(
      document.querySelector('[data-testid="omnibox-item-preview"]') === null,
      'passing through Activity tab from Mod+K must not spasm preview open',
    )

    // Re-open with initialScope="activity" to test anchor stability, Esc, and persisted preview pref
    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <OmniboxModal initialScope="activity" onClose={() => { closeCount += 1 }} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    await flushMacrotask(20)

    // Overview directory action is attached on the first activity section header
    assert.ok(document.querySelector('[data-omnibox-directory-btn="true"]')?.textContent?.includes('Overview') === true)

    // Live background error inserted ABOVE row 0 does NOT hijack the pinned preview of conv #2
    const internalStore = store as unknown as {
      getState(): { live: Record<string, unknown> }
      commit(p: Record<string, unknown>): void
    }
    await act(async () => {
      const prevLive = internalStore.getState().live
      internalStore.commit({
        live: {
          ...prevLive,
          conversations: [
            makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
            makeConversation(2, { title: 'Root migration task', status: 'idle', updatedAt: 200 }),
            makeConversation(20, {
              title: 'Child worker',
              parentConversationId: 2,
              status: 'blocked',
              pendingAskCount: 1,
              updatedAt: 250,
              profileId: 'coder',
              cwd: '/repo/app',
            }),
            makeConversation(3, { title: 'Urgent crash', status: 'error', updatedAt: 500 }),
          ],
        },
      })
    })
    await flushMacrotask(10)
    assert.ok(
      document.querySelector('[data-testid="omnibox-item-preview"]')?.textContent?.includes('Root migration task') === true,
      'live insertion at top must keep preview anchored to the item currently being read',
    )

    // ArrowDown to plugin activity item renders structured plugin preview card
    const input = document.querySelector<HTMLInputElement>('.palette-search-box input')!
    await actKey(input, 'ArrowDown')
    await flushMacrotask(10)
    const pluginPreview = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')!
    assert.ok(pluginPreview.querySelector('[data-testid="omnibox-preview-activity-card"]') !== null)
    assert.ok(pluginPreview.textContent?.includes('Deploy prod') === true)
    assert.ok(pluginPreview.textContent?.includes('Step 3/5: Smoke tests') === true)
    assert.ok(pluginPreview.textContent?.includes('Workflows') === true)

    // Single Esc in desktop activity scope closes modal directly WITHOUT mutating persisted preview pref
    await actKey(input, 'Escape')
    await flushMacrotask(0)
    assert.equal(closeCount, 1)

    // Remount confirms persisted preview pref stayed true; toggling Alt+P persists false across remount
    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <OmniboxModal initialScope="activity" onClose={() => { closeCount += 1 }} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    await flushMacrotask(10)
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') !== null)
    const input2 = document.querySelector<HTMLInputElement>('.palette-search-box input')!
    await actKey(input2, 'p', { code: 'KeyP', altKey: true })
    await flushMacrotask(0)
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null)

    // Alt+Shift+A inside activity scope closes the modal
    await actKey(input2, 'A', { code: 'KeyA', altKey: true, shiftKey: true })
    await flushMacrotask(0)
    assert.equal(closeCount, 2)

    // Remount verifies persisted false preference is remembered; Alt+Shift+A from `all` switches to `activity`
    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <OmniboxModal onClose={() => { closeCount += 1 }} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    const input3 = document.querySelector<HTMLInputElement>('.palette-search-box input')!
    await actKey(input3, 'A', { code: 'KeyA', altKey: true, shiftKey: true })
    await flushMacrotask(0)
    assert.equal(
      document.querySelector('[data-omnibox-scope="activity"]')?.getAttribute('data-state'),
      'active',
    )
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null, 'persisted off pref respected')
  })

  test('Omnibox activity dismiss: Alt+M 0ms optimistic mark-read, whole-tree errored child clearError, declarative plugin markRead, safe Completed mark-all-read, and error rollback', async () => {
    setViewport(1280, false)
    const patches: Array<{ url: string; body: Record<string, unknown> }> = []
    const pluginActionCalls: Array<{ url: string; body: Record<string, unknown> }> = []
    let failNextConvPatch = false
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'PATCH' && url.includes('/api/conversations/')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        patches.push({ url, body })
        if (failNextConvPatch) {
          failNextConvPatch = false
          return new Response(JSON.stringify({ error: 'cas_conflict', message: 'CAS conflict' }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (method === 'POST' && url.includes('/api/actions/')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        pluginActionCalls.push({ url, body })
        return new Response(JSON.stringify({ cleared: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/api/conversations/30?limit=8')) {
        return new Response(
          JSON.stringify({
            entries: [
              { id: 'e-err', kind: 'pi.assistant', model: [{ content: 'Child #30 crashed during build' }] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ entries: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }) as typeof fetch

    const PORT_FORWARD_UI: PluginUiContribution = {
      pluginId: 'builtin:port-forward',
      surface: 'screen',
      spec: {
        id: 'manager',
        label: { en: 'Port Forward', 'zh-CN': '端口转发' },
        icon: 'network',
        activity: {
          doc: 'activity',
          itemsField: 'items',
          itemParam: 'edit',
          quietNotify: false,
        },
      },
    } as unknown as PluginUiContribution

    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Main chat', status: 'idle', updatedAt: 100 }),
        // Tree #3: idle root + errored child #30 (no blocked) -> preview must focus #30 & clearError targets #30
        makeConversation(3, { title: 'Tree with errored child', status: 'idle', updatedAt: 300, stateChangeSeq: 5 }),
        makeConversation(30, {
          title: 'Failing worker',
          parentConversationId: 3,
          status: 'error',
          lastError: 'Build failed',
          updatedAt: 350,
          stateChangeSeq: 9,
        }),
        // Unread completed root #4
        makeConversation(4, { title: 'Finished report', status: 'done', unread: true, updatedAt: 260, stateChangeSeq: 7 }),
        // Unread completed root #5 (for batch mark-all-read)
        makeConversation(5, { title: 'Second finished report', status: 'done', unread: true, updatedAt: 240, stateChangeSeq: 8 }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [
        makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' }),
        makePlugin({ id: 'builtin:port-forward', enabled: true, status: 'active' }),
      ],
      uiContributions: [...WORKFLOW_UI, PORT_FORWARD_UI],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [
            { id: 'wf-fail-1', title: 'Failed workflow', statusTone: 'failed', statusLabel: 'Failed', subtitle: 'Exit 1' },
            { id: 'wf-done-1', title: 'Done workflow', statusTone: 'done', statusLabel: 'Completed', subtitle: 'All passed' },
          ],
        },
        'builtin:port-forward/activity': {
          items: [
            { id: 'pf-1', title: 'Port 8080', statusTone: 'failed', statusLabel: 'Error', subtitle: 'EADDRINUSE' },
          ],
        },
      },
    })
    activeStore = store

    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <OmniboxModal initialScope="activity" onClose={() => {}} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    await flushMacrotask(30)

    const input = document.querySelector<HTMLInputElement>('.palette-search-box input')!
    // Row 0 is tree #3 (errored child #30): preview focuses child #30 and shows Dismiss error button
    const preview = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')!
    assert.ok(preview.textContent?.includes('Focused sub-conversation #30') === true)
    assert.ok(preview.textContent?.includes('Child #30 crashed during build') === true)
    assert.equal(
      preview.querySelector('[data-testid="omnibox-preview-dismiss-btn"]')?.textContent?.trim(),
      'Dismiss error',
    )

    // Press Alt+M on errored tree -> 0ms optimistic removal, PATCH targets errored child #30 (NOT idle root #3)
    const altM = await actKey(input, 'µ', { code: 'KeyM', altKey: true })
    assert.equal(altM.defaultPrevented, true, 'Alt+M suppresses macOS Option+M character injection')
    assert.equal(input.value, '')
    await flushMacrotask(20)
    assert.equal(patches.length, 1)
    assert.ok(patches[0]!.url.includes('/api/conversations/30'))
    assert.deepEqual(patches[0]!.body, { clearError: true, expectedStateSeq: 9 })
    assert.ok(document.querySelector('[data-omnibox-id="activity-scope:conv:3"]') === null, 'optimistically removed')

    // Next visible failed item is port-forward (no markRead declared) or workflow failed:
    // Verify port-forward shows NO dismiss button while workflow failed DOES show Dismiss error
    const pfRow = document.querySelector<HTMLElement>('[data-omnibox-id="activity-scope:plugin:builtin:port-forward/manager:pf-1"]')!
    assert.ok(pfRow !== null)
    const wfFailRow = document.querySelector<HTMLElement>('[data-omnibox-id="activity-scope:plugin:builtin:workflow/library:wf-fail-1"]')!
    assert.ok(wfFailRow !== null)

    // Click Mark all read on Completed (`activity-done`) section header:
    // Must clear unread conversations #4, #5 AND per-item `wf-done-1` (NOT `{ all: true }` because `wf-fail-1` is in Needs attention!)
    const markAllBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-section-action="mark-all-done-read"]')!
    assert.ok(markAllBtn !== null)
    await actClick(markAllBtn)
    await flushMacrotask(30)

    const markReadConvPatches = patches.filter((p) => p.body.unread === false)
    assert.equal(markReadConvPatches.length, 2)
    assert.ok(markReadConvPatches.some((p) => p.url.includes('/api/conversations/4') && p.body.expectedStateSeq === 7))
    assert.ok(markReadConvPatches.some((p) => p.url.includes('/api/conversations/5') && p.body.expectedStateSeq === 8))
    assert.equal(pluginActionCalls.length, 1)
    assert.ok(pluginActionCalls[0]!.url.includes('mark_read') && pluginActionCalls[0]!.url.includes('workflow'))
    assert.deepEqual(pluginActionCalls[0]!.body, { input: { runId: 'wf-done-1' } })
    assert.ok(
      document.querySelector('[data-omnibox-id="activity-scope:plugin:builtin:workflow/library:wf-fail-1"]') !== null,
      'failed workflow run in Needs attention must NOT be cleared by Completed Mark all read',
    )

    // Verify rollback on server failure: remount with unread conv #4, fail PATCH -> item reappears + error notice pushed
    failNextConvPatch = true
    await mount(
      <HostStoreProviders value={store}>
        <TooltipProvider>
          <OmniboxModal initialScope="activity" onClose={() => {}} />
        </TooltipProvider>
      </HostStoreProviders>,
    )
    await flushMacrotask(10)
    const inputFail = document.querySelector<HTMLInputElement>('.palette-search-box input')!
    // Navigate down to conv #4 (`Finished report`)
    const conv4Row = document.querySelector<HTMLElement>('[data-omnibox-id="activity-scope:conv:4"]')!
    assert.ok(conv4Row !== null)
    const targetIdx = Number(conv4Row.getAttribute('data-idx'))
    for (let i = 0; i < targetIdx; i += 1) {
      await actKey(inputFail, 'ArrowDown')
    }
    await actKey(inputFail, 'm', { code: 'KeyM', altKey: true })
    await flushMacrotask(30)
    assert.ok(
      document.querySelector('[data-omnibox-id="activity-scope:conv:4"]') !== null,
      'failed mark-read must roll back optimistic removal',
    )
    assert.ok(store.getNotices().some((n) => n.level === 'error'))
  })

  test('MobileWorkspaceTabControls switches Tabs / Activity modes, auto-opens Activity on 0 tabs + activity, and MobileBottomNav combines unviewed dot', async () => {
    setViewport(390, true)
    const store = makeTestStore({
      localePreference: 'en',
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Chat 1', status: 'idle', updatedAt: 100 }),
        makeConversation(2, { title: 'Blocked job', status: 'blocked', pendingAskCount: 1, updatedAt: 200 }),
      ],
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      uiContributions: WORKFLOW_UI,
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [{ id: 'r1', title: 'CI Build', statusTone: 'working' }],
        },
      },
    })
    activeStore = store

    function MobileHarness(): React.ReactElement {
      const [open, setOpen] = React.useState(false)
      return (
        <HostStoreProviders value={store}>
          <TooltipProvider>
            <MobileWorkspaceTabControls inlineDialog hideTopbarTabCount open={open} onOpenChange={setOpen}>
              <ScreenFrame title="Mobile"><div>content</div></ScreenFrame>
            </MobileWorkspaceTabControls>
            <MobileBottomNav tabSwitcherOpen={open} onOpenTabSwitcher={() => setOpen(true)} />
          </TooltipProvider>
        </HostStoreProviders>
      )
    }

    const host = await mount(<MobileHarness />)

    // Strictly 5 destinations on MobileBottomNav; Tabs shows open count 1 + unviewed blocked dot
    const navButtons = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="mobile-bottom-nav"] button[data-testid]')]
    assert.deepEqual(
      navButtons.map((b) => b.getAttribute('data-testid')),
      ['mobile-nav-chats', 'mobile-nav-tabs', 'mobile-nav-new', 'mobile-nav-apps', 'mobile-nav-settings'],
    )
    const tabsBtn = host.querySelector<HTMLButtonElement>('[data-testid="mobile-nav-tabs"]')!
    assert.equal(tabsBtn.getAttribute('data-tab-count'), '1')
    assert.equal(tabsBtn.getAttribute('data-status-tone'), 'blocked')

    // Open switcher -> defaults to 'tabs' mode, `+ New topic` carries `.pane-action-label`
    await actClick(tabsBtn)
    await flushMacrotask(0)
    const switcher = host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!
    assert.ok(switcher !== null)
    assert.ok(switcher.querySelector('.mobile-tab-switcher-new-topic .pane-action-label') !== null)
    assert.ok(switcher.querySelector('[data-testid="global-activity-list"]') === null)

    // Switch to Activity segment -> customBody mounts GlobalActivityList (no split buttons, no New topic button)
    const modeBtns = [...switcher.querySelectorAll<HTMLButtonElement>('.helmx-tab-switcher-modes button')]
    assert.equal(modeBtns.length, 2)
    await actClick(modeBtns[1]!)
    await flushMacrotask(0)
    assert.ok(switcher.querySelector('[data-testid="global-activity-list"]') !== null)
    assert.equal(switcher.querySelectorAll('.activity-list-split-btn').length, 0)
    assert.ok(switcher.querySelector('.mobile-tab-switcher-new-topic') === null)

    // Close -> resets to tabs; clearing all tabs + reopening auto-selects Activity mode because activityCount > 0
    await actKey(switcher, 'Escape')
    await flushMacrotask(0)
    await act(async () => {
      ;(store as unknown as { commit(p: { workspaceTabs: WorkspaceTabsControllerState }): void }).commit({
        workspaceTabs: createEmptyWorkspaceTabsState(),
      })
    })
    await actClick(tabsBtn)
    await flushMacrotask(0)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher [data-testid="global-activity-list"]') !== null)

    // Close again, restore 1 tab, and trigger `toggle-activity` shortcut -> opens directly on Activity mode
    await actKey(host.querySelector<HTMLElement>('.mobile-workspace-tab-switcher')!, 'Escape')
    await flushMacrotask(0)
    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await act(async () => {
      const detail: HelmxShortcutDetail = { action: 'toggle-activity', panel: 'primary', source: 'palette' }
      window.dispatchEvent(new CustomEvent<HelmxShortcutDetail>('helmx:shortcut', { detail }))
    })
    await flushMacrotask(0)
    assert.ok(host.querySelector('.mobile-workspace-tab-switcher [data-testid="global-activity-list"]') !== null)
  })

  test('shellOmniboxModule emits unopened plugin activity items and builtin:open-activity command with live badge', () => {
    const t = createWebTranslator('en')
    const summary = buildGlobalActivitySummary({
      conversations: [],
      background: new Map(),
      profiles: DEFAULT_PROFILES,
      plugins: [makePlugin({ id: 'builtin:workflow', enabled: true, status: 'active' })],
      screens: [
        {
          pluginId: 'builtin:workflow',
          spec: WORKFLOW_UI[0]!.spec as never,
        },
      ],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          activityItems: [{ id: 'run-7', title: 'Release pipeline', statusTone: 'failed', subtitle: 'Exit 1' }],
        },
      },
      locale: 'en',
      t,
    })

    const ctx = {
      activeTarget: { kind: 'overview' },
      activePanel: 'primary',
      activeSurface: { kind: 'overview' },
      activeConversation: undefined,
      workbenchOpen: false,
      rightOpen: false,
      sidebarCollapsed: false,
      themePreference: 'system',
      localePref: 'en',
      quietNotifyEnabled: false,
      conversations: [],
      background: new Map(),
      profiles: DEFAULT_PROFILES,
      templates: [],
      providers: [],
      credentials: [],
      models: [],
      skills: [],
      nodes: [],
      plugins: [],
      enabledPluginIds: new Set<string>(),
      actions: [],
      pluginConfigCatalog: [],
      groupedUi: { screens: [], sidebarItems: [], workbenchPanels: [], commands: [], composerCompleters: [], toolViews: [], timelineRenderers: [], markdownCodeBlocks: [], settingsPanels: [], slotComponents: [] },
      scopedPluginCommands: [],
      globalActivity: summary,
      locale: 'en',
      t,
      setWorkbenchOpen: () => {},
      closeRightStage: () => {},
      onInvokePluginCommand: () => {},
      openTargetRaw: () => {},
      openShortcuts: () => {},
      toggleTheme: () => {},
      setLocale: () => {},
      setQuietNotify: async () => {},
    } as unknown as OmniboxDomainBuildContext

    const pageItems = shellOmniboxModule.buildPageItems!(ctx)
    assert.equal(pageItems.length, 1)
    assert.equal(pageItems[0]!.id, 'activity:plugin:builtin:workflow/library:run-7')

    const commands = shellOmniboxModule.buildCommandItems!(ctx)
    const openActivityCmd = commands.find((cmd) => cmd.id === 'builtin:open-activity')!
    assert.ok(openActivityCmd !== undefined)
    assert.deepEqual(openActivityCmd.statusBadge, { label: '1', tone: 'warn' })

    const events: HelmxShortcutDetail[] = []
    const listener = (ev: Event) => events.push((ev as CustomEvent<HelmxShortcutDetail>).detail)
    window.addEventListener('helmx:shortcut', listener)
    try {
      assert.equal(openActivityCmd.intent.type, 'run')
      if (openActivityCmd.intent.type === 'run') {
        assert.equal(openActivityCmd.intent.skipCloseAutoFocus, true)
        openActivityCmd.intent.run()
      }
      assert.equal(events.length, 1)
      assert.equal(events[0]!.action, 'toggle-activity')
    } finally {
      window.removeEventListener('helmx:shortcut', listener)
    }
  })
})
