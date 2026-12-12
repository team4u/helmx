/**
 * 会话明细顶栏「更多操作」菜单的归档/恢复交互测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { hangingEventStream, type SseFrameSender } from './helpers/sse-stream.js'
import { clearWindowUiStateStorage } from './helpers/store.js'
import { actClick, flushMacrotask, mountDomRoot, type MountedDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeConversation } from './helpers/fixtures.js'
import type { ResolvedTarget, RightStageState } from '../src/lib/types.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const e = React.createElement

let mounted: MountedDomRoot | undefined
let restoreFetch: (() => void) | undefined
let sendEvent: SseFrameSender | undefined
let observed: { primary: ResolvedTarget; split: ResolvedTarget | null; rightStage: RightStageState; notices: Array<{ title: string; level: string }> } | undefined
let navigateTo: ((target: ResolvedTarget) => void) | undefined
let patchRequests: Array<{ url: string; method: string; body: { tags?: string[] } }> = []
let holdPatch = false
let pendingPatches: Array<{ complete(): void }> = []
let historyLog: Array<{ method: 'push' | 'replace'; hash: string }> = []
let deleteRequests: string[] = []
let conversations: ConversationSummary[] = []
let eventSeq = 2

const summary = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, cwd: '/tmp', model: 'faux/model', createdAt: id, updatedAt: id, ...overrides })

const eventFrame = (event: unknown): Uint8Array =>
  new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ seq: eventSeq++, event })}\n\n`)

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
    if (/^\/api\/conversations\/\d+$/.test(url) && method === 'PATCH') {
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { tags?: string[] })
      patchRequests.push({ url, method, body })
      const id = Number(/\/api\/conversations\/(\d+)$/.exec(url)![1])
      const updated = { ...conversations.find((c) => c.id === id)!, ...body } as ConversationSummary
      if (!holdPatch) {
        sendEvent?.(eventFrame({ type: 'conversation.upsert', conversation: updated }))
        return jsonOk(updated)
      }
      return await new Promise<Response>((resolve) => {
        pendingPatches.push({
          complete() {
            sendEvent?.(eventFrame({ type: 'conversation.upsert', conversation: updated }))
            resolve(jsonOk(updated))
          },
        })
      })
    }
    if (url === '/api/conversations/bulk-delete' && method === 'POST') {
      const ids = (init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { ids?: number[] })).ids ?? []
      deleteRequests.push(url)
      conversations = conversations.filter((c) => !ids.includes(c.id))
      for (const id of ids) sendEvent?.(eventFrame({ type: 'conversation.deleted', conversationId: id }))
      return jsonOk({ deleted: ids, failures: [] })
    }
    if (/^\/api\/conversations\/\d+$/.test(url) && method === 'DELETE') {
      const id = Number(/\/api\/conversations\/(\d+)$/.exec(url)![1])
      deleteRequests.push(url)
      conversations = conversations.filter((c) => c.id !== id)
      sendEvent?.(eventFrame({ type: 'conversation.deleted', conversationId: id }))
      return jsonOk({})
    }
    const detailMatch = /^\/api\/conversations\/(\d+)/.exec(url)
    if (detailMatch && method === 'GET') {
      const cid = Number(detailMatch[1])
      return jsonOk({ ...(conversations.find((item) => item.id === cid) ?? summary(cid)), entries: [] })
    }
    return method === 'GET' ? jsonOk([]) : jsonOk({})
  })
}

function App(): React.ReactNode {
  const store = useHelmxStore()
  observed = {
    primary: store.primaryTarget,
    split: store.rightTarget,
    rightStage: store.rightStage,
    notices: store.notices.map((n) => ({ title: n.title, level: n.level })),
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
    store.primaryTarget.kind === 'overview'
      ? e(ConversationOverview, { key: 'primary:overview' })
      : pane(store.primaryTarget, `primary:${store.primaryTarget.kind === 'conversation' ? store.primaryTarget.conversationId : 'other'}`),
    pane(store.rightTarget, `split:${store.rightTarget?.kind === 'conversation' ? store.rightTarget.conversationId : 'other'}`, { isSplit: true }),
  )
}

const settle = async (): Promise<void> => {
  await flushMacrotask(0)
  await flushMacrotask(0)
}

async function mount(hash: string): Promise<void> {
  window.history.replaceState(null, '', hash)
  installFetch()
  mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(App)))
  await settle()
}

async function openMenu(paneIndex = 0): Promise<void> {
  const menuButtons =
    [...document.querySelectorAll<HTMLButtonElement>('.pane-more-menu button[aria-label="More conversation actions"]')]
  assert.ok(menuButtons[paneIndex])
  await act(async () => menuButtons[paneIndex]!.dispatchEvent(new PointerEvent(
    'pointerdown',
    { button: 0, bubbles: true, cancelable: true },
  )))
}

async function clickMenuItem(label: string): Promise<void> {
  const item =
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes(label))!
  assert.ok(item, `菜单中应显示「${label}」`)
  await actClick(item)
  await settle()
}

async function pushConversationEvent(conversation: ConversationSummary): Promise<void> {
  await act(async () => {
    sendEvent?.(eventFrame({ type: 'conversation.upsert', conversation }))
    await new Promise((r) => setTimeout(r, 0))
  })
  await settle()
}

async function completePendingPatches(): Promise<void> {
  const pending = pendingPatches.splice(0)
  await act(async () => {
    for (const req of pending) req.complete()
    await new Promise((r) => setTimeout(r, 0))
  })
  await settle()
}

describe('conversation-archive-menu', () => {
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

  afterEach(() => {
    if (originalPushState !== undefined) history.pushState = originalPushState
    if (originalReplaceState !== undefined) history.replaceState = originalReplaceState
    originalPushState = originalReplaceState = undefined
    mounted?.unmount()
    mounted = undefined
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
    clearWindowUiStateStorage()
    restoreFetch?.()
    restoreFetch = undefined
    sendEvent = observed = navigateTo = undefined
    patchRequests = []
    deleteRequests = []
    holdPatch = false
    pendingPatches = []
    historyLog = []
    eventSeq = 2
  })

  test('明细菜单归档当前主屏会话：PATCH 追加 helmx:archived，replace 跳到待命页', async () => {
    spyHistory()
    conversations = [summary(1, { tags: ['important'] })]
    await mount('#/c/1')
    await openMenu()
    await clickMenuItem('Archive conversation')
    assert.deepEqual(
      patchRequests,
      [{ url: '/api/conversations/1', method: 'PATCH', body: { tags: ['important', ARCHIVED_TAG] } }],
    )
    assert.deepEqual(observed?.primary, { kind: 'agent', profileId: 'assistant', cwd: '/tmp' })
    assert.ok(observed?.notices.some((n) => n.title === 'Conversations archived'))
    const expectedHash = `#/a/assistant?cwd=${encodeURIComponent('/tmp')}`
    assert.deepEqual(historyLog.at(-1), { method: 'replace', hash: expectedHash })
    assert.equal(window.location.hash, expectedHash)
  })

  test('明细菜单归档远端主屏会话：待命目标继承节点与目录，不悄悄切回本机', async () => {
    spyHistory()
    conversations = [summary(3, { nodeId: 'remote-node', cwd: '/remote/work' })]
    await mount('#/c/3')
    await openMenu()
    await clickMenuItem('Archive conversation')
    assert.deepEqual(
      observed?.primary,
      { kind: 'agent', profileId: 'assistant', nodeId: 'remote-node', cwd: '/remote/work' },
    )
    assert.equal(window.location.hash, `#/a/assistant?node=remote-node&cwd=${encodeURIComponent('/remote/work')}`)
  })

  test('归档右舞台目标：右舞台会话原地替换为待命页，主屏会话保持不变', async () => {
    conversations = [summary(1), summary(2)]
    await mount('#/c/1?right=c/2')
    await openMenu(1)
    await clickMenuItem('Archive conversation')
    assert.equal(patchRequests[0]?.url, '/api/conversations/2')
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
    assert.deepEqual(observed?.split, { kind: 'agent', profileId: 'assistant', cwd: '/tmp' })
  })

  test('归档堆叠右舞台会话：从栈顶剥离并保留下层帧与主屏', async () => {
    conversations = [summary(1), summary(2)]
    await mount('#/c/1?right=wb/artifacts')
    window.history.replaceState(null, '', '#/c/1?right=c/2')
    await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
    await settle()
    await openMenu(1)
    await clickMenuItem('Archive conversation')
    assert.equal(patchRequests[0]?.url, '/api/conversations/2')
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
  })

  test('恢复已归档会话不导航：主屏目标保持当前会话', async () => {
    conversations = [summary(1, { tags: ['important', ARCHIVED_TAG] })]
    await mount('#/c/1')
    await openMenu()
    await clickMenuItem('Restore conversation')
    assert.deepEqual(patchRequests, [{ url: '/api/conversations/1', method: 'PATCH', body: { tags: ['important'] } }])
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
    assert.ok(observed?.notices.some((n) => n.title === 'Conversations restored'))
  })

  test('总览已归档页全选后支持批量恢复与批量删除：确认后单次 bulk-delete，列表随 conversation.deleted 清空', async () => {
    conversations = [summary(1), summary(2, { tags: [ARCHIVED_TAG] }), summary(3, { tags: [ARCHIVED_TAG] })]
    await mount('#/overview?sp.bucket=archived')
    assert.equal(document.querySelectorAll('.overview-card').length, 2)

    await actClick(document.querySelector<HTMLButtonElement>('button.overview-batch-toggle')!)
    await settle()

    const barBtn = (pred: (b: HTMLButtonElement) => boolean) =>
      [...document.querySelectorAll<HTMLButtonElement>('.overview-batch-bar .batch-bar-actions .btn')].find(pred)!
    const restoreBtn = barBtn((b) => Boolean(b.textContent?.startsWith('Restore')))
    const deleteBtn = barBtn((b) => Boolean(b.textContent?.startsWith('Delete')))
    assert.ok(restoreBtn.disabled && deleteBtn.disabled)

    await actClick(barBtn((b) => b.textContent === 'Select all'))
    await settle()
    assert.equal(restoreBtn.disabled, false)
    assert.equal(restoreBtn.textContent, 'Restore (2)')
    assert.equal(deleteBtn.disabled, false)
    assert.equal(deleteBtn.textContent, 'Delete (2)')

    const dialogBtn = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
        .find((b) => b.textContent?.trim() === label)!
    await actClick(deleteBtn)
    await settle()
    assert.ok(document.querySelector('[role="alertdialog"]')?.textContent?.includes('Delete 2 selected conversations?'))
    await actClick(dialogBtn('Cancel'))
    await settle()
    assert.deepEqual(deleteRequests, [])
    assert.ok(document.querySelector('[role="alertdialog"]') === null)

    await actClick(deleteBtn)
    await settle()
    await actClick(dialogBtn('Delete conversation'))
    await settle()

    assert.deepEqual(deleteRequests, ['/api/conversations/bulk-delete'])
    assert.equal(document.querySelectorAll('.overview-card').length, 0)
    assert.ok(document.body.textContent?.includes('No archived conversations'))
    assert.ok(observed?.notices.some((n) => n.title === 'Bulk delete completed'))
  })

  test('总览已归档页批量恢复：发送去掉 helmx:archived 的 PATCH 并弹出恢复通知', async () => {
    conversations = [summary(1), summary(2, { tags: ['keep', ARCHIVED_TAG] })]
    await mount('#/overview?sp.bucket=archived')

    await actClick(document.querySelector<HTMLButtonElement>('button.overview-batch-toggle')!)
    await settle()
    const barBtns = () =>
      [...document.querySelectorAll<HTMLButtonElement>('.overview-batch-bar .batch-bar-actions .btn')]
    await actClick(barBtns().find((b) => b.textContent === 'Select all')!)
    await settle()
    await actClick(barBtns().find((b) => b.textContent?.startsWith('Restore'))!)
    await settle()

    assert.deepEqual(patchRequests, [{ url: '/api/conversations/2', method: 'PATCH', body: { tags: ['keep'] } }])
    assert.ok(observed?.notices.some((n) => n.title === 'Bulk Restore completed'))
  })

  test('SSE 推送归档非当前打开会话：仅列表更新，不导航', async () => {
    conversations = [summary(1), summary(2)]
    await mount('#/c/1')
    await pushConversationEvent(summary(2, { tags: [ARCHIVED_TAG] }))
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
  })

  test('无 tags 迁移的常规 upsert（如改标题）不触发归档导航', async () => {
    conversations = [summary(1)]
    await mount('#/c/1')
    await pushConversationEvent(summary(1, { title: '改名后' }))
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
  })

  test('归档请求在途时用户切换会话，迟到的迁移事件不覆盖新导航', async () => {
    conversations = [summary(1), summary(2)]
    holdPatch = true
    await mount('#/c/1')
    await openMenu()
    await clickMenuItem('Archive conversation')
    await act(async () => navigateTo?.({ kind: 'conversation', conversationId: 2 }))
    await settle()
    await completePendingPatches()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 2 })
  })

  test('明细菜单归档资格：helmx 托管与子代理派生会话不渲染归档项', async () => {
    conversations = [summary(1, { ownedBy: 'helmx' }), summary(2, { parentConversationId: 1 })]
    await mount('#/c/1')
    await openMenu()
    assert.equal(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Archive conversation')),
      false,
    )

    window.history.replaceState(null, '', '#/c/2')
    await mounted!.rerender(e(HelmxStoreProvider, null, e(App)))
    await settle()
    await openMenu()
    assert.equal(
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Archive conversation')),
      false,
    )
  })

  test('明细「更多操作」菜单为非模态：打开后点击外部会话按钮一次即关闭菜单并切换，且不抢回焦点', async () => {
    conversations = [summary(1), summary(2)]
    await mount('#/c/1')

    const outsideBtn = document.createElement('button')
    outsideBtn.type = 'button'
    outsideBtn.textContent = '切换到会话 2'
    let outsideClickCount = 0
    outsideBtn.addEventListener('click', () => {
      outsideClickCount += 1
      outsideBtn.focus()
    })
    document.body.appendChild(outsideBtn)

    await openMenu()
    assert.ok(document.querySelector('[role="menu"]'))
    assert.notEqual(document.body.style.pointerEvents, 'none')

    const menuTrigger =
      document.querySelector<HTMLButtonElement>('.pane-more-menu button[aria-label="More conversation actions"]')!
    await act(async () => {
      outsideBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      outsideBtn.click()
    })
    await settle()

    assert.equal(outsideClickCount, 1)
    assert.ok(document.querySelector('[role="menu"]') === null)
    assert.ok(document.activeElement !== menuTrigger)
    outsideBtn.remove()
  })
})
