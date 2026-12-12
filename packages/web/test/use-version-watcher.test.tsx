/**
 * 版本感知装配 hook 测试（use-version-watcher.ts）：
 * bootId 首次/变化触发、clean 自动刷新与 dirty 挂起/补刷、visibility/focus
 * 5s 节流、hidden/visible 轮询行为、vite:preloadError 兜底、WebView-safe
 * 刷新导航阶梯、卸载后 listener/timer 清理、HelmxStoreProvider / App / DetailDrawer 集成。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import {
  actClick,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  waitForCondition,
  withMountedRoot,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame } from './helpers/fixtures.js'

ensureHappyDom()

import { makeTestStore, HelmxExternalStoreContext } from './helpers/store.js'
import { controlledEventStream, hangingEventStream, type ControlledEventStream } from './helpers/sse-stream.js'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import type { HelmxStoreValue } from '../src/lib/types.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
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
  clearComposerDirty,
  clearConversationFormDirty,
  setComposerDirty,
  setConversationFormDirty,
  type ComposerDirtySnapshot,
} from '../src/conversation/composer-dirty.js'
import { resetRightStageDirty, setRightStageTabDirty } from '../src/conversation/right-stage-dirty.js'
import { useComposerSend, type ComposerSendApi } from '../src/conversation/composer-send.js'
import {
  clearStandbyDraft,
  resetStandbyDrafts,
  standbyDraftKey,
  updateStandbyDraft,
} from '../src/conversation/standby-model.js'

const CURRENT_ENTRY = '/assets/index-current.js'
const NEW_ENTRY = '/assets/index-newhash.js'

const builtIndexHtml = (src: string): string =>
  `<!doctype html><html lang="zh-CN"><head><title>Helmx</title>` +
  `<script type="module" crossorigin src="${src}"></script></head><body><div id="root"></div></body></html>`

const htmlOf = (entry: string): Response =>
  new Response(builtIndexHtml(entry), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })

const installProductionEntry = (src: string): (() => void) => {
  document.head.innerHTML = `<script type="module" crossorigin src="${src}"></script>`
  return () => {
    document.head.innerHTML = ''
  }
}

const setVisible = (visible: boolean): void => {
  Object.defineProperty(document, 'hidden', { value: !visible, configurable: true })
  Object.defineProperty(document, 'visibilityState', { value: visible ? 'visible' : 'hidden', configurable: true })
}

const dispatchVisibility = (visible: boolean): void => {
  setVisible(visible)
  document.dispatchEvent(new Event('visibilitychange'))
}

const dispatchPreloadError = (): Event => {
  const ev = new Event('vite:preloadError', { cancelable: true })
  act(() => { window.dispatchEvent(ev) })
  return ev
}

const CLEAN_COMPOSER: ComposerDirtySnapshot = {
  hasDraftText: false,
  editingEntry: false,
  hasAttachments: false,
  busy: false,
}

interface Harness {
  renderStore: (
    bootId: string | null,
    overrides?: { activeModal?: HelmxStoreValue['activeModal']; rightStage?: HelmxStoreValue['rightStage'] },
  ) => void
  store: () => HelmxExternalStore
  view: () => VersionWatcherView
  fetchCalls: Array<{ url: string; init: RequestInit }>
  reloads: () => number
  respond: (builder: () => Response | Promise<Response>) => void
  replaceUrls: () => string[]
  unmount: () => void
}

function makeStubLocation(base: { pathname?: string; search?: string; hash?: string }): {
  location: VersionReloadLocation
  replaceUrls: string[]
} {
  const replaceUrls: string[] = []
  return {
    location: {
      pathname: base.pathname ?? '/',
      search: base.search ?? '',
      hash: base.hash ?? '',
      replace: (url: string) => { replaceUrls.push(url) },
    },
    replaceUrls,
  }
}

async function mountWatcher(
  initialHtml = builtIndexHtml(CURRENT_ENTRY),
  nav: {
    location?: VersionReloadLocation
    initialEntry?: string | null
    authenticated?: boolean
    plugins?: HelmxStoreValue['plugins']
    uiContributions?: HelmxStoreValue['uiContributions']
  } = {},
): Promise<Harness> {
  const fetchCalls: Array<{ url: string; init: RequestInit }> = []
  let buildResponse = (): Response | Promise<Response> =>
    new Response(initialHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  const restoreFetch = stubFetch(async (input, init) => {
    fetchCalls.push({ url: String(input), init: init ?? {} })
    return buildResponse()
  })

  let reloadCount = 0
  const replaceCalls: string[] = []
  const navLocation = nav.location
  const wrappedLocation: VersionReloadLocation | undefined =
    navLocation === undefined
      ? undefined
      : {
          pathname: navLocation.pathname,
          search: navLocation.search,
          hash: navLocation.hash,
          replace: (url: string) => {
            replaceCalls.push(url)
            navLocation.replace(url)
          },
        }
  let currentView: VersionWatcherView | null = null
  const WatcherProbe = (): React.ReactNode => {
    currentView = useVersionWatcher({
      ...(nav.initialEntry !== undefined ? { initialEntry: nav.initialEntry } : {}),
      ...(wrappedLocation !== undefined ? { location: wrappedLocation } : { reload: () => { reloadCount += 1 } }),
    })
    return null
  }
  const store = makeTestStore({
    kernelBootId: null,
    ...(nav.authenticated !== undefined ? { authenticated: nav.authenticated } : {}),
    ...(nav.plugins !== undefined ? { plugins: nav.plugins } : {}),
    ...(nav.uiContributions !== undefined ? { uiContributions: nav.uiContributions } : {}),
  })
  const mounted: MountedDomRoot = await mountDomRoot(
    <HelmxExternalStoreContext.Provider value={store}>
      <WatcherProbe />
    </HelmxExternalStoreContext.Provider>,
  )

  const renderStore: Harness['renderStore'] = (bootId, overrides = {}) => {
    const { activeModal, rightStage } = overrides
    act(() => {
      store.setKernelBootId(bootId)
      if (activeModal !== undefined) store.actions.setActiveModal(activeModal)
      if (rightStage !== undefined) {
        store.actions.closeRightStage()
        for (const frame of rightStage.tabs) {
          if (frame.kind === 'conversation') store.actions.openRightConversation(frame.conversationId)
          else if (frame.kind === 'workbench') store.actions.openRightWorkbench({ tab: frame.tab,
            conversationId: frame.conversationId })
          else if (frame.kind === 'file') store.actions.openFilePreview(frame)
          else if (frame.kind === 'artifact') store.actions.openArtifactPreview(frame)
          else store.actions.openTarget(frame, { split: true })
        }
        if (rightStage.activeKey !== '') store.actions.activateRightTab(rightStage.activeKey)
      }
    })
  }

  return {
    renderStore,
    store: () => store,
    view: () => currentView!,
    fetchCalls,
    reloads: () => (wrappedLocation !== undefined ? replaceCalls.length : reloadCount),
    respond: (builder) => { buildResponse = builder },
    replaceUrls: () => [...replaceCalls],
    unmount: () => {
      mounted.unmount()
      restoreFetch()
    },
  }
}

const flush = (ms = 0): Promise<void> => flushMacrotask(ms)

const withTimings = <T,>(patch: Partial<typeof versionWatchTimings>, fn: () => Promise<T>): Promise<T> => {
  const original = { ...versionWatchTimings }
  patchVersionWatchTimings(patch)
  return fn().finally(() => patchVersionWatchTimings(original))
}

async function withThrowingSessionStorage(fn: () => Promise<void>): Promise<void> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    get() {
      throw new DOMException('Storage disabled', 'SecurityError')
    },
  })
  try {
    await fn()
  } finally {
    if (descriptor !== undefined) Object.defineProperty(globalThis, 'sessionStorage', descriptor)
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage
  }
}

function mockMatchMedia(matchesFn: (query: string) => boolean): () => void {
  const orig = window.matchMedia
  window.matchMedia = ((query: string) => ({
    matches: matchesFn(query),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
  return () => { window.matchMedia = orig }
}

let harness: Harness | undefined
let entryCleanup: (() => void) | undefined

async function startProdWatcher(
  initialHtml = builtIndexHtml(CURRENT_ENTRY),
  nav: Parameters<typeof mountWatcher>[1] = {},
): Promise<Harness> {
  entryCleanup = installProductionEntry(CURRENT_ENTRY)
  harness = await mountWatcher(initialHtml, nav)
  return harness
}

describe('use-version-watcher', () => {
  afterEach(() => {
    harness?.unmount()
    harness = undefined
    entryCleanup?.()
    entryCleanup = undefined
    resetVersionWatchTimings()
    resetSseClientTimings()
    resetStandbyDrafts()
    setComposerDirty('watch-test-composer', CLEAN_COMPOSER)
    clearComposerDirty('watch-composer-instance')
    try { sessionStorage.removeItem(FINGERPRINT_RELOAD_GUARD_KEY) } catch { /* noop */ }
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    document.body.innerHTML = ''
    document.head.innerHTML = ''
    setVisible(true)
  })

  test('bootId 首次快照只建基线不探测；之后变化立即探测且指纹未变不刷新', async () => {
    const h = await startProdWatcher()
    await flush()
    assert.equal(h.fetchCalls.length, 0)

    h.renderStore('boot-1')
    await flush()
    assert.equal(h.fetchCalls.length, 0)

    h.renderStore('boot-2')
    await flush()
    assert.equal(h.fetchCalls.length, 1)
    assert.match(h.fetchCalls[0]!.url, /^\/index\.html\?helmxv=/)
    assert.equal(h.fetchCalls[0]!.init.cache, 'no-store')
    assert.equal(h.view().updateAvailable, false)
    assert.equal(h.reloads(), 0)
  })

  test('bootId 变化后探测到新入口：clean 状态自动 reload 一次，后续探测不重复刷新', async () => {
    const h = await startProdWatcher()
    h.renderStore('boot-1')
    await flush()

    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.reloads(), 1)

    h.renderStore('boot-3')
    await flush()
    assert.equal(h.fetchCalls.length, 2)
    assert.equal(h.reloads(), 1)
  })

  test('dev 入口（无 /assets/ module script）整体休眠：任何触发都不探测不刷新', async () => {
    harness = await mountWatcher()
    const h = harness
    h.renderStore('boot-1')
    await flush()
    h.renderStore('boot-2')
    await flush()
    act(() => {
      dispatchVisibility(true)
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('vite:preloadError'))
    })
    await flush()
    assert.equal(h.fetchCalls.length, 0)
    assert.equal(h.view().updateAvailable, false)
    assert.equal(h.reloads(), 0)
  })

  test('会话 Composer 有本地草稿时不自动 reload：挂起提示 + 立即刷新动作；dirty 转清后自动补刷一次', async () => {
    const h = await startProdWatcher()
    act(() => setComposerDirty('watch-test-composer', { ...CLEAN_COMPOSER, hasDraftText: true }))
    h.renderStore('boot-1')
    await flush()

    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.view().deferReason, 'draft')
    assert.equal(h.reloads(), 0)

    act(() => setComposerDirty('watch-test-composer', { ...CLEAN_COMPOSER, hasDraftText: true, editingEntry: true }))
    await flush()
    assert.equal(h.reloads(), 0)

    act(() => setComposerDirty('watch-test-composer', CLEAN_COMPOSER))
    await flush()
    assert.equal(h.reloads(), 1)
  })

  test('待命草稿（任意坐标非空正文）挂起，并区分当前可见与后台草稿；草稿清空后补刷', async () => {
    const h = await startProdWatcher()
    const key = standbyDraftKey({ panel: 'primary', profileId: 'p1' })
    act(() => updateStandbyDraft(key, { text: '未发送的首条消息' }))
    h.renderStore('boot-1')
    await flush()

    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().deferReason, 'background-draft')
    assert.equal(h.reloads(), 0)

    act(() => h.store().actions.openTarget({ kind: 'agent', profileId: 'p1' }))
    await flush()
    assert.equal(h.view().deferReason, 'draft')
    assert.equal(h.reloads(), 0)

    act(() => clearStandbyDraft(key))
    await flush()
    assert.equal(h.reloads(), 1)
  })

  test('探测失败不误判：dirty 现场保持原状，不产生待刷新提示', async () => {
    const h = await startProdWatcher()
    h.renderStore('boot-1')
    await flush()

    h.respond(() => new Response('server error', { status: 500 }))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.fetchCalls.length, 1)
    assert.equal(h.view().updateAvailable, false)
    assert.equal(h.reloads(), 0)
  })

  test('在途探测期间 bootId 变化不吞快速触发：完成后立刻补探并采用最新结果', async () => {
    const h = await startProdWatcher()
    h.renderStore('boot-1')
    await flush()

    const first = deferred<Response>()
    let call = 0
    h.respond(() => (call++ === 0 ? first.promise : Promise.resolve(htmlOf(NEW_ENTRY))))
    await withTimings({ visibilityThrottleMs: 0, pollIntervalMs: 60_000 }, async () => {
      act(() => dispatchVisibility(true))
      await flush()
      assert.equal(h.fetchCalls.length, 1)

      h.renderStore('boot-2')
      await flush()
      assert.equal(h.fetchCalls.length, 1)

      act(() => first.resolve(htmlOf(CURRENT_ENTRY)))
      await flush()
      assert.equal(h.fetchCalls.length, 2)
      assert.equal(h.view().updateAvailable, true)
      assert.equal(h.reloads(), 1)
    })
  })

  test('卸载时在途探测回包被丢弃：不推进状态、不触发 reload', async () => {
    const h = await startProdWatcher()
    const first = deferred<Response>()
    h.respond(() => first.promise)
    await withTimings({ visibilityThrottleMs: 0, pollIntervalMs: 60_000 }, async () => {
      act(() => dispatchVisibility(true))
      await flush()
      assert.equal(h.fetchCalls.length, 1)

      h.unmount()
      act(() => first.resolve(htmlOf(NEW_ENTRY)))
      await flush()
      assert.equal(h.reloads(), 0)
      assert.equal(h.view().updateAvailable, false)
    })
  })

  test('任意 activeModal（含只读 artifact-preview）挂起自动刷新；关闭后自动补刷', async () => {
    const h = await startProdWatcher()
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))

    h.renderStore('boot-2', { activeModal: { kind: 'artifact-preview', artifactId: 'art-1', conversationId: 1 } })
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.view().deferReason, 'modal')
    assert.equal(h.reloads(), 0)

    h.renderStore('boot-2', { activeModal: null })
    await flush()
    assert.equal(h.view().deferReason, null)
    assert.equal(h.reloads(), 1)
  })

  test('草稿 + 弹窗同时在场：deferReason 如实组合，两者都解除后才补刷', async () => {
    const h = await startProdWatcher()
    act(() => setComposerDirty('watch-test-composer', { ...CLEAN_COMPOSER, hasDraftText: true }))
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))

    h.renderStore('boot-2', { activeModal: { kind: 'command-palette' } })
    await flush()
    assert.equal(h.view().deferReason, 'draft-and-modal')
    assert.equal(h.reloads(), 0)

    h.renderStore('boot-2', { activeModal: null })
    await flush()
    assert.equal(h.view().deferReason, 'draft')
    assert.equal(h.reloads(), 0)

    act(() => setComposerDirty('watch-test-composer', CLEAN_COMPOSER))
    await flush()
    assert.equal(h.reloads(), 1)
  })

  test('空输入框或未改动预填值聚焦不误拦；实际编辑挂起，删回原值或失焦后自动补刷', async () => {
    const h = await startProdWatcher()
    const input = document.createElement('input')
    input.value = 'preset'
    document.body.appendChild(input)
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))

    act(() => input.focus())
    await flush()
    assert.equal(h.view().deferReason, null)

    act(() => {
      input.value = 'preset edited'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    assert.equal(h.view().deferReason, 'draft')

    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.reloads(), 0)

    act(() => {
      input.value = 'preset'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    assert.equal(h.view().deferReason, null)
    assert.equal(h.reloads(), 1)
    input.remove()
  })

  test('聚焦中的脏输入框被直接卸载或 display:none 隐藏时，无 focusout 也自愈并补刷', async () => {
    const h = await startProdWatcher()
    const wrap = document.createElement('div')
    const input = document.createElement('input')
    wrap.appendChild(input)
    document.body.appendChild(wrap)
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))

    act(() => {
      input.focus()
      input.value = 'unsaved'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().deferReason, 'draft')
    assert.equal(h.reloads(), 0)

    act(() => { wrap.style.display = 'none' })
    await waitForCondition(() => h.view().deferReason === null)
    assert.equal(h.reloads(), 1)
    wrap.remove()
  })

  test('聚焦中的脏输入框从 DOM 移除（如 AuthGate/重命名卸载）时自动自愈补刷', async () => {
    const h = await startProdWatcher()
    const input = document.createElement('input')
    document.body.appendChild(input)
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))

    act(() => {
      input.focus()
      input.value = 'secret'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.reloads(), 0)

    act(() => input.remove())
    await waitForCondition(() => h.view().deferReason === null)
    assert.equal(h.reloads(), 1)
  })

  test('受管 Composer 空 textarea 聚焦不误拦，仅 IME 组合输入期间保护', async () => {
    const h = await startProdWatcher()
    const textarea = document.createElement('textarea')
    textarea.setAttribute('data-composer-draft-managed', 'true')
    document.body.appendChild(textarea)
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))

    act(() => textarea.focus())
    await flush()
    assert.equal(h.view().deferReason, null)

    act(() => textarea.dispatchEvent(new Event('compositionstart', { bubbles: true })))
    await flush()
    assert.equal(h.view().deferReason, 'draft')

    h.renderStore('boot-2')
    await flush()
    assert.equal(h.reloads(), 0)

    act(() => textarea.dispatchEvent(new Event('compositionend', { bubbles: true })))
    await flush()
    assert.equal(h.view().deferReason, null)
    assert.equal(h.reloads(), 1)
    textarea.remove()
  })

  test('非受管 contenteditable（如 Notes/Profile WYSIWYG）输入改动时保护，受管 WYSIWYG 空框聚焦不误拦', async () => {
    const h = await startProdWatcher()
    const managedCe = document.createElement('div')
    managedCe.setAttribute('contenteditable', 'true')
    managedCe.setAttribute('data-composer-draft-managed', 'true')
    managedCe.tabIndex = 0
    const unmanagedCe = document.createElement('div')
    unmanagedCe.setAttribute('contenteditable', 'true')
    unmanagedCe.tabIndex = 0
    unmanagedCe.textContent = 'initial'
    document.body.append(managedCe, unmanagedCe)

    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))

    act(() => managedCe.focus())
    await flush()
    assert.equal(h.view().deferReason, null)

    act(() => unmanagedCe.focus())
    await flush()
    assert.equal(h.view().deferReason, null)

    act(() => {
      unmanagedCe.textContent = 'initial edited'
      unmanagedCe.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    assert.equal(h.view().deferReason, 'draft')

    h.renderStore('boot-2')
    await flush()
    assert.equal(h.reloads(), 0)

    act(() => unmanagedCe.blur())
    await flush()
    assert.equal(h.view().deferReason, null)
    assert.equal(h.reloads(), 1)
    managedCe.remove()
    unmanagedCe.remove()
  })

  test('分屏与抽屉内的会话草稿计为当前可见，其余隐藏会话计为后台草稿', async () => {
    const h = await startProdWatcher()
    act(() => setComposerDirty('watch-composer-instance', { ...CLEAN_COMPOSER, hasDraftText: true }, 9))
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2', { activeModal: { kind: 'command-palette' } })
    await flush()
    assert.equal(h.view().deferReason, 'background-draft-and-modal')

    let inline = false
    const restoreMm = mockMatchMedia((q) => (inline ? q === '(min-width: 1024px)' : false))
    try {
      h.renderStore('boot-2', {
        activeModal: null,
        rightStage: { tabs: [{ kind: 'conversation', conversationId: 9 }], activeKey: 'c:9', mru: ['c:9'] },
      })
      await flush()
      assert.equal(h.view().deferReason, 'draft-and-modal')

      inline = true
      h.renderStore('boot-2', {
        activeModal: null,
        rightStage: { tabs: [{ kind: 'conversation', conversationId: 9 }], activeKey: 'c:9', mru: ['c:9'] },
      })
      await flush()
      assert.equal(h.view().deferReason, 'draft')
    } finally {
      restoreMm()
    }

    act(() => clearComposerDirty('watch-composer-instance'))
    await flush()
    assert.equal(h.reloads(), 1)
  })

  const HOST_CONVERSATION = makeConversation(7, {
    title: '桥接测试会话',
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: 'off',
    completionSeq: 0,
    createdAt: 1,
    updatedAt: 1,
  })

  test('Composer 实例上报与卸载清报：旧实例残留不阻塞刷新', async () => {
    const h = await startProdWatcher()
    let sendApi: ComposerSendApi | null = null
    const ComposerSendHost = (): React.ReactNode => {
      const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
      sendApi = useComposerSend({
        conversation: HOST_CONVERSATION,
        prefill: null,
        textareaRef,
        slashPluginCommands: [],
        envConfigurable: false,
        working: false,
        dirtyKey: 'watch-composer-instance',
      })
      return null
    }

    const composerMounted = await mountDomRoot(
      <HelmxExternalStoreContext.Provider value={makeTestStore({})}>
        <ComposerSendHost />
      </HelmxExternalStoreContext.Provider>,
    )
    assert.equal(h.view().deferReason, null)

    act(() => sendApi!.setDraftState('未发送的草稿'))
    await flush()
    assert.equal(h.view().deferReason, 'background-draft')

    act(() => h.store().actions.openTarget({ kind: 'conversation', conversationId: HOST_CONVERSATION.id }))
    await flush()
    assert.equal(h.view().deferReason, 'draft')

    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.reloads(), 0)

    composerMounted.unmount()
    await flush()
    assert.equal(h.reloads(), 1)
  })

  test('visibilitychange 变 visible 与 focus 立即探测，5s 节流窗口内不重复', async () => {
    const h = await startProdWatcher()
    await withTimings({ visibilityThrottleMs: 30, pollIntervalMs: 60_000 }, async () => {
      act(() => dispatchVisibility(false))
      await flush()
      assert.equal(h.fetchCalls.length, 0)

      act(() => dispatchVisibility(true))
      await flush()
      assert.equal(h.fetchCalls.length, 1)

      act(() => {
        dispatchVisibility(true)
        window.dispatchEvent(new Event('focus'))
      })
      await flush()
      assert.equal(h.fetchCalls.length, 1)

      await flush(45)
      act(() => window.dispatchEvent(new Event('focus')))
      await flush()
      assert.equal(h.fetchCalls.length, 2)
    })
  })

  test('visible 期间按周期轮询；hidden 暂停；恢复 visible 后继续', async () => {
    await withTimings({ pollIntervalMs: 15, visibilityThrottleMs: 0 }, async () => {
      const h = await startProdWatcher()
      await waitForCondition(() => h.fetchCalls.length >= 2)

      const beforeHidden = h.fetchCalls.length
      act(() => dispatchVisibility(false))
      await flush(45)
      assert.equal(h.fetchCalls.length, beforeHidden)

      act(() => dispatchVisibility(true))
      await waitForCondition(() => h.fetchCalls.length > beforeHidden)
      assert.ok(h.fetchCalls.length > beforeHidden)
    })
  })

  test('vite:preloadError：/index.html 指纹未变时不强刷整页，暴露可恢复 preloadError 状态并推送通知', async () => {
    const h = await startProdWatcher(builtIndexHtml(CURRENT_ENTRY))
    h.renderStore('boot-1')
    await flush()

    const event = dispatchPreloadError()
    await flush()
    assert.equal(event.defaultPrevented, true)
    assert.equal(h.fetchCalls.length, 1)
    assert.equal(h.reloads(), 0)
    assert.equal(h.view().updateAvailable, false)
    assert.equal(h.view().preloadError, true)
    assert.equal(h.store().getNotices().length, 1)
    assert.equal(h.store().getNotices()[0]?.level, 'warning')

    act(() => h.view().clearPreloadError())
    await flush()
    assert.equal(h.view().preloadError, false)
  })

  test('vite:preloadError：探测失败（500 / 离线）同样不强刷整页，保留草稿并暴露可恢复状态', async () => {
    const h = await startProdWatcher()
    h.respond(() => new Response('offline', { status: 503 }))
    await flush()

    dispatchPreloadError()
    await flush()
    assert.equal(h.fetchCalls.length, 1)
    assert.equal(h.reloads(), 0)
    assert.equal(h.view().updateAvailable, false)
    assert.equal(h.view().preloadError, true)
  })

  test('vite:preloadError：探测到 /index.html 指纹确已变更时升级重载（clean 立即刷新、dirty 挂起转清补刷）', async () => {
    const h = await startProdWatcher(builtIndexHtml(NEW_ENTRY))
    act(() => setComposerDirty('watch-test-composer', { ...CLEAN_COMPOSER, hasAttachments: true }))
    await flush()

    dispatchPreloadError()
    await flush()
    assert.equal(h.fetchCalls.length, 1)
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.view().deferReason, 'draft')
    assert.equal(h.view().preloadError, false)
    assert.equal(h.reloads(), 0)

    act(() => setComposerDirty('watch-test-composer', CLEAN_COMPOSER))
    await flush()
    assert.equal(h.reloads(), 1)

    dispatchPreloadError()
    await flush()
    assert.equal(h.reloads(), 1)
  })

  test('vite:preloadError：先弱网失败后服务端发版，再次探测确认指纹变更后升级刷新', async () => {
    const h = await startProdWatcher(builtIndexHtml(CURRENT_ENTRY))
    await flush()

    dispatchPreloadError()
    await flush()
    assert.equal(h.reloads(), 0)
    assert.equal(h.view().preloadError, true)

    h.respond(() => htmlOf(NEW_ENTRY))
    dispatchPreloadError()
    await flush()
    assert.equal(h.view().preloadError, false)
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.reloads(), 1)
  })

  test('vite:preloadError 命中新指纹但 storage 不可用：fail-closed 保留横幅与手动刷新', async () => {
    const h = await startProdWatcher(builtIndexHtml(NEW_ENTRY))
    await flush()
    await withThrowingSessionStorage(async () => {
      dispatchPreloadError()
      await flush()
      assert.equal(h.reloads(), 0)
      assert.equal(h.view().updateAvailable, true)
    })
  })

  test('手动「立即刷新」不被一次性闸门短路：自动刷新已尝试（页面未真正导航）后仍可再触发', async () => {
    const h = await startProdWatcher()
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.reloads(), 1)

    act(() => h.view().reloadNow())
    await flush()
    assert.equal(h.reloads(), 2)

    act(() => h.view().reloadNow())
    await flush()
    assert.equal(h.reloads(), 3)
  })

  test('WebView 吞掉同址导航时自动升级 cache-buster：URL 保留 pathname/query/hash 且不累积', async () => {
    const stub = makeStubLocation({ pathname: '/', search: '?x=1', hash: '#/c/7' })
    const h = await startProdWatcher(builtIndexHtml(CURRENT_ENTRY), { location: stub.location })
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    await withTimings({ reloadEscalateMs: 20 }, async () => {
      h.renderStore('boot-2')
      await flush()
      assert.equal(h.reloads(), 1)
      assert.deepEqual(h.replaceUrls(), ['/?x=1#/c/7'])

      await waitForCondition(() => h.reloads() === 2)
      const escalated = h.replaceUrls()[1]!
      assert.match(escalated, new RegExp(`[?]x=1&${RELOAD_CACHE_BUSTER_PARAM}=`))
      assert.ok(escalated.endsWith('#/c/7'))

      await flush(45)
      assert.equal(h.reloads(), 2)
      act(() => h.view().reloadNow())
      await flush()
      assert.equal(h.reloads(), 3)
      const manual = h.replaceUrls()[2]!
      assert.equal(manual.match(new RegExp(`${RELOAD_CACHE_BUSTER_PARAM}=`, 'g'))?.length, 1)
      assert.ok(manual.endsWith('#/c/7'))
    })
  })

  test('升级 timer 被后续手动导航取代：待决窗口内手动点击只发一次导航，不追加自动升级', async () => {
    const stub = makeStubLocation({ hash: '#/c/3' })
    const h = await startProdWatcher(builtIndexHtml(CURRENT_ENTRY), { location: stub.location })
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    await withTimings({ reloadEscalateMs: 40 }, async () => {
      h.renderStore('boot-2')
      await flush()
      assert.equal(h.reloads(), 1)

      act(() => h.view().reloadNow())
      await flush()
      assert.equal(h.reloads(), 2)
      assert.match(h.replaceUrls()[1]!, new RegExp(`${RELOAD_CACHE_BUSTER_PARAM}=`))

      await flush(70)
      assert.equal(h.reloads(), 2)
      assert.equal(h.view().updateAvailable, true)
    })
  })

  test('升级窗口内出现本地输入现场：放弃自动升级；转清后自动路径也不再重复导航，手动仍可用', async () => {
    const stub = makeStubLocation({ hash: '#/c/9' })
    const h = await startProdWatcher(builtIndexHtml(CURRENT_ENTRY), { location: stub.location })
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    await withTimings({ reloadEscalateMs: 25 }, async () => {
      h.renderStore('boot-2')
      await flush()
      assert.equal(h.reloads(), 1)

      act(() => setComposerDirty('watch-test-composer', { ...CLEAN_COMPOSER, hasDraftText: true }))
      await flush(50)
      assert.equal(h.reloads(), 1)

      act(() => setComposerDirty('watch-test-composer', CLEAN_COMPOSER))
      await flush()
      assert.equal(h.reloads(), 1)

      act(() => h.view().reloadNow())
      await flush()
      assert.equal(h.reloads(), 2)
    })
  })

  test('同目标入口的自动刷新跨页仅一次：上一页未落地不再自动刷，横幅与手动动作保留', async () => {
    sessionStorage.setItem(FINGERPRINT_RELOAD_GUARD_KEY, NEW_ENTRY)
    const h = await startProdWatcher()
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.reloads(), 0)

    act(() => h.view().reloadNow())
    await flush()
    assert.equal(h.reloads(), 1)
  })

  test('storage 不可用：指纹驱动的自动刷新同样拒绝（fail-closed 防跨页无限刷新），保留横幅与手动', async () => {
    const h = await startProdWatcher()
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    await withThrowingSessionStorage(async () => {
      h.renderStore('boot-2')
      await flush()
      assert.equal(h.view().updateAvailable, true)
      assert.equal(h.reloads(), 0)

      const input = document.createElement('input')
      document.body.appendChild(input)
      act(() => {
        input.focus()
        input.value = 'dirty'
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      act(() => input.blur())
      await flush()
      assert.equal(h.reloads(), 0)
      input.remove()

      act(() => h.view().reloadNow())
      await flush()
      assert.equal(h.reloads(), 1)
    })
  })

  test('卸载后清理 listener 与轮询 timer：事件不再探测，周期不再触发', async () => {
    await withTimings({ pollIntervalMs: 15, visibilityThrottleMs: 0 }, async () => {
      const h = await startProdWatcher()
      await waitForCondition(() => h.fetchCalls.length >= 1)
      h.unmount()

      const frozen = h.fetchCalls.length
      await flush(45)
      act(() => {
        dispatchVisibility(true)
        window.dispatchEvent(new Event('focus'))
        window.dispatchEvent(new Event('vite:preloadError'))
      })
      await flush(25)
      assert.equal(h.fetchCalls.length, frozen)
      assert.equal(h.reloads(), 0)
    })
  })

  test('HelmxStoreProvider：snapshot 把 bootId 暴露到 store.kernelBootId，重连换代后推进', async () => {
    const [{ HelmxStoreProvider }, { useHelmxStore }] = await Promise.all([
      import('../src/lib/HelmxStoreProvider.js'),
      import('../src/lib/store-context.js'),
    ])
    const snap = (bootId: string): string =>
      makeSnapshotFrame({ bootId, seq: 1,
        conversations: [makeConversation(1,
          { title: 'c1', cwd: '/tmp', model: 'm', completionSeq: 0, createdAt: 1, updatedAt: 1 })] })

    type StreamFactory = (signal: AbortSignal | null) => ControlledEventStream
    const factories: StreamFactory[] = []
    const waiting: Array<{ signal: AbortSignal | null; resolve: (h: ControlledEventStream) => void }> = []
    const liveHandles: ControlledEventStream[] = []
    const takeHandle = (sig: AbortSignal | null) => {
      const f = factories.shift()
      return f !== undefined ? Promise.resolve(
        f(sig)) : new Promise<ControlledEventStream>((resolve) => waiting.push({ signal: sig, resolve }))
    }
    const nextEvents = (f: StreamFactory) => {
      const p = waiting.shift()
      if (p !== undefined) p.resolve(f(p.signal))
      else factories.push(f)
    }

    patchSseClientTimings({ reconnectBaseMs: 15, reconnectCapMs: 60, reconnectJitterMs: 5 })
    let observedBootId: string | null = null
    const Probe = () => {
      observedBootId = useHelmxStore().kernelBootId ?? null
      return null
    }
    try {
      await withFetchStub(
        async (input, init) => {
          const path = String(input)
          if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
          if (path === '/api/events' || path.startsWith('/api/events?')) {
            const handle = await takeHandle(init?.signal ?? null)
            liveHandles.push(handle)
            return new Response(handle.stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
          }
          return jsonOk([])
        },
        async () => {
          nextEvents((sig) => {
            const h = controlledEventStream(sig)
            h.send(snap('boot-1'))
            return h
          })
          await withMountedRoot(<HelmxStoreProvider><Probe /></HelmxStoreProvider>, async () => {
            await waitForCondition(() => observedBootId === 'boot-1', 15_000, 2)
            nextEvents((sig) => {
              const h = controlledEventStream(sig)
              h.send(snap('boot-2'))
              return h
            })
            await act(async () => liveHandles[0]!.end())
            await waitForCondition(() => observedBootId === 'boot-2', 15_000, 2)
          })
        },
      )
    } finally {
      for (const h of liveHandles) h.end()
      resetSseClientTimings()
    }
  })

  test('App 版本横幅集成：渲染显式 type=button 立即刷新按钮并直连 reloadNow 触发导航', async () => {
    const { App } = await import('../src/App.js')
    entryCleanup = installProductionEntry(CURRENT_ENTRY)
    const originalReplace = window.location.replace.bind(window.location)
    const replacedUrls: string[] = []
    Object.defineProperty(window.location, 'replace', {
      configurable: true,
      value: (url: string) => replacedUrls.push(String(url)),
    })
    let indexHtml = builtIndexHtml(CURRENT_ENTRY)
    try {
      await withFetchStub(
        async (input, init) => {
          const url = String(input)
          if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
          if (url.startsWith('/index.html')) return new Response(indexHtml,
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
          if (url === '/api/events' || url.startsWith('/api/events?')) {
            return new Response(
              hangingEventStream((send) => send(new TextEncoder().encode(makeSnapshotFrame({ bootId: 'boot-1',
                seq: 1 }))), { signal: init?.signal }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            )
          }
          return jsonOk([])
        },
        async () => {
          act(() => setComposerDirty('watch-test-composer', { ...CLEAN_COMPOSER, hasDraftText: true }))
          await withMountedRoot(<App />, async ({ host: appHost }) => {
            await waitForCondition(() => appHost.querySelector('.helmx-shell') !== null)
            dispatchPreloadError()
            await waitForCondition(() => appHost.querySelector('.toast-overlay') !== null)
            assert.ok(appHost.querySelector('.version-banner[role="status"]') === null)
            assert.equal(replacedUrls.length, 0)

            indexHtml = builtIndexHtml(NEW_ENTRY)
            dispatchPreloadError()
            await waitForCondition(() => appHost.querySelector('.version-banner[role="status"]') !== null)
            const btn = appHost.querySelector<HTMLButtonElement>('.version-banner[role="status"] button[type="button"]')
            assert.ok(btn?.textContent?.includes('Refresh now'))
            await actClick(btn)
            await flush()
            assert.equal(replacedUrls.length, 1)
          })
        },
      )
    } finally {
      Object.defineProperty(window.location, 'replace', { configurable: true, value: originalReplace })
    }
  })

  test('P0-4 & P3-3：@helmx/ui DetailDrawer 打开期间挂起版本自动刷新，关闭后自动补刷；preloadError 通知按 en/zh-CN 本地化且不因语言切换重复注册监听', async () => {
    const { DetailDrawer } = await import('@helmx/ui')
    entryCleanup = installProductionEntry(CURRENT_ENTRY)
    let html = builtIndexHtml(CURRENT_ENTRY)
    let reloadCount = 0
    const latestViewRef: { current: VersionWatcherView | null } = { current: null }
    const store = makeTestStore({ kernelBootId: 'boot-1', locale: 'en' })

    let addPreloadListeners = 0
    const origAdd = window.addEventListener.bind(window)
    window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions) => {
      if (type === 'vite:preloadError') addPreloadListeners += 1
      return origAdd(type, listener, options)
    }) as typeof window.addEventListener

    const DrawerProbe = ({ drawerOpen }: { drawerOpen: boolean }) => {
      latestViewRef.current = useVersionWatcher({ reload: () => { reloadCount += 1 } })
      return (
        <DetailDrawer open={drawerOpen} onClose={() => {}} title="Settings Drawer">
          <span>Drawer form</span>
        </DetailDrawer>
      )
    }
    const renderTree = (drawerOpen: boolean) => (
      <HelmxExternalStoreContext.Provider value={store}>
        <DrawerProbe drawerOpen={drawerOpen} />
      </HelmxExternalStoreContext.Provider>
    )

    try {
      await withFetchStub(
        async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
        async () => {
          await withMountedRoot(renderTree(false), async ({ rerender }) => {
            assert.equal(addPreloadListeners, 1)

            dispatchPreloadError()
            await waitForCondition(() => store.getNotices().length === 1)
            assert.equal(store.getNotices()[0]!.title, 'Failed to load view module')
            assert.ok(store.getNotices()[0]!.body?.includes('Network connection interrupted'))

            act(() => store.setLocale('zh-CN'))
            await flush()
            assert.equal(addPreloadListeners, 1)

            dispatchPreloadError()
            await waitForCondition(() => store.getNotices().length === 2)
            assert.equal(store.getNotices()[1]!.title, '视图模块加载失败')
            assert.ok(store.getNotices()[1]!.body?.includes('当前会话已保留'))

            await rerender(renderTree(true))
            html = builtIndexHtml(NEW_ENTRY)
            dispatchPreloadError()
            await waitForCondition(() => latestViewRef.current?.updateAvailable === true)
            assert.equal(latestViewRef.current?.deferReason, 'modal')
            assert.equal(reloadCount, 0)

            await rerender(renderTree(false))
            await waitForCondition(() => reloadCount === 1)
            assert.equal(latestViewRef.current?.deferReason, null)
          })
        },
      )
    } finally {
      window.addEventListener = origAdd
    }
  })

  test('窄屏收起右舞台（rightOpen=false 但保留 rightStage.tabs）不再误判 modalOpen，可正常自动刷新', async () => {
    const restoreMm = mockMatchMedia(() => false)
    try {
      const h = await startProdWatcher()
      h.renderStore('boot-1', {
        rightStage: { tabs: [{ kind: 'conversation', conversationId: 9 }], activeKey: 'c:9', mru: ['c:9'] },
      })
      await flush()

      h.respond(() => htmlOf(NEW_ENTRY))
      h.renderStore('boot-2')
      await flush()
      assert.equal(h.view().updateAvailable, true)
      assert.equal(h.view().deferReason, 'modal')
      assert.equal(h.reloads(), 0)

      act(() => h.store().actions.collapseRightStage())
      await flush()
      assert.equal(h.store().getRightStage().tabs.length, 1)
      assert.equal(h.store().getRightOpen(), false)
      assert.equal(h.view().deferReason, null)
      assert.equal(h.reloads(), 1)
    } finally {
      restoreMm()
    }
  })

  test('主舞台多文档脏标签与右舞台脏标签（含收起保活与右舞台最大化）均能挂起并在清除后自动补刷', async () => {
    const restoreMm = mockMatchMedia((q) => q === '(min-width: 1024px)')
    try {
      const h = await startProdWatcher(undefined, {
        authenticated: true,
        plugins: [{ id: 'notes', name: 'Notes', version: '1.0.0', enabled: true, status: 'active' } as never],
        uiContributions: [
          {
            pluginId: 'notes',
            surface: 'screen',
            spec: {
              id: 'notes',
              label: { en: 'Notes', 'zh-CN': '笔记' },
              workspaceTabs: { keyParams: ['path'], requiredKeyParams: ['path'], titleParam: 'path' },
              client: { module: 'client.tsx', export: 'NotesScreen' },
            },
          },
        ],
      })
      act(() => h.store().actions.openTarget({ kind: 'screen', pluginId: 'notes', screenId: 'notes',
        params: { path: 'a.md' } }))
      const primaryTabKey = h.store().getWorkspaceTabs().strip.activeKey
      assert.ok(primaryTabKey !== '')
      act(() => h.store().setWorkspaceTabDynamicMeta(primaryTabKey, { dirty: true }))

      h.renderStore('boot-1')
      await flush()
      h.respond(() => htmlOf(NEW_ENTRY))
      h.renderStore('boot-2')
      await flush()
      assert.equal(h.view().deferReason, 'draft')
      assert.equal(h.reloads(), 0)

      act(() => {
        h.store().actions.openRightWorkbench({ tab: 'plugin:plan/plan', conversationId: 1 })
        h.store().actions.toggleRightMaximized()
      })
      await flush()
      assert.equal(h.view().deferReason, 'background-draft')

      const rightTabKey = h.store().getRightStage().activeKey
      act(() => setRightStageTabDirty(rightTabKey, true))
      await flush()
      assert.equal(h.view().deferReason, 'draft')

      act(() => {
        h.store().setWorkspaceTabDynamicMeta(primaryTabKey, { dirty: false })
        h.store().actions.collapseRightStage()
      })
      await flush()
      assert.equal(h.view().deferReason, 'background-draft')
      assert.equal(h.reloads(), 0)

      act(() => resetRightStageDirty())
      await flush()
      assert.equal(h.view().deferReason, null)
      assert.equal(h.reloads(), 1)
    } finally {
      resetRightStageDirty()
      restoreMm()
    }
  })

  test('纯 CSS 变更与 pre-captured initialEntry：运行期动态注入 link 不误报，CSS hash 变更触发刷新', async () => {
    const cssHtml = (css: string) =>
      `<!doctype html><html><head><script type="module" crossorigin src="${CURRENT_ENTRY}"></script>` +
      `<link rel="stylesheet" crossorigin href="${css}"></head><body></body></html>`

    document.head.innerHTML =
      `<script type="module" crossorigin src="${CURRENT_ENTRY}"></script>` +
      `<link rel="stylesheet" crossorigin href="/assets/index-css-v1.css">`
    entryCleanup = () => { document.head.innerHTML = '' }
    const preCaptured = `${CURRENT_ENTRY}|/assets/index-css-v1.css`
    const runtimeLink = document.createElement('link')
    runtimeLink.setAttribute('rel', 'stylesheet')
    runtimeLink.setAttribute('href', '/assets/LazyChunk-999.css')
    document.head.appendChild(runtimeLink)

    harness = await mountWatcher(cssHtml('/assets/index-css-v1.css'), { initialEntry: preCaptured })
    const h = harness
    h.renderStore('boot-1')
    await flush()

    act(() => h.view().probeNow())
    await flush()
    assert.equal(h.view().updateAvailable, false)
    assert.equal(h.reloads(), 0)

    h.respond(() => new Response(cssHtml('/assets/index-css-v2.css'),
      { status: 200, headers: { 'content-type': 'text/html' } }))
    act(() => h.view().probeNow())
    await flush()
    assert.equal(h.view().updateAvailable, true)
    assert.equal(h.reloads(), 1)
  })

  test('会话内非 Composer 表单脏态（如 AskCard 未提交草稿）在失焦后仍挂起，清空后补刷', async () => {
    const h = await startProdWatcher()
    act(() => {
      h.store().actions.openTarget({ kind: 'conversation', conversationId: 5 })
      setConversationFormDirty('ask-card:conv-5', true, 5)
    })
    h.renderStore('boot-1')
    await flush()
    h.respond(() => htmlOf(NEW_ENTRY))
    h.renderStore('boot-2')
    await flush()
    assert.equal(h.view().deferReason, 'draft')
    assert.equal(h.reloads(), 0)

    act(() => clearConversationFormDirty('ask-card:conv-5'))
    await flush()
    assert.equal(h.view().deferReason, null)
    assert.equal(h.reloads(), 1)
  })
})
