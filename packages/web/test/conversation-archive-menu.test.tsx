/**
 * 会话明细顶栏「更多操作」菜单的归档/恢复交互与总览已归档批量操作测试。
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
import { makeConversation, makeSnapshotFrame } from './helpers/fixtures.js'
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

const summary = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: `会话 ${id}`, cwd: '/tmp', model: 'faux/model', createdAt: id, updatedAt: id, ...overrides })
const eventFrame = (event: unknown) => new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ seq: eventSeq++, event })}\n\n`)

function installFetch(): void {
  restoreFetch?.()
  restoreFetch = stubFetch(async (input, init) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
    if (url === '/api/events') {
      return new Response(
        hangingEventStream(
          (send) => { sendEvent = send; send(new TextEncoder().encode(makeSnapshotFrame({ bootId: 'test-boot', conversations }))) },
          { signal: init?.signal, onTeardown: () => { sendEvent = undefined } },
        ),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }
    if (/^\/api\/conversations\/(\d+)\/artifacts$/.test(url) && method === 'GET') return jsonOk([])
    if (/^\/api\/conversations\/\d+$/.test(url) && method === 'PATCH') {
      const body = init?.body ? (JSON.parse(String(init.body)) as { tags?: string[] }) : {}
      patchRequests.push({ url, method, body })
      const id = Number(/\/api\/conversations\/(\d+)$/.exec(url)![1])
      const updated = { ...conversations.find((c) => c.id === id)!, ...body } as ConversationSummary
      if (!holdPatch) { sendEvent?.(eventFrame({ type: 'conversation.upsert', conversation: updated })); return jsonOk(updated) }
      return await new Promise<Response>((resolve) => {
        pendingPatches.push({ complete() { sendEvent?.(eventFrame({ type: 'conversation.upsert', conversation: updated })); resolve(jsonOk(updated)) } })
      })
    }
    if (url === '/api/conversations/bulk-delete' && method === 'POST') {
      const ids = init?.body ? ((JSON.parse(String(init.body)) as { ids?: number[] }).ids ?? []) : []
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
    const dm = /^\/api\/conversations\/(\d+)/.exec(url)
    if (dm && method === 'GET') {
      const cid = Number(dm[1])
      return jsonOk({ ...(conversations.find((x) => x.id === cid) ?? summary(cid)), entries: [] })
    }
    return jsonOk(method === 'GET' ? [] : {})
  })
}

function App(): React.ReactNode {
  const store = useHelmxStore()
  observed = { primary: store.primaryTarget, split: store.rightTarget, rightStage: store.rightStage, notices: store.notices.map((n) => ({ title: n.title, level: n.level })) }
  navigateTo = (t) => store.openTarget(t)
  const pane = (t: ResolvedTarget | null, prefix: string, props: { isSplit?: boolean } = {}) =>
    t?.kind === 'conversation' ? e(ConversationPane, { key: `${prefix}:${t.conversationId}`, conversationId: t.conversationId, ...props }) : null
  return e(
    React.Fragment, null,
    store.primaryTarget.kind === 'overview' ? e(ConversationOverview, { key: 'primary:overview' }) : pane(store.primaryTarget, 'primary'),
    pane(store.rightTarget, 'split', { isSplit: true }),
  )
}

const settle = async () => { await flushMacrotask(0); await flushMacrotask(0) }
async function mount(hash: string) {
  eventSeq = 2
  window.history.replaceState(null, '', hash)
  installFetch()
  mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(App)))
  await settle()
}
async function openMenu(paneIndex = 0) {
  const btn = document.querySelectorAll<HTMLButtonElement>('.pane-more-menu button[aria-label="More conversation actions"]')[paneIndex]!
  assert.ok(btn)
  await act(async () => btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
}
async function clickMenuItem(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes(label))!
  assert.ok(item, `菜单中应显示「${label}」`)
  await actClick(item); await settle()
}
const pushUpsert = async (conv: ConversationSummary) => { await act(async () => { sendEvent?.(eventFrame({ type: 'conversation.upsert', conversation: conv })); await flushMacrotask(0) }); await settle() }

describe('conversation-archive-menu', () => {
  let restoreHistory: (() => void) | undefined

  function spyHistory() {
    const origPush = history.pushState.bind(history), origReplace = history.replaceState.bind(history)
    const wrap = (method: 'push' | 'replace', orig: typeof history.pushState): typeof history.pushState =>
      ((d, u, url) => { historyLog.push({ method, hash: url === undefined ? window.location.hash : String(url) }); return orig(d, u, url) }) as typeof history.pushState
    history.pushState = wrap('push', origPush)
    history.replaceState = wrap('replace', origReplace)
    restoreHistory = () => { history.pushState = origPush; history.replaceState = origReplace }
  }

  afterEach(() => {
    restoreHistory?.(); restoreHistory = undefined
    mounted?.unmount(); mounted = undefined
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
    clearWindowUiStateStorage()
    restoreFetch?.(); restoreFetch = undefined
    sendEvent = observed = navigateTo = undefined
    patchRequests = []; deleteRequests = []; holdPatch = false; pendingPatches = []; historyLog = []; eventSeq = 2
  })

  test('明细菜单归档本机/远端主屏、右舞台与堆叠右舞台会话，以及恢复已归档会话', async () => {
    // 1. 本机主屏归档 replace 跳待命
    spyHistory()
    conversations = [summary(1, { tags: ['important'] })]
    await mount('#/c/1'); await openMenu(); await clickMenuItem('Archive conversation')
    assert.deepEqual(patchRequests, [{ url: '/api/conversations/1', method: 'PATCH', body: { tags: ['important', ARCHIVED_TAG] } }])
    assert.deepEqual(observed?.primary, { kind: 'agent', profileId: 'assistant', cwd: '/tmp' })
    assert.ok(observed?.notices.some((n) => n.title === 'Conversations archived'))
    const localHash = `#/a/assistant?cwd=${encodeURIComponent('/tmp')}`
    assert.deepEqual(historyLog.at(-1), { method: 'replace', hash: localHash })
    assert.equal(window.location.hash, localHash)

    // 2. 远端主屏归档继承节点与目录
    mounted?.unmount(); patchRequests = []; historyLog = []
    conversations = [summary(3, { nodeId: 'remote-node', cwd: '/remote/work' })]
    await mount('#/c/3'); await openMenu(); await clickMenuItem('Archive conversation')
    assert.deepEqual(observed?.primary, { kind: 'agent', profileId: 'assistant', nodeId: 'remote-node', cwd: '/remote/work' })
    assert.equal(window.location.hash, `#/a/assistant?node=remote-node&cwd=${encodeURIComponent('/remote/work')}`)

    // 3. 右舞台单页归档替换为待命，堆叠右舞台剥离栈顶保留下层帧
    mounted?.unmount(); patchRequests = []
    conversations = [summary(1), summary(2)]
    await mount('#/c/1?right=c/2'); await openMenu(1); await clickMenuItem('Archive conversation')
    assert.equal(patchRequests[0]?.url, '/api/conversations/2')
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
    assert.deepEqual(observed?.split, { kind: 'agent', profileId: 'assistant', cwd: '/tmp' })

    mounted?.unmount(); patchRequests = []
    await mount('#/c/1?right=wb/artifacts')
    window.history.replaceState(null, '', '#/c/1?right=c/2')
    await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange'))); await settle()
    await openMenu(1); await clickMenuItem('Archive conversation')
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

    // 4. 恢复已归档会话不导航
    mounted?.unmount(); patchRequests = []
    conversations = [summary(1, { tags: ['important', ARCHIVED_TAG] })]
    await mount('#/c/1'); await openMenu(); await clickMenuItem('Restore conversation')
    assert.deepEqual(patchRequests, [{ url: '/api/conversations/1', method: 'PATCH', body: { tags: ['important'] } }])
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
    assert.ok(observed?.notices.some((n) => n.title === 'Conversations restored'))
  })

  test('总览已归档页全选批量删除（取消/确认）与批量恢复', async () => {
    conversations = [summary(1), summary(2, { tags: [ARCHIVED_TAG] }), summary(3, { tags: [ARCHIVED_TAG] })]
    await mount('#/overview?sp.bucket=archived')
    assert.equal(document.querySelectorAll('.overview-card').length, 2)
    await actClick(document.querySelector<HTMLButtonElement>('button.overview-batch-toggle')!); await settle()

    const barBtn = (pred: (b: HTMLButtonElement) => boolean) =>
      [...document.querySelectorAll<HTMLButtonElement>('.overview-batch-bar .batch-bar-actions .btn')].find(pred)!
    const restoreBtn = barBtn((b) => Boolean(b.textContent?.startsWith('Restore')))
    const deleteBtn = barBtn((b) => Boolean(b.textContent?.startsWith('Delete')))
    assert.ok(restoreBtn.disabled && deleteBtn.disabled)

    await actClick(barBtn((b) => b.textContent === 'Select all')); await settle()
    assert.ok(!restoreBtn.disabled && restoreBtn.textContent === 'Restore (2)' && !deleteBtn.disabled && deleteBtn.textContent === 'Delete (2)')

    const dialogBtn = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].find((b) => b.textContent?.trim() === label)!
    await actClick(deleteBtn); await settle()
    assert.ok(document.querySelector('[role="alertdialog"]')?.textContent?.includes('Delete 2 selected conversations?'))
    await actClick(dialogBtn('Cancel')); await settle()
    assert.deepEqual(deleteRequests, [])
    assert.ok(document.querySelector('[role="alertdialog"]') === null)

    await actClick(deleteBtn); await settle()
    await actClick(dialogBtn('Delete conversation')); await settle()
    assert.deepEqual(deleteRequests, ['/api/conversations/bulk-delete'])
    assert.ok(document.querySelectorAll('.overview-card').length === 0 && document.body.textContent?.includes('No archived conversations') && observed?.notices.some((n) => n.title === 'Bulk delete completed'))

    // 批量恢复
    mounted?.unmount(); patchRequests = []
    conversations = [summary(1), summary(2, { tags: ['keep', ARCHIVED_TAG] })]
    await mount('#/overview?sp.bucket=archived')
    await actClick(document.querySelector<HTMLButtonElement>('button.overview-batch-toggle')!); await settle()
    await actClick(barBtn((b) => b.textContent === 'Select all')); await settle()
    await actClick(barBtn((b) => Boolean(b.textContent?.startsWith('Restore')))); await settle()
    assert.deepEqual(patchRequests, [{ url: '/api/conversations/2', method: 'PATCH', body: { tags: ['keep'] } }])
    assert.ok(observed?.notices.some((n) => n.title === 'Bulk Restore completed'))
  })

  test('SSE 非当前归档/常规改名不导航、在途切换保护、资格隐藏与非模态点击外部关闭', async () => {
    conversations = [summary(1), summary(2)]
    await mount('#/c/1')
    await pushUpsert(summary(2, { tags: [ARCHIVED_TAG] }))
    await pushUpsert(summary(1, { title: '改名后' }))
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })

    // 非模态点击外部关闭且不抢焦点
    const outsideBtn = document.createElement('button')
    outsideBtn.type = 'button'
    let outsideClicks = 0
    outsideBtn.addEventListener('click', () => { outsideClicks += 1; outsideBtn.focus() })
    document.body.appendChild(outsideBtn)
    await openMenu()
    assert.ok(document.querySelector('[role="menu"]') && document.body.style.pointerEvents !== 'none')
    const menuTrigger = document.querySelector<HTMLButtonElement>('.pane-more-menu button[aria-label="More conversation actions"]')!
    await act(async () => { outsideBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })); outsideBtn.click() })
    await settle()
    assert.ok(outsideClicks === 1 && !document.querySelector('[role="menu"]') && document.activeElement !== menuTrigger)
    outsideBtn.remove()

    // 在途归档切换保护
    mounted?.unmount(); holdPatch = true
    conversations = [summary(1), summary(2)]
    await mount('#/c/1'); await openMenu(); await clickMenuItem('Archive conversation')
    await act(async () => navigateTo?.({ kind: 'conversation', conversationId: 2 })); await settle()
    await act(async () => { for (const req of pendingPatches.splice(0)) req.complete(); await flushMacrotask(0) }); await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 2 })

    // 资格：helmx 托管与子代理派生会话隐藏归档项
    mounted?.unmount(); holdPatch = false
    conversations = [summary(1, { ownedBy: 'helmx' }), summary(2, { parentConversationId: 1 })]
    await mount('#/c/1'); await openMenu()
    assert.equal([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Archive conversation')), false)
    window.history.replaceState(null, '', '#/c/2')
    await mounted!.rerender(e(HelmxStoreProvider, null, e(App))); await settle()
    await openMenu()
    assert.equal([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((el) => el.textContent?.includes('Archive conversation')), false)
  })
})
