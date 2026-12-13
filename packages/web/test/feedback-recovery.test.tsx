/**
 * Direction 11 regression & behavior tests:
 * - Single & batch archive Undo (live tag merge, CAS expectedStateSeq, concurrent delete/change honesty, no double-click);
 * - Deletion impact scope (cascade sub-conversations, active runs, pending asks, workspace-files reassurance) & submit mutex;
 * - SSE connection interruption (offline / reconnect attempt / manual Reconnect now) & genuine recovery confirmation;
 * - ConversationPaneError recovery (pending retry, offline/404 hints, Back to overview) & TurnErrorNotice diagnosis/actions;
 * - Toast keyboard Escape dismissal & non-focus-stealing behavior.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { createPortal } from 'react-dom'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle, useIsomorphicLayoutEffect } from '@helmx/ui'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { diagnoseTurnError } from '../src/conversation/turn-error-recovery-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { patchSseClientTimings, resetSseClientTimings } from '../src/lib/live-state.js'
import { computeDeletionImpact } from '../src/shell/bulk-delete-ops.js'
import {
  actClick,
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makeSnapshotFrame } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
const { ToastOverlay } = await import('../src/shell/ToastOverlay.js')
const { ConnectionBanner } = await import('../src/shell/ConnectionBanner.js')
const { ConversationBatchBar } = await import('../src/shell/ConversationBatchBar.js')
const { useBulkArchive } = await import('../src/shell/use-bulk-archive.js')
const { ConversationRowActionsMenu } = await import('../src/ui/ConversationRowActionsMenu.js')
const { ConversationConfirmDialogs } = await import('../src/conversation/conversation-pane/ConversationConfirmDialogs.js')
const { ConversationPaneError } = await import('../src/conversation/conversation-pane/ConversationPaneStates.js')
const { TurnErrorNotice } = await import('../src/conversation/TurnErrorNotice.js')
const { conversationsApi } = await import('../src/lib/api.js')
const e = React.createElement
const enT = createWebTranslator('en')

afterEach(() => {
  resetHappyDom()
  resetSseClientTimings()
})

test('single archive Undo preserves concurrent tags, sends expectedStateSeq, never steals focus, and guards double-click', async () => {
  const origPatch = conversationsApi.patch
  const patchCalls: Array<{ id: number; body: Record<string, unknown> }> = []
  const undoGate = deferred<ConversationSummary>()
  const conv1 = makeConversation(1, { title: 'Task 1', tags: ['important'], stateChangeSeq: 3 })
  conversationsApi.patch = (async (id, body) => {
    patchCalls.push({ id, body: body as Record<string, unknown> })
    if (patchCalls.length === 1) {
      return makeConversation(1, { title: 'Task 1', tags: ['important', ARCHIVED_TAG], stateChangeSeq: 4 })
    }
    return undoGate.promise
  }) as typeof conversationsApi.patch

  const store = makeTestStore({ conversations: [conv1] })

  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(React.Fragment, null, e(ConversationRowActionsMenu, { conversation: conv1 }), e(ToastOverlay)),
      ),
      async ({ host }) => {
        const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
        await act(async () =>
          trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })),
        )
        const archiveItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
          el.textContent?.includes('Archive conversation'),
        )!
        await actClick(archiveItem)
        await flushMicrotasks()

        assert.deepEqual(patchCalls[0], { id: 1, body: { tags: ['important', ARCHIVED_TAG] } })
        assert.ok(
          document.querySelector('.toast-overlay')?.contains(document.activeElement) !== true,
          'archive toast must never steal focus into the toast overlay',
        )

        // Simulate concurrent non-archive tag added & stateChangeSeq bumped before Undo click.
        await act(async () => {
          store.updateLive((prev) => ({
            ...prev,
            conversations: [
              makeConversation(1, {
                title: 'Task 1',
                tags: ['important', ARCHIVED_TAG, 'peer-tag'],
                stateChangeSeq: 7,
              }),
            ],
          }))
        })

        const undoBtn = document.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
        assert.ok(undoBtn !== null && undoBtn.textContent?.includes('Undo'))

        await actClick(undoBtn)
        await actClick(undoBtn)
        await flushMicrotasks()

        assert.equal(patchCalls.length, 2, 'duplicate click during in-flight undo must be ignored')
        assert.deepEqual(patchCalls[1], {
          id: 1,
          body: { tags: ['important', 'peer-tag'], expectedStateSeq: 7 },
        })
        assert.equal(undoBtn.disabled, true)

        await act(async () => {
          undoGate.resolve(makeConversation(1, { title: 'Task 1', tags: ['important', 'peer-tag'], stateChangeSeq: 8 }))
          await flushMicrotasks()
        })

        assert.ok(store.getNotices().some((n) => n.title === 'Undid Archive'))
      },
    )
  } finally {
    conversationsApi.patch = origPatch
  }
})

test('single archive Undo honestly warns when conversation was deleted or changed elsewhere', async () => {
  const origPatch = conversationsApi.patch
  const patchCalls: Array<{ id: number; body: Record<string, unknown> }> = []
  const conv1 = makeConversation(1, { tags: [] })
  conversationsApi.patch = (async (id, body) => {
    patchCalls.push({ id, body: body as Record<string, unknown> })
    return makeConversation(1, { tags: [ARCHIVED_TAG], stateChangeSeq: 2 })
  }) as typeof conversationsApi.patch

  const store = makeTestStore({ conversations: [conv1] })

  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(React.Fragment, null, e(ConversationRowActionsMenu, { conversation: conv1 }), e(ToastOverlay)),
      ),
      async ({ host }) => {
        const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
        await act(async () =>
          trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })),
        )
        const archiveItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
          el.textContent?.includes('Archive conversation'),
        )!
        await actClick(archiveItem)
        await flushMicrotasks()

        // Concurrent deletion before Undo.
        await act(async () => {
          store.updateLive((prev) => ({ ...prev, conversations: [] }))
        })
        await actClick(document.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!)
        await flushMicrotasks()

        assert.equal(patchCalls.length, 1, 'must not PATCH a deleted conversation on undo')
        assert.ok(store.getNotices().some((n) => n.level === 'warning' && n.title === 'Cannot undo'))
      },
    )
  } finally {
    conversationsApi.patch = origPatch
  }
})

test('batch archive Undo only restores fulfilled items and skips concurrently changed conversations', async () => {
  const origPatch = conversationsApi.patch
  const patchCalls: Array<{ id: number; body: Record<string, unknown> }> = []
  conversationsApi.patch = (async (id, body) => {
    patchCalls.push({ id, body: body as Record<string, unknown> })
    if (id === 2 && patchCalls.length <= 3) {
      throw new Error('409 conflict on #2')
    }
    const tags = (body as { tags: string[] }).tags
    return makeConversation(id, { tags, stateChangeSeq: 10 + id })
  }) as typeof conversationsApi.patch

  const roots = [
    makeConversation(1, { tags: ['a'], stateChangeSeq: 1 }),
    makeConversation(2, { tags: ['b'], stateChangeSeq: 1 }),
    makeConversation(3, { tags: ['c'], stateChangeSeq: 1 }),
  ]
  const store = makeTestStore({ conversations: roots })

  function BatchHarness() {
    const batch = useBulkArchive({
      renderedRoots: roots,
      targetArchived: true,
      pushNotice: store.actions.pushNotice,
      t: enT,
    })
    return e(
      React.Fragment,
      null,
      e('button', { type: 'button', className: 'test-select-all', onClick: () => { batch.setBatchMode(true); batch.toggleSelectAll() } }, 'prep'),
      e(ConversationBatchBar, { batch }),
      e(ToastOverlay),
    )
  }

  try {
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(BatchHarness)), async ({ host }) => {
      await actClick(host.querySelector<HTMLButtonElement>('.test-select-all')!)
      const archiveBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Archive (3)'),
      )!
      await actClick(archiveBtn)
      await flushMicrotasks()

      assert.equal(patchCalls.length, 3)
      // #1 and #3 succeeded; #2 failed. Simulate #3 deleted concurrently before Undo.
      await act(async () => {
        store.updateLive((prev) => ({
          ...prev,
          conversations: [
            makeConversation(1, { tags: ['a', ARCHIVED_TAG, 'extra'], stateChangeSeq: 15 }),
            makeConversation(2, { tags: ['b'], stateChangeSeq: 1 }),
          ],
        }))
      })

      const undoBtn = document.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
      assert.ok(undoBtn !== null)
      await actClick(undoBtn)
      await flushMicrotasks()

      assert.equal(patchCalls.length, 4, 'only #1 should be undone (#2 never archived, #3 deleted)')
      assert.deepEqual(patchCalls[3], { id: 1, body: { tags: ['a', 'extra'], expectedStateSeq: 15 } })
      assert.ok(store.getNotices().some((n) => n.body?.includes('1 already changed or deleted')))
    })
  } finally {
    conversationsApi.patch = origPatch
  }
})

test('computeDeletionImpact & delete dialogs surface cascade subtrees, active runs, pending asks, and workspace safety', async () => {
  const convs = [
    makeConversation(1, { title: 'Root Alpha', status: 'working', pendingAskCount: 1 }),
    makeConversation(2, { title: 'Child 1', parentConversationId: 1, status: 'idle', pendingAskCount: 0 }),
    makeConversation(3, { title: 'Grandchild', parentConversationId: 2, status: 'working', pendingAskCount: 1 }),
    makeConversation(4, { title: 'Forked Sibling', forkedFrom: { conversationId: 1 }, status: 'idle' }),
  ]
  const impact = computeDeletionImpact(
    [1, 2],
    convs,
    [{ conversationId: 1, status: 'pending' }, { conversationId: 3, status: 'pending' }],
    {
      1: [{ id: 'a1', conversationId: 1, kind: 'upload', name: 'x.txt', path: 'x.txt', mimeType: 'text/plain', size: 10, createdAt: 1 }],
      3: [{ id: 'a2', conversationId: 3, kind: 'upload', name: 'y.txt', path: 'y.txt', mimeType: 'text/plain', size: 10, createdAt: 1 }],
    },
  )
  assert.deepEqual(impact, {
    targetCount: 2,
    descendantCount: 1,
    totalConversationCount: 3,
    activeRunCount: 2,
    pendingAskCount: 2,
    knownArtifactCount: 2,
  })

  const store = makeTestStore({ conversations: convs })
  await withMountedRoot(
    e(
      HostStoreProviders,
      { value: store },
      e(ConversationConfirmDialogs, {
        conversationId: 1,
        confirmAction: 'delete',
        onConfirmActionChange: () => {},
        onConfirmReset: () => {},
        onConfirmDelete: () => {},
      }),
    ),
    async () => {
      const dialog = document.querySelector('[role="alertdialog"]')!
      assert.ok(dialog !== null)
      const text = dialog.textContent ?? ''
      assert.ok(text.includes('#1 Root Alpha'))
      assert.ok(text.includes('Cascade deletes 2 derived sub-conversation(s).'))
      assert.ok(text.includes('2 active run(s) will be aborted.'))
      assert.ok(text.includes('2 pending approval(s) will be cancelled.'))
      assert.ok(text.includes('workspace files on disk are kept'))
    },
  )
})

test('ConnectionBanner shows offline / reconnect attempt / manual Reconnect now and genuine recovery confirmation', async () => {
  patchSseClientTimings({
    idleTimeoutMs: 30_000,
    reconnectBaseMs: 2_000,
    reconnectCapMs: 2_000,
    reconnectJitterMs: 0,
  })
  localStorage.setItem('helmx:token', 'tok-conn')
  let eventsCalls = 0
  const secondGate = deferred<void>()
  let closeFirst: (() => void) | undefined

  await withFetchStub(
    async (input, init) => {
      const url = String(input)
      if (url === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
      if (url.startsWith('/api/events')) {
        eventsCalls += 1
        const currentCall = eventsCalls
        if (currentCall === 1) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(makeSnapshotFrame({ bootId: 'b1', seq: 1 })))
                closeFirst = () => controller.close()
                init?.signal?.addEventListener('abort', () => {
                  try { controller.close() } catch {}
                }, { once: true })
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          )
        }
        await secondGate.promise
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  `event: resumed\ndata: ${JSON.stringify({ bootId: 'b1', seq: 1, headSeq: 1 })}\n\n`,
                ),
              )
              init?.signal?.addEventListener('abort', () => {
                try { controller.close() } catch {}
              }, { once: true })
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return jsonOk([])
    },
    async () => {
      await withMountedRoot(
        e(
          HelmxStoreProvider,
          null,
          e(ConnectionBanner, { connectionBannerDelayMs: 30, recoveredBannerDurationMs: 60 }),
        ),
        async ({ host }) => {
          await waitForCondition(() => eventsCalls === 1, 5_000, 10)
          await flushMacrotask(10)
          assert.ok(host.querySelector('.connection-banner') === null)

          await act(async () => {
            closeFirst?.()
          })
          await waitForCondition(() => host.querySelector('.connection-banner') !== null, 5_000, 10)
          const banner = host.querySelector<HTMLElement>('.connection-banner')!
          assert.equal(banner.getAttribute('data-state'), 'reconnecting')

          const reconnectBtn = banner.querySelector<HTMLButtonElement>('.connection-banner-action-btn')!
          assert.ok(reconnectBtn !== null)
          await actClick(reconnectBtn)
          await waitForCondition(() => eventsCalls === 2, 5_000, 10)

          await act(async () => {
            secondGate.resolve()
          })
          await waitForCondition(
            () => host.querySelector('.connection-banner')?.getAttribute('data-state') === 'recovered',
            5_000,
            10,
          )
          assert.ok(host.querySelector('.connection-banner')?.textContent?.includes('missed updates synced'))

          await waitForCondition(() => host.querySelector('.connection-banner') === null, 5_000, 10)
        },
      )
    },
  )
  localStorage.removeItem('helmx:token')
})

test('ConversationPaneError shows offline/404 hints, pending retry guard, and Back to overview escape', async () => {
  const retryGate = deferred<void>()
  let retryCalls = 0
  const store = makeTestStore({ sseConnected: false, primaryTarget: { kind: 'conversation', conversationId: 9 } })

  await withMountedRoot(
    e(
      HostStoreProviders,
      { value: store },
      e(ConversationPaneError, {
        conversationId: 9,
        detailError: 'HTTP 404 not_found',
        onRetry: async () => {
          retryCalls += 1
          await retryGate.promise
        },
      }),
    ),
    async ({ host }) => {
      assert.ok(host.textContent?.includes('This conversation may have been deleted.'))
      const retryBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Retry'),
      )!
      const backBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Back to overview'),
      )!
      assert.ok(retryBtn !== undefined && backBtn !== undefined)

      await actClick(retryBtn)
      await actClick(retryBtn)
      assert.equal(retryCalls, 1, 'duplicate retry click while pending is ignored')
      assert.equal(retryBtn.disabled, true)
      assert.equal(backBtn.disabled, true)

      await act(async () => {
        retryGate.resolve()
        await flushMicrotasks()
      })
      assert.equal(retryBtn.disabled, false)
      await actClick(backBtn)
      assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'overview' })
    },
  )
})

test('diagnoseTurnError & TurnErrorNotice expose actionable fixes without masking raw lastError', async () => {
  assert.equal(diagnoseTurnError({ lastError: '401 invalid_api_key', nodeId: 'local' }).suggestedAction?.kind, 'open_models')
  assert.equal(diagnoseTurnError({ lastError: 'context_length_exceeded', nodeId: 'local' }).suggestedAction?.kind, 'compact_context')
  assert.equal(diagnoseTurnError({ lastError: '429 rate_limit exceeded', nodeId: 'local' }).suggestedAction?.kind, 'switch_model')
  assert.deepEqual(
    diagnoseTurnError({ lastError: 'node_offline: remote down', nodeId: 'gpu-1' }).suggestedAction,
    { kind: 'inspect_node', nodeId: 'gpu-1' },
  )

  const origCompact = conversationsApi.compact
  const compactCalls: Array<{ id: number; instructions?: string; opts?: { expectedStateSeq?: number } }> = []
  conversationsApi.compact = (async (
    id: number,
    instructions?: string,
    opts?: { expectedStateSeq?: number },
  ) => {
    compactCalls.push({ id, instructions, opts })
    return { queued: true }
  }) as unknown as typeof conversationsApi.compact

  const store = makeTestStore()
  const conv = makeConversation(1, {
    status: 'error',
    lastError: 'context_length_exceeded: 200k tokens',
    stateChangeSeq: 7,
  })

  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(TurnErrorNotice, {
          conversation: conv,
          editTarget: undefined,
          onRequestEdit: () => {},
          onContinueTurn: async () => {},
          onClearTurnError: async () => {},
        }),
      ),
      async ({ host }) => {
        assert.ok(host.textContent?.includes('context_length_exceeded: 200k tokens'))
        assert.ok(host.textContent?.includes('Context exceeded the model window limit'))
        const compactBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('Compact context'),
        )!
        assert.ok(compactBtn !== undefined)
        await actClick(compactBtn)
        await flushMicrotasks()
        assert.deepEqual(compactCalls, [{ id: 1, instructions: undefined, opts: { expectedStateSeq: 7 } }])
        assert.ok(store.getNotices().some((n) => n.title === 'Compaction submitted'))
      },
    )
  } finally {
    conversationsApi.compact = origCompact
  }
})

test('ToastOverlay Escape dismisses focused toast without interrupting non-focused workflow', async () => {
  const store = makeTestStore({ notices: [] })
  const input = document.createElement('input')
  document.body.appendChild(input)
  input.focus()
  try {
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(ToastOverlay)), async ({ host }) => {
      await act(async () => {
        store.pushNotice({
          type: 'notification',
          level: 'info',
          title: 'Archived',
          action: { label: 'Undo', onAction: () => {} },
        })
      })
      assert.ok(document.activeElement === input, 'mounting a toast with action must not interrupt active input focus')
      const toastItem = host.querySelector<HTMLElement>('.toast-item')!
      assert.equal(toastItem.getAttribute('data-swipe-ignore'), 'true')
      const closeBtn = host.querySelector<HTMLButtonElement>('.toast-close-btn')!
      closeBtn.focus()
      await act(async () => {
        closeBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      assert.equal(store.getNotices().length, 0)
    })
  } finally {
    input.remove()
  }
})

test('ConversationRowActionsMenu delete confirmation renders single DeleteImpactSummary and invokes remove once', async () => {
  const conv1 = makeConversation(1, { title: 'Root task', status: 'working' })
  const conv2 = makeConversation(2, { parentConversationId: 1, title: 'Child task', status: 'idle' })
  const store = makeTestStore({ conversations: [conv1, conv2] })
  const origRemove = conversationsApi.remove
  const removeCalls: number[] = []
  const gate = deferred<{ ok: true }>()
  conversationsApi.remove = ((id: number) => {
    removeCalls.push(id)
    return gate.promise
  }) as typeof conversationsApi.remove

  try {
    await withMountedRoot(
      e(HostStoreProviders, { value: store }, e(ConversationRowActionsMenu, { conversation: conv1, enableDelete: true })),
      async ({ host }) => {
        const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
        await act(async () =>
          trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })),
        )
        const deleteItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
          el.textContent?.includes('Delete conversation'),
        )!
        await actClick(deleteItem)
        await flushMicrotasks()

        const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!
        assert.ok(dialog !== null, 'delete confirmation dialog opens')
        const impact = dialog.querySelector<HTMLElement>('.delete-impact-summary')
        assert.ok(impact !== null, 'single DeleteImpactSummary must render inside ConversationRowActionsMenu dialog')
        assert.ok(impact.textContent?.includes('Target: #1 Root task'))
        assert.ok(impact.textContent?.includes('Cascade deletes 1 derived sub-conversation(s)'))
        assert.ok(impact.textContent?.includes('1 active run(s) will be aborted'))
        assert.ok(impact.textContent?.includes('workspace files on disk are kept'))

        const confirmBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
          b.textContent?.includes('Delete conversation'),
        )!
        await actClick(confirmBtn)
        await flushMicrotasks()
        assert.deepEqual(removeCalls, [1])

        await act(async () => {
          gate.resolve({ ok: true })
          await flushMicrotasks()
        })
        assert.ok(store.getNotices().some((n) => n.title.includes('Conversation deleted')))
      },
    )
  } finally {
    conversationsApi.remove = origRemove
  }
})

test('conversationsApi.continue forwards expectedStateSeq JSON body and surfaces 409 conflict', async () => {
  const { ApiClientError } = await import('../src/lib/api.js')
  const requests: Array<{ url: string; method: string; body: string | undefined }> = []
  await withFetchStub(
    async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      if (requests.length === 3) {
        return jsonOk({ error: { code: 'state_seq_conflict', message: 'stale seq' } }, 409)
      }
      return jsonOk({ submissionId: `sub-${requests.length}` }, 202)
    },
    async () => {
      const res1 = await conversationsApi.continue(12, { wait: true, expectedStateSeq: 9 })
      assert.deepEqual(res1, { submissionId: 'sub-1' })
      const res2 = await conversationsApi.continue(12)
      assert.deepEqual(res2, { submissionId: 'sub-2' })
      await assert.rejects(
        () => conversationsApi.continue(12, { expectedStateSeq: 4 }),
        (err: unknown) => err instanceof ApiClientError && err.status === 409 && err.code === 'state_seq_conflict',
      )
    },
  )
  assert.deepEqual(requests, [
    { url: '/api/conversations/12/continue?wait=true', method: 'POST', body: JSON.stringify({ expectedStateSeq: 9 }) },
    { url: '/api/conversations/12/continue', method: 'POST', body: undefined },
    { url: '/api/conversations/12/continue', method: 'POST', body: JSON.stringify({ expectedStateSeq: 4 }) },
  ])
})

test('single & batch archive Undo succeed immediately before late SSE arrives, while refusing deleted or concurrently changed items', async () => {
  const { executeSingleArchiveWithUndo } = await import('../src/shell/archive-ops.js')
  const origPatch = conversationsApi.patch
  const patchCalls: Array<{ id: number; body: Record<string, unknown> }> = []
  conversationsApi.patch = (async (id, body) => {
    const seq = patchCalls.length + 10
    patchCalls.push({ id, body: body as Record<string, unknown> })
    const tags = (body as { tags?: string[] }).tags ?? []
    return makeConversation(id, { title: `Task ${id}`, tags, stateChangeSeq: seq })
  }) as typeof conversationsApi.patch

  try {
    // 1) Single archive quick Undo while store STILL has pre-archive snapshot (late SSE race)
    const conv1Before = makeConversation(1, { title: 'Task 1', tags: ['keep'], stateChangeSeq: 3 })
    const singleStore = makeTestStore({ conversations: [conv1Before] })
    await executeSingleArchiveWithUndo({
      conversation: conv1Before,
      targetArchived: true,
      getConversation: (id) => singleStore.getConversationSummary(id),
      pushNotice: singleStore.actions.pushNotice,
      t: enT,
    })
    const singleToast = singleStore.getNotices().at(-1)!
    assert.ok(singleToast?.action !== undefined)
    await singleToast.action.onAction()
    // Forward PATCH bumped seq to 10; quick Undo sends { tags: ['keep'], expectedStateSeq: 10 } despite stale store (seq 3).
    assert.deepEqual(patchCalls[0], { id: 1, body: { tags: ['keep', ARCHIVED_TAG] } })
    assert.deepEqual(patchCalls[1], { id: 1, body: { tags: ['keep'], expectedStateSeq: 10 } })

    // 2) Single Undo when target was concurrently deleted before Undo click -> warns & skips PATCH
    const deletedStore = makeTestStore({ conversations: [conv1Before] })
    await executeSingleArchiveWithUndo({
      conversation: conv1Before,
      targetArchived: true,
      getConversation: (id) => deletedStore.getConversationSummary(id),
      pushNotice: deletedStore.actions.pushNotice,
      t: enT,
    })
    deletedStore.updateLive((prev) => ({ ...prev, conversations: [] }))
    const countBeforeDeletedUndo = patchCalls.length
    await deletedStore.getNotices().at(-1)!.action!.onAction()
    assert.equal(patchCalls.length, countBeforeDeletedUndo)
    assert.equal(deletedStore.getNotices().at(-1)?.title, 'Cannot undo')

    // 3) Single Undo when a newer store state already reverted archive -> warns & skips PATCH
    const flippedStore = makeTestStore({ conversations: [conv1Before] })
    await executeSingleArchiveWithUndo({
      conversation: conv1Before,
      targetArchived: true,
      getConversation: (id) => flippedStore.getConversationSummary(id),
      pushNotice: flippedStore.actions.pushNotice,
      t: enT,
    })
    flippedStore.updateLive((prev) => ({
      ...prev,
      conversations: [makeConversation(1, { title: 'Task 1', tags: ['keep'], stateChangeSeq: 99 })],
    }))
    const countBeforeFlippedUndo = patchCalls.length
    await flippedStore.getNotices().at(-1)!.action!.onAction()
    assert.equal(patchCalls.length, countBeforeFlippedUndo)
    assert.equal(flippedStore.getNotices().at(-1)?.title, 'Archive state already changed')

    // 4) Batch archive quick Undo before late SSE + concurrent deletion of conv2
    patchCalls.length = 0
    const b1 = makeConversation(10, { title: 'Batch 10', tags: [], stateChangeSeq: 1 })
    const b2 = makeConversation(11, { title: 'Batch 11', tags: [], stateChangeSeq: 1 })
    const batchStore = makeTestStore({ conversations: [b1, b2] })
    let batchResult: ReturnType<typeof useBulkArchive> | null = null
    const BatchProbe = () => {
      batchResult = useBulkArchive({
        renderedRoots: [b1, b2],
        targetArchived: true,
        pushNotice: batchStore.actions.pushNotice,
        t: enT,
      })
      return null
    }
    await withMountedRoot(
      e(HostStoreProviders, { value: batchStore }, e(BatchProbe)),
      async () => {
        act(() => {
          batchResult!.toggleBatchMode()
          batchResult!.toggleSelect(10)
          batchResult!.toggleSelect(11)
        })
        await act(async () => {
          await batchResult!.executeBatchArchive()
        })
        // Simulate conv 11 deleted concurrently, while conv 10 STILL has stale pre-archive store (stateChangeSeq: 1)!
        batchStore.updateLive((prev) => ({ ...prev, conversations: [b1] }))
        const undoNotice = batchStore.getNotices().find((n) => n.action !== undefined)!
        await act(async () => {
          await undoNotice.action!.onAction()
        })
        const undoCalls = patchCalls.slice(2)
        assert.equal(undoCalls.length, 1, 'only surviving conv 10 is restored despite stale store')
        assert.deepEqual(undoCalls[0], { id: 10, body: { tags: [], expectedStateSeq: 10 } })
      },
    )
  } finally {
    conversationsApi.patch = origPatch
  }
})

test('useTimelineEntryActions keys in-flight locks per conversation so switching conversations is never blocked', async () => {
  const { useTimelineEntryActions } = await import('../src/conversation/timeline-actions.js')
  const origContinue = conversationsApi.continue
  const origPatch = conversationsApi.patch
  const continueGates = new Map<number, ReturnType<typeof deferred<{ submissionId: string }>>>()
  const patchGates = new Map<number, ReturnType<typeof deferred<ConversationSummary>>>()
  const continueCalls: Array<{ id: number; seq?: number }> = []
  const patchCalls: Array<{ id: number; body: Record<string, unknown> }> = []

  conversationsApi.continue = ((id: number, opts?: { expectedStateSeq?: number }) => {
    continueCalls.push({ id, seq: opts?.expectedStateSeq })
    const gate = deferred<{ submissionId: string }>()
    continueGates.set(id, gate)
    return gate.promise
  }) as typeof conversationsApi.continue
  conversationsApi.patch = ((id: number, body: Record<string, unknown>) => {
    patchCalls.push({ id, body })
    const gate = deferred<ConversationSummary>()
    patchGates.set(id, gate)
    return gate.promise
  }) as typeof conversationsApi.patch

  const conv1 = makeConversation(1, { status: 'error', stateChangeSeq: 3 })
  const conv2 = makeConversation(2, { status: 'error', stateChangeSeq: 8 })
  const store = makeTestStore({ conversations: [conv1, conv2] })
  let currentConv = conv1
  let actionsRef: ReturnType<typeof useTimelineEntryActions> | null = null
  const Probe = ({ conv }: { conv: ConversationSummary }) => {
    actionsRef = useTimelineEntryActions(conv, () => {})
    return null
  }

  try {
    await withMountedRoot(
      e(HostStoreProviders, { value: store }, e(Probe, { conv: currentConv })),
      async ({ rerender }) => {
        // Start continue + clearError on conv 1 (still pending), duplicate on conv 1 must ignore,
        // switching to conv 2 immediately allows conv 2 continue + clearError!
        const p1c = actionsRef!.continueTurn()
        const p1cDup = actionsRef!.continueTurn()
        const p1e = actionsRef!.clearTurnError()
        const p1eDup = actionsRef!.clearTurnError()
        assert.deepEqual(continueCalls, [{ id: 1, seq: 3 }])
        assert.deepEqual(patchCalls, [{ id: 1, body: { clearError: true, expectedStateSeq: 3 } }])

        currentConv = conv2
        await rerender(e(HostStoreProviders, { value: store }, e(Probe, { conv: currentConv })))
        const p2c = actionsRef!.continueTurn()
        const p2e = actionsRef!.clearTurnError()
        assert.deepEqual(continueCalls, [
          { id: 1, seq: 3 },
          { id: 2, seq: 8 },
        ])
        assert.deepEqual(patchCalls, [
          { id: 1, body: { clearError: true, expectedStateSeq: 3 } },
          { id: 2, body: { clearError: true, expectedStateSeq: 8 } },
        ])

        continueGates.get(1)!.resolve({ submissionId: 's1' })
        continueGates.get(2)!.resolve({ submissionId: 's2' })
        patchGates.get(1)!.resolve(conv1)
        patchGates.get(2)!.resolve(conv2)
        await Promise.all([p1c, p1cDup, p1e, p1eDup, p2c, p2e])
      },
    )
  } finally {
    conversationsApi.continue = origContinue
    conversationsApi.patch = origPatch
  }
})

test('ToastOverlay surfaces an error notice when a custom action rejects unexpectedly', async () => {
  const store = makeTestStore({ notices: [] })
  await withMountedRoot(e(HostStoreProviders, { value: store }, e(ToastOverlay)), async ({ host }) => {
    await act(async () => {
      store.pushNotice({
        type: 'notification',
        level: 'info',
        tag: 'custom-op',
        title: 'Archived',
        action: {
          label: 'Undo',
          onAction: async () => {
            throw new Error('upstream CAS mismatch')
          },
        },
      })
    })
    const actionBtn = host.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
    await actClick(actionBtn)
    await flushMicrotasks()
    const notices = store.getNotices()
    assert.equal(notices.length, 1)
    assert.equal(notices[0]?.level, 'error')
    assert.equal(notices[0]?.title, '"Undo" failed')
    assert.equal(notices[0]?.body, 'upstream CAS mismatch')
  })
})

test('modal drawer Dialog + single persistent ToastOverlay: preserves aria visibility, Tab trap, Escape priority, backdrop click, and single timer', async () => {
  const store = makeTestStore({ notices: [] })
  let mountCount = 0
  let undoCount = 0
  let pendingUndoGate: ReturnType<typeof deferred<void>> | null = null

  function DrawerWithSingleToastHarness({ open: initialOpen = false }: { open?: boolean }) {
    const [open, setOpen] = React.useState(initialOpen)
    const [shellEl, setShellEl] = React.useState<HTMLDivElement | null>(null)
    const [drawerEl, setDrawerEl] = React.useState<HTMLElement | null>(null)
    const toastHostRef = React.useRef<HTMLDivElement | null>(null)
    if (toastHostRef.current === null) {
      toastHostRef.current = document.createElement('div')
      toastHostRef.current.className = 'helmx-toast-portal-host'
    }
    const toastHost = toastHostRef.current

    useIsomorphicLayoutEffect(() => {
      const target = open && drawerEl !== null ? drawerEl : shellEl
      if (target !== null && toastHost.parentElement !== target) {
        target.appendChild(toastHost)
      }
      return () => {
        if (open && shellEl !== null && toastHost.parentElement !== shellEl) {
          shellEl.appendChild(toastHost)
        }
      }
    }, [open, drawerEl, shellEl, toastHost])

    React.useEffect(() => {
      mountCount += 1
      return () => {
        toastHost.remove()
      }
    }, [toastHost])

    return e(
      'div',
      { ref: setShellEl, className: 'test-drawer-shell' },
      e(
        'main',
        { id: 'helmx-main', 'aria-hidden': open || undefined, inert: open || undefined },
        e('button', { type: 'button', className: 'main-action-btn', onClick: () => setOpen(true) }, 'Open'),
      ),
      e(
        Dialog,
        { open, onOpenChange: setOpen },
        e(
          DialogPortal,
          { container: shellEl ?? undefined },
          e(DialogOverlay, { className: 'sidebar-backdrop' }),
          e(
            DialogContent,
            {
              asChild: true,
              'aria-modal': true,
              onOpenAutoFocus: (ev: Event) => {
                ev.preventDefault()
                drawerEl?.focus({ preventScroll: true })
              },
            },
            e(
              'aside',
              { ref: setDrawerEl, className: 'helmx-sidebar', tabIndex: -1 },
              e(DialogTitle, { className: 'helmx-sr-only' }, 'Navigation'),
              e('button', { type: 'button', className: 'drawer-first-btn' }, 'First'),
              e('button', { type: 'button', className: 'drawer-close-btn', onClick: () => setOpen(false) }, 'Close'),
            ),
          ),
        ),
      ),
      createPortal(e(ToastOverlay), toastHost),
    )
  }

  await withMountedRoot(
    e(HostStoreProviders, { value: store }, e(DrawerWithSingleToastHarness, { open: false })),
    async ({ host }) => {
      assert.equal(mountCount, 1)
      const mainEl = host.querySelector<HTMLElement>('main#helmx-main')!
      const openBtn = host.querySelector<HTMLButtonElement>('.main-action-btn')!

      // 1. Push toast BEFORE opening drawer, then open drawer: single overlay, non-aria-hidden, main hidden+inert
      await act(async () => {
        store.pushNotice({
          type: 'notification',
          level: 'info',
          tag: 'pre-drawer',
          title: 'Archived conversation',
          action: {
            label: 'Undo',
            onAction: () => {
              undoCount += 1
            },
          },
        })
      })
      assert.equal(mountCount, 1, 'ToastOverlay host must not remount before drawer opens')
      assert.equal(host.querySelectorAll('[data-helmx-toast-overlay]').length, 1)
      const overlayBeforeOpen = host.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      await actClick(openBtn)
      await flushMicrotasks()

      assert.equal(mountCount, 1, 'ToastOverlay host must not remount when drawer opens')
      assert.equal(host.querySelectorAll('[data-helmx-toast-overlay]').length, 1)
      const overlay = host.querySelector<HTMLElement>('[data-helmx-toast-overlay]')!
      assert.ok(overlay === overlayBeforeOpen, 'Same ToastOverlay DOM node persists across drawer open')
      const drawer = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
      assert.equal(drawer.getAttribute('role'), 'dialog')
      assert.equal(drawer.getAttribute('aria-modal'), 'true')
      assert.equal(mainEl.getAttribute('aria-hidden'), 'true')
      assert.equal(mainEl.hasAttribute('inert'), true)
      assert.equal(overlay.getAttribute('aria-hidden'), null)
      assert.equal(overlay.hasAttribute('inert'), false)
      assert.equal(overlay.getAttribute('aria-live'), 'polite')
      assert.equal(document.body.style.pointerEvents, 'none')

      // 2. Tab / Shift+Tab stays trapped across drawer & toast without escaping to main
      const firstDrawerBtn = drawer.querySelector<HTMLButtonElement>('.drawer-first-btn')!
      const undoBtn = overlay.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
      const toastCloseBtn = overlay.querySelector<HTMLButtonElement>('.toast-close-btn')!
      await act(async () => {
        toastCloseBtn.focus()
      })
      assert.ok(document.activeElement === toastCloseBtn, 'FocusScope must allow focusing toast action/close buttons')
      const tabFromLast = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
      await act(async () => {
        toastCloseBtn.dispatchEvent(tabFromLast)
      })
      assert.equal(tabFromLast.defaultPrevented, true)
      assert.ok(document.activeElement === firstDrawerBtn, 'Tab from last toast button wraps back to first drawer button')

      const shiftTabFromFirst = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
      await act(async () => {
        firstDrawerBtn.dispatchEvent(shiftTabFromFirst)
      })
      assert.equal(shiftTabFromFirst.defaultPrevented, true)
      assert.ok(document.activeElement === toastCloseBtn, 'Shift+Tab from first drawer button wraps to last toast button')

      // 3. Escape priority: Escape on toast dismisses ONLY toast and returns focus to drawer; second Escape closes drawer
      await act(async () => {
        undoBtn.focus()
      })
      const escOnToast = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await act(async () => {
        undoBtn.dispatchEvent(escOnToast)
      })
      assert.equal(escOnToast.defaultPrevented, true)
      assert.equal(store.getNotices().length, 0)
      assert.equal(drawer.getAttribute('data-state'), 'open', 'Escape on toast must keep drawer open')
      assert.ok(document.activeElement === drawer, 'Dismissing focused toast restores focus inside open drawer')

      const escOnDrawer = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await act(async () => {
        drawer.dispatchEvent(escOnDrawer)
      })
      assert.equal(escOnDrawer.defaultPrevented, true)
      assert.ok(host.querySelector('aside.helmx-sidebar') === null, 'Second Escape on drawer dismisses drawer')

      // 4. Reopen drawer, test Enter/click Undo + pending Escape lock + backdrop dismiss
      await actClick(openBtn)
      await flushMicrotasks()
      await act(async () => {
        store.pushNotice({
          type: 'notification',
          level: 'info',
          tag: 'in-drawer',
          title: 'Archived in drawer',
          action: {
            label: 'Undo',
            onAction: () => {
              pendingUndoGate = deferred<void>()
              undoCount += 1
              return pendingUndoGate.promise
            },
          },
        })
      })
      const drawer2 = host.querySelector<HTMLElement>('aside.helmx-sidebar')!
      const undoBtn2 = host.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
      await act(async () => {
        undoBtn2.focus()
      })
      await actClick(undoBtn2)
      assert.equal(undoCount, 1)

      // Pending action blocks Escape dismissal of both toast and drawer
      const escDuringPending = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      await act(async () => {
        undoBtn2.dispatchEvent(escDuringPending)
      })
      assert.equal(escDuringPending.defaultPrevented, true)
      assert.equal(store.getNotices().length, 1, 'Pending toast action must block Escape dismissal')
      assert.equal(drawer2.getAttribute('data-state'), 'open')

      await act(async () => {
        pendingUndoGate!.resolve()
        await flushMicrotasks()
      })
      assert.equal(store.getNotices().length, 0)
      assert.ok(document.activeElement === drawer2)

      // Backdrop click still closes drawer and clears main inert
      const backdrop = host.querySelector<HTMLElement>('.sidebar-backdrop')!
      await act(async () => {
        backdrop.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
      })
      await actClick(backdrop)
      assert.ok(host.querySelector('aside.helmx-sidebar') === null)
      assert.equal(mainEl.hasAttribute('inert'), false)
      assert.equal(mountCount, 1)
    },
  )
})
