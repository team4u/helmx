/**
 * Unit & DOM interaction tests for generic Toast mark-read / clear-error
 * (`toast-dismiss-model.ts` + `ToastOverlay.tsx`).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginUiContribution, ScreenSpec } from '@helmx/protocol'
import type { QualifiedUiSpec } from '../src/lib/types.js'
import { collectNoticeDismissDocRefs, resolveToastDismissAction } from '../src/shell/toast-dismiss-model.js'
import {
  actClick,
  actKey,
  buttonByText,
  ensureHappyDom,
  flushMicrotasks,
  mustQuery,
  resetHappyDom,
  waitForCondition,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { withStoreRoot } = await import('./helpers/host-store.js')
const { ToastOverlay } = await import('../src/shell/ToastOverlay.js')
const e = React.createElement

afterEach(() => resetHappyDom())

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
      markRead: { actionId: 'mark_read', itemIdParam: 'runId', tones: ['done', 'failed'] },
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
        markRead: { actionId: 'mark_read', itemIdParam: 'id', tones: ['done'] },
      },
    },
    client: { module: 'screen.tsx', export: 'TerminalWorkspaceScreen' },
  },
}

const screenContrib = (s: QualifiedUiSpec<ScreenSpec>): PluginUiContribution => ({
  pluginId: s.pluginId, surface: 'screen', spec: s.spec,
})

describe('toast-dismiss-model', () => {
  test('resolves declarative plugin activity markRead for workflow done/failed and terminal done', () => {
    const ctx = {
      conversations: [],
      plugins: [makePlugin({ id: 'builtin:workflow' }), makePlugin({ id: 'builtin:terminal' })],
      screens: [WORKFLOW_SCREEN, TERMINAL_SCREEN],
      pluginDocs: {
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
      },
    }
    const markReadMeta = { labelKey: 'shell.overview.markRead', footerKey: 'modals.omnibox.footerMarkRead' }
    const dismissErrMeta = { labelKey: 'shell.overview.dismissError', footerKey: 'modals.omnibox.footerDismissError' }

    assert.deepEqual(resolveToastDismissAction({ view: 'screen:builtin:workflow/library?run=wf_done' }, ctx), {
      kind: 'mark-plugin-read', pluginId: 'builtin:workflow', actionId: 'mark_read', itemIdParam: 'runId', itemId: 'wf_done', ...markReadMeta,
    })
    assert.deepEqual(resolveToastDismissAction({ view: 'screen:builtin:workflow/library?run=wf_fail' }, ctx), {
      kind: 'mark-plugin-read', pluginId: 'builtin:workflow', actionId: 'mark_read', itemIdParam: 'runId', itemId: 'wf_fail', ...dismissErrMeta,
    })
    assert.deepEqual(resolveToastDismissAction({ view: 'screen:builtin:terminal/workspace?id=term_1' }, ctx), {
      kind: 'mark-plugin-read', pluginId: 'builtin:terminal', actionId: 'mark_read', itemIdParam: 'id', itemId: 'term_1', ...markReadMeta,
    })
    for (const view of [
      'screen:builtin:workflow/library?run=wf_run',
      'screen:builtin:workflow/library?run=wf_wait',
      'screen:builtin:workflow/library?run=wf_aborted',
      'screen:builtin:terminal/workspace?id=term_2',
    ]) assert.equal(resolveToastDismissAction({ view }, ctx), null)
  })

  test('guards missing itemParam, disabled plugins, and explicit custom actions', () => {
    const enabled = makePlugin({ id: 'builtin:workflow' })
    const disabled = makePlugin({ id: 'builtin:workflow', enabled: false })
    const screens = [WORKFLOW_SCREEN]
    const pluginDocs = { 'builtin:workflow/runs-signal': { activityItems: [{ id: 'wf_done', statusTone: 'done', title: 'Deploy' }] } }
    const withCustom = { view: 'screen:builtin:workflow/library?run=wf_done', action: { label: 'Undo', onAction: () => {} } }

    assert.equal(resolveToastDismissAction({ view: 'screen:builtin:workflow/library?tab=runs' }, { conversations: [], plugins: [enabled], screens, pluginDocs }), null)
    assert.deepEqual(collectNoticeDismissDocRefs([{ view: 'screen:builtin:workflow/library?run=wf_done' }], { conversations: [], plugins: [disabled], screens }), [])
    assert.equal(resolveToastDismissAction({ view: 'screen:builtin:workflow/library?run=wf_done' }, { conversations: [], plugins: [disabled], screens, pluginDocs }), null)
    assert.deepEqual(collectNoticeDismissDocRefs([withCustom], { conversations: [], plugins: [enabled], screens }), [])
    assert.equal(resolveToastDismissAction(withCustom, { conversations: [], plugins: [enabled], screens, pluginDocs }), null)
  })

  test('resolves core conversation unread/error directly including ownedBy=helmx and child subtrees', () => {
    const ctx = {
      conversations: [
        makeConversation(10, { status: 'done', unread: false }),
        makeConversation(42, { parentConversationId: 10, status: 'error' }),
        makeConversation(43, { parentConversationId: 42, status: 'error' }),
        makeConversation(44, { parentConversationId: 10, status: 'error' }),
        makeConversation(50, { ownedBy: 'helmx', status: 'done', unread: true }),
        makeConversation(60, { status: 'working', unread: true }),
      ],
      plugins: [],
      screens: [],
      pluginDocs: {},
    }
    assert.deepEqual(resolveToastDismissAction({ target: { kind: 'conversation', conversationId: 42 } }, ctx), {
      kind: 'clear-conv-error', conversations: ctx.conversations.slice(1, 3), labelKey: 'shell.overview.dismissError', footerKey: 'modals.omnibox.footerDismissError',
    })
    assert.deepEqual(resolveToastDismissAction({ view: 'conversation:10' }, ctx), {
      kind: 'clear-conv-error', conversations: ctx.conversations.slice(1, 4), labelKey: 'shell.overview.dismissError', footerKey: 'modals.omnibox.footerDismissError',
    })
    assert.deepEqual(resolveToastDismissAction({ target: { kind: 'conversation', conversationId: 50 } }, ctx), {
      kind: 'mark-conv-read', conversation: ctx.conversations[4], labelKey: 'shell.overview.markRead', footerKey: 'modals.omnibox.footerMarkRead',
    })
    assert.equal(resolveToastDismissAction({ target: { kind: 'conversation', conversationId: 60 } }, ctx), null)
  })
})

describe('ToastOverlay mark-read UI integration', () => {
  test('a queued or visible toast cannot acknowledge a later public result', async () => {
    const original = makeConversation(7, { status: 'done', unread: true, stateChangeSeq: 10, completionSeq: 1 })
    const store = makeTestStore({ conversations: [original] })
    const notify = (title: string) => store.pushNotice({ type: 'notification', level: 'info', view: 'conversation:7', title })
    notify('First result')
    store.updateLive(s => ({ ...s, conversations: [{ ...original, stateChangeSeq: 11, completionSeq: 2 }] }))
    await withStoreRoot(store, e(ToastOverlay), async ({ host }) => {
      assert.ok(host.textContent?.includes('First result') && !host.querySelector('.toast-dismiss-indicator-btn'))
      await act(async () => notify('Second result'))
      assert.equal(host.querySelectorAll('.toast-dismiss-indicator-btn').length, 1)
      await act(async () => store.updateLive(s => ({ ...s, conversations: [{ ...original, stateChangeSeq: 12, completionSeq: 3 }] })))
      assert.ok(!host.querySelector('.toast-dismiss-indicator-btn'))
    })
  })

  test('workflow completed toast renders Mark read alongside View, guards in-flight Escape/double-click, and dismisses on success', async () => {
    const actionGate = deferred<Response>()
    const store = makeTestStore({
      plugins: [makePlugin({ id: 'builtin:workflow' })],
      uiContributions: [screenContrib(WORKFLOW_SCREEN)],
      pluginDocs: { 'builtin:workflow/runs-signal': { rev: 1, activityItems: [{ id: 'wf_1', statusTone: 'done', title: 'Deploy' }] } },
      notices: [],
    })

    await withFetchJson(
      [{ match: /\/api\/actions\/.*workflow.*mark_read/, method: 'POST', respond: () => actionGate.promise }],
      async (stub) => {
        await withStoreRoot(store, e(ToastOverlay), async ({ host }) => {
          await act(async () => {
            store.pushNotice({
              type: 'notification', level: 'info', tag: 'helmx-wf-run-wf_1',
              title: 'Workflow completed: Deploy', body: 'Released v1.0 · 2.1s',
              view: 'screen:builtin:workflow/library?run=wf_1',
            })
          })
          const dismissBtn = mustQuery<HTMLButtonElement>(host, '.toast-dismiss-indicator-btn')
          const viewBtn = buttonByText(host, 'View')!
          assert.ok(viewBtn !== undefined)
          assert.equal(dismissBtn.textContent?.trim(), 'Mark read')

          await act(async () => { dismissBtn.focus() })
          await actClick(dismissBtn)
          await actClick(dismissBtn)
          await flushMicrotasks()

          assert.equal(stub.calls.length, 1, 'duplicate click during in-flight mark_read must be ignored')
          assert.deepEqual(stub.calls[0]?.json, { input: { runId: 'wf_1' } })
          assert.ok(dismissBtn.disabled && viewBtn.disabled)

          await actKey(dismissBtn, 'Escape')
          assert.equal(store.getNotices().length, 1)

          await act(async () => { actionGate.resolve(jsonOk({ cleared: 1 })); await flushMicrotasks() })
          assert.equal(store.getNotices().length, 0)
        })
      },
    )
  })

  test('workflow failed toast preserves original card when mark_read fails and collapses button after external read', async () => {
    const store = makeTestStore({
      plugins: [makePlugin({ id: 'builtin:workflow' })],
      uiContributions: [screenContrib(WORKFLOW_SCREEN)],
      pluginDocs: { 'builtin:workflow/runs-signal': { rev: 1, activityItems: [{ id: 'wf_err', statusTone: 'failed', title: 'Migrate' }] } },
      notices: [],
    })

    await withFetchJson(
      [{ match: /\/api\/actions\/.*workflow.*mark_read/, method: 'POST', respond: () => jsonOk({ error: { message: 'backend unavailable' } }, 500) }],
      async (stub) => {
        await withStoreRoot(store, e(ToastOverlay), async ({ host }) => {
          await act(async () => {
            store.pushNotice({
              type: 'notification', level: 'error', tag: 'helmx-wf-run-wf_err',
              title: 'Workflow failed: Migrate', body: 'Step 2 exited with code 1',
              view: 'screen:builtin:workflow/library?run=wf_err',
            })
          })
          const dismissBtn = mustQuery<HTMLButtonElement>(host, '.toast-dismiss-indicator-btn')
          assert.equal(dismissBtn.textContent?.trim(), 'Dismiss error')

          await actClick(dismissBtn)
          await flushMicrotasks()

          assert.equal(stub.calls.length, 1)
          const notices = store.getNotices()
          assert.equal(notices.length, 2)
          assert.equal(notices[0]?.tag, 'helmx-wf-run-wf_err')
          assert.equal(notices[0]?.title, 'Workflow failed: Migrate')
          assert.equal(notices[1]?.level, 'error')
          assert.equal(notices[1]?.tag, undefined)

          await act(async () => {
            store.updateLive((prev) => ({
              ...prev,
              pluginDocs: { ...prev.pluginDocs, 'builtin:workflow/runs-signal': { rev: 2, activityItems: [] } },
            }))
          })
          assert.ok(host.querySelector('.toast-dismiss-indicator-btn') === null)
          assert.ok(store.getNotices().some((n) => n.tag === 'helmx-wf-run-wf_err'))
        })
      },
    )
  })

  test('a newer cold snapshot cannot add a read action to an earlier notice', async () => {
    const store = makeTestStore({ conversations: [] })
    store.sseCursor = { bootId: 'sparse', seq: 1 }
    store.pushNotice({ type: 'notification', level: 'info', target: { kind: 'conversation', conversationId: 7 }, title: 'Earlier' })
    const notice = store.getNotices()[0]!
    const conversations = [makeConversation(7, { status: 'done', unread: true })]
    assert.equal(resolveToastDismissAction(notice, { conversations, plugins: [], screens: [], pluginDocs: {},
      getColdWatermark: () => ({ bootId: 'sparse', seq: 2 }) }), null)
  })

  test('hydrates the plugin doc and a visible toast target absent from the sparse working set', async () => {
    const store = makeTestStore({
      authenticated: true,
      conversations: [makeConversation(2, { status: 'working' })],
      plugins: [makePlugin({ id: 'builtin:terminal' })],
      uiContributions: [screenContrib(TERMINAL_SCREEN)],
      pluginDocs: {},
      notices: [],
    })

    store.sseCursor = { bootId: 'sparse', seq: 1 }
    await withFetchJson(
      [
        {
          match: '/api/conversations', method: 'GET',
          respond: (call: RecordedFetchCall) => {
            const query = new URLSearchParams(call.search)
            assert.equal(query.get('withWatermark'), 'true')
            assert.equal(query.get('conversationIds'), '[7]')
            return { conversations: [makeConversation(7, { parentConversationId: 2, status: 'done', unread: true, stateChangeSeq: 5 })], watermark: { bootId: 'sparse', seq: 1 } }
          },
        },
        {
          match: '/api/plugins/builtin%3Aterminal/docs/summary',
          method: 'GET',
          respond: { name: 'summary', value: { terminals: [{ id: 'term_9', statusTone: 'done', title: 'Build shell' }] } },
        },
        {
          match: /\/api\/actions\/.*terminal.*mark_read/,
          method: 'POST',
          respond: (call: RecordedFetchCall) => { assert.deepEqual(call.json, { input: { id: 'term_9' } }); return { cleared: 1 } },
        },
        {
          match: '/api/conversations/7',
          method: 'PATCH',
          respond: (call: RecordedFetchCall) => {
            assert.deepEqual(call.json, { unread: false, expectedStateSeq: 5 })
            return makeConversation(7, { status: 'done', unread: false, stateChangeSeq: 6 })
          },
        },
      ],
      async (stub) => {
        await withStoreRoot(store, e(ToastOverlay), async ({ host }) => {
          await act(async () => {
            store.pushNotice({
              type: 'notification', level: 'info', tag: 'term-done-9',
              title: 'Terminal task finished', body: 'Build shell is idle',
              view: 'screen:builtin:terminal/workspace?id=term_9',
            })
            store.pushNotice({
              type: 'notification', level: 'info', tag: 'conv-done-7',
              title: 'Conversation finished', body: 'Summary ready',
              target: { kind: 'conversation', conversationId: 7 },
            })
          })
          await waitForCondition(() => host.querySelectorAll('.toast-dismiss-indicator-btn').length === 2)
          await actClick(mustQuery<HTMLButtonElement>(host, '[data-toast-dismiss-action="mark-plugin-read"]'))
          await flushMicrotasks()
          await actClick(mustQuery<HTMLButtonElement>(host, '[data-toast-dismiss-action="mark-conv-read"]'))
          await flushMicrotasks()

          assert.equal(store.getNotices().length, 0)
          assert.ok(stub.calls.some((c) => c.method === 'GET' && c.pathname === '/api/plugins/builtin%3Aterminal/docs/summary'))
          assert.ok(stub.calls.some((c) => c.method === 'POST' && c.pathname.includes('/api/actions/') && c.pathname.includes('mark_read')))
          assert.ok(stub.calls.some((c) => c.method === 'PATCH' && c.pathname === '/api/conversations/7'))
        })
      },
    )
  })
})
