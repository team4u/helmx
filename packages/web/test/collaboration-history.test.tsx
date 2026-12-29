import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { act, type ComponentType } from 'react'
import { isConversationArchived } from '@helmx/protocol/browser'
import { actPointerDown, clickMenuItem, getByRole } from './helpers/dom-interactions.js'
import { beforeAll, beforeEach, test } from 'vitest'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation } from './helpers/fixtures.js'

ensureHappyDom()
const scope = { pluginId: 'builtin:projects', id: 'alpha' }
const task = { revision: 1, ownerConversationId: 1, workId: 'a'.repeat(32), sourceConversationId: 1, targetConversationId: 2, ownerVersion: 0, title: 'Review design', text: 'Review design', reports: [], unavailable: [], changes: [], deliveryIssues: [] }
const confirm = () => mustQuery(document.body, '[role="alertdialog"]')
let History: ComponentType<{
  scope: typeof scope; directoryDoc: string; targetConversationId: number; revision: string; saved: () => void; jump: (target: string) => void
}>
let Dialog: ComponentType<{ conversationId: number; mobile: boolean; close: () => void
  related: { data: { items: object[]; total: number; unavailable: string[] }; retry: () => void }
}>
beforeAll(async () => {
  const client = await loadCollaborationClient('history.tsx')
  History = client.WorkHistory as typeof History
  Dialog = client.WorkHistoryDialog as typeof Dialog
})
beforeEach(() => resetHappyDom())

test('scoped history distinguishes the original sender from the actual recipient, and pins the owner and work revision when closing', async () => {
  const jumps: string[] = []
  let saves = 0
  let ownerConversationId = 1
  const reports = [{ revision: 1, delivery: 'delivered', recipientConversationId: 3, summary: 'Waiting for input' }]
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(1), makeConversation(2), makeConversation(3)],
    onAction: (_, action) => action === 'work' ? { total: 1, items: [{ ...task, ownerConversationId, scope, ...reports[0], operations: ['stop_waiting'], phase: 'blocked' }] } : task,
  })
  let directory = { byConversation: { 1: scope.id, 2: scope.id } }
  h.port.getPluginDocValue = key => key === `${scope.pluginId}/directory` ? directory : undefined
  const props = { scope, directoryDoc: 'directory', targetConversationId: 2, saved: () => { saves++ }, jump: (target: string) => jumps.push(target) }
  await h.withMount(<History {...props} revision="1" />, async ({ container, rerender }) => {
    assert.match(container.textContent!, /Blocked.*Delivered to #3.*Waiting for input/)
    await actClick(buttonByText(container, /Review design/))
    assert.deepEqual(jumps, [])
    assert.deepEqual(h.logs.previews, [[1]])
    await actClick(buttonByText(container, 'Stop waiting for report'))
    await actClick(buttonByText(confirm(), 'Cancel'))
    assert.equal(h.logs.actions.length, 1)
    await actClick(buttonByText(container, 'Stop waiting for report'))
    assert.match(confirm().textContent!, /Running work will continue/)
    await actClick(buttonByText(confirm(), 'Stop waiting for report'))
    assert.deepEqual(h.logs.actions, [
      { pluginId, actionId: 'work', input: { scope, targetConversationId: 2, orderBy: 'createdAt', includeClosed: true, limit: 10, offset: 0 } },
      { pluginId, actionId: 'work_update', input: { workId: task.workId, conversationId: 1, expectedRevision: 1, expectedOwnerVersion: 0, operation: 'stop_waiting', requestId: `stop-${task.workId}-1-0` } },
    ])
    assert.equal(saves, 1)
    await actClick(buttonByText(container, 'Stop waiting for report'))
    ownerConversationId = 3
    await rerender(<History {...props} revision="handoff" />)
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.match(container.textContent!, /Owner #3/)
    directory = { byConversation: { 1: 'other', 2: scope.id } }
    await rerender(<History {...props} revision="2" />)
    assert.match(container.textContent!, /#1.*Conversation unavailable/)
    assert.ok(!container.querySelector('.helmx-list-row-trigger'))
  })
})

test('a missing sender is not replaced with the recipient, and stored or pending reports do not claim delivery', async () => {
  let delivery = 'stored'
  const h = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(2), makeConversation(3)], onAction: (_, action) => {
    const work = { ...task, scope, operations: [], phase: 'review', reportId: 'b'.repeat(32), delivery, summary: 'Reviewed' }
    return action === 'work' ? { total: 1, items: [work] } : { ...work, reports: [{ ...work, kind: 'result' }] }
  } })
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
    assert.match(container.textContent!, /Reviewed.*Review design/)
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
  const state = { notification: undefined as { id: string; reason: string; error: string } | undefined, phase: 'review', ownerVersion: 0, withdrawing: false, stopping: false, ownerConversationId: 1 as number | undefined, revision: 2, reports: [current], fail: false,
    closed: false, delay: undefined as Promise<void> | undefined, unavailable: [] as string[] }
  const h: ReturnType<typeof createBuiltinHostHarness> = createBuiltinHostHarness({ pluginId, conversations: [makeConversation(1), makeConversation(2), makeConversation(3)],
    docs: { revision: { revision: 1 }, 'scope-directory': null }, onAction: (_, action, input) => {
      const { ownerConversationId, ownerVersion, phase, revision, reports } = state
      const operations = state.withdrawing ? ['stop_waiting'] : phase === 'completed' ? [] : phase === 'uncertain' ? state.stopping ? ['takeover', 'cancel'] : ['cancel']
        : ['takeover', 'accept', ...(phase === 'paused' ? ['resume'] : ['amend', 'pause']), 'cancel']
      const work = { ...task, operations, workId: task.workId, title: task.text, summary: 'Audit', phase, revision, ownerConversationId, ownerVersion,
        reportId, next: 'owner', updatedAt: 40 }
      if (action === 'work') return { total: input.workId ? 1 : 11, unavailable: state.unavailable, items: input.workId || input.offset ? [work]
        : Array.from({ length: 10 }, (_, i) => ({ ...work, title: `Newer ${i}`, workId: String(i).repeat(32) })) }
      if (action === 'work_detail') {
        assert.equal(input.workId, task.workId)
        return { ...work, notification: state.notification, reports, unavailable: state.unavailable,
          changes: [{ operation: 'amend', revision: 2, actor: 1, text: 'Include tablet', createdAt: 35 }] }
      }
      if (action === 'work_owner_candidates') {
        const live = h.store.getLiveState()
        const directory = live.pluginDocs[`${scope.pluginId}/directory`] as {
          byConversation: Record<number, string>; groups: { id: string; label?: string; archived?: boolean }[]
        } | undefined
        return { items: live.conversations.flatMap(conversation => {
          const { id, title, profileId } = conversation
          if (conversation.ownedBy === 'helmx' || conversation.parentConversationId !== undefined || isConversationArchived(conversation)
            || id === input.currentOwnerId || (input.candidateId !== undefined && id !== input.candidateId)) return []
          const group = directory?.groups.find(group => group.id === directory.byConversation[id])
          if (group?.archived) return []
          return [{ id, title, profileId, scope: group ? { pluginId: scope.pluginId, id: group.id } : null, projectLabel: group?.label }]
        }) }
      }
      if (action === 'work_retry_notification') { state.notification = undefined; return work }
      assert.equal(action, 'work_update')
      if (state.fail) throw new Error('Lost response')
      if (state.delay) return state.delay
      if (input.operation === 'accept') state.phase = 'completed'
      if (input.operation === 'takeover') { state.ownerConversationId = Number(input.conversationId); state.ownerVersion++ }
      return { ...work, phase: state.phase, ownerConversationId: state.ownerConversationId, ownerVersion: state.ownerVersion }
    } })
  const writes = () => h.logs.actions.filter(a => a.actionId === 'work_update').map(a => a.input)
  const open = async () => {
    await actClick(mustQuery(dialog(), '[aria-label="Next page"]'))
    await actClick(buttonByText(dialog(), /Review design/))
  }
  const view = (conversationId = 1) => {
    const work = { ...task, title: task.text, workId: task.workId, updatedAt: 40, phase: state.phase, summary: 'Audit',
      ...(state.phase === 'waiting' && { ask: { conversationId: 2, askId: 'pending' } }) }
    const items = [...Array.from({ length: 10 }, (_, i) => ({ ...work, title: `Newer ${i}`, workId: String(i).repeat(32) })), work]
    return <Dialog conversationId={conversationId} mobile={false} close={() => { state.closed = true }}
      related={{ data: { items, total: items.length, unavailable: [] }, retry: () => assert.fail('Unexpected refresh') }} />
  }
  return { ...h, open, view, state, writes }
}

test('history pages all work, loads one record, keeps old evidence and accepts only the current report', async () => {
  const h = historyFixture()
  h.state.reports.push({ ...current, revision: 1, reportId: 'b'.repeat(32), summary: 'Late result', evidence: [] })
  await h.withMount(h.view(), async () => {
    await h.open()
    assert.deepEqual(h.logs.actions.map(a => [a.actionId, a.input]), [['work_detail', { conversationId: 1, workId: task.workId }]])
    assert.match(dialog().textContent!, /Awaiting review.*Rev 2.*Owner #1.*Rechecked on tablet.*run-42.*Include tablet.*Earlier rev 1.*Late result/)
    await actClick(buttonByText(dialog(), 'Accept delivery'))
    assert.match(confirm().textContent!, /Rechecked on tablet/)
    assert.doesNotMatch(confirm().textContent!, /Late result/)
    await actClick(buttonByText(confirm(), 'Accept delivery'))
    const { requestId, ...write } = h.writes()[0]!
    assert.ok(requestId)
    assert.deepEqual(write, { workId: task.workId, conversationId: 1, operation: 'accept', expectedOwnerVersion: 0, expectedRevision: 2, reportId })
    assert.match(dialog().textContent!, /Completed/)
    assert.doesNotMatch(dialog().textContent!, /Hand off|Assign owner/)
    assert.ok(!dialog().querySelector('[aria-label="Work actions"]'))
    await actClick(buttonByText(dialog(), /Evidence #3/))
    assert.deepEqual(h.logs.previews, [[3, 25]])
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
    assert.deepEqual(write, { workId: task.workId, conversationId: 2, operation: 'amend', expectedOwnerVersion: 0, expectedRevision: 2, text: 'Check 320px too' })
    h.state.revision++
    await act(async () => h.publishDoc('revision', { revision: 2 }))
    assert.ok(submit.disabled || !submit.isConnected)
    assert.doesNotMatch(dialog().textContent!, /Accept delivery/)
  })
})

for (const [operation, label, viewer, phase] of [
  ['pause', 'Pause', 2, 'active'], ['resume', 'Resume', 2, 'paused'], ['cancel', 'Cancel work', 1, 'active'],
] as const) test(`${operation} confirms the work ID and revision in the acting conversation`, async () => {
  const h = historyFixture()
  h.state.phase = phase
  await h.withMount(h.view(viewer), async () => {
    await h.open()
    await choose(label)
    assert.equal(h.writes().length, 0)
    await actClick(buttonByText(confirm(), label))
    const { requestId, ...write } = h.writes()[0]!
    assert.ok(requestId)
    assert.deepEqual(write, { workId: task.workId, conversationId: viewer, operation, expectedOwnerVersion: 0, expectedRevision: 2 })
  })
})

test('reopened withdrawal retries the same command as project history', async () => {
  const h = historyFixture()
  h.state.phase = 'uncertain'
  h.state.withdrawing = true
  await h.withMount(h.view(), async () => {
    await h.open()
    await choose('Stop waiting for report')
    await actClick(buttonByText(confirm(), 'Stop waiting for report'))
    assert.equal(h.writes()[0]?.requestId, `stop-${task.workId}-2-0`)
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

async function selectOwner(label: string, name: RegExp) {
  await actClick(buttonByText(dialog(), label))
  assert.ok(buttonByText(dialog(), 'Confirm handoff').disabled)
  await actClick(getByRole(dialog(), 'combobox', { name: 'New owner' }))
  const list = getByRole(document.body, 'listbox')
  const choices = list.textContent!
  await actClick(getByRole(list, 'option', { name }))
  assert.ok(!document.querySelector('[role="alertdialog"]'))
  assert.ok(!buttonByText(dialog(), 'Confirm handoff').disabled)
  assert.equal(document.querySelectorAll('[role="dialog"]').length, 1)
  return choices
}

test('a third conversation can review global work without claiming it, then explicitly take over', async () => {
  const h = historyFixture()
  await h.withMount(h.view(3), async () => {
    const all = getByRole(dialog(), 'tab', { name: 'All conversations' })
    await actPointerDown(all)
    await actClick(all)
    assert.deepEqual(h.logs.actions.at(-1)?.input, { conversationId: 3, includeClosed: true, range: 'global', limit: 10, offset: 0 })
    await h.open()
    assert.deepEqual(h.logs.actions.at(-1)?.input,
      { conversationId: 3, range: 'global', workId: task.workId })
    assert.doesNotMatch(dialog().textContent!, /Accept delivery/)
    assert.ok(!dialog().querySelector('[aria-label="Work actions"]'))
    await selectOwner('Hand off', /#3 ·/)
    assert.deepEqual(h.writes(), [])
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    assert.equal(h.writes().length, 1)
    assert.equal(h.writes()[0]!.conversationId, 3)
    assert.match(dialog().textContent!, /Owner #3.*Accept delivery/)
  })
})

test('handoff explicitly targets an independent assistant, preserves the original request and pins the current owner on retries', async () => {
  const h = historyFixture()
  h.setConversationSummary(makeConversation(3, { profileId: 'personal', title: 'Planning' }))
  h.setConversationSummary(makeConversation(4, { profileId: 'personal', title: 'Planning' }))
  h.setConversationSummary(makeConversation(5, { ownedBy: 'helmx' }))
  h.setConversationSummary(makeConversation(6, { tags: ['helmx:archived'] }))
  h.setConversationSummary(makeConversation(7, { parentConversationId: 3 }))
  h.setConversationSummary(makeConversation(8))
  h.publishDoc('scope-directory', { pluginId: scope.pluginId, doc: 'directory' })
  h.publishDoc('directory', { groups: [{ id: 'alpha', label: 'Design' }, { id: 'old', archived: true }],
    byConversation: { 1: 'alpha', 2: 'alpha', 8: 'old' } }, scope.pluginId)
  await h.withMount(h.view(), async () => {
    await h.open()
    const choices = await selectOwner('Hand off', /#4 · Planning/)
    assert.match(choices, /#2.*Design/)
    assert.match(choices, /#3.*personal.*#4.*personal/)
    assert.doesNotMatch(choices, /#[15678]/)
    const summary = getByRole(dialog(), 'region', { name: 'Handoff summary', selector: 'section' })
    assert.match(summary.textContent!, /Current owner#1.*New owner#4 · Planning · personal · Independent.*Worker#2/)
    assert.match(summary.textContent!, /worker stays the same.*future reports.*accept or cancel/)
    const context = buttonByText(summary, 'Requirements, revisions and evidence')
    assert.equal(context.getAttribute('aria-expanded'), 'false')
    assert.doesNotMatch(dialog().textContent!, /Include tablet|audit|Accept delivery/)
    await actClick(context)
    assert.match(summary.textContent!, /Original request.*Review design.*Include tablet.*Rechecked on tablet.*Evidence #3.*25.*audit.*run-42/)
    await actClick(buttonByText(dialog(), 'Cancel'))
    assert.deepEqual(h.writes(), [])
    await selectOwner('Hand off', /#4 · Planning/)
    h.state.fail = true
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    assert.match(dialog().textContent!, /Lost response/)
    h.state.fail = false
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    assert.equal(h.writes().length, 2)
    assert.deepEqual(h.writes()[1], h.writes()[0])
    const { requestId, ...write } = h.writes()[0]!
    assert.ok(requestId)
    assert.deepEqual(write, { workId: task.workId, conversationId: 4, operation: 'takeover', expectedOwnerConversationId: 1, expectedRevision: 2, expectedOwnerVersion: 0, expectedOwnerScope: null })
    assert.match(dialog().textContent!, /Owner #4 · Planning.*Requested by #1 · Worker #2/)
    assert.doesNotMatch(dialog().textContent!, /Accept delivery/)
    assert.deepEqual(h.logs.submissions, [])
  })
})

for (const owner of [undefined, 1]) test(`the worker can assign an interrupted job with ${owner ? 'an archived' : 'no'} owner to another conversation`, async () => {
  const h = historyFixture()
  h.state.ownerConversationId = owner
  h.state.phase = 'uncertain'
  if (owner) h.setConversationSummary(makeConversation(owner, { tags: ['helmx:archived'] }))
  else h.setConversationSummary(undefined, 1)
  await h.withMount(h.view(2), async () => {
    await h.open()
    assert.match(dialog().textContent!, owner ? /Owner #1.*Owner archived/ : /No owner/)
    assert.match(dialog().textContent!, /Needs verification.*Verify the last operation before a handoff/)
    assert.doesNotMatch(dialog().textContent!, /Assign owner/)
    h.state.phase = 'blocked'
    await act(async () => h.publishDoc('revision', { revision: 2 }))
    await selectOwner('Assign owner', /#3 ·/)
    assert.match(dialog().textContent!, /Blocked/)

    assert.deepEqual(h.writes(), [])
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    const { requestId, ...write } = h.writes()[0]!
    assert.ok(requestId)
    assert.deepEqual(write, { workId: task.workId, operation: 'takeover', expectedRevision: 2, expectedOwnerConversationId: owner ?? null, expectedOwnerVersion: 0, expectedOwnerScope: null, conversationId: 3 })
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('an archived destination or concurrent owner change invalidates a handoff even at the same revision', async () => {
  const h = historyFixture()
  await h.withMount(h.view(), async () => {
    await h.open()
    await selectOwner('Hand off', /#3 ·/)
    await h.updateConversation(makeConversation(3, { tags: ['helmx:archived'] }))
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.ok(buttonByText(dialog(), 'Confirm handoff').disabled)
    await actClick(buttonByText(dialog(), 'Cancel'))
    await selectOwner('Hand off', /#2 ·/)
    h.state.ownerConversationId = 2
    await act(async () => h.publishDoc('revision', { revision: 2 }))
    assert.ok(!document.querySelector('[role="alertdialog"]'))
    assert.match(dialog().textContent!, /Rev 2.*Owner #2/)
    assert.doesNotMatch(dialog().textContent!, /Confirm handoff|Handoff summary/)
    assert.deepEqual(h.writes(), [])
  })
})

test('a second explicit handoff after ownership returns to the sender is a new request at the same revision', async () => {
  const h = historyFixture()
  h.state.phase = 'paused'
  h.state.reports = [{ ...current, revision: 1 }]
  await h.withMount(h.view(), async () => {
    await h.open()
    await selectOwner('Hand off', /#3 ·/)
    await actClick(buttonByText(dialog(), 'Requirements, revisions and evidence'))
    assert.match(dialog().textContent!, /Paused.*Earlier report · Rev 1.*run-42/)
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    assert.match(dialog().textContent!, /Rev 2 · Owner #3/)
    h.state.ownerConversationId = 1
    h.state.ownerVersion++
    await act(async () => h.publishDoc('revision', { revision: 2 }))
    await selectOwner('Hand off', /#3 ·/)
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    assert.equal(h.writes().length, 2)
    assert.notEqual(h.writes()[0]!.requestId, h.writes()[1]!.requestId)
    assert.equal(h.writes()[1]!.expectedOwnerVersion, 2)
  })
})

test('a transferred worker cannot edit requirements and a handoff pins the selected project', async () => {
  const h = historyFixture()
  h.state.ownerVersion = 1
  h.state.ownerConversationId = 3
  h.publishDoc('scope-directory', { pluginId: scope.pluginId, doc: 'directory' })
  h.publishDoc('directory', { groups: [{ id: scope.id, label: 'Design' }], byConversation: { 1: scope.id } }, scope.pluginId)
  await h.withMount(h.view(2), async () => {
    await h.open()
    assert.ok(!dialog().querySelector('[aria-label="Work actions"]'))
    await selectOwner('Hand off', /#1 .*Design/)
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    assert.deepEqual(h.writes()[0]?.expectedOwnerScope, scope)
    assert.equal(h.writes()[0]?.expectedOwnerVersion, 1)
  })
})

test('a pending stop can be transferred without authorizing changes to the task', async () => {
  const h = historyFixture()
  h.state.stopping = true
  h.state.phase = 'uncertain'
  h.state.ownerConversationId = undefined
  await h.withMount(h.view(2), async () => {
    await h.open()
    assert.match(dialog().textContent!, /Stopping is unconfirmed/)
    assert.ok(!dialog().querySelector('[aria-label="Work actions"]'))
    await selectOwner('Assign owner', /#3 ·/)
    await actClick(buttonByText(dialog(), 'Confirm handoff'))
    assert.equal(h.writes().length, 1)
    assert.equal(h.writes()[0]?.operation, 'takeover')
  })
})

test('a rename or project move requires a fresh choice, and a pending handoff locks the picker and submission', async () => {
  const h = historyFixture()
  const publish = (byConversation: Record<string, string>) => h.publishDoc('directory', {
    groups: [{ id: scope.id, label: 'Design' }], byConversation,
  }, scope.pluginId)
  h.publishDoc('scope-directory', { pluginId: scope.pluginId, doc: 'directory' })
  publish({})
  await h.withMount(h.view(), async () => {
    await h.open()
    await selectOwner('Hand off', /#3 ·/)
    const pickAgain = async (name: RegExp) => {
      assert.ok(buttonByText(dialog(), 'Confirm handoff').disabled)
      assert.match(dialog().textContent!, /Destination changed/)
      assert.doesNotMatch(dialog().textContent!, /Handoff summary/)
      await actClick(getByRole(dialog(), 'combobox', { name: 'New owner' }))
      await actClick(getByRole(document.body, 'option', { name }))
    }
    const confirmBeforeRender = async (update: () => void) => {
      const confirm = buttonByText(dialog(), 'Confirm handoff')
      await act(async () => { update(); confirm.click() })
      assert.deepEqual(h.writes(), [])
    }
    await confirmBeforeRender(() => h.setConversationSummary(makeConversation(3, { title: 'Renamed' })))
    await pickAgain(/Renamed.*Independent/)
    await confirmBeforeRender(() => publish({ 3: scope.id }))
    await pickAgain(/Renamed.*Design/)
    assert.deepEqual(h.writes(), [])
    const pending = deferred<void>()
    h.state.delay = pending.promise
    const submit = buttonByText(dialog(), 'Confirm handoff')
    await actClick(submit)
    assert.ok(submit.disabled && buttonByText(dialog(), 'Cancel').disabled)
    assert.ok(getByRole<HTMLButtonElement>(dialog(), 'combobox').disabled)
    await actClick(submit)
    assert.equal(h.writes().length, 1)
    assert.deepEqual(h.writes()[0]?.expectedOwnerScope, scope)
    await act(async () => pending.resolve())
    assert.doesNotMatch(dialog().textContent!, /Confirm handoff/)
  })
})

test('work history signals a pending question without a running execution', async () => {
  const h = historyFixture()
  h.state.phase = 'waiting'
  await h.withMount(h.view(), () => {
    assert.ok(dialog().querySelector('[data-tone="blocked"][aria-label="Waiting"]'))
  })
})

test('an open work record without runs stays neutral in history and details', async () => {
  const h = historyFixture()
  h.state.phase = 'active'
  h.state.reports = []
  await h.withMount(h.view(), async () => {
    assert.doesNotMatch(dialog().textContent!, /In progress/)
    await h.open()
    assert.doesNotMatch(dialog().textContent!, /In progress/)
  })
})


test('retry in work details rechecks only the failed notification and restores the existing work view', async () => {
  const h = historyFixture()
  const notificationId = 'd'.repeat(32)
  h.state.phase = 'active'
  h.state.reports = []
  h.state.notification = { id: notificationId, reason: 'amend', error: 'target offline' }
  await h.withMount(h.view(), async () => {
    await h.open()
    assert.match(dialog().textContent!, /Notification pending.*target offline/)
    await actClick(buttonByText(dialog(), 'Retry notification'))
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'work_retry_notification').map(a => a.input), [
      { notificationId, workId: task.workId, conversationId: 1, expectedOwnerVersion: 0, expectedRevision: 2 },
    ])
    assert.doesNotMatch(dialog().textContent!, /Retry notification|target offline/)
    assert.deepEqual(h.writes(), [])
  })
})
