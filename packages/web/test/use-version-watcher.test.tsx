/**
 * 版本感知装配 hook 测试（use-version-watcher.ts）：
 * bootId 触发、clean/dirty 挂起与补刷、visibility/focus 节流、轮询、vite:preloadError 兜底、
 * WebView-safe 刷新阶梯与跨页防循环、卸载清理、HelmxStoreProvider / App / ModalDialog 集成。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, ensureHappyDom, flushMacrotask, mockMatchMedia, mountDomRoot, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin, makeSnapshotFrame } from './helpers/fixtures.js'

ensureHappyDom()

import { makeTestStore, HelmxExternalStoreContext } from './helpers/store.js'
import { controlledEventStream, hangingEventStream, type ControlledEventStream } from './helpers/sse-stream.js'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import type { HelmxStoreValue } from '../src/lib/types.js'
import { useVersionWatcher, type VersionWatcherView } from '../src/shell/use-version-watcher.js'
import {
  FINGERPRINT_RELOAD_GUARD_KEY,
  patchVersionWatchTimings,
  RELOAD_CACHE_BUSTER_PARAM,
  resetVersionWatchTimings,
  versionWatchTimings,
  type VersionReloadLocation,
} from '../src/shell/version-watch-model.js'
import {
  clearComposerDirty, clearConversationFormDirty, setComposerDirty, setConversationFormDirty,
  type ComposerDirtySnapshot,
} from '../src/conversation/composer-dirty.js'
import { useComposerSend, type ComposerSendApi } from '../src/conversation/composer-send.js'
import {
  clearStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/agent-standby/standby-drafts.js'

const CURRENT_ENTRY = '/assets/index-current.js'
const NEW_ENTRY = '/assets/index-newhash.js'
const CLEAN_COMPOSER: ComposerDirtySnapshot = { hasDraftText: false, editingEntry: false, hasAttachments: false, busy: false }
const builtHtml = (src: string) => `<!doctype html><html lang="zh-CN"><head><title>Helmx</title><script type="module" crossorigin src="${src}"></script></head><body><div id="root"></div></body></html>`
const htmlOf = (entry: string) => new Response(builtHtml(entry), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
const installEntry = (src: string) => { document.head.innerHTML = `<script type="module" crossorigin src="${src}"></script>`; return () => { document.head.innerHTML = '' } }
const setVisible = (v: boolean) => { Object.defineProperty(document, 'hidden', { value: !v, configurable: true }); Object.defineProperty(document, 'visibilityState', { value: v ? 'visible' : 'hidden', configurable: true }) }
const dispatchVisibility = (v: boolean) => { setVisible(v); document.dispatchEvent(new Event('visibilitychange')) }
const dispatchPreloadError = (): Event => { const ev = new Event('vite:preloadError', { cancelable: true }); act(() => { window.dispatchEvent(ev) }); return ev }
const flush = (ms = 0) => flushMacrotask(ms)
const actFlush = async (fn: () => void) => { act(fn); await flush() }
const setDirty = (patch?: Partial<ComposerDirtySnapshot>) => actFlush(() => setComposerDirty('watch-test-composer', patch ? { ...CLEAN_COMPOSER, ...patch } : CLEAN_COMPOSER))

const withTimings = <T,>(patch: Partial<typeof versionWatchTimings>, fn: () => Promise<T>): Promise<T> => {
  const orig = { ...versionWatchTimings }
  patchVersionWatchTimings(patch)
  return fn().finally(() => patchVersionWatchTimings(orig))
}

async function withThrowingSessionStorage(fn: () => Promise<void>): Promise<void> {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new DOMException('Storage disabled', 'SecurityError') } })
  try { await fn() } finally {
    if (desc !== undefined) Object.defineProperty(globalThis, 'sessionStorage', desc)
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage
  }
}

const makeStubLocation = (base: { pathname?: string; search?: string; hash?: string } = {}): VersionReloadLocation => ({
  pathname: base.pathname ?? '/', search: base.search ?? '', hash: base.hash ?? '', replace: () => {},
})

async function mountWatcher(
  initialHtml = builtHtml(CURRENT_ENTRY),
  nav: { location?: VersionReloadLocation; initialEntry?: string | null; authenticated?: boolean; plugins?: HelmxStoreValue['plugins']; uiContributions?: HelmxStoreValue['uiContributions'] } = {},
) {
  const fetchCalls: Array<{ url: string; init: RequestInit }> = []
  let buildResponse = (): Response | Promise<Response> => new Response(initialHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  const restoreFetch = stubFetch(async (input, init) => { fetchCalls.push({ url: String(input), init: init ?? {} }); return buildResponse() })

  let reloadCount = 0
  const replaceCalls: string[] = []
  const wrappedLoc = nav.location ? { ...nav.location, replace: (u: string) => { replaceCalls.push(u); nav.location!.replace(u) } } : undefined
  let currentView: VersionWatcherView | null = null
  const Probe = () => {
    currentView = useVersionWatcher({ ...(nav.initialEntry !== undefined ? { initialEntry: nav.initialEntry } : {}), ...(wrappedLoc ? { location: wrappedLoc } : { reload: () => { reloadCount += 1 } }) })
    return null
  }
  const store = makeTestStore({ kernelBootId: null, ...nav })
  const mounted = await mountDomRoot(<HelmxExternalStoreContext.Provider value={store}><Probe /></HelmxExternalStoreContext.Provider>)

  const renderStore = (bootId: string | null, overrides: { activeModal?: HelmxStoreValue['activeModal']; rightStage?: HelmxStoreValue['rightStage'] } = {}) => {
    act(() => {
      store.setKernelBootId(bootId)
      if (overrides.activeModal !== undefined) store.actions.setActiveModal(overrides.activeModal)
      if (overrides.rightStage !== undefined) {
        store.actions.closeRightStage()
        for (const frame of overrides.rightStage.tabs) {
          if (frame.kind === 'conversation') store.actions.openRightConversation(frame.conversationId)
          else if (frame.kind === 'workbench') store.actions.openRightWorkbench({ tab: frame.tab, conversationId: frame.conversationId })
          else if (frame.kind === 'file') store.actions.openFilePreview({ ...frame, mode: 'preview' })
          else if (frame.kind === 'artifact') store.actions.openArtifactPreview({ ...frame, mode: 'preview' })
          else store.actions.openTarget(frame, { split: true })
        }
        if (overrides.rightStage.activeKey !== '') store.actions.activateRightTab(overrides.rightStage.activeKey)
      }
    })
  }

  return {
    renderStore, store: () => store, view: () => currentView!, fetchCalls,
    reloads: () => (wrappedLoc ? replaceCalls.length : reloadCount),
    respond: (builder: () => Response | Promise<Response>) => { buildResponse = builder },
    replaceUrls: () => [...replaceCalls],
    unmount: () => { mounted.unmount(); restoreFetch() },
  }
}

type Harness = Awaited<ReturnType<typeof mountWatcher>>
let harness: Harness | undefined
let entryCleanup: (() => void) | undefined

function cleanupActive(keepGuard = false) {
  harness?.unmount(); harness = undefined
  entryCleanup?.(); entryCleanup = undefined
  if (!keepGuard) { try { sessionStorage.removeItem(FINGERPRINT_RELOAD_GUARD_KEY) } catch { /* noop */ } }
}

async function startProd(initialHtml = builtHtml(CURRENT_ENTRY), nav: Parameters<typeof mountWatcher>[1] = {}, keepGuard = false): Promise<Harness> {
  cleanupActive(keepGuard)
  entryCleanup = installEntry(CURRENT_ENTRY)
  harness = await mountWatcher(initialHtml, nav)
  return harness
}

async function bootUpgrade(h: Harness, nextResp: () => Response | Promise<Response> = () => htmlOf(NEW_ENTRY), overrides?: Parameters<Harness['renderStore']>[1]) {
  h.renderStore('boot-1'); await flush()
  h.respond(nextResp)
  h.renderStore('boot-2', overrides); await flush()
}

describe('use-version-watcher', () => {
  afterEach(() => {
    cleanupActive()
    resetVersionWatchTimings()
    resetSseClientTimings()
    resetStandbyDrafts()
    setComposerDirty('watch-test-composer', CLEAN_COMPOSER)
    clearComposerDirty('watch-composer-instance')
    clearConversationFormDirty('ask-card:conv-5')
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    document.body.innerHTML = ''
    document.head.innerHTML = ''
    setVisible(true)
  })

  test('bootId 基线/变化探测、clean 自动刷新防重复、dev 休眠、500 不误判、在途并发与卸载丢弃', async () => {
    let h = await startProd()
    await flush(); assert.equal(h.fetchCalls.length, 0)
    h.renderStore('boot-1'); await flush(); assert.equal(h.fetchCalls.length, 0)
    h.renderStore('boot-2'); await flush()
    assert.equal(h.fetchCalls.length, 1)
    assert.ok(h.fetchCalls[0]!.url.startsWith('/index.html?helmxv=') && h.fetchCalls[0]!.init.cache === 'no-store' && !h.view().updateAvailable && h.reloads() === 0)

    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-3'); await flush(); assert.ok(h.view().updateAvailable && h.reloads() === 1)
    h.renderStore('boot-4'); await flush(); assert.ok(h.fetchCalls.length === 3 && h.reloads() === 1)

    // Dev entry sleeps
    cleanupActive()
    harness = await mountWatcher()
    harness.renderStore('boot-1'); await flush(); harness.renderStore('boot-2')
    await actFlush(() => { dispatchVisibility(true); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('vite:preloadError')) })
    assert.ok(harness.fetchCalls.length === 0 && !harness.view().updateAvailable && harness.reloads() === 0)

    // 500 failure does not misreport
    h = await startProd()
    await bootUpgrade(h, () => new Response('server error', { status: 500 }))
    assert.ok(h.fetchCalls.length === 1 && !h.view().updateAvailable && h.reloads() === 0)

    // bootId change during in-flight probe re-probes immediately
    h = await startProd()
    h.renderStore('boot-1'); await flush()
    const first = deferred<Response>()
    let call = 0
    h.respond(() => (call++ === 0 ? first.promise : Promise.resolve(htmlOf(NEW_ENTRY))))
    await withTimings({ visibilityThrottleMs: 0, pollIntervalMs: 60_000 }, async () => {
      await actFlush(() => dispatchVisibility(true))
      h.renderStore('boot-2'); await flush(); assert.equal(h.fetchCalls.length, 1)
      await actFlush(() => first.resolve(htmlOf(CURRENT_ENTRY)))
      assert.equal(h.fetchCalls.length, 2)
      assert.ok(h.view().updateAvailable && h.reloads() === 1)
    })

    // Unmount discards in-flight probe
    h = await startProd()
    const inflight = deferred<Response>()
    h.respond(() => inflight.promise)
    await withTimings({ visibilityThrottleMs: 0, pollIntervalMs: 60_000 }, async () => {
      await actFlush(() => dispatchVisibility(true))
      h.unmount()
      await actFlush(() => inflight.resolve(htmlOf(NEW_ENTRY)))
      assert.ok(h.reloads() === 0 && !h.view().updateAvailable)
    })
  })

  test('脏态挂起与自动补刷：Composer 草稿/编辑、待命草稿、弹窗组合、非Composer表单与 useComposerSend 桥接', async () => {
    let h = await startProd()
    await setDirty({ hasDraftText: true })
    await bootUpgrade(h)
    assert.ok(h.view().updateAvailable && h.view().deferReason === 'draft' && h.reloads() === 0)
    await setDirty({ hasDraftText: true, editingEntry: true }); assert.equal(h.reloads(), 0)
    await setDirty(); assert.equal(h.reloads(), 1)

    // Standby draft
    h = await startProd()
    const key = standbyDraftKey({ panel: 'primary', profileId: 'p1' })
    await actFlush(() => updateStandbyDraft(key, { text: '未发送的首条消息' }))
    await bootUpgrade(h); assert.ok(h.view().deferReason === 'background-draft' && h.reloads() === 0)
    await actFlush(() => h.store().actions.openTarget({ kind: 'agent', profileId: 'p1' }))
    assert.ok(h.view().deferReason === 'draft' && h.reloads() === 0)
    await actFlush(() => clearStandbyDraft(key)); assert.equal(h.reloads(), 1)

    // Modal & draft+modal combinations
    h = await startProd()
    await bootUpgrade(h, () => htmlOf(NEW_ENTRY), { activeModal: { kind: 'artifact-preview', artifactId: 'art-1', conversationId: 1 } })
    assert.ok(h.view().deferReason === 'modal' && h.reloads() === 0)
    h.renderStore('boot-2', { activeModal: null }); await flush()
    assert.ok(h.view().deferReason === null && h.reloads() === 1)

    h = await startProd()
    await setDirty({ hasDraftText: true })
    await bootUpgrade(h, () => htmlOf(NEW_ENTRY), { activeModal: { kind: 'command-palette' } })
    assert.ok(h.view().deferReason === 'draft-and-modal' && h.reloads() === 0)
    h.renderStore('boot-2', { activeModal: null }); await flush(); assert.ok(h.view().deferReason === 'draft' && h.reloads() === 0)
    await setDirty(); assert.equal(h.reloads(), 1)

    // Non-composer form dirty (AskCard)
    h = await startProd()
    await actFlush(() => { h.store().actions.openTarget({ kind: 'conversation', conversationId: 5 }); setConversationFormDirty('ask-card:conv-5', true, 5) })
    await bootUpgrade(h); assert.ok(h.view().deferReason === 'draft' && h.reloads() === 0)
    await actFlush(() => clearConversationFormDirty('ask-card:conv-5'))
    assert.ok(h.view().deferReason === null && h.reloads() === 1)

    // Real useComposerSend mount/unmount bridge
    h = await startProd()
    const hostConv = makeConversation(7, { title: '桥接测试会话', cwd: '/tmp', model: 'faux/faux-1', thinkingLevel: 'off', completionSeq: 0, createdAt: 1, updatedAt: 1 })
    let sendApi: ComposerSendApi | null = null
    const ComposerSendHost = () => {
      const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
      sendApi = useComposerSend({ confirmGroupChange: async () => false, conversation: hostConv, prefill: null, textareaRef, slashPluginCommands: [], envConfigurable: false, working: false, dirtyKey: 'watch-composer-instance' })
      return null
    }
    const cm = await mountDomRoot(<HelmxExternalStoreContext.Provider value={makeTestStore({})}><ComposerSendHost /></HelmxExternalStoreContext.Provider>)
    assert.equal(h.view().deferReason, null)
    await actFlush(() => sendApi!.setDraftState('未发送的草稿')); assert.equal(h.view().deferReason, 'background-draft')
    await actFlush(() => h.store().actions.openTarget({ kind: 'conversation', conversationId: hostConv.id })); assert.equal(h.view().deferReason, 'draft')
    await bootUpgrade(h); assert.ok(h.view().updateAvailable && h.reloads() === 0)
    cm.unmount(); await flush(); assert.equal(h.reloads(), 1)
  })

  test('焦点保护自愈：预设值/编辑/还原、隐藏/卸载、受管 IME、contenteditable、分屏/窄屏收起与多文档脏标签', async () => {
    // 1) Input preset focus -> edit -> revert
    let h = await startProd()
    const inp1 = document.createElement('input'); inp1.value = 'preset'; document.body.appendChild(inp1)
    h.renderStore('boot-1'); await flush(); h.respond(() => htmlOf(NEW_ENTRY))
    await actFlush(() => inp1.focus()); assert.equal(h.view().deferReason, null)
    await actFlush(() => { inp1.value = 'preset edited'; inp1.dispatchEvent(new Event('input', { bubbles: true })) })
    assert.equal(h.view().deferReason, 'draft')
    h.renderStore('boot-2'); await flush(); assert.equal(h.reloads(), 0)
    await actFlush(() => { inp1.value = 'preset'; inp1.dispatchEvent(new Event('input', { bubbles: true })) })
    assert.ok(h.view().deferReason === null && h.reloads() === 1)
    inp1.remove()

    // 2) Hidden via display:none & removed from DOM self-heal
    for (const mode of ['hide', 'remove'] as const) {
      h = await startProd()
      const wrap = document.createElement('div'); const inp = document.createElement('input')
      wrap.appendChild(inp); document.body.appendChild(wrap)
      h.renderStore('boot-1'); await flush(); h.respond(() => htmlOf(NEW_ENTRY))
      await actFlush(() => { inp.focus(); inp.value = 'unsaved'; inp.dispatchEvent(new Event('input', { bubbles: true })) })
      h.renderStore('boot-2'); await flush(); assert.ok(h.view().deferReason === 'draft' && h.reloads() === 0)
      act(() => { if (mode === 'hide') wrap.style.display = 'none'; else inp.remove() })
      await waitForCondition(() => h.view().deferReason === null)
      assert.equal(h.reloads(), 1)
      wrap.remove()
    }

    // 3) Managed textarea IME only & managed vs unmanaged contenteditable
    h = await startProd()
    const ta = document.createElement('textarea'); ta.setAttribute('data-composer-draft-managed', 'true'); document.body.appendChild(ta)
    h.renderStore('boot-1'); await flush(); h.respond(() => htmlOf(NEW_ENTRY))
    await actFlush(() => ta.focus()); assert.equal(h.view().deferReason, null)
    await actFlush(() => ta.dispatchEvent(new Event('compositionstart', { bubbles: true }))); assert.equal(h.view().deferReason, 'draft')
    h.renderStore('boot-2'); await flush(); assert.equal(h.reloads(), 0)
    await actFlush(() => ta.dispatchEvent(new Event('compositionend', { bubbles: true })))
    assert.ok(h.view().deferReason === null && h.reloads() === 1)
    ta.remove()

    h = await startProd()
    const mCe = document.createElement('div'); mCe.setAttribute('contenteditable', 'true'); mCe.setAttribute('data-composer-draft-managed', 'true'); mCe.tabIndex = 0
    const uCe = document.createElement('div'); uCe.setAttribute('contenteditable', 'true'); uCe.tabIndex = 0; uCe.textContent = 'initial'
    document.body.append(mCe, uCe)
    h.renderStore('boot-1'); await flush(); h.respond(() => htmlOf(NEW_ENTRY))
    await actFlush(() => mCe.focus()); assert.equal(h.view().deferReason, null)
    await actFlush(() => uCe.focus()); assert.equal(h.view().deferReason, null)
    await actFlush(() => { uCe.textContent = 'initial edited'; uCe.dispatchEvent(new Event('input', { bubbles: true })) })
    assert.equal(h.view().deferReason, 'draft')
    h.renderStore('boot-2'); await flush(); assert.equal(h.reloads(), 0)
    await actFlush(() => uCe.blur()); assert.ok(h.view().deferReason === null && h.reloads() === 1)
    mCe.remove(); uCe.remove()

    // 4) Split/drawer draft visibility & collapsed narrow rightStage
    h = await startProd()
    await actFlush(() => setComposerDirty('watch-composer-instance', { ...CLEAN_COMPOSER, hasDraftText: true }, 9))
    await bootUpgrade(h, () => htmlOf(NEW_ENTRY), { activeModal: { kind: 'command-palette' } })
    assert.equal(h.view().deferReason, 'background-draft-and-modal')
    let inline = false
    const mm = mockMatchMedia((q) => (inline ? q === '(min-width: 1024px)' : false))
    try {
      const rs = { tabs: [{ kind: 'conversation' as const, conversationId: 9 }], activeKey: 'c:9', mru: ['c:9'] }
      h.renderStore('boot-2', { activeModal: null, rightStage: rs }); await flush(); assert.equal(h.view().deferReason, 'draft-and-modal')
      inline = true
      h.renderStore('boot-2', { activeModal: null, rightStage: rs }); await flush(); assert.equal(h.view().deferReason, 'draft')
    } finally { mm.restore() }
    await actFlush(() => clearComposerDirty('watch-composer-instance')); assert.equal(h.reloads(), 1)

    const mmNarrow = mockMatchMedia(() => false)
    try {
      h = await startProd()
      h.renderStore('boot-1', { rightStage: { tabs: [{ kind: 'conversation', conversationId: 9 }], activeKey: 'c:9', mru: ['c:9'] } })
      await flush(); h.respond(() => htmlOf(NEW_ENTRY)); h.renderStore('boot-2'); await flush()
      assert.ok(h.view().deferReason === 'modal' && h.reloads() === 0)
      await actFlush(() => h.store().actions.collapseRightStage())
      assert.ok(h.store().getRightStage().tabs.length === 1 && !h.store().getRightOpen() && h.view().deferReason === null && h.reloads() === 1)
    } finally { mmNarrow.restore() }

    // 5) Multi-doc primary tab + rightStage maximized & collapsed dirty tracking
    const mmWide = mockMatchMedia((q) => q === '(min-width: 1024px)')
    try {
      h = await startProd(undefined, {
        authenticated: true,
        plugins: [makePlugin({ id: 'notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' })],
        uiContributions: [{ pluginId: 'notes', surface: 'screen', spec: { id: 'notes', label: { en: 'Notes', 'zh-CN': '笔记' }, workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path'], titleParam: 'path' }, client: { module: 'client.tsx', export: 'NotesScreen' } } }],
      })
      await actFlush(() => h.store().actions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'notes', params: { path: 'a.md' } }))
      const pKey = h.store().getWorkspaceTabs().strip.activeKey
      assert.ok(pKey !== '')
      await actFlush(() => h.store().setWorkspaceTabDynamicMeta(pKey, { dirty: true }))
      await bootUpgrade(h); assert.ok(h.view().deferReason === 'draft' && h.reloads() === 0)
      await actFlush(() => { h.store().actions.openRightWorkbench({ tab: 'plugin:plan/plan', conversationId: 1 }); h.store().actions.toggleRightMaximized() })
      assert.equal(h.view().deferReason, 'background-draft')
      const rightKey = h.store().getRightStage().activeKey
      await actFlush(() => h.store().setWorkspaceTabDynamicMeta(rightKey, { dirty: true }, 'split')); assert.equal(h.view().deferReason, 'draft')
      await actFlush(() => { h.store().setWorkspaceTabDynamicMeta(pKey, { dirty: false }); h.store().actions.collapseRightStage() })
      assert.ok(h.view().deferReason === 'background-draft' && h.reloads() === 0)
      await actFlush(() => h.store().setWorkspaceTabDynamicMeta(rightKey, null, 'split')); assert.ok(h.view().deferReason === null && h.reloads() === 1)
    } finally { mmWide.restore() }
  })

  test('visibility/focus 节流、周期轮询、卸载清理、vite:preloadError 全场景与 CSS 指纹变更', async () => {
    let h = await startProd()
    await withTimings({ visibilityThrottleMs: 30, pollIntervalMs: 60_000 }, async () => {
      await actFlush(() => dispatchVisibility(false)); assert.equal(h.fetchCalls.length, 0)
      await actFlush(() => dispatchVisibility(true)); assert.equal(h.fetchCalls.length, 1)
      await actFlush(() => { dispatchVisibility(true); window.dispatchEvent(new Event('focus')) }); assert.equal(h.fetchCalls.length, 1)
      await flush(45)
      await actFlush(() => window.dispatchEvent(new Event('focus'))); assert.equal(h.fetchCalls.length, 2)
    })

    await withTimings({ pollIntervalMs: 15, visibilityThrottleMs: 0 }, async () => {
      h = await startProd()
      await waitForCondition(() => h.fetchCalls.length >= 2)
      const beforeHidden = h.fetchCalls.length
      act(() => dispatchVisibility(false)); await flush(45); assert.equal(h.fetchCalls.length, beforeHidden)
      act(() => dispatchVisibility(true)); await waitForCondition(() => h.fetchCalls.length > beforeHidden)
      h.unmount()
      const frozen = h.fetchCalls.length
      await flush(45)
      act(() => { dispatchVisibility(true); window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('vite:preloadError')) })
      await flush(25); assert.ok(h.fetchCalls.length === frozen && h.reloads() === 0)
    })

    // vite:preloadError matrix
    h = await startProd(builtHtml(CURRENT_ENTRY))
    h.renderStore('boot-1'); await flush()
    const ev = dispatchPreloadError(); await flush()
    assert.ok(ev.defaultPrevented && h.fetchCalls.length === 1 && h.reloads() === 0 && !h.view().updateAvailable && h.view().preloadError && h.store().getNotices()[0]?.level === 'warning')
    await actFlush(() => h.view().clearPreloadError()); assert.equal(h.view().preloadError, false)
    h.respond(() => new Response('offline', { status: 503 }))
    dispatchPreloadError(); await flush(); assert.ok(h.reloads() === 0 && !h.view().updateAvailable && h.view().preloadError)
    h.respond(() => htmlOf(NEW_ENTRY))
    dispatchPreloadError(); await flush(); assert.ok(!h.view().preloadError && h.view().updateAvailable && h.reloads() === 1)

    h = await startProd(builtHtml(NEW_ENTRY))
    await setDirty({ hasAttachments: true })
    dispatchPreloadError(); await flush()
    assert.ok(h.view().updateAvailable && h.view().deferReason === 'draft' && !h.view().preloadError && h.reloads() === 0)
    await setDirty(); assert.equal(h.reloads(), 1)
    dispatchPreloadError(); await flush(); assert.equal(h.reloads(), 1)

    h = await startProd(builtHtml(NEW_ENTRY))
    await withThrowingSessionStorage(async () => { dispatchPreloadError(); await flush(); assert.ok(h.reloads() === 0 && h.view().updateAvailable) })

    // CSS-only change with pre-captured initialEntry ignores runtime link
    cleanupActive()
    const cssHtml = (css: string) => `<!doctype html><html><head><script type="module" crossorigin src="${CURRENT_ENTRY}"></script><link rel="stylesheet" crossorigin href="${css}"></head><body></body></html>`
    document.head.innerHTML = `<script type="module" crossorigin src="${CURRENT_ENTRY}"></script><link rel="stylesheet" crossorigin href="/assets/index-css-v1.css">`
    entryCleanup = () => { document.head.innerHTML = '' }
    const runtimeLink = document.createElement('link'); runtimeLink.setAttribute('rel', 'stylesheet'); runtimeLink.setAttribute('href', '/assets/LazyChunk-999.css')
    document.head.appendChild(runtimeLink)
    h = await mountWatcher(cssHtml('/assets/index-css-v1.css'), { initialEntry: `${CURRENT_ENTRY}|/assets/index-css-v1.css` })
    harness = h
    h.renderStore('boot-1'); await flush()
    await actFlush(() => h.view().probeNow()); assert.ok(!h.view().updateAvailable && h.reloads() === 0)
    h.respond(() => new Response(cssHtml('/assets/index-css-v2.css'), { status: 200, headers: { 'content-type': 'text/html' } }))
    await actFlush(() => h.view().probeNow()); assert.ok(h.view().updateAvailable && h.reloads() === 1)
  })

  test('WebView-safe 刷新阶梯、手动覆盖、脏态取消升级与跨页防循环（含 storage 不可用 fail-closed）', async () => {
    let h = await startProd()
    await bootUpgrade(h); assert.equal(h.reloads(), 1)
    await actFlush(() => h.view().reloadNow()); assert.equal(h.reloads(), 2)
    await actFlush(() => h.view().reloadNow()); assert.equal(h.reloads(), 3)

    h = await startProd(builtHtml(CURRENT_ENTRY), { location: makeStubLocation({ pathname: '/', search: '?x=1', hash: '#/c/7' }) })
    await withTimings({ reloadEscalateMs: 20 }, async () => {
      await bootUpgrade(h); assert.deepEqual(h.replaceUrls(), ['/?x=1#/c/7'])
      await waitForCondition(() => h.reloads() === 2)
      assert.ok(new RegExp(`[?]x=1&${RELOAD_CACHE_BUSTER_PARAM}=`).test(h.replaceUrls()[1]!) && h.replaceUrls()[1]!.endsWith('#/c/7'))
      await flush(45); assert.equal(h.reloads(), 2)
      await actFlush(() => h.view().reloadNow())
      assert.ok(h.reloads() === 3 && h.replaceUrls()[2]!.match(new RegExp(`${RELOAD_CACHE_BUSTER_PARAM}=`, 'g'))?.length === 1 && h.replaceUrls()[2]!.endsWith('#/c/7'))
    })

    h = await startProd(builtHtml(CURRENT_ENTRY), { location: makeStubLocation({ hash: '#/c/3' }) })
    await withTimings({ reloadEscalateMs: 40 }, async () => {
      await bootUpgrade(h)
      await actFlush(() => h.view().reloadNow())
      assert.ok(h.reloads() === 2 && new RegExp(`${RELOAD_CACHE_BUSTER_PARAM}=`).test(h.replaceUrls()[1]!))
      await flush(70); assert.ok(h.reloads() === 2 && h.view().updateAvailable)
    })

    h = await startProd(builtHtml(CURRENT_ENTRY), { location: makeStubLocation({ hash: '#/c/9' }) })
    await withTimings({ reloadEscalateMs: 25 }, async () => {
      await bootUpgrade(h)
      act(() => setComposerDirty('watch-test-composer', { ...CLEAN_COMPOSER, hasDraftText: true }))
      await flush(50); assert.equal(h.reloads(), 1)
      await setDirty(); assert.equal(h.reloads(), 1)
      await actFlush(() => h.view().reloadNow()); assert.equal(h.reloads(), 2)
    })

    // Cross-page loop guard & fail-closed throwing storage
    sessionStorage.setItem(FINGERPRINT_RELOAD_GUARD_KEY, NEW_ENTRY)
    h = await startProd(builtHtml(CURRENT_ENTRY), {}, true)
    await bootUpgrade(h); assert.ok(h.view().updateAvailable && h.reloads() === 0)
    await actFlush(() => h.view().reloadNow()); assert.equal(h.reloads(), 1)

    h = await startProd()
    h.renderStore('boot-1'); await flush(); h.respond(() => htmlOf(NEW_ENTRY))
    await withThrowingSessionStorage(async () => {
      h.renderStore('boot-2'); await flush(); assert.ok(h.view().updateAvailable && h.reloads() === 0)
      const inp = document.createElement('input'); document.body.appendChild(inp)
      act(() => { inp.focus(); inp.value = 'dirty'; inp.dispatchEvent(new Event('input', { bubbles: true })) })
      await actFlush(() => inp.blur()); assert.equal(h.reloads(), 0); inp.remove()
      await actFlush(() => h.view().reloadNow()); assert.equal(h.reloads(), 1)
    })
  })

  test('HelmxStoreProvider bootId 推进、App 版本横幅集成与 ModalDialog 本地化/挂起集成', async () => {
    const [{ HelmxStoreProvider }, { useHelmxStore }] = await Promise.all([import('../src/lib/HelmxStoreProvider.js'), import('../src/lib/store-context.js')])
    const snap = (bootId: string) => makeSnapshotFrame({ bootId, seq: 1, conversations: [makeConversation(1, { title: 'c1', cwd: '/tmp', model: 'm', completionSeq: 0, createdAt: 1, updatedAt: 1 })] })
    const liveHandles: ControlledEventStream[] = []
    let streamCount = 0
    let observedBootId: string | null = null
    const Probe = () => { observedBootId = useHelmxStore().kernelBootId ?? null; return null }
    patchSseClientTimings({ reconnectBaseMs: 15, reconnectCapMs: 60, reconnectJitterMs: 5 })
    try {
      await withFetchStub(async (input, init) => {
        const path = String(input)
        if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
        if (path === '/api/events' || path.startsWith('/api/events?')) {
          const handle = controlledEventStream(init?.signal ?? null)
          liveHandles.push(handle)
          handle.send(snap(++streamCount === 1 ? 'boot-1' : 'boot-2'))
          return new Response(handle.stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return jsonOk([])
      }, async () => {
        await withMountedRoot(<HelmxStoreProvider><Probe /></HelmxStoreProvider>, async () => {
          await waitForCondition(() => observedBootId === 'boot-1', 15_000, 2)
          await act(async () => liveHandles[0]!.end())
          await waitForCondition(() => observedBootId === 'boot-2', 15_000, 2)
        })
      })
    } finally { for (const lh of liveHandles) lh.end(); resetSseClientTimings() }

    // App version banner integration
    const { App } = await import('../src/App.js')
    entryCleanup = installEntry(CURRENT_ENTRY)
    const origReplace = window.location.replace.bind(window.location)
    const replacedUrls: string[] = []
    Object.defineProperty(window.location, 'replace', { configurable: true, value: (u: string) => replacedUrls.push(String(u)) })
    let indexHtml = builtHtml(CURRENT_ENTRY)
    try {
      await withFetchStub(async (input, init) => {
        const url = String(input)
        if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
        if (url.startsWith('/index.html')) return new Response(indexHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
        if (url === '/api/events' || url.startsWith('/api/events?')) {
          return new Response(hangingEventStream((send) => send(new TextEncoder().encode(makeSnapshotFrame({ bootId: 'boot-1', seq: 1 }))), { signal: init?.signal }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return jsonOk([])
      }, async () => {
        await setDirty({ hasDraftText: true })
        await withMountedRoot(<App />, async ({ host }) => {
          await waitForCondition(() => host.querySelector('.helmx-shell') !== null)
          dispatchPreloadError()
          await waitForCondition(() => host.querySelector('.toast-overlay') !== null)
          assert.ok(host.querySelector('[data-notice="version"]') === null && replacedUrls.length === 0)
          indexHtml = builtHtml(NEW_ENTRY)
          dispatchPreloadError()
          await waitForCondition(() => host.querySelector('[data-notice="version"]') !== null)
          const btn = host.querySelector<HTMLButtonElement>('[data-notice="version"] button[type="button"]')!
          assert.ok(btn?.textContent?.includes('Refresh now'))
          await actClick(btn); await flush(); assert.equal(replacedUrls.length, 1)
        })
      })
    } finally { Object.defineProperty(window.location, 'replace', { configurable: true, value: origReplace }); await setDirty(); cleanupActive() }

    // ModalDialog defer + en/zh-CN preloadError localization without duplicate listener
    const { ModalDialog } = await import('@helmx/ui')
    entryCleanup = installEntry(CURRENT_ENTRY)
    let html = builtHtml(CURRENT_ENTRY)
    let reloadCount = 0
    const latestView: { current: VersionWatcherView | null } = { current: null }
    const store = makeTestStore({ kernelBootId: 'boot-1', locale: 'en' })
    let addPreloadListeners = 0
    const origAdd = window.addEventListener.bind(window)
    window.addEventListener = ((type: string, l: EventListenerOrEventListenerObject, o?: boolean | AddEventListenerOptions) => {
      if (type === 'vite:preloadError') addPreloadListeners += 1
      return origAdd(type, l, o)
    }) as typeof window.addEventListener
    const DrawerProbe = ({ drawerOpen }: { drawerOpen: boolean }) => {
      latestView.current = useVersionWatcher({ reload: () => { reloadCount += 1 } })
      return <ModalDialog open={drawerOpen} onClose={() => {}} title="Settings Drawer"><span>Drawer form</span></ModalDialog>
    }
    const tree = (open: boolean) => <HelmxExternalStoreContext.Provider value={store}><DrawerProbe drawerOpen={open} /></HelmxExternalStoreContext.Provider>
    try {
      await withFetchStub(async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }), async () => {
        await withMountedRoot(tree(false), async ({ rerender }) => {
          assert.equal(addPreloadListeners, 1)
          dispatchPreloadError()
          await waitForCondition(() => store.getNotices().length === 1)
          assert.ok(store.getNotices()[0]!.title === 'Failed to load view module' && store.getNotices()[0]!.body?.includes('Network connection interrupted'))
          await actFlush(() => store.setLocale('zh-CN')); assert.equal(addPreloadListeners, 1)
          dispatchPreloadError()
          await waitForCondition(() => store.getNotices().length === 2)
          assert.ok(store.getNotices()[1]!.title === '视图模块加载失败' && store.getNotices()[1]!.body?.includes('当前会话已保留'))
          await rerender(tree(true))
          html = builtHtml(NEW_ENTRY); dispatchPreloadError()
          await waitForCondition(() => latestView.current?.updateAvailable === true)
          assert.ok(latestView.current?.deferReason === 'modal' && reloadCount === 0)
          await rerender(tree(false))
          await waitForCondition(() => reloadCount === 1)
          assert.equal(latestView.current?.deferReason, null)
        })
      })
    } finally { window.addEventListener = origAdd }
  })
})
