import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { act, type ComponentType } from 'react'
import { actPointerDown, clickMenuItem, getByRole } from './helpers/dom-interactions.js'
import { beforeAll, beforeEach, test } from 'vitest'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { makeConversation } from './helpers/fixtures.js'

ensureHappyDom()
const scope = { pluginId: 'builtin:projects', id: 'alpha' }
const task = { revision: 1, ownerConversationId: 1, dispatchId: 'a'.repeat(32), sourceConversationId: 1, targetConversationId: 2, status: 'pending', text: 'Review design', reports: [] }
const confirm = () => mustQuery(document.body, '[role="alertdialog"]')
let History: ComponentType<{
  scope: typeof scope; directoryDoc: string; targetConversationId: number; revision: string; saved: () => void; jump: (target: string) => void
}>
let Dialog: ComponentType<{ conversationId: number; close: () => void }>
beforeAll(async () => {
  const client = await loadCollaborationClient('history.tsx')
  History = client.DispatchHistory as typeof History
  Dialog = client.DispatchDialog as typeof Dialog
})
beforeEach(() => resetHappyDom())

test('scoped history distinguishes the original sender from the actual recipient, and pins the owner and work revision when closing', async () => {
  const jumps: string[] = []
  let saves = 0
  const reports = [{ revision: 1, delivery: 'delivered', recipientConversationId: 3, summary: 'Waiting for input' }]
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(1), makeConversation(2), makeConversation(3)],
    onAction: (_, action) => action === 'dispatches' ? { total: 1, dispatches: [{ ...task, scope, reports, status: 'blocked' }] } : { closed: true },
  })
  let directory = { byConversation: { 1: scope.id, 2: scope.id } }
  h.port.getPluginDocValue = key => key === `${scope.pluginId}/directory` ? directory : undefined
  const props = { scope, directoryDoc: 'directory', targetConversationId: 2, saved: () => { saves++ }, jump: (target: string) => jumps.push(target) }
  await h.withMount(<History {...props} revision="1" />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /Blocked.*Delivered to #3.*Waiting for input/)
    await actClick(buttonByText(container, /Review design/))
    assert.deepEqual(jumps, ['conversation:1'])
    await actClick(buttonByText(container, 'Close request'))
    await actClick(buttonByText(confirm(), 'Cancel'))
    assert.equal(h.logs.actions.length, 1)
    await actClick(buttonByText(container, 'Close request'))
    assert.match(confirm().textContent!, /Running work will continue/)
    await actClick(buttonByText(confirm(), 'Close request'))
    assert.deepEqual(h.logs.actions, [
      { pluginId, actionId: 'dispatches', input: { scope, targetConversationId: 2, limit: 10, offset: 0 } },
      { pluginId, actionId: 'close_dispatch', input: { dispatchId: task.dispatchId, conversationId:1, expectedRevision:1 } },
    ])
    assert.equal(saves, 1)
    directory = { byConversation: { 1: 'other', 2: scope.id } }
    await rerender(<History {...props} revision="2" />)
    assert.match(container.textContent!, /#1.*Conversation unavailable/)
    assert.ok(!container.querySelector('.helmx-list-row-trigger'))
  })
})

test('a missing sender is not replaced with the recipient, and stored or pending reports do not claim delivery', async () => {
  let delivery = 'stored'
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(2), makeConversation(3)], onAction: () => ({
    total: 1, dispatches: [{ ...task, scope, status: 'result', reports: [{ revision: 1, reportId: 'b'.repeat(32), kind: 'result', delivery, summary: 'Reviewed' }] }],
  }) })
  const directory = { byConversation: { 1: scope.id, 2: scope.id } }
  h.port.getPluginDocValue = () => directory
  const props = { scope, directoryDoc: 'directory', targetConversationId: 2, saved() {}, jump: () => assert.fail('Cannot redirect to another conversation') }
  await h.withMount(<History {...props} revision="1" />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /Report saved.*Conversation unavailable/)
    assert.ok(!container.querySelector('.helmx-list-row-trigger'))
    delivery = 'pending'
    await rerender(<History {...props} revision="2" />)
    assert.match(container.textContent!, /Report delivery pending/)
    assert.doesNotMatch(container.textContent!, /Delivered to/)
    await actClick(buttonByText(container, 'Work details'))
    assert.match(container.textContent!, /Review design.*Reviewed/)
    assert.doesNotMatch(container.textContent!, /Open conversation/)
    assert.ok(!container.querySelector('.helmx-list-row-trigger'))
  })
})

const dialog = () => mustQuery(document.body, '[role="dialog"]')
const menu = async () => {
  await actPointerDown(mustQuery(dialog(), '[aria-label="Work actions"]'))
  return getByRole(document.body, 'menu')
}
const choose = async (name: string) => clickMenuItem(getByRole(await menu(), 'menuitem', { name }))
const reportId = 'c'.repeat(32)
const evidence = [{ conversationId: 3, entryId: 25, artifactId: 'audit', runId: 'run-42' }]
const current = { ...task, revision: 2, reportId, summary: 'Rechecked on tablet', kind: 'result', delivery: 'delivered', evidence }
function historyFixture() {
  const state = { phase: 'review', ownerConversationId: 1 as number | undefined, revision: 2, reports: [current], fail: false,
    closed: false, unavailable: [] as string[] }
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(1), makeConversation(2), makeConversation(3)],
    docs: { revision: { revision: 1 } }, onAction: (_, action, input) => {
      const { ownerConversationId, phase, revision, reports } = state
      const work = { ...task, workId: task.dispatchId, title: task.text, summary: 'Audit', phase, revision, ownerConversationId,
        reportId, next: 'owner', updatedAt: 40 }
      if (action === 'work') return { total: input.workId ? 1 : 11, unavailable: state.unavailable, items: input.workId || input.offset ? [work]
        : Array.from({ length: 10 }, (_, i) => ({ ...work, title: `Newer ${i}`, workId: String(i).repeat(32) })) }
      if (action === 'dispatches') {
        assert.deepEqual(input, { dispatchId: task.dispatchId, limit: 1 })
        return { total: 1, dispatches: [{ ...task, ownerConversationId, revision, phase, reports,
          changes: [{ revision: 2, actor: 1, text: 'Include tablet', createdAt: 35 }] }] }
      }
      assert.equal(action, 'work_update')
      if (state.fail) throw new Error('Lost response')
      if (input.operation === 'accept') state.phase = 'completed'
      return { ...work, phase: state.phase }
    } })
  const writes = () => h.logs.actions.filter(a => a.actionId === 'work_update').map(a => a.input)
  const open = async () => {
    await actClick(mustQuery(dialog(), '[aria-label="Next page"]'))
    await actClick(buttonByText(dialog(), /Review design/))
  }
  const view = (conversationId = 1) => <Dialog conversationId={conversationId} close={() => { state.closed = true }} />
  return { ...h, open, view, state, writes }
}

test('history pages all work, loads one record, keeps old evidence and accepts only the current report', async () => {
  const h = historyFixture()
  h.state.reports.push({ ...current, revision: 1, reportId: 'b'.repeat(32), summary: 'Late result', evidence: [] })
  await h.withMount(h.view(), async () => {
    await h.open()
    assert.deepEqual(h.logs.actions[1]?.input, { conversationId: 1, includeClosed: true, limit: 10, offset: 10 })
    assert.match(dialog().textContent!, /Awaiting review.*Rev 2.*Owner #1.*Include tablet.*Earlier rev 1.*Late result.*Rechecked on tablet.*run-42/)
    await actClick(buttonByText(dialog(), 'Accept delivery'))
    assert.match(confirm().textContent!, /Rechecked on tablet/)
    assert.doesNotMatch(confirm().textContent!, /Late result/)
    await actClick(buttonByText(confirm(), 'Accept delivery'))
    const { requestId, ...write } = h.writes()[0]!
    assert.ok(requestId)
    assert.deepEqual(write, { workId: task.dispatchId, conversationId: 1, operation: 'accept', expectedRevision: 2, reportId })
    assert.match(dialog().textContent!, /Completed/)
    assert.ok(!dialog().querySelector('[aria-label="Work actions"]'))
    await actClick(buttonByText(dialog(), /Evidence #3/))
    assert.deepEqual(h.logs.screens, ['conversation:3?entry=25'])
    assert.ok(h.state.closed)
  })
})

test('the worker amends this work once, reusing the request ID on retry and invalidating an outdated draft', async () => {
  const h = historyFixture()
  await h.withMount(h.view(2), async () => {
    await h.open()
    const options = await menu()
    assert.doesNotMatch(options.textContent!, /Accept delivery|Cancel work|Take ownership/)
    await clickMenuItem(getByRole(options, 'menuitem', { name: 'Add requirements' }))
    const textarea = mustQuery<HTMLTextAreaElement>(document, 'textarea')
    const submit = buttonByText(textarea.closest('[role="dialog"]')!, 'Add requirements')
    assert.ok(submit.disabled)
    await actType(textarea, '  Check 320px too  ')
    h.state.fail = true
    await actClick(submit)
    assert.match(document.body.textContent!, /Lost response/)
    await actClick(submit)
    assert.equal(h.writes().length, 2)
    assert.deepEqual(h.writes()[0], h.writes()[1])
    const { requestId, ...write } = h.writes()[0]!
    assert.ok(requestId)
    assert.deepEqual(write, { workId: task.dispatchId, conversationId: 2, operation: 'amend', expectedRevision: 2, text: 'Check 320px too' })
    h.state.revision++
    await act(async () => h.publishDoc('revision', { revision: 2 }))
    assert.ok(submit.disabled || !submit.isConnected)
    assert.doesNotMatch(dialog().textContent!, /Accept delivery/)
  })
})

for (const [operation, label, viewer, phase] of [
  ['pause', 'Pause', 2, 'active'], ['resume', 'Resume', 2, 'paused'], ['cancel', 'Cancel work', 1, 'active'], ['takeover', 'Take ownership', 2, 'blocked'],
] as const) test(`${operation} confirms the work ID and revision in the acting conversation`, async () => {
  const h = historyFixture()
  h.state.phase = phase
  if (operation === 'takeover') h.state.ownerConversationId = undefined
  await h.withMount(h.view(viewer), async () => {
    await h.open()
    await choose(label)
    assert.equal(h.writes().length, 0)
    await actClick(buttonByText(confirm(), label))
    const { requestId, ...write } = h.writes()[0]!
    assert.ok(requestId)
    assert.deepEqual(write, { workId: task.dispatchId, conversationId: viewer, operation, expectedRevision: 2 })
  })
})

test('pending delivery cannot be accepted, and artifacts open from their evidence conversation', async () => {
  const h = historyFixture()
  h.state.reports = [{ ...current, delivery: 'pending' }]
  const previews: unknown[] = []
  h.port.openArtifactPreview = (...args) => previews.push(args)
  await h.withMount(h.view(), async () => {
    await h.open()
    assert.doesNotMatch(dialog().textContent!, /Accept delivery/)
    await actClick(buttonByText(dialog(), /Artifact #3/))
    assert.deepEqual(previews, [['audit', 3, undefined]])
    assert.ok(h.state.closed)
  })
})

test('a confirmation cannot accept an older revision after a second device updates the work', async () => {
  const h = historyFixture()
  await h.withMount(h.view(), async () => {
    await h.open()
    await actClick(buttonByText(dialog(), 'Accept delivery'))
    const submit = buttonByText(confirm(), 'Accept delivery')
    h.state.revision++
    await act(async () => h.publishDoc('revision', { revision: 2 }))
    assert.ok(!submit.isConnected)
    assert.match(dialog().textContent!, /Rev 3.*Earlier rev 2/)
    assert.doesNotMatch(dialog().textContent!, /Accept delivery/)
    assert.deepEqual(h.writes(), [])
  })
})
