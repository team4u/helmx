import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { hangingEventStream, type SseFrameSender } from './helpers/sse-stream.js'
import { actClick, flushMicrotasks, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ResolvedTarget } from '../src/lib/types.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationWindowStage } = await import('../src/conversation/ConversationWindowStage.js')
const { DEFAULT_CONVERSATION_WINDOW_LIMIT, touchConversationWindows } = await import(
  '../src/conversation/conversation-window-model.js'
)
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { HelmxExternalStoreContext, useHelmxStore } = await import('../src/lib/store-context.js')
const { getComposerDirtySummary } = await import('../src/conversation/composer-dirty.js')
const { App: HelmxApp } = await import('../src/App.js')
const e = React.createElement

let mounted: MountedDomRoot | undefined
let restoreFetch: (() => void) | undefined
let sendEvent: SseFrameSender | undefined
let navigateTo: ((target: ResolvedTarget, opts?: { split?: boolean }) => void) | undefined
let storeRef: HelmxExternalStore | undefined
const detailFetchLog: number[] = []
let detailEntriesOverride: Record<number, ConversationEntry[]> = {}

const summary = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `keepalive-c${id}`, cwd: '/tmp', model: 'faux/model', createdAt: id, updatedAt: id, ...overrides })

const conversations = [summary(1), summary(2), summary(3), summary(4)]

function installFetch(): void {
  restoreFetch?.()
  restoreFetch = stubFetch(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (url === '/api/events') {
      return new Response(
        hangingEventStream(
          (send) => {
            sendEvent = send
            send(
              new TextEncoder().encode(
                `event: snapshot\ndata: ${JSON.stringify({
                  bootId: 'test-boot',
                  seq: 1,
                  conversations,
                  pendingAsks: [],
                  plugins: [],
                  ui: [],
                })}\n\n`,
              ),
            )
          },
          { signal: init?.signal, onTeardown: () => { sendEvent = undefined } },
        ),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    if (/^\/api\/conversations\/(\d+)\/artifacts$/.test(url) && method === 'GET') return jsonOk([])
    const detailMatch = /^\/api\/conversations\/(\d+)/.exec(url)
    if (detailMatch && method === 'GET') {
      const cid = Number(detailMatch[1])
      detailFetchLog.push(cid)
      const found = conversations.find((item) => item.id === cid)
      return jsonOk({ ...(found ?? summary(cid)), entries: detailEntriesOverride[cid] ?? [] })
    }
    return method === 'GET' ? jsonOk([]) : jsonOk({})
  })
}

function Harness({ limit }: { limit?: number }) {
  const store = useHelmxStore()
  storeRef = React.useContext(HelmxExternalStoreContext) ?? undefined
  navigateTo = (target, opts) => store.openTarget(target, opts)
  const activeConversationId = store.primaryTarget.kind === 'conversation' ? store.primaryTarget.conversationId : null
  return e(
    React.Fragment,
    null,
    e(
      'div',
      { className: 'helmx-primary-pane' },
      e(ConversationWindowStage, { activeConversationId, ...(limit !== undefined ? { limit } : {}) }),
    ),
    store.rightTarget !== null && store.rightTarget.kind === 'conversation'
      ? e(
          'div',
          { className: 'helmx-split-pane' },
          e(ConversationPane, { key: `split-conv-${store.rightTarget.conversationId}`, conversationId: store.rightTarget.conversationId, isSplit: true }),
        )
      : null,
  )
}

async function waitForVisiblePaneEditors(): Promise<void> {
  for (const pane of document.querySelectorAll<HTMLElement>('.helmx-pane')) {
    if (pane.style.display !== 'none' && pane.querySelector('.composer-editor-host') !== null) {
      await waitForComposerEditor(pane)
    }
  }
}

async function mountTree(hash: string, tree: React.ReactElement): Promise<void> {
  window.history.replaceState(null, '', hash)
  installFetch()
  mounted = await mountDomRoot(tree)
  await flushMicrotasks()
  if (mounted.host.querySelector('.composer-editor-host') !== null) await waitForVisiblePaneEditors()
}

const mount = (hash: string, options: { strictMode?: boolean; limit?: number } = {}) => {
  const tree = e(Harness, options.limit !== undefined ? { limit: options.limit } : {})
  return mountTree(hash, e(HelmxStoreProvider, null, options.strictMode ? e(React.StrictMode, null, tree) : tree))
}
const mountRealApp = (hash: string) => mountTree(hash, e(HelmxApp))

const findPane = (cid: number): HTMLElement | null =>
  [...document.querySelectorAll<HTMLElement>('.helmx-pane')].find((p) =>
    p.querySelector('.pane-title-btn')?.textContent?.includes(`keepalive-c${cid}`),
  ) ?? null
const paneScroller = (pane: HTMLElement): HTMLElement => {
  const s = pane.querySelector<HTMLElement>('.timeline-scroll')!
  assert.ok(s)
  return s
}
const paneTextarea = (pane: HTMLElement): HTMLElement => {
  const ed = findVisibleComposerEditor(pane)!
  assert.ok(ed)
  return ed
}
const defineScrollerMetrics = (scroller: HTMLElement, scrollHeight = 1000, clientHeight = 400): void => {
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => scrollHeight, configurable: true },
    clientHeight: { get: () => clientHeight, configurable: true },
  })
}
const scrollUpTo = (scroller: HTMLElement, top: number): void => {
  act(() => {
    scroller.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    scroller.scrollTop = top
    scroller.dispatchEvent(new Event('scroll'))
  })
}
const stageElement = (): HTMLElement => {
  const s = document.querySelector<HTMLElement>('.conversation-window-stage')!
  assert.ok(s)
  return s
}
const windowCount = (): number => Number(stageElement().getAttribute('data-conversation-windows'))

async function openConversation(conversationId: number): Promise<void> {
  assert.ok(navigateTo)
  await act(async () => navigateTo!({ kind: 'conversation', conversationId }))
  await flushMicrotasks()
  const pane = findPane(conversationId)
  if (pane !== null && pane.querySelector('.composer-editor-host') !== null) await waitForComposerEditor(pane)
}

async function navigateHash(hash: string): Promise<void> {
  await act(async () => {
    window.location.hash = hash
    window.dispatchEvent(new Event('hashchange'))
  })
  await flushMicrotasks()
  if (mounted !== undefined) await waitForVisiblePaneEditors()
}

const eventFrame = (seq: number, event: unknown): Uint8Array =>
  new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ seq, event })}\n\n`)
const pushEvent = async (seq: number, event: unknown): Promise<void> => {
  await act(async () => sendEvent!(eventFrame(seq, event)))
  await flushMicrotasks()
}

describe('conversation-window-keepalive', () => {
  afterEach(() => {
    mounted?.unmount()
    mounted = undefined
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
    restoreFetch?.()
    restoreFetch = undefined
    sendEvent = undefined
    navigateTo = undefined
    storeRef = undefined
    detailEntriesOverride = {}
  })

  test('keeps timeline scroller instance, reading offset and composer draft across A -> B -> A', async () => {
    await mount('#/c/1')
    const paneA = findPane(1)!
    assert.ok(paneA)
    const scrollerA = paneScroller(paneA)
    defineScrollerMetrics(scrollerA)
    scrollUpTo(scrollerA, 300)
    assert.ok(scrollerA.scrollTop === 300)

    const editorHostA = paneA.querySelector('.composer-editor-host')
    const textareaA = paneTextarea(paneA)
    await act(async () => setComposerText(textareaA, 'keep-alive draft'))
    assert.ok(readComposerText(textareaA) === 'keep-alive draft')
    assert.ok(getComposerDirtySummary().anyDirty === true)
    const before = detailFetchLog.filter((id) => id === 1).length

    await openConversation(2)
    assert.ok(paneA.style.display === 'none')
    assert.ok(windowCount() === 2)
    assert.ok(findPane(2) !== null && findPane(2)!.style.display !== 'none')
    assert.ok(getComposerDirtySummary().anyDirty === true)

    scrollerA.scrollTop = 0
    await openConversation(1)
    assert.ok(findPane(1) === paneA)
    assert.ok(paneScroller(paneA) === scrollerA)
    assert.ok(scrollerA.scrollTop === 300)
    assert.ok(paneA.style.display !== 'none')
    assert.ok(paneA.querySelector('.composer-editor-host') === editorHostA)
    const textareaAAgain = paneTextarea(paneA)
    assert.ok(readComposerText(textareaAAgain) === 'keep-alive draft')
    assert.ok(detailFetchLog.filter((id) => id === 1).length > before)

    await act(async () => setComposerText(textareaAAgain, ''))
    assert.ok(getComposerDirtySummary().anyDirty === false)
  })

  test('evicts the least-recently-used window beyond the limit and reopens fresh', async () => {
    await mount('#/c/1', { limit: 2 })
    const paneA = findPane(1)!
    defineScrollerMetrics(paneScroller(paneA))
    scrollUpTo(paneScroller(paneA), 300)
    await act(async () => setComposerText(paneTextarea(paneA), 'doomed draft'))
    assert.ok(getComposerDirtySummary().anyDirty === true)

    await openConversation(2)
    await openConversation(3)
    assert.ok(windowCount() === 2 && !paneA.isConnected && !getComposerDirtySummary().anyDirty)
    assert.ok(findPane(2) !== null && findPane(3) !== null)

    await openConversation(1)
    const paneANew = findPane(1)!
    assert.ok(paneANew !== null && paneANew !== paneA)
    assert.ok(readComposerText(paneTextarea(paneANew)) === '')
    assert.ok(windowCount() === 2)
  })

  test('StrictMode double-mount keeps window retention working', async () => {
    await mount('#/c/1', { strictMode: true })
    const paneA = findPane(1)!
    const scrollerA = paneScroller(paneA)
    defineScrollerMetrics(scrollerA)
    scrollUpTo(scrollerA, 260)
    await act(async () => setComposerText(paneTextarea(paneA), 'strict draft'))

    await openConversation(2)
    scrollerA.scrollTop = 0
    await openConversation(1)
    assert.ok(findPane(1) === paneA && scrollerA.scrollTop === 260)
    assert.ok(readComposerText(paneTextarea(paneA)) === 'strict draft')
  })

  test('survives switching to a non-conversation target and back', async () => {
    await mount('#/c/1')
    const paneA = findPane(1)!
    const scrollerA = paneScroller(paneA)
    defineScrollerMetrics(scrollerA)
    scrollUpTo(scrollerA, 320)
    await act(async () => setComposerText(paneTextarea(paneA), 'screen round-trip'))

    await act(async () => navigateTo!({ kind: 'plugins' }))
    await flushMicrotasks()
    const stage = stageElement()
    assert.ok(stage.classList.contains('is-idle') && windowCount() === 1)
    assert.ok(stage.querySelector('.helmx-pane') !== null && findPane(1) === paneA)

    await openConversation(1)
    assert.ok(!stageElement().classList.contains('is-idle') && scrollerA.scrollTop === 320)
    assert.ok(readComposerText(paneTextarea(paneA)) === 'screen round-trip')
  })

  test('split pane instances stay separate from the primary window pool', async () => {
    await mount('#/c/1')
    const paneA = findPane(1)!
    const scrollerA = paneScroller(paneA)
    defineScrollerMetrics(scrollerA)
    scrollUpTo(scrollerA, 280)

    await act(async () => navigateTo!({ kind: 'conversation', conversationId: 2 }, { split: true }))
    await flushMicrotasks()
    const splitHost = document.querySelector<HTMLElement>('.helmx-split-pane')!
    const paneSplit = splitHost.querySelector<HTMLElement>('.helmx-pane')!
    assert.ok(splitHost && paneSplit && paneSplit.closest('.conversation-window-stage') === null)
    assert.ok(windowCount() === 1 && paneA.style.display !== 'none' && scrollerA.scrollTop === 280)
    assert.ok(paneSplit.querySelector('.timeline-scroll') !== scrollerA)

    await openConversation(3)
    assert.ok(splitHost.querySelector('.helmx-pane') === paneSplit && scrollerA.scrollTop === 280 &&
      findPane(3) !== null)
  })

  test('deleting a hidden conversation prunes its kept-alive window and dirty report', async () => {
    await mount('#/c/1')
    const paneA = findPane(1)!
    await act(async () => setComposerText(paneTextarea(paneA), 'hidden doomed draft'))
    await openConversation(2)
    assert.ok(paneA.isConnected && getComposerDirtySummary().anyDirty)

    await pushEvent(2, { type: 'conversation.deleted', conversationId: 1 })
    assert.ok(!paneA.isConnected && !getComposerDirtySummary().anyDirty && windowCount() === 1)
  })

  test('logout live-state reset clears the whole window pool and dirty reports', async () => {
    await mount('#/c/1')
    const paneA = findPane(1)!
    await act(async () => setComposerText(paneTextarea(paneA), 'logout draft'))
    await openConversation(2)
    assert.ok(windowCount() === 2 && getComposerDirtySummary().anyDirty)

    await act(async () => window.dispatchEvent(new Event('helmx:unauthorized')))
    await flushMicrotasks()
    assert.ok(windowCount() === 0 && !paneA.isConnected && !getComposerDirtySummary().anyDirty)
  })

  test('typing then switching in the same tick keeps the dirty guard (render-phase sink mirror)', async () => {
    await mount('#/c/1')
    const paneA = findPane(1)!
    const textareaA = paneTextarea(paneA)
    await act(async () => {
      setComposerText(textareaA, 'instant switch')
      navigateTo!({ kind: 'conversation', conversationId: 2 })
    })
    await flushMicrotasks()
    assert.ok(getComposerDirtySummary().anyDirty)
    await openConversation(1)
    assert.ok(readComposerText(paneTextarea(paneA)) === 'instant switch')
  })

  test('real App shell keeps conversation windows alive across hash navigation', async () => {
    await mountRealApp('#/c/1')
    const paneA = findPane(1)!
    const scrollerA = paneScroller(paneA)
    defineScrollerMetrics(scrollerA)
    scrollUpTo(scrollerA, 240)

    await navigateHash('#/c/2')
    assert.ok(paneA.style.display === 'none')
    scrollerA.scrollTop = 0
    await navigateHash('#/c/1')
    assert.ok(findPane(1) === paneA && scrollerA.scrollTop === 240)

    await navigateHash('#/settings/plugins')
    for (let i = 0; i < 40 && !stageElement().classList.contains('is-idle'); i += 1) {
      await act(async () => new Promise((r) => setTimeout(r, 25)))
    }
    assert.ok(stageElement().classList.contains('is-idle'))
    await navigateHash('#/c/1')
    assert.ok(!stageElement().classList.contains('is-idle') && scrollerA.scrollTop === 240)
  })

  test('consumed edit prefill does not resurrect in composer after sending or clearing across A -> B -> A', async () => {
    detailEntriesOverride = { 1: [{ id: '42', kind: 'helmx.input', data: { text: 'steer message', origin: 'human' } }] }
    await mount('#/c/1')
    const paneA = findPane(1)!
    const textareaA = paneTextarea(paneA)
    const editBtn = () => paneA.querySelector<HTMLButtonElement>('button[title="Edit and resend"]')!

    await actClick(editBtn())
    await flushMicrotasks()
    assert.equal(readComposerText(textareaA), 'steer message')
    assert.ok(paneA.querySelector('.composer-edit-banner') !== null)

    await actClick(paneA.querySelector<HTMLButtonElement>('.btn-send')!)
    await flushMicrotasks()
    assert.equal(readComposerText(textareaA), '')

    await openConversation(2)
    await openConversation(1)
    assert.equal(readComposerText(paneTextarea(paneA)), '')
    assert.ok(paneA.querySelector('.composer-edit-banner') === null)

    await actClick(editBtn())
    await flushMicrotasks()
    assert.equal(readComposerText(paneTextarea(paneA)), 'steer message')
    await act(async () => setComposerText(paneTextarea(paneA), ''))
    assert.equal(readComposerText(paneTextarea(paneA)), '')

    await openConversation(2)
    await openConversation(1)
    assert.equal(readComposerText(paneTextarea(paneA)), '')
  })

  test('in-progress history edit mode survives A -> B -> A Activity wake', async () => {
    detailEntriesOverride = { 1: [{ id: '42', kind: 'helmx.input', data: { text: 'pending edit', origin: 'human' } }] }
    await mount('#/c/1')
    const paneA = findPane(1)!
    await actClick(paneA.querySelector<HTMLButtonElement>('button[title="Edit and resend"]')!)
    await flushMicrotasks()
    assert.equal(readComposerText(paneTextarea(paneA)), 'pending edit')
    assert.ok(paneA.querySelector('.composer-edit-banner') !== null)

    await openConversation(2)
    await openConversation(1)
    assert.equal(readComposerText(paneTextarea(paneA)), 'pending edit')
    assert.ok(paneA.querySelector('.composer-edit-banner') !== null)
  })

  test('hidden window clears busy dirty state immediately when in-flight send finishes in the background', async () => {
    const firstSubmit = deferred<void>()
    const secondSubmit = deferred<void>()
    let submitAttempt = 0
    await mount('#/c/1')
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/conversations/1/input' && init?.method === 'POST') {
        submitAttempt += 1
        if (submitAttempt === 1) {
          await firstSubmit.promise
          return jsonOk({})
        }
        await secondSubmit.promise
      }
      return baseFetch(input, init)
    }) as typeof fetch

    const paneA = findPane(1)!
    const sendBtnA = paneA.querySelector<HTMLButtonElement>('.btn-send')!

    await act(async () => setComposerText(paneTextarea(paneA), 'in-flight ok'))
    await actClick(sendBtnA)
    await openConversation(2)
    assert.equal(getComposerDirtySummary().anyDirty, true)

    await act(async () => {
      firstSubmit.resolve()
      await Promise.resolve()
    })
    await flushMicrotasks()
    assert.equal(getComposerDirtySummary().anyDirty, false)

    await openConversation(1)
    await act(async () => setComposerText(paneTextarea(paneA), 'in-flight fail'))
    await actClick(sendBtnA)
    await openConversation(2)
    assert.equal(getComposerDirtySummary().anyDirty, true)

    await act(async () => {
      secondSubmit.reject(new Error('network timeout'))
      await Promise.resolve()
    })
    await flushMicrotasks()
    assert.equal(getComposerDirtySummary().anyDirty, true)
  })

  test('window eviction prunes store details & artifacts while split protection preserves until closed', async () => {
    await mount('#/c/1', { limit: 2 })
    assert.ok(storeRef!.getConversationDetail(1) !== undefined &&
      storeRef!.getConversationArtifactsMap()[1] !== undefined)

    await openConversation(2)
    await openConversation(3)
    assert.equal(windowCount(), 2)
    assert.equal(storeRef!.getConversationDetail(1), undefined)
    assert.equal(storeRef!.getConversationArtifactsMap()[1], undefined)
    assert.ok(storeRef!.getConversationDetail(2) !== undefined && storeRef!.getConversationDetail(3) !== undefined)

    await act(async () => navigateTo!({ kind: 'conversation', conversationId: 1 }, { split: true }))
    await flushMicrotasks()
    assert.equal(windowCount(), 2)
    assert.ok(storeRef!.getConversationDetail(1) !== undefined &&
      storeRef!.getConversationArtifactsMap()[1] !== undefined)

    await act(async () => storeRef!.actions.closeRightStage())
    await flushMicrotasks()
    assert.equal(storeRef!.getConversationDetail(1), undefined)
    assert.equal(storeRef!.getConversationArtifactsMap()[1], undefined)
  })

  test('pendingEntries ignores unloaded idle conversations and clears on detail abort or HTTP failure', async () => {
    await mount('#/c/1', { limit: 2 })
    assert.ok(storeRef && sendEvent)

    await pushEvent(2, { type: 'conversation.entry', conversationId: 4, entry: { id: '401', kind: 'pi.assistant' } })
    assert.equal(storeRef!.getLiveState().seq, 2)
    assert.deepEqual(storeRef!.getLiveState().pendingEntries, {})

    const conv4Deferred = deferred<Response>()
    let conv3Mode: 'hang' | 'fail' = 'hang'
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (/^\/api\/conversations\/4(\?|$)/.test(url) && (init?.method ?? 'GET') === 'GET') return conv4Deferred.promise
      if (/^\/api\/conversations\/3(\?|$)/.test(url) && (init?.method ?? 'GET') === 'GET') {
        if (conv3Mode === 'fail') return jsonOk({ error: { message: 'boom' } }, 500)
        return new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          )
        })
      }
      return baseFetch(input, init)
    }) as typeof fetch

    await act(async () => navigateTo!({ kind: 'conversation', conversationId: 4 }))
    await flushMicrotasks()
    assert.equal(storeRef!.requests.loadingDetailIds.has(4), true)
    await pushEvent(3, { type: 'conversation.entry', conversationId: 4, entry: { id: '402', kind: 'pi.assistant' } })
    assert.deepEqual(storeRef!.getLiveState().pendingEntries[4]?.map((x) => x.id), ['402'])

    await act(async () => conv4Deferred.resolve(jsonOk({
      ...summary(4),
      entries: [{ id: '401', kind: 'helmx.input' }],
    })))
    await flushMicrotasks()
    assert.deepEqual(storeRef!.getConversationDetail(4)?.entries.map((x) => x.id), ['401', '402'])
    assert.equal(storeRef!.getLiveState().pendingEntries[4], undefined)

    await act(async () => navigateTo!({ kind: 'conversation', conversationId: 3 }))
    await flushMicrotasks()
    await pushEvent(4, { type: 'conversation.entry', conversationId: 3, entry: { id: '301', kind: 'pi.assistant' } })
    assert.deepEqual(storeRef!.getLiveState().pendingEntries[3]?.map((x) => x.id), ['301'])

    await openConversation(2)
    assert.equal(storeRef!.requests.loadingDetailIds.has(3), false)
    assert.equal(storeRef!.getLiveState().pendingEntries[3], undefined)

    conv3Mode = 'fail'
    await act(async () => {
      const pending = storeRef!.actions.loadConversationDetail(3, true)
      sendEvent!(eventFrame(
        5,
        { type: 'conversation.entry', conversationId: 3, entry: { id: '302', kind: 'pi.assistant' } },
      ))
      await pending
    })
    await flushMicrotasks()
    assert.equal(storeRef!.getLiveState().pendingEntries[3], undefined)
  })

  test('pure conversation-window-model: default limit is 16 and two-tier LRU evicts idle before busy while strictly capping pool size', () => {
    assert.equal(DEFAULT_CONVERSATION_WINDOW_LIMIT, 16)
    let windows = touchConversationWindows([], 1, 2, new Set([1]))
    windows = touchConversationWindows(windows, 2, 2, new Set([1]))
    windows = touchConversationWindows(windows, 3, 2, new Set([1]))
    assert.deepEqual(windows.map((w) => w.conversationId), [1, 3])
    windows = touchConversationWindows(windows, 4, 2, new Set([1, 3]))
    assert.equal(windows.length, 2)
    assert.deepEqual(windows.map((w) => w.conversationId), [3, 4])
  })
})
