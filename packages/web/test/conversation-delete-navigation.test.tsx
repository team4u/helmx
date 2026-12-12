import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { hangingEventStream, type SseFrameSender } from './helpers/sse-stream.js'
import {
  actClick,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import type { ActiveModal, ResolvedTarget, RightStageState } from '../src/lib/types.js'
import { ConversationPane } from '../src/conversation/ConversationPane.js'
import { HelmxStoreProvider } from '../src/lib/HelmxStoreProvider.js'
import { useHelmxStore } from '../src/lib/store-context.js'

const e = React.createElement

let mounted: MountedDomRoot | undefined
let restoreFetch: (() => void) | undefined
let deleteRequest: { conversationId: number; complete(): void } | undefined
let sendEvent: SseFrameSender | undefined
let observed:
  | { primary: ResolvedTarget; rightTarget: ResolvedTarget | null; rightStage: RightStageState; modal: ActiveModal }
  | undefined
let navigateTo: ((target: ResolvedTarget) => void) | undefined
let historyLog: Array<{ method: 'push' | 'replace'; hash: string }> = []

const summary = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({
    id,
    title: `会话 ${id}`,
    profileId: 'assistant',
    cwd: '/tmp',
    model: 'faux/model',
    createdAt: id,
    updatedAt: id,
    ...overrides,
  })

const conversations = [
  summary(1),
  summary(2),
  summary(3, { nodeId: 'remote-node', cwd: '/remote/work' }),
]

const eventFrame = (seq: number, event: unknown): Uint8Array =>
  new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ seq, event })}\n\n`)

function installFetch(): void {
  restoreFetch = stubFetch(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (url === '/api/events') {
      const stream = hangingEventStream(
        (send) => {
          sendEvent = send
          const payload = {
            bootId: 'test-boot',
            seq: 1,
            conversations,
            pendingAsks: [],
            plugins: [],
            ui: [],
          }
          send(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify(payload)}\n\n`))
        },
        { signal: init?.signal, onTeardown: () => { sendEvent = undefined } },
      )
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (/^\/api\/conversations\/(\d+)\/artifacts$/.test(url) && method === 'GET') return jsonOk([])
    const deleteMatch = /^\/api\/conversations\/(\d+)$/.exec(url)
    if (deleteMatch && method === 'DELETE') {
      const conversationId = Number(deleteMatch[1])
      return new Promise<Response>((resolve) => {
        deleteRequest = {
          conversationId,
          complete() {
            sendEvent?.(eventFrame(2, { type: 'conversation.deleted', conversationId }))
            resolve(jsonOk({}))
          },
        }
      })
    }
    const detailMatch = /^\/api\/conversations\/(\d+)/.exec(url)
    if (detailMatch && method === 'GET') {
      const conversationId = Number(detailMatch[1])
      const found = conversations.find((item) => item.id === conversationId)
      return jsonOk({ ...(found ?? summary(conversationId)), entries: [] })
    }
    return jsonOk(method === 'GET' ? [] : {})
  })
}

function App(): React.ReactNode {
  const store = useHelmxStore()
  observed = {
    primary: store.primaryTarget,
    rightTarget: store.rightTarget,
    rightStage: store.rightStage,
    modal: store.activeModal,
  }
  navigateTo = (target) => store.openTarget(target)
  const pane = (target: ResolvedTarget | null, key: string, props: { isSplit?: boolean } = {}) =>
    target?.kind === 'conversation' ? e(
      ConversationPane,
      { key, conversationId: target.conversationId, ...props },
    ) : null
  return e(
    React.Fragment,
    null,
    pane(store.primaryTarget, `primary:${store.primaryTarget.kind === 'conversation' ? store.primaryTarget.conversationId : 'other'}`),
    pane(store.rightTarget, `split:${store.rightTarget?.kind === 'conversation' ? store.rightTarget.conversationId : 'other'}`, { isSplit: true }),
  )
}

async function settle(): Promise<void> {
  await flushMacrotask()
  await flushMacrotask()
}

async function mount(hash: string): Promise<void> {
  window.history.replaceState(null, '', hash)
  installFetch()
  mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(App)))
  await settle()
}

async function clickDelete(paneIndex: number): Promise<void> {
  const menuButtons =
    [...document.querySelectorAll<HTMLButtonElement>('.pane-more-menu button[aria-label="More conversation actions"]')]
  assert.ok(menuButtons[paneIndex], `第 ${paneIndex} 个会话窗格应有更多操作按钮`)
  await act(async () => {
    menuButtons[paneIndex]!.dispatchEvent(new PointerEvent(
      'pointerdown',
      { button: 0, bubbles: true, cancelable: true },
    ))
  })
  const deleteItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) =>
    item.textContent?.includes('Delete conversation'),
  )
  assert.ok(deleteItem, '菜单中应显示删除会话操作')
  await actClick(deleteItem)
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find(
    (button) => button.textContent?.trim() === 'Delete conversation',
  )
  assert.ok(confirm, '确认对话框应显示删除会话按钮')
  await actClick(confirm)
  await settle()
  assert.ok(deleteRequest, '真实 ConversationPane 应调用删除 API')
}

async function finishDelete(): Promise<void> {
  const request = deleteRequest
  assert.ok(request)
  await act(async () => {
    request.complete()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await settle()
}

describe('conversation-delete-navigation', () => {
  let originalPushState: typeof history.pushState | undefined
  let originalReplaceState: typeof history.replaceState | undefined

  function spyHistory(): void {
    originalPushState = history.pushState.bind(history)
    originalReplaceState = history.replaceState.bind(history)
    history.pushState = ((data: unknown, unused: string, url?: string | URL | null) => {
      historyLog.push({ method: 'push', hash: url === undefined ? window.location.hash : String(url) })
      return originalPushState!(data, unused, url)
    }) as typeof history.pushState
    history.replaceState = ((data: unknown, unused: string, url?: string | URL | null) => {
      historyLog.push({ method: 'replace', hash: url === undefined ? window.location.hash : String(url) })
      return originalReplaceState!(data, unused, url)
    }) as typeof history.replaceState
  }

  afterEach(async () => {
    if (originalPushState !== undefined) history.pushState = originalPushState
    if (originalReplaceState !== undefined) history.replaceState = originalReplaceState
    originalPushState = undefined
    originalReplaceState = undefined
    if (mounted !== undefined) await mounted.unmount()
    mounted = undefined
    restoreFetch?.()
    restoreFetch = undefined
    window.history.replaceState(null, '', '/')
    resetHappyDom()
    sendEvent = undefined
    deleteRequest = undefined
    observed = undefined
    navigateTo = undefined
    historyLog = []
  })

  test('删除右舞台会话只关闭右舞台，主屏会话保持不变', async () => {
    await mount('#/c/1?right=c/2')
    assert.equal(observed?.primary.kind, 'conversation')
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'conversation', conversationId: 2 }])
    await clickDelete(1)
    assert.equal(deleteRequest?.conversationId, 2)
    await finishDelete()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
    assert.equal(observed?.rightTarget, null)
    assert.deepEqual(observed?.rightStage.tabs, [])
  })

  test('删除本机主屏会话 replace 回该智能体待命态（不选其他会话）', async () => {
    spyHistory()
    await mount('#/c/1')
    await clickDelete(0)
    assert.equal(deleteRequest?.conversationId, 1)
    await finishDelete()
    assert.deepEqual(observed?.primary, { kind: 'agent', profileId: 'assistant', cwd: '/tmp' })
    const last = historyLog[historyLog.length - 1]
    assert.ok(last)
    assert.equal(last.method, 'replace')
    assert.equal(last.hash, `#/a/assistant?cwd=${encodeURIComponent('/tmp')}`)
    assert.equal(window.location.hash, `#/a/assistant?cwd=${encodeURIComponent('/tmp')}`)
  })

  test('删除远端主屏会话：待命目标继承节点与目录，不悄悄切回本机', async () => {
    spyHistory()
    await mount('#/c/3')
    await clickDelete(0)
    assert.equal(deleteRequest?.conversationId, 3)
    await finishDelete()
    assert.deepEqual(observed?.primary, {
      kind: 'agent',
      profileId: 'assistant',
      nodeId: 'remote-node',
      cwd: '/remote/work',
    })
    assert.equal(window.location.hash, `#/a/assistant?node=remote-node&cwd=${encodeURIComponent('/remote/work')}`)
  })

  test('删除请求等待期间用户切换会话，迟到的删除事件不覆盖新导航', async () => {
    await mount('#/c/1')
    await clickDelete(0)
    await act(async () => {
      navigateTo?.({ kind: 'conversation', conversationId: 2 })
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 2 })
    await finishDelete()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 2 })
  })
})
