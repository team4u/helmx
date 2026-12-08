import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { UI_STATE_STORAGE_PREFIX, UiStateStore } from '@helmx/ui'
import type { ConversationLive, ConversationSummary } from '@helmx/protocol/browser'
import { HelmxExternalStore } from '../src/lib/helmx-store.js'
import {
  HelmxExternalStoreContext,
  useConversationLive,
  useHelmxStore,
  useLocationTargets,
  useModels,
} from '../src/lib/store-context.js'
import { parseLocationHash } from '../src/lib/url-hash-model.js'
import { createMemoryUiStateStorage, makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

function makeConv(id: number, title: string): ConversationSummary {
  return {
    id,
    title,
    profileId: 'assistant',
    tags: [],
    cwd: '/ws',
    model: 'anthropic/claude-sonnet-4-5',
    thinkingLevel: 'off',
    status: 'idle',
    ownedBy: 'human',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id,
    updatedAt: id,
  }
}

describe('HelmxExternalStore Zustand backend contract', () => {
  test('exposes vanilla zustand StoreApi, memoizes getSnapshot(), and isolates per-conversation live updates', async () => {
    const store = makeTestStore({
      conversations: [makeConv(1, 'A'), makeConv(2, 'B')],
    })
    assert.equal(typeof store.zustand.getState, 'function')
    assert.equal(typeof store.zustand.subscribe, 'function')

    // Single-slot React 19 getSnapshot() memoization: repeated calls return identical reference
    const snap1 = store.getSnapshot()
    const snap2 = store.getSnapshot()
    assert.ok(snap1 === snap2, 'getSnapshot() must memoize per Zustand state reference')

    let conv1Renders = 0
    let modelsRenders = 0
    let targetsRenders = 0
    let fullSnapshotRenders = 0

    const Conv1Probe = React.memo(({ onRender, status }: { onRender: () => void; status: string }) => {
      onRender()
      return React.createElement('span', null, status)
    })
    const SimpleProbe = React.memo(({ onRender, value }: { onRender: () => void; value: string | number }) => {
      onRender()
      return React.createElement('span', null, String(value))
    })
    function FullSnapshotProbe() {
      const snap = useHelmxStore()
      fullSnapshotRenders += 1
      return React.createElement('span', null, String(snap.conversations.length))
    }
    function Probe() {
      const live1 = useConversationLive(1)
      const models = useModels()
      const targets = useLocationTargets()
      return React.createElement(
        'div',
        null,
        React.createElement(Conv1Probe, {
          onRender: () => {
            conv1Renders += 1
          },
          status: live1?.text ?? '',
        }),
        React.createElement(SimpleProbe, {
          onRender: () => {
            modelsRenders += 1
          },
          value: models.length,
        }),
        React.createElement(SimpleProbe, {
          onRender: () => {
            targetsRenders += 1
          },
          value: targets.focusedPanel,
        }),
        React.createElement(FullSnapshotProbe),
      )
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe)))
    })

    const baseModels = modelsRenders
    const baseTargets = targetsRenders
    const baseConv1 = conv1Renders
    const baseFull = fullSnapshotRenders

    // Streaming token update on conversation 2 MUST NOT re-render conv 1, models, or locationTargets
    const live2: ConversationLive = {
      conversationId: 2,
      text: 'hello',
      tools: [],
      updatedAt: 100,
    }
    await act(async () => {
      store.updateLive((s) => ({
        ...s,
        conversationLives: {
          ...s.conversationLives,
          2: live2,
        },
      }))
    })
    assert.equal(conv1Renders, baseConv1)
    assert.equal(modelsRenders, baseModels)
    assert.equal(targetsRenders, baseTargets)
    assert.ok(fullSnapshotRenders > baseFull, 'full snapshot consumer should observe live update')
    const snap3 = store.getSnapshot()
    const snap4 = store.getSnapshot()
    assert.ok(snap3 !== snap1, 'getSnapshot() must invalidate after Zustand commit')
    assert.ok(snap3 === snap4, 'getSnapshot() must remain stable after invalidation')

    await act(async () => {
      root.unmount()
    })
    container.remove()
    store.dispose()
  })

  test('preserves UiStateStore helmx:state:v1: persistence and conv:<id> GC on pruneDeletedConversation', () => {
    const session = createMemoryUiStateStorage()
    const local = createMemoryUiStateStorage()
    const uiState = new UiStateStore({ sessionStorage: session, localStorage: local, autoBindUnload: false })
    uiState.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:42' }, 'keep-until-delete', { tier: 'local' })
    uiState.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:99' }, 'stay', { tier: 'local' })

    const store = new HelmxExternalStore(parseLocationHash('#/c/42'), { uiState })
    store.pruneDeletedConversation(42)

    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}composer:draft@conv%3A42`), null)
    assert.notEqual(local.getItem(`${UI_STATE_STORAGE_PREFIX}composer:draft@conv%3A99`), null)
    store.dispose()
  })
})
