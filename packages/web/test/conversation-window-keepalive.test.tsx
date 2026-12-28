import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { Fragment, StrictMode, act, createElement as e, type ReactElement, useContext, useState } from 'react'
import type { ConversationEntry, ConversationSummary } from '@helmx/protocol'
import { conversationFeed, stubConversationReads } from './helpers/conversation-feed.js'
import { actClick, flushMicrotasks, mockMatchMedia, mountDomRoot, resetHappyDom, waitForCondition, type MockMatchMediaHandle, type MountedDomRoot } from './helpers/dom-harness.js'
import { actHashChange, getByLabel } from './helpers/dom-interactions.js'
import { jsonOk } from './helpers/fetch-stub.js'
import { deferred, makeAssistantEntry, makeConversation, makeUserEntry } from './helpers/fixtures.js'
import { findVisibleComposerEditor, readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ResolvedTarget } from '../src/lib/types.js'

const { ConversationPreview } = await import('@helmx/plugin-client')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { ConversationWindowStage } = await import('../src/conversation/ConversationWindowStage.js')
const { RightStageShell } = await import('../src/conversation/RightStageShell.js')
const { TooltipProvider } = await import('@helmx/ui')
const { DEFAULT_CONVERSATION_WINDOW_LIMIT, touchConversationWindows } = await import('../src/conversation/conversation-window-model.js')
const { RIGHT_STAGE_INLINE_MIN_WIDTH } = await import('../src/lib/types.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { HelmxExternalStoreContext, useHasRememberedRightConversations, useHelmxStore, useRightStage } = await import('../src/lib/store-context.js')
const { createPluginClientHostPort } = await import('../src/lib/plugin-client-host.js')
const { openConversationLink } = await import('../src/lib/workbench-navigation.js')
const { dispatchComposerInsert } = await import('../src/conversation/composer-inserts.js')
const { getComposerDirtySummary } = await import('../src/conversation/composer-dirty.js')
const { App: HelmxApp } = await import('../src/App.js')

let mounted: MountedDomRoot | undefined
let restoreFetch: (() => void) | undefined
let mediaHandle: MockMatchMediaHandle | undefined
const feed = conversationFeed(() => ({ conversations }))
let navigateTo: ((target: ResolvedTarget, opts?: { split?: boolean }) => void) | undefined
let storeRef: HelmxExternalStore | undefined
const detailFetchLog: number[] = []
let detailEntriesOverride: Record<number, ConversationEntry[]> = {}

const summary = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation(id, { title: `keepalive-c${id}`, cwd: '/tmp', model: 'faux/model', createdAt: id, updatedAt: id, ...overrides })
let conversations: ConversationSummary[] = [summary(1), summary(2), summary(3), summary(4)]

const mockDesktopInlineViewport = () => { mediaHandle?.restore(); mediaHandle = mockMatchMedia((q) => q === `(min-width: ${RIGHT_STAGE_INLINE_MIN_WIDTH}px)`) }

function installFetch(): void {
  restoreFetch?.()
  restoreFetch = stubConversationReads(feed, id => {
    detailFetchLog.push(id)
    return { ...(conversations.find(c => c.id === id) ?? summary(id)), entries: detailEntriesOverride[id] ?? [] }
  })
}

function Harness({ limit, rightStageShell, rightLimit }: { limit?: number; rightStageShell?: boolean; rightLimit?: number }) {
  const store = useHelmxStore()
  const rightStage = useRightStage()
  const hasRemembered = useHasRememberedRightConversations()
  storeRef = useContext(HelmxExternalStoreContext) ?? undefined
  navigateTo = (t, opts) => store.openTarget(t, opts)
  const activeConversationId = store.primaryTarget.kind === 'conversation' ? store.primaryTarget.conversationId : null
  const primary = e('div', { className: 'helmx-primary-pane' }, e(ConversationWindowStage, { activeConversationId, ...(limit !== undefined ? { limit } : {}) }))
  if (rightStageShell) {
    const mountRight = rightStage.tabs.length > 0 || hasRemembered
    return e(TooltipProvider, null, e('div', { className: 'helmx-panes' }, primary,
      mountRight ? e('div', { className: 'helmx-right-pane', hidden: !store.rightOpen },
        e(RightStageShell, { inline: true, activeConversationId: activeConversationId ?? undefined, ...(rightLimit !== undefined ? { conversationWindowLimit: rightLimit } : {}), renderTargetPane: () => e('div', { className: 'stub-right-target' }) }),
      ) : null,
    ))
  }
  return e(Fragment, null, primary,
    store.rightTarget?.kind === 'conversation'
      ? e('div', { className: 'helmx-split-pane' }, e(ConversationPane, { key: `split-conv-${store.rightTarget.conversationId}`, conversationId: store.rightTarget.conversationId, isSplit: true }))
      : null,
  )
}

async function mountTree(hash: string, tree: ReactElement) {
  mounted?.unmount()
  document.body.innerHTML = ''
  window.history.replaceState(null, '', hash)
  installFetch()
  mounted = await mountDomRoot(tree)
  await flushMicrotasks()
}

const mount = (hash: string, opts: { strictMode?: boolean; limit?: number; rightStageShell?: boolean; rightLimit?: number } = {}) => {
  const tree = e(Harness, opts)
  return mountTree(hash, e(HelmxStoreProvider, null, opts.strictMode ? e(StrictMode, null, tree) : tree))
}
const mountRealApp = (hash: string) => mountTree(hash, e(HelmxApp))
const findPanes = (cid: number) => [...document.querySelectorAll<HTMLElement>('.helmx-pane')].filter((p) => p.querySelector('.pane-title-btn')?.textContent?.includes(`keepalive-c${cid}`))
const findPane = (cid: number) => findPanes(cid)[0] ?? null
const paneScroller = (p: HTMLElement) => p.querySelector<HTMLElement>('.timeline-scroll')!
const paneTextarea = (p: HTMLElement) => findVisibleComposerEditor(p)!
const setScrollAt = (sc: HTMLElement, top: number) => {
  Object.defineProperties(sc, { scrollHeight: { get: () => 1000, configurable: true }, clientHeight: { get: () => 400, configurable: true } })
  act(() => { sc.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })); sc.scrollTop = top; sc.dispatchEvent(new Event('scroll')) })
}
const stageEl = () => document.querySelector<HTMLElement>('.conversation-window-stage')!
const windowCount = () => Number(stageEl().getAttribute('data-conversation-windows'))

async function openConv(conversationId: number) {
  await act(async () => navigateTo!({ kind: 'conversation', conversationId }))
  await flushMicrotasks()
}
async function navHash(hash: string) {
  await actHashChange(hash)
  await flushMicrotasks()
}
const pushEvent = async (seq: number, event: unknown) => { await act(async () => feed.emit!(seq, event)); await flushMicrotasks() }

describe('conversation-window-keepalive', () => {
  afterEach(() => {
    mounted?.unmount(); mounted = undefined
    mediaHandle?.restore(); mediaHandle = undefined
    restoreFetch?.(); restoreFetch = undefined
    feed.reset()
    navigateTo = storeRef = undefined
    detailEntriesOverride = {}
    conversations = [summary(1), summary(2), summary(3), summary(4)]
    resetHappyDom()
  })

  test('a mobile workbench conversation can suspend and resume a linked preview above the overlay', async () => {
    mediaHandle = mockMatchMedia(q => q.includes('max-width'), { innerWidth: 390 })
    detailEntriesOverride[4] = [makeUserEntry('Question'), makeAssistantEntry('[Follow progress](conversation:2)', { id: 2 })]
    await mountRealApp('#/c/1?right=c/4')
    const overlay = '.right-stage-overlay-dialog'
    const reader = '.conversation-preview'
    const hash = window.location.hash
    await actClick(document.querySelector(`${overlay} a.helmx-target-link`))
    const input = await waitForComposerEditor(document.querySelector(reader)!)
    await act(async () => setComposerText(input, 'Still editing'))
    await actClick(document.querySelector(`${reader} [aria-label="Suspend preview"], ${reader} [aria-label="挂起预览"]`))
    const resume = document.querySelector(`${overlay} [data-resume-preview]`)
    assert.ok(resume)
    await actClick(resume)
    assert.ok(await waitForComposerEditor(document.querySelector(reader)!) === input)
    assert.equal(input.value, 'Still editing')
    assert.equal(window.location.hash, hash)
  })

  test('embedded conversation sends through the real composer without navigating or replacing the source draft', async () => {
    const messages: unknown[] = []
    function Source() {
      const [view, setView] = useState<'chat' | 'artifacts'>('chat')
      return e(Fragment, null, e(Harness), e(ConversationPreview, {
        title: 'Target', conversationId: 2, mobile: true, view, artifacts: 'File', onViewChange: setView, onClose: () => {},
      }))
    }
    await mountTree('#/c/1', e(HelmxStoreProvider, null, e(TooltipProvider, null, e(Source))))
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      if (String(input).endsWith('/input') && init?.method === 'POST') {
        messages.push([String(input), JSON.parse(String(init.body)).text])
        return jsonOk({ status: 'accepted', submissionId: 11 })
      }
      return baseFetch(input, init)
    }) as typeof fetch
    const source = findPane(1)!
    const target = findPane(2)!
    const input = paneTextarea(target)
    await act(async () => { setComposerText(paneTextarea(source), 'Original draft'); setComposerText(input, 'Follow up') })
    const tabs = document.querySelectorAll<HTMLButtonElement>('[role="dialog"] [role="tab"]')
    await actClick(tabs[1]!)
    await actClick(tabs[0]!)
    assert.ok(paneTextarea(target) === input && readComposerText(input) === 'Follow up')
    await actClick(target.querySelector<HTMLButtonElement>('.btn-send')!)
    await flushMicrotasks()
    assert.deepEqual(messages, [['/api/conversations/2/input', 'Follow up']])
    assert.equal(readComposerText(paneTextarea(source)), 'Original draft')
    assert.equal(window.location.hash, '#/c/1')
  })

  test('A -> B -> A 保活 scroller/滚动位/草稿，StrictMode 双挂、非会话往返、LRU 淘汰与分屏缓存保护', async () => {
    // 纯双层 LRU 模型守恒
    assert.equal(DEFAULT_CONVERSATION_WINDOW_LIMIT, 16)
    let w = touchConversationWindows([], 1, 2, new Set([1]))
    w = touchConversationWindows(touchConversationWindows(w, 2, 2, new Set([1])), 3, 2, new Set([1]))
    assert.deepEqual(w.map((x) => x.conversationId), [1, 3])
    assert.deepEqual(touchConversationWindows(w, 4, 2, new Set([1, 3])).map((x) => x.conversationId), [3, 4])

    await mount('#/c/1')
    const paneA = findPane(1)!, scA = paneScroller(paneA), editorA = paneTextarea(paneA)
    setScrollAt(scA, 300)
    await act(async () => setComposerText(paneTextarea(paneA), 'keep-alive draft'))
    assert.ok(scA.scrollTop === 300 && readComposerText(paneTextarea(paneA)) === 'keep-alive draft' && getComposerDirtySummary().anyDirty)
    const before = detailFetchLog.filter((id) => id === 1).length

    await openConv(2)
    assert.ok(paneA.style.display === 'none' && windowCount() === 2 && findPane(2)!.style.display !== 'none' && getComposerDirtySummary().anyDirty)
    scA.scrollTop = 0
    await openConv(1)
    assert.ok(findPane(1) === paneA && paneScroller(paneA) === scA && scA.scrollTop === 300 && paneTextarea(paneA) === editorA)
    assert.ok(readComposerText(paneTextarea(paneA)) === 'keep-alive draft' && detailFetchLog.filter((id) => id === 1).length > before)

    await act(async () => navigateTo!({ kind: 'plugins' })); await flushMicrotasks()
    assert.ok(stageEl().classList.contains('is-idle') && windowCount() === 2 && findPane(1) === paneA)
    await openConv(1)
    assert.ok(!stageEl().classList.contains('is-idle') && scA.scrollTop === 300 && readComposerText(paneTextarea(paneA)) === 'keep-alive draft')
    await act(async () => setComposerText(paneTextarea(paneA), ''))
    assert.equal(getComposerDirtySummary().anyDirty, false)

    // StrictMode 双挂
    await mount('#/c/1', { strictMode: true })
    const sPane = findPane(1)!, sSc = paneScroller(sPane)
    setScrollAt(sSc, 260); await act(async () => setComposerText(paneTextarea(sPane), 'strict draft'))
    await openConv(2); sSc.scrollTop = 0; await openConv(1)
    assert.ok(findPane(1) === sPane && sSc.scrollTop === 260 && readComposerText(paneTextarea(sPane)) === 'strict draft')

    // LRU 淘汰 + 分屏保护
    await mount('#/c/1', { limit: 2 })
    const lruA = findPane(1)!; setScrollAt(paneScroller(lruA), 300)
    await act(async () => setComposerText(paneTextarea(lruA), 'protected draft'))
    assert.ok(storeRef!.getConversationDetail(1) && storeRef!.getConversationArtifactsMap()[1])
    await openConv(2); await openConv(3)
    assert.ok(windowCount() === 2 && lruA.isConnected && !findPane(2) && getComposerDirtySummary().anyDirty)
    await openConv(1)
    assert.equal(readComposerText(paneTextarea(lruA)), 'protected draft')
    await act(async () => setComposerText(paneTextarea(lruA), ''))
    await openConv(2); await openConv(3)
    assert.ok(windowCount() === 2 && !lruA.isConnected && !getComposerDirtySummary().anyDirty && !storeRef!.getConversationDetail(1) && !storeRef!.getConversationArtifactsMap()[1])

    await act(async () => navigateTo!({ kind: 'conversation', conversationId: 1 }, { split: true })); await flushMicrotasks()
    assert.ok(document.querySelector('.helmx-split-pane .helmx-pane')!.closest('.conversation-window-stage') === null && storeRef!.getConversationDetail(1))
    await act(async () => storeRef!.actions.closeRightStage()); await flushMicrotasks()
    assert.ok(!storeRef!.getConversationDetail(1) && !storeRef!.getConversationArtifactsMap()[1])

    await openConv(1)
    assert.ok(findPane(1) !== lruA && readComposerText(paneTextarea(findPane(1)!)) === '' && windowCount() === 2)
  })

  test('隐藏窗口删除、登出清空池、同 tick 键入切换脏态守卫、真实 App hash 保活与历史编辑/后台发送', async () => {
    await mount('#/c/1')
    const paneA = findPane(1)!
    await act(async () => { setComposerText(paneTextarea(paneA), 'instant switch'); navigateTo!({ kind: 'conversation', conversationId: 2 }) })
    await flushMicrotasks(); assert.equal(getComposerDirtySummary().anyDirty, true)
    await openConv(1); assert.equal(readComposerText(paneTextarea(paneA)), 'instant switch')

    await openConv(2)
    const visible = [conversations[1]!]
    await act(() => storeRef!.runInBatch(() => {
      storeRef!.observeConversationSnapshot({ bootId: 'test-boot', seq: 1, conversationCoverage: 'sparse' }, visible)
      storeRef!.updateLive(state => ({ ...state, seq: 1, conversations: visible }))
    }))
    assert.ok(paneA.isConnected && getComposerDirtySummary().anyDirty && windowCount() === 2)
    await pushEvent(2, { type: 'conversation.deleted', conversationId: 1 })
    assert.ok(!paneA.isConnected && !getComposerDirtySummary().anyDirty && windowCount() === 1)

    await act(async () => setComposerText(paneTextarea(findPane(2)!), 'logout draft'))
    await openConv(3); await act(async () => window.dispatchEvent(new Event('helmx:unauthorized'))); await flushMicrotasks()
    assert.ok(windowCount() === 0 && !getComposerDirtySummary().anyDirty)

    await mountRealApp('#/c/1')
    const realA = findPane(1)!, realSc = paneScroller(realA)
    setScrollAt(realSc, 240); await navHash('#/c/2'); assert.equal(realA.style.display, 'none')
    realSc.scrollTop = 0; await navHash('#/c/1'); assert.ok(findPane(1) === realA && realSc.scrollTop === 240)
    await navHash('#/settings/plugins'); await waitForCondition(() => stageEl().classList.contains('is-idle'))
    await navHash('#/c/1'); assert.ok(!stageEl().classList.contains('is-idle') && realSc.scrollTop === 240)

    // 编辑预填保活与消费不复活 + 后台发送成败脏态
    detailEntriesOverride = { 1: [makeUserEntry('steer message', { id: 42 })] }
    await mount('#/c/1')
    const ep = findPane(1)!
    const requestEdit = async () => { await actClick(getByLabel(ep, 'Edit and resend', { exact: true })); await flushMicrotasks() }
    await requestEdit()
    await openConv(2); await openConv(1)
    assert.ok(readComposerText(paneTextarea(ep)) === 'steer message' && ep.querySelector('.composer-edit-banner'))

    await actClick(ep.querySelector<HTMLButtonElement>('.btn-send')!); await flushMicrotasks()
    await openConv(2); await openConv(1)
    assert.ok(readComposerText(paneTextarea(ep)) === '' && !ep.querySelector('.composer-edit-banner'))

    await requestEdit()
    await act(async () => setComposerText(paneTextarea(ep), ''))
    await openConv(2); await openConv(1); assert.equal(readComposerText(paneTextarea(ep)), '')
    await actClick(ep.querySelector<HTMLButtonElement>('.composer-edit-cancel')!)

    const s1 = deferred<void>(), s2 = deferred<void>()
    let attempt = 0
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      if (String(input) === '/api/conversations/1/input' && init?.method === 'POST') {
        if (++attempt === 1) { await s1.promise; return jsonOk({ status: 'accepted', submissionId: 10 }) }
        await s2.promise
      }
      return baseFetch(input, init)
    }) as typeof fetch
    const sendBtn = ep.querySelector<HTMLButtonElement>('.btn-send')!
    await act(async () => setComposerText(paneTextarea(ep), 'in-flight ok')); await actClick(sendBtn); await openConv(2)
    assert.equal(getComposerDirtySummary().anyDirty, true)
    await act(async () => { s1.resolve(); await Promise.resolve() }); await flushMicrotasks()
    assert.equal(getComposerDirtySummary().anyDirty, false)

    await openConv(1); await act(async () => setComposerText(paneTextarea(ep), 'in-flight fail')); await actClick(sendBtn); await openConv(2)
    await act(async () => { s2.reject(new Error('network timeout')); await Promise.resolve() }); await flushMicrotasks()
    assert.equal(getComposerDirtySummary().anyDirty, true)
  })

  test.each(['附件', '历史编辑'])('切换主标签后对照和会话链接复用保活的右栏%s草稿', async kind => {
    mockDesktopInlineViewport()
    detailEntriesOverride = { 2: [makeUserEntry('original', { id: 42 })] }
    await mount('#/c/1?right=c/2', { rightStageShell: true })
    const store = storeRef!
    const pane = findPane(2)!
    const editor = await waitForComposerEditor(pane)
    if (kind === '附件') {
      const file = { name: 'unsent.txt', mimeType: 'text/plain', size: 24 }
      await act(async () => {
        store.setConversationArtifacts({ 2: [{ ...file, id: 'art-unsent', conversationId: 2, kind: 'upload', createdAt: 1 }] })
        assert.ok(dispatchComposerInsert({ conversationId: 2, panel: 'split', attachments: [{ ...file, artifactId: 'art-unsent', sourceConversationId: 2 }] }))
      })
      assert.equal(pane.querySelector('.attachment-chip-name')?.textContent, file.name)
    } else {
      await actClick(getByLabel(pane, 'Edit and resend', { exact: true }))
      assert.ok(pane.querySelector('.composer-edit-banner'))
    }
    await act(async () => store.actions.openTarget('conversation:3', { tabMode: 'pinned' }))
    assert.deepEqual(store.getState().rememberedRightConversationIds, [2])
    assert.ok(getComposerDirtySummary().conversationIds.includes(2))
    assert.ok(pane.isConnected && !store.getRightOpen())
    await act(async () => {
      if (kind === '附件') openConversationLink(store, 2, 42)
      else createPluginClientHostPort(store).openTarget('conversation:2?entry=42', { split: true })
    })
    assert.equal(findPanes(2).length, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
    assert.deepEqual(store.getLocationState().rightFrame, { kind: 'conversation', conversationId: 2, entryId: 42 })
    assert.equal(store.getFocusedPanel(), 'split')
    assert.ok(findPane(2) === pane && paneTextarea(pane) === editor && pane.dataset.conversationStaged === 'true')
    if (kind === '附件') assert.equal(pane.querySelector('.attachment-chip-name')?.textContent, 'unsent.txt')
    else assert.ok(pane.querySelector('.composer-edit-banner') && readComposerText(paneTextarea(pane)) === 'original')
  })

  test('同一会话在两栏都保活时，干净的右栏不会遮住主栏历史编辑', async () => {
    mockDesktopInlineViewport()
    detailEntriesOverride = { 2: [makeUserEntry('edit in primary', { id: 42 })] }
    await mount('#/c/1?right=c/2', { rightStageShell: true, strictMode: true })
    const store = storeRef!
    const right = findPane(2)!
    await openConv(2)
    const primary = findPanes(2).find(pane => pane !== right)!
    await actClick(getByLabel(primary, 'Edit and resend', { exact: true }))
    for (const id of [3, 1]) {
      await openConv(id)
      assert.ok(right.isConnected && primary.isConnected)
      assert.equal(store.getRightOpen(), id === 1)
      await act(async () => openConversationLink(store, 2, 42))
      assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2, entryId: 42 })
      assert.equal(store.getFocusedPanel(), 'primary')
      assert.ok(primary.dataset.conversationStaged === 'true' && primary.querySelector('.composer-edit-banner'))
    }
  })

  test('pendingEntries 忽略未加载空闲会话并在 detail abort / HTTP 500 清理；右舞台 worker 跨 tab 保活与双层 LRU', async () => {
    await mount('#/c/1', { limit: 2 })
    await pushEvent(2, { type: 'conversation.entry', conversationId: 4, entry: { id: 401, kind: 'pi.assistant' } })
    assert.deepEqual([storeRef!.getLiveState().seq, storeRef!.getLiveState().pendingEntries], [2, {}])

    const c4Def = deferred<Response>()
    let c3Mode: 'hang' | 'fail' = 'hang'
    const baseFetch = globalThis.fetch
    globalThis.fetch = (async (input, init) => {
      const u = String(input)
      if (/^\/api\/conversations\/4(\?|$)/.test(u) && (init?.method ?? 'GET') === 'GET') return c4Def.promise
      if (/^\/api\/conversations\/3(\?|$)/.test(u) && (init?.method ?? 'GET') === 'GET') {
        if (c3Mode === 'fail') return jsonOk({ error: { message: 'boom' } }, 500)
        return new Promise<Response>((_r, rej) => { init?.signal?.addEventListener('abort', () => rej(new DOMException('Aborted', 'AbortError')), { once: true }) })
      }
      return baseFetch(input, init)
    }) as typeof fetch

    await act(async () => navigateTo!({ kind: 'conversation', conversationId: 4 })); await flushMicrotasks()
    assert.equal(storeRef!.requests.loadingDetailIds.has(4), true)
    await pushEvent(3, { type: 'conversation.entry', conversationId: 4, entry: { id: 402, kind: 'pi.assistant' } })
    assert.deepEqual(storeRef!.getLiveState().pendingEntries[4]?.map((x) => x.id), [402])
    await act(async () => c4Def.resolve(jsonOk({ ...summary(4), entries: [{ id: 401, kind: 'helmx.input' }] }))); await flushMicrotasks()
    assert.deepEqual(storeRef!.getConversationDetail(4)?.entries.map((x) => x.id), [401, 402])
    assert.equal(storeRef!.getLiveState().pendingEntries[4], undefined)

    await act(async () => navigateTo!({ kind: 'conversation', conversationId: 3 })); await flushMicrotasks()
    await pushEvent(4, { type: 'conversation.entry', conversationId: 3, entry: { id: 301, kind: 'pi.assistant' } })
    await openConv(2)
    assert.ok(!storeRef!.requests.loadingDetailIds.has(3) && storeRef!.getLiveState().pendingEntries[3] === undefined)

    c3Mode = 'fail'
    await act(async () => { const p = storeRef!.actions.loadConversationDetail(3, true); feed.emit!(5, { type: 'conversation.entry', conversationId: 3, entry: { id: 302, kind: 'pi.assistant' } }); await p })
    await flushMicrotasks(); assert.equal(storeRef!.getLiveState().pendingEntries[3], undefined)

    // 右舞台 worker 跨 tab 保活 + SSE 合入 + 显式关闭释放 + 双层 LRU + real App
    mockDesktopInlineViewport()
    conversations = [summary(1), summary(2), summary(3), summary(4, { title: 'worker-spike', status: 'working' })]
    detailEntriesOverride = { 4: [makeUserEntry('run spike', { id: 401 })] }
    await mount('#/c/1?right=c/4', { rightStageShell: true })

    const findRightWorker = () => document.querySelector<HTMLElement>('.right-stage-conv-frame .helmx-pane')
    const wp = findRightWorker()!, wSc = paneScroller(wp)
    setScrollAt(wSc, 260); await act(async () => setComposerText(paneTextarea(wp), 'worker steer draft'))

    await act(async () => { storeRef!.actions.pinWorkspaceTab('c/1'); storeRef!.actions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' }) })
    await flushMicrotasks()
    const hiddenShell = document.querySelector<HTMLElement>('.right-stage-shell.is-inline')!
    assert.ok(hiddenShell.hidden && hiddenShell.getAttribute('data-right-conversation-windows') === '1' && wp.isConnected && getComposerDirtySummary().anyDirty)
    assert.deepEqual(storeRef!.zustand.getState().rememberedRightConversationIds, [4])

    const sse402 = makeAssistantEntry('spike step done', { id: 402 })
    detailEntriesOverride[4] = [...(detailEntriesOverride[4] ?? []), sse402]
    await pushEvent(2, { type: 'conversation.entry', conversationId: 4, entry: sse402 })
    assert.deepEqual(storeRef!.getConversationDetail(4)?.entries.map((x) => x.id), [401, 402])

    await act(async () => { storeRef!.actions.openTarget({ kind: 'conversation', conversationId: 3 }, { tabMode: 'pinned' }); storeRef!.actions.openRightWorkbench({ tab: 'artifacts' }) })
    await flushMicrotasks(); assert.ok(wp.isConnected)

    wSc.scrollTop = 0; await act(async () => storeRef!.actions.activateWorkspaceTab('c/1')); await flushMicrotasks()
    assert.ok(findRightWorker() === wp && wSc.scrollTop === 260 && readComposerText(paneTextarea(wp)) === 'worker steer draft' && wp.textContent?.includes('spike step done'))

    await act(async () => storeRef!.actions.activateWorkspaceTab('c/2')); await flushMicrotasks()
    await act(async () => storeRef!.actions.closeWorkspaceTab('c/1', { force: true })); await flushMicrotasks()
    assert.equal(storeRef!.getConversationDraftPanel(4), undefined)
    assert.ok(!wp.isConnected && !storeRef!.getConversationDetail(4) && !storeRef!.getConversationArtifactsMap()[4] && !getComposerDirtySummary().anyDirty)

    conversations = [summary(1), summary(2), summary(3), summary(4, { title: 'worker-busy', status: 'working' }), summary(5, { title: 'worker-idle-a' }), summary(6, { title: 'worker-idle-b' })]
    await mount('#/c/1?right=c/4', { rightStageShell: true, rightLimit: 2 })
    await act(async () => { storeRef!.actions.pinWorkspaceTab('c/1'); storeRef!.actions.openTarget({ kind: 'conversation', conversationId: 2 }, { tabMode: 'pinned' }); storeRef!.actions.openRightConversation(5) })
    await flushMicrotasks()
    await act(async () => { storeRef!.actions.openTarget({ kind: 'conversation', conversationId: 3 }, { tabMode: 'pinned' }); storeRef!.actions.openRightConversation(6) })
    await flushMicrotasks()
    const shell = document.querySelector<HTMLElement>('.right-stage-shell.is-inline')!
    assert.ok(shell.getAttribute('data-right-conversation-windows') === '2' && storeRef!.getConversationDetail(4) && !storeRef!.getConversationDetail(5) && storeRef!.getConversationDetail(6))

    await act(async () => storeRef!.actions.closeRightTab('c:6')); await flushMicrotasks()
    assert.ok(!storeRef!.getConversationDetail(6) && shell.getAttribute('data-right-conversation-windows') === '1')
    await act(async () => storeRef!.actions.activateWorkspaceTab('c/1')); await flushMicrotasks()
    await act(async () => storeRef!.actions.promoteRightTargetToPrimary('c:4')); await flushMicrotasks()
    assert.ok(storeRef!.getPrimaryTarget().kind === 'conversation' && storeRef!.getConversationDetail(4) && document.querySelectorAll('.right-stage-conv-frame').length === 0)

    await mountRealApp('#/c/1?right=c/4')
    const realWorker = document.querySelector<HTMLElement>('.helmx-right-pane .right-stage-conv-frame .helmx-pane')!
    await navHash('#/c/2'); assert.ok(realWorker.isConnected && document.querySelector('.helmx-right-pane[hidden]'))
    await navHash('#/c/1?right=c/4')
    assert.ok(document.querySelector('.helmx-right-pane .right-stage-conv-frame .helmx-pane') === realWorker && !realWorker.querySelector('.timeline-loading-state'))
  })
})
