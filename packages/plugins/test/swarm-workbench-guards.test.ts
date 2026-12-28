import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { makeConversationSummary } from '@helmx/test-kit'
import { useTempDir } from '@helmx/test-kit/node'
import type { ConversationSummary } from '@helmx/protocol'
import { SWARM_PLUGIN_ID } from '../src/swarm/contracts.js'
import {
  makeSwarmClientCtx,
  makeSwarmClientHostPort,
  setupSwarmClientRuntime,
} from './helpers/swarm-unit-harness.js'

ensureHappyDom()

const baseConv = (id: number, tags: string[] = []): ConversationSummary =>
  makeConversationSummary({ id, title: `Conv ${id}`, tags })

const makeBoardViewDoc = (groupId: string, coordinatorConversationId: number) => ({
  group: {
    id: groupId, title: `Squad ${coordinatorConversationId}`, status: 'active', coordinatorConversationId,
    activeWorkerCount: 1, headSeq: 1, createdAt: 1000, updatedAt: 1000,
  },
  headline: { kind: 'normal', tone: 'info', text: 'Working' },
  members: [{
    name: 'worker', conversationId: coordinatorConversationId + 1, profileId: 'assistant', nodeId: 'local', cwd: '/tmp/ws',
    access: 'readwrite', isolation: 'inherit', lifecycle: 'active', liveState: 'working',
    readCursorSeq: 1, pendingWakeupSeq: 1, createdAt: 1000,
  }],
  activeWorkingMembers: ['worker'],
})
const makeBoardPosts = (groupId: string) => [{
  seq: 1, groupId, from: 'coordinator', to: ['worker'], resolvedTargets: ['worker'],
  wake: true, kind: 'brief', refs: [], body: 'do task', createdAt: 1000,
}]

test('SwarmWorkbenchPanel: member cards omit header abort, and unmount / conversationId change guard stale close_group callbacks', async (t) => {
  ensureHappyDom()
  const cacheDir = useTempDir(t, 'helmx-swarm-guard-')
  t.onTestFinished(() => resetHappyDom())

  const { React, ReactDOMClient, HelmxUi, HelmxPluginClient, modules } = await setupSwarmClientRuntime(cacheDir, ['workbench.tsx'])
  const { SwarmWorkbenchPanel } = modules['workbench.tsx'] as {
    SwarmWorkbenchPanel: React.ComponentType<{ conversation?: ConversationSummary }>
  }

  const indexDoc = {
    workers: [],
    groups: [
      { id: 'grp_50', title: 'Squad 50', coordinatorConversationId: 50, status: 'active', activeWorkerCount: 1, headSeq: 1, createdAt: 1000, updatedAt: 1000 },
      { id: 'grp_60', title: 'Squad 60', coordinatorConversationId: 60, status: 'active', activeWorkerCount: 1, headSeq: 1, createdAt: 1000, updatedAt: 1000 },
    ],
  }
  const convs = [
    baseConv(50, ['swarm-coordinator']),
    { ...baseConv(51, ['swarm-worker']), model: 'openai/gpt-5' },
    baseConv(60, ['swarm-coordinator']),
    baseConv(61, ['swarm-worker']),
  ]
  const hostPort = makeSwarmClientHostPort({
    convs,
    snapshot: [],
    indexDoc,
    authenticated: false,
    sessionDocs: new Map([
      [`${SWARM_PLUGIN_ID}/board-state/50`, makeBoardViewDoc('grp_50', 50)],
      [`${SWARM_PLUGIN_ID}/board-state/60`, makeBoardViewDoc('grp_60', 60)],
    ]),
  })

  const notifications: Array<{ message: string; tone?: string }> = []
  let rejectPendingAction!: (err: Error) => void
  let callCount = 0
  const ctx = makeSwarmClientCtx({
    conversationId: 50,
    callAction: async (actionId, input) => {
      if (actionId === 'board_read') {
        const rec = input as Record<string, unknown> | undefined
        const gid = typeof rec?.['groupId'] === 'string' ? rec['groupId'] : 'grp_50'
        return { groupId: gid, headSeq: 1, posts: makeBoardPosts(gid) }
      }
      callCount += 1
      return new Promise((_, reject) => { rejectPendingAction = reject })
    },
    notify: (message, tone) => notifications.push({ message, tone }),
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  t.onTestFinished(async () => {
    await React.act(async () => { root.unmount() })
    host.remove()
  })
  const renderPanel = (conv: ConversationSummary) =>
    React.createElement(
      HelmxUi.UiLocaleProvider,
      { locale: 'en' },
      React.createElement(
        HelmxPluginClient.PluginClientHostContext.Provider,
        { value: hostPort },
        React.createElement(
          HelmxPluginClient.PluginClientContext.Provider,
          { value: { ...ctx, conversationId: conv.id } },
          React.createElement(SwarmWorkbenchPanel, { conversation: conv }),
        ),
      ),
    )

  // 1) ExecutionCard renders with zero header abort; switching conversationId discards late rejection and clears busyAction
  await React.act(async () => { root.render(renderPanel(convs[0]!)) })
  assert.ok(host.querySelector('.helmx-exec-card') !== null, 'Swarm member must render via shared ExecutionCard')
  assert.match(host.querySelector('.helmx-exec-card')!.textContent!, /gpt-5/)
  assert.ok(host.querySelector('.sw-panel-member-abort') === null, 'member card header must not render an Abort button')
  assert.ok(host.querySelector('.sw-panel-head-left .helmx-status-light') === null, 'header left must not render StatusLight')
  assert.equal(host.querySelectorAll('.sw-panel-head-left .badge').length, 1, 'header left renders progress badge only')
  assert.ok(host.querySelector('.sw-panel-head-right .helmx-status-light') !== null, 'header right renders unified StatusLight')

  const clickCloseAndConfirm = async (checkModal = false) => {
    const closeBtn = host.querySelector('.sw-panel-close-btn') as HTMLButtonElement | null
    assert.ok(closeBtn !== null)
    await React.act(async () => { closeBtn.click() })
    const confirmBtn = document.querySelector('.sw-close-dialog-confirm') as HTMLButtonElement | null
    assert.ok(confirmBtn !== null)
    if (checkModal) {
      assert.ok(confirmBtn.closest('.helmx-modal-backdrop .helmx-modal.sw-close-dialog') !== null, 'SwarmCloseGroupDialog must render inside ModalDialog')
    }
    await React.act(async () => { confirmBtn.click() })
  }

  await clickCloseAndConfirm()
  assert.equal(callCount, 1)

  await React.act(async () => { root.render(renderPanel(convs[2]!)) })
  await React.act(async () => { rejectPendingAction(new Error('stale close_group error for #50')); await Promise.resolve() })
  assert.equal(notifications.length, 0, 'conversationId switch must discard stale close_group rejection')
  const newCloseBtn = host.querySelector('.sw-panel-close-btn') as HTMLButtonElement | null
  assert.ok(newCloseBtn !== null)
  assert.equal(newCloseBtn.disabled, false, 'switching conversation must clear stale busyAction')

  await clickCloseAndConfirm(true)
  assert.equal(callCount, 2)
  await React.act(async () => { rejectPendingAction(new Error('worktree still held')) })
  const closeDialog = document.querySelector('.sw-close-dialog')!
  assert.match(closeDialog.textContent ?? '', /worktree still held/)
  assert.deepEqual(notifications, [])

  const retryBtn = closeDialog.querySelector<HTMLButtonElement>('.sw-close-dialog-confirm')!
  assert.equal(retryBtn.disabled, false)
  await React.act(async () => { retryBtn.click() })
  assert.equal(callCount, 3)
  await React.act(async () => { root.unmount() })
  await React.act(async () => { rejectPendingAction(new Error('unmounted close error')); await Promise.resolve() })
  assert.equal(notifications.length, 0, 'unmount must guard confirmCloseGroup error notifications and state setters')
})

test('SP-6d: swarm client board-model preserves defensive parsing and swarm keeps DIRECT_WORK_GUIDELINE intact', async () => {
  const { parseBoardView, parseGroups } = await import('../src/swarm/client/board-model.js')
  const { DIRECT_WORK_GUIDELINE } = await import('../src/dispatch-guidelines.js')
  assert.deepEqual(parseGroups(undefined), [])
  assert.equal(parseBoardView(null), undefined)
  assert.equal(parseBoardView({ groupId: 'g1', members: 'bad' }), undefined)
  assert.ok(DIRECT_WORK_GUIDELINE.includes('Work directly in the current turn by default.'))
})
