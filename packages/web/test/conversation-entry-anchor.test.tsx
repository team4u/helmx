/**
 * `conversation:<id>?entry=<id>` deep-link contract (notes /capture source evidence):
 * hash codec → Store (primary stage, split stage, boot, external URL) → existing timeline highlight,
 * tab-identity stripping, and the generic `MarkdownView` click path that plugin links travel through.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UiStateStore } from '@helmx/ui'
import { actClick, flushMicrotasks, mountDomRoot } from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeConversation, makeConversationDetail, makeSnapshotFrame, makeUserEntry } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { hangingEventStream } from './helpers/sse-stream.js'
import { createMemoryUiStateStorage, disposeTestStores, makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { useHelmxStore } = await import('../src/lib/store-context.js')
const { HelmxExternalStore } = await import('../src/lib/helmx-store.js')
const { EMPTY_RIGHT_STAGE, isSameRightStageFrame, openRightStageTab, rightStageFrameAsResolvedTarget, setRememberedTabRightStage, withoutRightStageEntryAnchors } = await import('../src/lib/right-stage-model.js')
const { resolveTargetString } = await import('../src/lib/types.js')
const { formatLocationHash, formatResolvedTargetToken, formatRightFrameToken, isSameLocationState, parseLocationHash, parseResolvedTargetToken, parseRightFrameToken, shouldPushLocationHistory } = await import('../src/lib/url-hash-model.js')
const { loadWorkspaceScene, serializeTabRightStage } = await import('../src/lib/workspace-scene-model.js')
const e = React.createElement

const plain = (conversationId: number) => ({ kind: 'conversation' as const, conversationId })
const anchored = (conversationId: number, entryId: number) => ({ kind: 'conversation' as const, conversationId, entryId })
const flushSettle = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await new Promise<void>((r) => setTimeout(r, 0))
    await new Promise<void>((r) => setTimeout(r, 0))
  })
}
const makeUiState = (): UiStateStore => new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: createMemoryUiStateStorage(), autoBindUnload: false })

describe('conversation entry anchor: hash codec, location equality and tab identity', () => {
  test('parse/format round-trips the primary anchor; plain conversation targets stay byte-identical to before', () => {
    const withAnchor = parseLocationHash('#/c/42?entry=7')
    assert.deepEqual(withAnchor.primaryTarget, anchored(42, 7))
    assert.equal(formatLocationHash(withAnchor), '#/c/42?entry=7')
    const without = parseLocationHash('#/c/42')
    assert.deepEqual(without.primaryTarget, plain(42))
    assert.equal(formatLocationHash(without), '#/c/42')
    assert.ok(!('entryId' in without.primaryTarget))
    assert.ok(isSameLocationState(without, parseLocationHash('#/c/42')))
  })

  test('malformed, duplicated or unknown anchors are dropped and the hash is corrected to the plain conversation', () => {
    for (const hash of ['#/c/42?entry=0', '#/c/42?entry=-1', '#/c/42?entry=1.5', '#/c/42?entry=abc', '#/c/42?entry=', '#/c/42?entry=7&entry=8', '#/c/42?entries=7', '#/c/42?entry=9007199254740992']) {
      const parsed = parseLocationHash(hash)
      assert.deepEqual(parsed.primaryTarget, plain(42), hash)
      assert.equal(formatLocationHash(parsed), '#/c/42', hash)
    }
    assert.deepEqual(parseLocationHash('#/c/42?entry=%37').primaryTarget, anchored(42, 7))
  })

  test('right frame tokens carry the anchor while frame identity and tab tokens never do', () => {
    const parsed = parseLocationHash('#/overview?right=c%2F42%3Fentry%3D7')
    assert.deepEqual(parsed.rightFrame, anchored(42, 7))
    assert.equal(formatLocationHash(parsed), '#/overview?right=c%2F42%3Fentry%3D7')
    assert.deepEqual(parseRightFrameToken('c/42'), plain(42))
    assert.deepEqual(parseRightFrameToken('c/42?entry=abc'), plain(42))
    assert.equal(parseRightFrameToken('c/?entry=7'), null)
    assert.equal(formatRightFrameToken(anchored(42, 7)), 'c/42?entry=7')
    assert.equal(formatRightFrameToken(anchored(42, 0)), 'c/42')
    assert.deepEqual(rightStageFrameAsResolvedTarget(anchored(42, 7)), anchored(42, 7))

    assert.deepEqual(resolveTargetString('conversation:42?entry=7', []), anchored(42, 7))
    assert.deepEqual(resolveTargetString('conversation:42', []), plain(42))
    assert.equal(resolveTargetString('conversation:42?entry=0', []), null)
    assert.equal(formatResolvedTargetToken(anchored(42, 7)), 'c/42')
    assert.deepEqual(parseResolvedTargetToken('c/42?entry=7'), plain(42))

    const memory = new Map()
    setRememberedTabRightStage(memory, 'overview', openRightStageTab(EMPTY_RIGHT_STAGE, anchored(42, 7)))
    assert.deepEqual(memory.get('overview')!.stage.tabs, [plain(42)])
    const stage = openRightStageTab(EMPTY_RIGHT_STAGE, anchored(42, 7))
    assert.deepEqual(serializeTabRightStage({ stage, collapsed: false, maximized: false })!.tabs, ['c/42'])
    assert.deepEqual(withoutRightStageEntryAnchors(stage).tabs, [plain(42)])
  })

  test('an anchor-only change is a different location updated in place (replace), never a new history entry', () => {
    const a = parseLocationHash('#/c/42?entry=7'), b = parseLocationHash('#/c/42?entry=8')
    assert.ok(!isSameLocationState(a, b))
    assert.ok(!shouldPushLocationHistory(a, b))
    assert.ok(shouldPushLocationHistory(a, parseLocationHash('#/c/43?entry=8')))
    const ra = parseLocationHash('#/overview?right=c%2F42%3Fentry%3D7'), rb = parseLocationHash('#/overview?right=c%2F42%3Fentry%3D8')
    assert.ok(!isSameLocationState(ra, rb))
    assert.ok(!shouldPushLocationHistory(ra, rb))
    assert.ok(!isSameRightStageFrame(ra.rightFrame!, rb.rightFrame!))
    const stage = openRightStageTab(openRightStageTab(EMPTY_RIGHT_STAGE, anchored(42, 7)), anchored(42, 8))
    assert.equal(stage.tabs.length, 1)
    assert.deepEqual(stage.tabs[0], anchored(42, 8))
  })
})

describe('conversation entry anchor: Store navigation', () => {
  afterEach(() => disposeTestStores())

  test('primary stage: the anchor drives highlightedEntry and the hash, tab identity and scene stay clean, plain navigation clears it', () => {
    const store = makeTestStore({ conversations: [makeConversation(42), makeConversation(43)], primaryTarget: { kind: 'overview' } })
    act(() => store.actions.openTarget('conversation:42?entry=7'))
    let snap = store.getSnapshot()
    assert.deepEqual(snap.primaryTarget, anchored(42, 7))
    assert.deepEqual(snap.highlightedEntry, { conversationId: 42, entryId: 7 })
    assert.deepEqual(snap.workspaceTabs.targetByKey['c/42'], plain(42))
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42?entry=7')
    const scene = loadWorkspaceScene(store.uiState)
    assert.equal(scene?.tabs.find((t) => t.key === 'c/42')?.targetToken, 'c/42')

    act(() => store.actions.openTarget('conversation:42?entry=8'))
    snap = store.getSnapshot()
    assert.deepEqual(snap.highlightedEntry, { conversationId: 42, entryId: 8 })
    assert.equal(snap.workspaceTabs.strip.tabs.filter((t) => t.key === 'c/42').length, 1)
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42?entry=8')

    act(() => store.actions.openTarget('conversation:42'))
    assert.deepEqual(store.getSnapshot().primaryTarget, plain(42))
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42')

    act(() => store.actions.openTarget(plain(42), { highlightEntryId: 9 }))
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42?entry=9')
    assert.deepEqual(store.getSnapshot().highlightedEntry, { conversationId: 42, entryId: 9 })

    act(() => store.actions.openTarget('conversation:42?entry=10', { tabMode: 'pinned' }))
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42?entry=10')
    assert.deepEqual(store.getSnapshot().highlightedEntry, { conversationId: 42, entryId: 10 })

    // Tab identity is anchor-free: switching away and back restores the plain conversation (consumed anchors never replay).
    act(() => store.actions.openTarget({ kind: 'overview' }))
    act(() => store.actions.activateWorkspaceTab('c/42'))
    assert.deepEqual(store.getSnapshot().primaryTarget, plain(42))
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42')
  })

  test('split stage: the right conversation frame carries the anchor; a primary-duplicate request reveals and anchors the primary', () => {
    const store = makeTestStore({ conversations: [makeConversation(42), makeConversation(7)], primaryTarget: plain(42) })
    act(() => store.actions.openTarget('conversation:7?entry=3', { split: true }))
    let snap = store.getSnapshot()
    assert.deepEqual(snap.rightStage.tabs, [anchored(7, 3)])
    assert.deepEqual(snap.highlightedEntry, { conversationId: 7, entryId: 3 })
    assert.deepEqual(store.getLocationState().rightFrame, anchored(7, 3))
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42?right=c%2F7%3Fentry%3D3')

    act(() => store.actions.openTarget('conversation:7?entry=4', { split: true }))
    snap = store.getSnapshot()
    assert.equal(snap.rightStage.tabs.length, 1)
    assert.deepEqual(snap.rightStage.tabs[0], anchored(7, 4))
    assert.deepEqual(snap.highlightedEntry, { conversationId: 7, entryId: 4 })
    assert.equal(formatLocationHash(store.getLocationState()), '#/c/42?right=c%2F7%3Fentry%3D4')

    act(() => store.actions.openTarget('conversation:42?entry=5', { split: true }))
    snap = store.getSnapshot()
    assert.deepEqual(snap.primaryTarget, anchored(42, 5))
    assert.deepEqual(snap.highlightedEntry, { conversationId: 42, entryId: 5 })
    assert.equal(snap.focusedPanel, 'primary')
    assert.ok(!snap.rightStage.tabs.some((f) => f.kind === 'conversation' && f.conversationId === 42))
  })

  test('boot and external URLs apply anchors once; the consumed highlight decays while the hash keeps the anchor', () => {
    const boot = new HelmxExternalStore(parseLocationHash('#/c/42?entry=7'), { uiState: makeUiState() })
    const bootRight = new HelmxExternalStore(parseLocationHash('#/overview?right=c%2F42%3Fentry%3D7'), { uiState: makeUiState() })
    try {
      assert.deepEqual(boot.getSnapshot().highlightedEntry, { conversationId: 42, entryId: 7 })
      assert.deepEqual(boot.getLocationState().primaryTarget, anchored(42, 7))
      assert.deepEqual(bootRight.getSnapshot().highlightedEntry, { conversationId: 42, entryId: 7 })
      assert.deepEqual(bootRight.getSnapshot().rightTarget, anchored(42, 7))
      assert.equal(new HelmxExternalStore(parseLocationHash('#/c/42'), { uiState: makeUiState() }).getSnapshot().highlightedEntry, null)

      act(() => boot.navActions.applyExternalLocation(parseLocationHash('#/c/42?entry=8')))
      assert.deepEqual(boot.getSnapshot().highlightedEntry, { conversationId: 42, entryId: 8 })
      assert.equal(formatLocationHash(boot.getLocationState()), '#/c/42?entry=8')

      // External URL with a split frame anchor (back/forward, browser notification) opens the frame and highlights its entry.
      act(() => boot.navActions.applyExternalLocation(parseLocationHash('#/overview?right=c%2F7%3Fentry%3D2')))
      assert.deepEqual(boot.getSnapshot().rightStage.tabs, [anchored(7, 2)])
      assert.deepEqual(boot.getSnapshot().highlightedEntry, { conversationId: 7, entryId: 2 })
      assert.equal(formatLocationHash(boot.getLocationState()), '#/overview?right=c%2F7%3Fentry%3D2')
      act(() => boot.navActions.applyExternalLocation(parseLocationHash('#/c/42?entry=8')))
      assert.deepEqual(boot.getSnapshot().highlightedEntry, { conversationId: 42, entryId: 8 })

      // The entry is on screen: the 5 s decay clears the highlight only; the shareable hash keeps `?entry=8`.
      boot.requests.delay = (fn) => fn()
      boot.updateLive((s) => ({ ...s, conversationDetails: { ...s.conversationDetails, 42: makeConversationDetail(42, { entries: [makeUserEntry('hi', { id: 8 })] }) } }))
      act(() => boot.navActions.stepHighlightedEntry())
      assert.equal(boot.getSnapshot().highlightedEntry, null)
      assert.equal(formatLocationHash(boot.getLocationState()), '#/c/42?entry=8')
    } finally {
      boot.dispose()
      bootRight.dispose()
    }
  })
})

describe('conversation entry anchor: provider refresh restoration and MarkdownView links', () => {
  afterEach(() => {
    disposeTestStores()
    window.history.replaceState(null, '', '/')
  })

  test('refresh with ?entry= restores the highlight and keeps the hash; hashchange re-anchors; malformed anchors are corrected', async () => {
    const conversations = [makeConversation(1, { title: 'anchor-c1' }), makeConversation(2)]
    const details: Record<number, unknown[]> = { 1: [makeUserEntry('a', { id: 3 }), makeUserEntry('b', { id: 4 }), makeUserEntry('c', { id: 5 })] }
    let storeRef: ReturnType<typeof useHelmxStore> | undefined
    const Probe = () => { storeRef = useHelmxStore(); return null }
    const restoreFetch = stubFetch(async (input, init) => {
      const url = String(input)
      if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (url === '/api/events') {
        return new Response(
          hangingEventStream((send) => { send(new TextEncoder().encode(makeSnapshotFrame({ bootId: 'test-boot', conversations }))) }, { signal: init?.signal }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      const dm = /^\/api\/conversations\/(\d+)/.exec(url)
      if (dm) return jsonOk({ ...conversations.find((c) => c.id === Number(dm[1])), entries: details[Number(dm[1])] ?? [], nextCursor: null })
      return jsonOk([])
    })
    try {
      window.history.replaceState(null, '', '#/c/1?entry=5')
      let mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(Probe)))
      try {
        await flushSettle()
        await flushMicrotasks()
        assert.deepEqual(storeRef!.highlightedEntry, { conversationId: 1, entryId: 5 })
        assert.equal(window.location.hash, '#/c/1?entry=5')
        assert.deepEqual(storeRef!.workspaceTabs.targetByKey['c/1'], plain(1))

        await act(async () => { window.location.hash = '#/c/1?entry=4'; window.dispatchEvent(new Event('hashchange')) })
        await flushSettle()
        assert.deepEqual(storeRef!.highlightedEntry, { conversationId: 1, entryId: 4 })
        assert.equal(window.location.hash, '#/c/1?entry=4')

        await act(async () => { storeRef!.openTarget('conversation:2') })
        await flushSettle()
        assert.equal(window.location.hash, '#/c/2')
      } finally { mounted.unmount() }

      window.history.replaceState(null, '', '#/c/1?entry=abc')
      mounted = await mountDomRoot(e(HelmxStoreProvider, null, e(Probe)))
      try {
        await flushSettle()
        assert.deepEqual(storeRef!.primaryTarget, plain(1))
        assert.equal(storeRef!.highlightedEntry, null)
        assert.equal(window.location.hash, '#/c/1')
      } finally { mounted.unmount() }
    } finally {
      restoreFetch()
    }
  })

  test('[text](conversation:<id>?entry=<id>) renders a shareable hash link: click opens the split frame with the anchor, Mod+click pins the primary', async () => {
    const store = makeTestStore({ conversations: [makeConversation(42), makeConversation(7)], primaryTarget: plain(7) })
    await withStoreRoot(store, e(MarkdownView, { text: '[来源消息](conversation:42?entry=7)', conversationId: 7 }), async ({ host }) => {
      const link = host.querySelector<HTMLAnchorElement>('a.helmx-target-link')!
      assert.equal(link.textContent, '来源消息')
      assert.equal(link.getAttribute('href'), '#/c/42?entry=7')
      await actClick(link, { button: 0 })
      let snap = store.getSnapshot()
      assert.deepEqual(snap.rightStage.tabs, [anchored(42, 7)])
      assert.deepEqual(snap.highlightedEntry, { conversationId: 42, entryId: 7 })
      assert.equal(formatLocationHash(store.getLocationState()), '#/c/7?right=c%2F42%3Fentry%3D7')
      await actClick(link, { button: 0, metaKey: true })
      snap = store.getSnapshot()
      assert.deepEqual(snap.primaryTarget, anchored(42, 7))
      assert.deepEqual(snap.highlightedEntry, { conversationId: 42, entryId: 7 })
      assert.equal(formatLocationHash(store.getLocationState()), '#/c/42?entry=7')
    })

    await withStoreRoot(makeTestStore(), e(MarkdownView, { text: '[坏锚点](conversation:42?entry=0) [常规](conversation:42)' }), ({ host }) => {
      const links = [...host.querySelectorAll<HTMLAnchorElement>('a.helmx-target-link')]
      assert.deepEqual(links.map((a) => a.getAttribute('href')), ['#/c/42'])
      assert.match(host.textContent ?? '', /坏锚点/)
    })
  })
})
