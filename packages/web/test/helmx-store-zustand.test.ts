import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { UI_STATE_STORAGE_PREFIX, UiStateStore } from '@helmx/ui'
import type { ConversationLive } from '@helmx/protocol/browser'
import { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  HelmxExternalStoreContext, useConversationLive, useHelmxStore, useLocationTargets, useModels,
} from '../src/lib/store-context.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'
import { createMemoryUiStateStorage, makeTestStore } from './helpers/store.js'

const e = React.createElement

describe('HelmxExternalStore Zustand backend contract', () => {
  test('limits deletion evidence while rejecting pages from before a discarded deletion', () => {
    const store = makeTestStore()
    try {
      store.observeConversationSnapshot({ bootId: 'first', seq: 1, conversationCoverage: 'sparse' }, [])
      for (let id = 1; id <= 5000; id++) store.observeConversationDeletion(id, id + 1)
      assert.equal(store.isConversationKnownDeleted(1), false)
      assert.equal(store.isConversationKnownDeleted(5000), true)
      assert.equal(store.isConversationQueryRowObsolete(1, { bootId: 'first', seq: 1 }), true)
      assert.equal(store.isConversationQueryRowObsolete(5001, { bootId: 'first', seq: 5001 }), false)
      store.observeConversationSnapshot({ bootId: 'second', seq: 1, conversationCoverage: 'sparse' }, [])
      assert.equal(store.isConversationQueryRowObsolete(1, { bootId: 'second', seq: 1 }), false)
    } finally { store.dispose() }
  })

  test('exposes zustand StoreApi, memoizes getSnapshot(), isolates per-conv live updates, and GCs conv:<id> on delete', async () => {
    const store = makeTestStore({
      conversations: [makeConversation(1, { title: 'A', cwd: '/ws' }), makeConversation(2, { title: 'B', cwd: '/ws' })],
    })
    assert.ok(typeof store.zustand.getState === 'function' && typeof store.zustand.subscribe === 'function')
    const snap1 = store.getSnapshot()
    assert.ok(snap1 === store.getSnapshot())

    let conv1Renders = 0, modelsRenders = 0, targetsRenders = 0, fullRenders = 0
    const MemoProbe = React.memo(({ onRender, val }: { onRender: () => void; val: string | number }) => {
      onRender()
      return e('span', null, String(val))
    })
    const FullProbe = () => { fullRenders += 1; return e('span', null, String(useHelmxStore().conversations.length)) }
    const Probe = () => e('div', null,
      e(MemoProbe, { onRender: () => { conv1Renders += 1 }, val: useConversationLive(1)?.text ?? '' }),
      e(MemoProbe, { onRender: () => { modelsRenders += 1 }, val: useModels().length }),
      e(MemoProbe, { onRender: () => { targetsRenders += 1 }, val: useLocationTargets().focusedPanel }),
      e(FullProbe),
    )

    try {
      await withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: store }, e(Probe)), async () => {
        const base = { conv1: conv1Renders, models: modelsRenders, targets: targetsRenders, full: fullRenders }
        const live2: ConversationLive = { conversationId: 2, text: 'hello', tools: [], updatedAt: 100 }
        await act(async () => { store.updateLive((s) => ({ ...s, conversationLives: { ...s.conversationLives, 2: live2 } })) })
        assert.ok(conv1Renders === base.conv1 && modelsRenders === base.models && targetsRenders === base.targets && fullRenders > base.full)
        const snap3 = store.getSnapshot()
        assert.ok(snap3 !== snap1 && snap3 === store.getSnapshot())
      })
    } finally { store.dispose() }

    // UiStateStore persistence + conv:<id> GC on pruneDeletedConversation
    const local = createMemoryUiStateStorage()
    const uiState = new UiStateStore({ sessionStorage: createMemoryUiStateStorage(), localStorage: local, autoBindUnload: false })
    uiState.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:42' }, 'keep-until-delete', { tier: 'local' })
    uiState.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:99' }, 'stay', { tier: 'local' })
    const s2 = new HelmxExternalStore(parseLocationHash('#/c/42'), { uiState })
    s2.pruneDeletedConversation(42)
    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}composer:draft@conv%3A42`), null)
    assert.notEqual(local.getItem(`${UI_STATE_STORAGE_PREFIX}composer:draft@conv%3A99`), null)
    s2.dispose()
  })
})
