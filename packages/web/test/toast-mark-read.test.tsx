/**
 * Unit & DOM interaction tests for generic Toast mark-read / clear-error
 * (`toast-dismiss-model.ts` + `ToastOverlay.tsx`):
 * - Pure direct-source resolution across declarative plugin `ScreenSpec.activity.markRead`
 *   (e.g. `builtin:workflow`), `ScreenSpec.workspaceTabs.itemStatus.markRead` (e.g. `builtin:terminal`),
 *   and core conversations (including `ownedBy: 'helmx'` and child-conversation error subtrees);
 * - Guardrails: explicit custom `notice.action` precedence, disabled plugins, missing `itemParam`,
 *   non-dismissible tones (`working`, `blocked`, `aborted`), and narrow doc collection;
 * - UI interactions: Mark read / Dismiss error button rendering alongside View, in-flight mutex &
 *   Escape guard, failure keeping the original toast intact (no `tag` clobber), reactive button
 *   removal after external read, and on-demand doc hydration.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, ScreenSpec } from '@helmx/protocol'
import type { QualifiedUiSpec } from '../src/lib/types.js'
import {
  collectNoticeDismissDocRefs,
  resolveToastDismissAction,
} from '../src/shell/toast-dismiss-model.js'
import {
  actClick,
  ensureHappyDom,
  flushMicrotasks,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { ToastOverlay } = await import('../src/shell/ToastOverlay.js')
const e = React.createElement

afterEach(() => {
  resetHappyDom()
})

const WORKFLOW_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:workflow',
  spec: {
    id: 'library',
    label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
    activity: {
      doc: 'runs-signal',
      itemsField: 'activityItems',
      itemParam: 'run',
      defaultParams: { tab: 'runs' },
      quietNotify: false,
      markRead: {
        actionId: 'mark_read',
        itemIdParam: 'runId',
        allParam: 'all',
        tones: ['done', 'failed'],
      },
    },
    client: { module: 'library.tsx', export: 'WorkflowLibraryScreen' },
  },
}

const TERMINAL_SCREEN: QualifiedUiSpec<ScreenSpec> = {
  pluginId: 'builtin:terminal',
  spec: {
    id: 'workspace',
    label: { en: 'Terminal', 'zh-CN': '终端' },
    workspaceTabs: {
      keyParams: ['id'],
      requiredKeyParams: ['id'],
      itemStatus: {
        doc: 'summary',
        itemsField: 'terminals',
        keyParam: 'id',
        markRead: {
          actionId: 'mark_read',
          itemIdParam: 'id',
          allParam: 'all',
          tones: ['done'],
        },
      },
    },
    client: { module: 'screen.tsx', export: 'TerminalWorkspaceScreen' },
  },
}

const WORKFLOW_UI_CONTRIB: PluginUiContribution = {
  pluginId: WORKFLOW_SCREEN.pluginId,
  surface: 'screen',
  spec: WORKFLOW_SCREEN.spec,
}

const TERMINAL_UI_CONTRIB: PluginUiContribution = {
  pluginId: TERMINAL_SCREEN.pluginId,
  surface: 'screen',
  spec: TERMINAL_SCREEN.spec,
}

describe('toast-dismiss-model', () => {
  test('resolves declarative plugin activity markRead for workflow done/failed and terminal done', () => {
    const plugins = [
      makePlugin({ id: 'builtin:workflow' }),
      makePlugin({ id: 'builtin:terminal' }),
    ]
    const screens = [WORKFLOW_SCREEN, TERMINAL_SCREEN]
    const pluginDocs = {
      'builtin:workflow/runs-signal': {
        activityItems: [
          { id: 'wf_done', statusTone: 'done', title: 'Deploy' },
          { id: 'wf_fail', statusTone: 'failed', title: 'Migrate' },
          { id: 'wf_run', statusTone: 'working', title: 'Build' },
          { id: 'wf_wait', statusTone: 'blocked', title: 'Approve' },
        ],
      },
      'builtin:terminal/summary': {
        terminals: [
          { id: 'term_1', statusTone: 'done', title: 'Shell 1' },
          { id: 'term_2', statusTone: 'failed', title: 'Shell 2' },
        ],
      },
    }

    assert.deepEqual(
      resolveToastDismissAction(
        { view: 'screen:builtin:workflow/library?run=wf_done' },
        { conversations: [], plugins, screens, pluginDocs },
      ),
      {
        kind: 'mark-plugin-read',
        pluginId: 'builtin:workflow',
        actionId: 'mark_read',
        itemIdParam: 'runId',
        itemId: 'wf_done',
        labelKey: 'shell.overview.markRead',
        footerKey: 'modals.omnibox.footerMarkRead',
      },
    )

    assert.deepEqual(
      resolveToastDismissAction(
        { view: 'screen:builtin:workflow/library?run=wf_fail' },
        { conversations: [], plugins, screens, pluginDocs },
      ),
      {
        kind: 'mark-plugin-read',
        pluginId: 'builtin:workflow',
        actionId: 'mark_read',
        itemIdParam: 'runId',
        itemId: 'wf_fail',
        labelKey: 'shell.overview.dismissError',
        footerKey: 'modals.omnibox.footerDismissError',
      },
    )

    // Active / awaiting / absent (e.g. aborted) runs must never expose a mark-read action.
    assert.equal(
      resolveToastDismissAction(
        { view: 'screen:builtin:workflow/library?run=wf_run' },
        { conversations: [], plugins, screens, pluginDocs },
      ),
      null,
    )
    assert.equal(
      resolveToastDismissAction(
        { view: 'screen:builtin:workflow/library?run=wf_wait' },
        { conversations: [], plugins, screens, pluginDocs },
      ),
      null,
    )
    assert.equal(
      resolveToastDismissAction(
        { view: 'screen:builtin:workflow/library?run=wf_aborted' },
        { conversations: [], plugins, screens, pluginDocs },
      ),
      null,
    )

    // Terminal workspaceTabs.itemStatus.markRead honors declared tones (['done'] only).
    assert.deepEqual(
      resolveToastDismissAction(
        { view: 'screen:builtin:terminal/workspace?id=term_1' },
        { conversations: [], plugins, screens, pluginDocs },
      ),
      {
        kind: 'mark-plugin-read',
        pluginId: 'builtin:terminal',
        actionId: 'mark_read',
        itemIdParam: 'id',
        itemId: 'term_1',
        labelKey: 'shell.overview.markRead',
        footerKey: 'modals.omnibox.footerMarkRead',
      },
    )
    assert.equal(
      resolveToastDismissAction(
        { view: 'screen:builtin:terminal/workspace?id=term_2' },
        { conversations: [], plugins, screens, pluginDocs },
      ),
      null,
    )
  })

  test('guards missing itemParam, disabled plugins, and explicit custom actions', () => {
    const enabledWorkflow = makePlugin({ id: 'builtin:workflow' })
    const disabledWorkflow = makePlugin({ id: 'builtin:workflow', enabled: false })
    const screens = [WORKFLOW_SCREEN]
    const pluginDocs = {
      'builtin:workflow/runs-signal': {
        activityItems: [{ id: 'wf_done', statusTone: 'done', title: 'Deploy' }],
      },
    }

    // Whole-screen target without `run` param must never guess a single item.
    assert.equal(
      resolveToastDismissAction(
        { view: 'screen:builtin:workflow/library?tab=runs' },
        { conversations: [], plugins: [enabledWorkflow], screens, pluginDocs },
      ),
      null,
    )

    // Disabled plugin produces neither doc refs nor dismiss action.
    assert.deepEqual(
      collectNoticeDismissDocRefs(
        [{ view: 'screen:builtin:workflow/library?run=wf_done' }],
        { conversations: [], plugins: [disabledWorkflow], screens },
      ),
      [],
    )
    assert.equal(
      resolveToastDismissAction(
        { view: 'screen:builtin:workflow/library?run=wf_done' },
        { conversations: [], plugins: [disabledWorkflow], screens, pluginDocs },
      ),
      null,
    )

    // Explicit custom notice.action wins over derived mark-read.
    const withCustomAction = {
      view: 'screen:builtin:workflow/library?run=wf_done',
      action: { label: 'Undo', onAction: () => {} },
    }
    assert.deepEqual(
      collectNoticeDismissDocRefs([withCustomAction], {
        conversations: [],
        plugins: [enabledWorkflow],
        screens,
      }),
      [],
    )
    assert.equal(
      resolveToastDismissAction(withCustomAction, {
        conversations: [],
        plugins: [enabledWorkflow],
        screens,
        pluginDocs,
      }),
      null,
    )
  })

  test('resolves core conversation unread/error directly including ownedBy=helmx and child subtrees', () => {
    const root = makeConversation(10, { status: 'done', unread: false })
    const erroredChild = makeConversation(42, { parentConversationId: 10, status: 'error' })
    const erroredGrandchild = makeConversation(43, { parentConversationId: 42, status: 'error' })
    const siblingError = makeConversation(44, { parentConversationId: 10, status: 'error' })
    const helmxUnread = makeConversation(50, { ownedBy: 'helmx', status: 'done', unread: true })
    const workingConv = makeConversation(60, { status: 'working', unread: true })
    const conversations = [root, erroredChild, erroredGrandchild, siblingError, helmxUnread, workingConv]

    // Child target clears only its own subtree (42 & 43), never sibling 44.
    assert.deepEqual(
      resolveToastDismissAction(
        { target: { kind: 'conversation', conversationId: 42 } },
        { conversations, plugins: [], screens: [], pluginDocs: {} },
      ),
      {
        kind: 'clear-conv-error',
        conversationIds: [42, 43],
        labelKey: 'shell.overview.dismissError',
        footerKey: 'modals.omnibox.footerDismissError',
      },
    )

    // Root target clears all errored descendants in the tree.
    assert.deepEqual(
      resolveToastDismissAction(
        { view: 'conversation:10' },
        { conversations, plugins: [], screens: [], pluginDocs: {} },
      ),
      {
        kind: 'clear-conv-error',
        conversationIds: [42, 43, 44],
        labelKey: 'shell.overview.dismissError',
        footerKey: 'modals.omnibox.footerDismissError',
      },
    )

    // Automated (ownedBy: 'helmx') conversation still gets mark-read if explicitly notified.
    assert.deepEqual(
      resolveToastDismissAction(
        { target: { kind: 'conversation', conversationId: 50 } },
        { conversations, plugins: [], screens: [], pluginDocs: {} },
      ),
      {
        kind: 'mark-conv-read',
        conversationId: 50,
        labelKey: 'shell.overview.markRead',
        footerKey: 'modals.omnibox.footerMarkRead',
      },
    )

    // Active working conversation cannot be marked read.
    assert.equal(
      resolveToastDismissAction(
        { target: { kind: 'conversation', conversationId: 60 } },
        { conversations, plugins: [], screens: [], pluginDocs: {} },
      ),
      null,
    )
  })
})

describe('ToastOverlay mark-read UI integration', () => {
  test('workflow completed toast renders Mark read alongside View, guards in-flight Escape/double-click, and dismisses on success', async () => {
    const actionGate = deferred<Response>()
    const actionCalls: Array<{ url: string; body: Record<string, unknown> }> = []

    const store = makeTestStore({
      plugins: [makePlugin({ id: 'builtin:workflow' })],
      uiContributions: [WORKFLOW_UI_CONTRIB],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          rev: 1,
          activityItems: [{ id: 'wf_1', statusTone: 'done', title: 'Deploy' }],
        },
      },
      notices: [],
    })

    await withFetchStub(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/actions/') && url.includes('workflow') && url.includes('mark_read')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        actionCalls.push({ url, body })
        return actionGate.promise
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }, async () => {
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(ToastOverlay)), async ({ host }) => {
        await act(async () => {
          store.pushNotice({
            type: 'notification',
            level: 'info',
            tag: 'helmx-wf-run-wf_1',
            title: 'Workflow completed: Deploy',
            body: 'Released v1.0 · 2.1s',
            view: 'screen:builtin:workflow/library?run=wf_1',
          })
        })

        const dismissBtn = host.querySelector<HTMLButtonElement>('.toast-dismiss-indicator-btn')!
        const viewBtn = [...host.querySelectorAll<HTMLButtonElement>('.toast-action-btn')].find((btn) =>
          btn.textContent?.includes('View'),
        )!
        assert.ok(dismissBtn !== null, 'Mark read button should render on completed workflow toast')
        assert.ok(viewBtn !== null, 'View button should remain rendered alongside Mark read')
        assert.equal(dismissBtn.textContent?.trim(), 'Mark read')

        await act(async () => {
          dismissBtn.focus()
        })
        await actClick(dismissBtn)
        await actClick(dismissBtn)
        await flushMicrotasks()

        assert.equal(actionCalls.length, 1, 'duplicate click during in-flight mark_read must be ignored')
        assert.deepEqual(actionCalls[0]?.body, { input: { runId: 'wf_1' } })
        assert.equal(dismissBtn.disabled, true)
        assert.equal(viewBtn.disabled, true)

        // Escape during in-flight request must not dismiss the toast.
        const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        await act(async () => {
          dismissBtn.dispatchEvent(esc)
        })
        assert.equal(store.getNotices().length, 1)

        await act(async () => {
          actionGate.resolve(jsonOk({ cleared: 1 }))
          await flushMicrotasks()
        })

        assert.equal(store.getNotices().length, 0, 'successful mark_read should dismiss the toast')
      })
    })
  })

  test('workflow failed toast preserves original card when mark_read fails and collapses button after external read', async () => {
    let attempts = 0

    const store = makeTestStore({
      plugins: [makePlugin({ id: 'builtin:workflow' })],
      uiContributions: [WORKFLOW_UI_CONTRIB],
      pluginDocs: {
        'builtin:workflow/runs-signal': {
          rev: 1,
          activityItems: [{ id: 'wf_err', statusTone: 'failed', title: 'Migrate' }],
        },
      },
      notices: [],
    })

    await withFetchStub(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/actions/') && url.includes('workflow') && url.includes('mark_read')) {
        attempts += 1
        return new Response(JSON.stringify({ error: { message: 'backend unavailable' } }), {
          status: 500,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected fetch: ${url}`)
    }, async () => {
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(ToastOverlay)), async ({ host }) => {
        await act(async () => {
          store.pushNotice({
            type: 'notification',
            level: 'error',
            tag: 'helmx-wf-run-wf_err',
            title: 'Workflow failed: Migrate',
            body: 'Step 2 exited with code 1',
            view: 'screen:builtin:workflow/library?run=wf_err',
          })
        })

        const dismissBtn = host.querySelector<HTMLButtonElement>('.toast-dismiss-indicator-btn')!
        assert.ok(dismissBtn !== null)
        assert.equal(dismissBtn.textContent?.trim(), 'Dismiss error')

        await actClick(dismissBtn)
        await flushMicrotasks()

        assert.equal(attempts, 1)
        const noticesAfterFail = store.getNotices()
        assert.equal(noticesAfterFail.length, 2, 'failed mark_read must keep original toast and push a separate error toast')
        assert.equal(noticesAfterFail[0]?.tag, 'helmx-wf-run-wf_err')
        assert.equal(noticesAfterFail[0]?.title, 'Workflow failed: Migrate')
        assert.equal(noticesAfterFail[1]?.level, 'error')
        assert.equal(noticesAfterFail[1]?.tag, undefined, 'error toast must not clobber original tag')

        // Simulate external read (e.g. drawer opened elsewhere) removing the run from activityItems.
        await act(async () => {
          store.updateLive((prev) => ({
            ...prev,
            pluginDocs: {
              ...prev.pluginDocs,
              'builtin:workflow/runs-signal': { rev: 2, activityItems: [] },
            },
          }))
        })

        assert.ok(
          host.querySelector('.toast-dismiss-indicator-btn') === null,
          'Dismiss error button should disappear once cleared elsewhere',
        )
        assert.ok(
          store.getNotices().some((n) => n.tag === 'helmx-wf-run-wf_err'),
          'original toast should remain open rather than auto-dismissing unexpectedly',
        )
      })
    })
  })

  test('hydrates missing plugin activity doc on demand and works generically for terminal & core conversations', async () => {
    const calls: string[] = []
    const conv = makeConversation(7, { status: 'done', unread: true, stateChangeSeq: 5 })
    const store = makeTestStore({
      authenticated: true,
      conversations: [conv],
      plugins: [makePlugin({ id: 'builtin:terminal' })],
      uiContributions: [TERMINAL_UI_CONTRIB],
      pluginDocs: {},
      notices: [],
    })

    await withFetchStub(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      calls.push(`${method} ${url}`)
      if (method === 'GET' && url.includes('/api/plugins/builtin%3Aterminal/docs/summary')) {
        return jsonOk({
          name: 'summary',
          value: { terminals: [{ id: 'term_9', statusTone: 'done', title: 'Build shell' }] },
        })
      }
      if (method === 'POST' && url.includes('/api/actions/') && url.includes('terminal') && url.includes('mark_read')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        assert.deepEqual(body, { input: { id: 'term_9' } })
        return jsonOk({ cleared: 1 })
      }
      if (method === 'PATCH' && url.includes('/api/conversations/7')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        assert.deepEqual(body, { unread: false, expectedStateSeq: 5 })
        return jsonOk(makeConversation(7, { status: 'done', unread: false, stateChangeSeq: 6 }))
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`)
    }, async () => {
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(ToastOverlay)), async ({ host }) => {
        await act(async () => {
          store.pushNotice({
            type: 'notification',
            level: 'info',
            tag: 'term-done-9',
            title: 'Terminal task finished',
            body: 'Build shell is idle',
            view: 'screen:builtin:terminal/workspace?id=term_9',
          })
          store.pushNotice({
            type: 'notification',
            level: 'info',
            tag: 'conv-done-7',
            title: 'Conversation finished',
            body: 'Summary ready',
            target: { kind: 'conversation', conversationId: 7 },
          })
        })

        await waitForCondition(() => host.querySelectorAll('.toast-dismiss-indicator-btn').length === 2)

        const termBtn = host.querySelector<HTMLButtonElement>(
          '[data-toast-dismiss-action="mark-plugin-read"]',
        )!
        const convBtn = host.querySelector<HTMLButtonElement>(
          '[data-toast-dismiss-action="mark-conv-read"]',
        )!
        assert.ok(termBtn !== null && convBtn !== null)

        await actClick(termBtn)
        await flushMicrotasks()
        await actClick(convBtn)
        await flushMicrotasks()

        assert.equal(store.getNotices().length, 0)
        assert.ok(calls.some((c) => c.startsWith('GET ') && c.includes('/api/plugins/builtin%3Aterminal/docs/summary')))
        assert.ok(calls.some((c) => c.startsWith('POST ') && c.includes('/api/actions/') && c.includes('mark_read')))
        assert.ok(calls.some((c) => c.startsWith('PATCH ') && c.includes('/api/conversations/7')))
      })
    })
  })
})
