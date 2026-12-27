import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test } from 'vitest'
import { ARCHIVED_TAG, OVERVIEW_CARD_META_SLOT, type ConversationTrackingDoc } from '@helmx/protocol/browser'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAsk, makeAssistantEntry, makeConversation, makeConversationDetail, makeEntry, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { createViewport } from './helpers/shell-viewport.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { AskDock } = await import('../src/conversation/AskDock.js')
const { ChangesButton } = await import('../src/assistant/AssistantActivity.js')
const { ConversationAttentionHost } = await import('../src/overview/ConversationAttentionHost.js')
const viewport = createViewport()
afterEach(() => { viewport.restore(); resetHappyDom() })

type Work = NonNullable<ConversationTrackingDoc['work']>[number]
const approval = makeAsk({ id: 'send', conversationId: 4, title: 'Send quote?', expectedStateSeq: 17,
  decisions: [{ value: 'approve', label: 'Send now', validateAnswers: true }] })
const question = makeAsk({ id: 'month', conversationId: 5, ownerPluginId: 'core:ask_user', title: 'Choose month', kind: 'question', createdAt: 100, expectedStateSeq: 42,
  inputSchema: { type: 'object', additionalProperties: false, required: ['month'], properties: { month: { type: 'string', enum: ['May', 'June'] } } } })
const quote: Work = { workId: 'mail', sourceConversationId: 1, ownerConversationId: 1, targetConversationId: 2, phase: 'waiting', title: 'Quote', updatedAt: 20,
  ask: { conversationId: 4, askId: approval.id } }
const bill: Work = { ...quote, workId: 'bill', title: 'Refund', targetConversationId: 5, updatedAt: 100,
  ask: { conversationId: 5, askId: question.id } }
const scope = { pluginId: 'directory', id: 'alpine' }
const otherScope = { ...scope, id: 'bay' }
const directory = { revision: 1, groups: [{ id: 'alpine', label: 'Alpine' }], byConversation: { 1: 'alpine', 2: 'alpine', 6: 'alpine' } }
function setup(work: Work[], project = false) {
  return makeTestStore({
    plugins: [makePlugin({ id: 'tasks' }), makePlugin({ id: 'directory' })],
    uiContributions: [
      { pluginId: 'tasks', surface: 'plugin.slot', spec: { id: 'state', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'live', client: { module: 'work.tsx', export: 'Status' } } },
      { pluginId: 'directory', surface: 'sidebar.item', spec: { id: 'groups', label: 'Projects', target: 'screen:directory/list', conversationGroups: { doc: 'all', label: 'Project', groupParam: 'group' } } },
    ],
    pluginDocs: { 'tasks/live': { byConversation: {}, work }, 'directory/all': project ? directory : { ...directory, byConversation: {} } },
    conversations: [makeConversation(1, { profileId: 'coder' }), makeConversation(2, { profileId: 'coder' }), makeConversation(3, { parentConversationId: 2 }),
      makeConversation(4, { parentConversationId: 3, ownedBy: 'helmx' }), makeConversation(5), makeConversation(6, { profileId: 'coder' }), makeConversation(7)],
    pendingAsks: [question, approval, makeAsk({ id: 'other', conversationId: 4, title: 'Unrelated' })],
  })
}
function hostFor(id: number, global = false) {
  const conversationId = global ? undefined : id
  return <ConversationAttentionHost conversationId={conversationId}>
    <ChangesButton conversationId={conversationId} /><AskDock conversationId={id} />
    <textarea data-composer-draft-managed="true" />
  </ConversationAttentionHost>
}
const toggle = (node: ParentNode) => mustQuery<HTMLButtonElement>(node, '.work-ask-toggle')
const changes = (node: ParentNode) => mustQuery<HTMLButtonElement>(node, '[aria-haspopup="dialog"]')
const dialog = () => mustQuery(document, '[role="dialog"]')

test('one folded prompt prioritizes approval, keeps the composer independent and shares the original child draft, CAS and conflict lock', async () => {
  const store = setup([quote, bill, { ...quote, workId: 'also-mail' }])
  const pane = <ConversationAttentionHost conversationId={1}>
    <ChangesButton conversationId={1} /><Composer conversation={store.getConversationSummary(1)!} prefill={null} />
  </ConversationAttentionHost>
  const response = deferred<void>()
  await withFetchJson({ 'GET /api/skills/scoped/catalog': { nodeId: 'local', skills: [], shadowedNodeSkillIds: [] }, 'POST /api/asks/send/answer': async () => {
    await response.promise
    return jsonOk({ error: { code: 'ask_already_settled', message: 'Answered on phone' } }, 409)
  } }, async stub => withStoreRoot(store, pane, async ({ host }) => {
    assert.equal(changes(host).title, 'Related · This conversation · 2 pending, 2 changes in total')
    assert.equal(host.querySelectorAll('.work-ask-toggle').length, 1)
    assert.match(toggle(host).textContent!, /Quote.*Send quote.*#4.*\+1/)
    assert.ok(!host.querySelector('form.ask-dock'))
    const composer = await waitForComposerEditor(host)
    act(() => composer.focus())
    await actClick(toggle(host))
    await actKey(composer, '1')
    assert.ok(document.activeElement === composer)
    await actType(composer, 'keep this draft')
    await actType(mustQuery<HTMLInputElement>(host, '.ask-dock input'), 'exact recipient')
    await actClick(changes(host))
    assert.doesNotMatch(dialog().textContent!, /Unrelated/)
    assert.equal(dialog().querySelectorAll('form').length, 1)
    assert.equal(mustQuery<HTMLInputElement>(dialog(), '.ask-dock input').value, 'exact recipient')
    await actClick(buttonByText(dialog(), 'Send now'))
    assert.deepEqual(stub.calls.filter(call => call.method === 'POST').map(call => call.pathname), ['/api/asks/send/answer'])
    assert.deepEqual(stub.calls.find(call => call.method === 'POST')?.json, { answers: { confirm: 'exact recipient' }, decision: 'approve', expectedStateSeq: 17 })
    assert.ok(mustQuery<HTMLButtonElement>(host, '[data-ask-decision]').disabled)
    await act(async () => response.resolve())
    await waitForCondition(() => !!dialog().querySelector('.callout-error'))
    assert.match(host.textContent!, /Answered on phone/)
    await actClick(mustQuery(dialog(), '[aria-label="Close"]'))
    assert.equal(composer.value, 'keep this draft')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
    assert.equal(store.getNavSlice().requestedAsk, undefined)
    act(() => store.updateLive(s => ({ ...s, pendingAsks: [question] })))
    assert.equal(toggle(host).getAttribute('aria-expanded'), 'false')
    assert.doesNotMatch(host.textContent!, /Quote|Answered on phone/)
    assert.deepEqual(stub.calls.filter(call => call.method === 'POST').map(call => call.pathname), ['/api/asks/send/answer'])
  }))
})

test('a new approval cannot replace an expanded question, which answers only its worker and never owns composer shortcuts', async () => {
  const store = setup([bill])
  await withFetchJson({ 'POST /api/asks/month/answer': { ok: true } }, async stub => withStoreRoot(store, hostFor(1), async ({ host }) => {
    await actClick(toggle(host))
    act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: {}, work: [quote, bill] } } })))
    const composer = mustQuery(host, 'textarea')
    act(() => composer.focus())
    await actKey(composer, '1')
    await actKey(composer, 'Enter', { ctrlKey: true })
    assert.equal(stub.calls.length, 0)
    assert.ok(document.activeElement === composer)
    assert.match(host.textContent!, /Refund.*May.*June/)
    await actClick(host.querySelectorAll('[role="radio"]')[1])
    assert.deepEqual(stub.calls.map(call => [call.pathname, call.json]), [
      ['/api/asks/month/answer', { answers: { month: 'June' }, expectedStateSeq: 42 }],
    ])
    act(() => store.updateLive(s => ({ ...s, pendingAsks: [approval] })))
    assert.match(toggle(host).textContent!, /Quote/)
    assert.ok(!host.querySelector('form.ask-dock'))
  }))
})

test('missing, wrong-worker, stale and unrelated ask links cannot surface a form. Native subtree cards win and global counts deduplicate', async () => {
  const store = setup([{ ...bill, ask: quote.ask }, { ...quote, workId: 'wrong-conversation', ask: { conversationId: 2, askId: 'send' } },
    { ...quote, workId: 'stale', ask: { conversationId: 4, askId: 'old' } }, { ...quote, workId: 'closed', phase: 'completed' }])
  await withStoreRoot(store, hostFor(1), async ({ host, rerender }) => {
    assert.ok(!host.querySelector('form, .work-ask-toggle'))
    assert.equal(changes(host).title, 'Related · This conversation · 0 pending, 0 changes in total')
    act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: {}, work: [quote] } } })))
    await rerender(hostFor(6))
    assert.ok(!host.querySelector('.work-ask-toggle'))
    await rerender(hostFor(7))
    assert.match(toggle(host).textContent!, /Quote/)
    await rerender(hostFor(6, true))
    assert.match(toggle(host).textContent!, /Quote/)
    assert.equal(changes(host).title, 'Related · Global · 3 pending, 3 changes in total')
    await rerender(hostFor(2))
    assert.equal(host.querySelectorAll('.ask-dock').length, 2)
    assert.ok(!host.querySelector('.work-ask-toggle'))
    act(() => store.updateLive(s => ({ ...s, pendingAsks: [approval, makeAsk({ id: 'mine', conversationId: 1 })] })))
    await rerender(hostFor(1))
    assert.match(host.textContent!, /Ask mine/)
    assert.ok(!host.querySelector('.work-ask-toggle'))
  })
})

test('project transfer, directory move and deactivation invalidate pending answers and cancellations before the previous render unmounts', async () => {
  const original = { ...quote, scope, ownerScope: scope }
  const store = setup([original], true)
  const moved = { ...original, ownerConversationId: 6 }
  await withFetchJson({}, async stub => withStoreRoot(store, hostFor(1), async ({ host, rerender }) => {
    assert.equal(changes(host).title, 'Related · Project · 2 pending, 2 changes in total')
    await actClick(toggle(host))
    await actType(mustQuery<HTMLInputElement>(host, 'input'), 'draft')
    const staleClick = (change: () => void) => {
      const send = buttonByText(host, 'Send now')
      const cancel = buttonByText(host, 'Cancel')
      act(() => { change(); send.click(); cancel.click() })
      assert.ok(!host.querySelector('.work-ask'))
      assert.equal(stub.calls.length, 0)
    }
    staleClick(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: {}, work: [moved] } } })))
    await rerender(hostFor(6))
    await actClick(toggle(host))
    assert.equal(mustQuery<HTMLInputElement>(host, 'input').value, 'draft')
    staleClick(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'directory/all': { ...directory, byConversation: { 1: 'alpine', 6: 'alpine' } } } })))
    act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'directory/all': directory } })))
    await actClick(toggle(host))
    staleClick(() => store.updateLive(s => ({ ...s, plugins: s.plugins.filter(p => p.id !== 'tasks') })))
  }))
})

test('handoff keeps the original child approval for the independent owner, then the new project, without exposing sibling asks', async () => {
  const independent = { ...quote, scope, ownerConversationId: 6 }
  const store = setup([independent], true)
  const groups = [...directory.groups, { id: 'bay', label: 'Bay' }]
  const assign = (inProject: boolean) => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs,
    'directory/all': { ...directory, groups, byConversation: { 2: 'alpine', 7: 'bay', ...(inProject && { 6: 'bay' }) } },
    'tasks/live': { byConversation: {}, work: [{ ...independent, ...(inProject && { ownerScope: otherScope }) }] },
  } }))
  assign(false)
  await withFetchJson({}, async stub => withStoreRoot(store, hostFor(6), async ({ host, rerender }) => {
    assert.match(toggle(host).textContent!, /Quote.*Send quote.*#4/)
    await rerender(hostFor(1))
    assert.ok(!host.querySelector('.work-ask-toggle'))
    await rerender(hostFor(7))
    assert.equal(changes(host).title, 'Related · Project · 0 pending, 0 changes in total')
    act(() => assign(true))
    assert.equal(changes(host).title, 'Related · Project · 1 pending, 1 change in total')
    assert.ok(!host.querySelector('.work-ask-toggle'))
    await actClick(changes(host))
    await actClick(buttonByText(dialog(), /Project 1/))
    assert.match(dialog().textContent!, /Quote.*#4.*Send now/)
    assert.doesNotMatch(dialog().textContent!, /Unrelated|Choose month/)
    await actClick(mustQuery(dialog(), '[aria-label="Close"]'))
    await rerender(hostFor(6))
    await actClick(toggle(host))
    await actType(mustQuery<HTMLInputElement>(host, 'input'), 'draft')
    const send = buttonByText(host, 'Send now')
    act(() => {
      store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'directory/all': directory } }))
      send.click()
    })
    assert.equal(stub.calls.length, 0)
    assert.ok(!host.querySelector('.work-ask-toggle'))
  }))
})

test('the sending project sees only the bound cross-project request and drops it when the worker moves', async () => {
  const cross = { ...quote, sourceScope: scope, targetScope: otherScope, ownerScope: scope }
  const store = setup([cross], true)
  store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'directory/all': { ...directory,
    groups: [...directory.groups, { id: 'bay', label: 'Bay' }], byConversation: { ...directory.byConversation, 2: 'bay' },
  } } }))
  await withStoreRoot(store, hostFor(6), async ({ host, rerender }) => {
    assert.equal(changes(host).title, 'Related · Project · 1 pending, 1 change in total')
    await rerender(hostFor(1))
    assert.match(toggle(host).textContent!, /Quote/)
    act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'directory/all': directory } })))
    assert.ok(!host.querySelector('.work-ask-toggle'))
  })
})

test('archiving the execution keeps work visible without an actionable request or navigation', async () => {
  const assigned = { ...quote, scope, ownerConversationId: 6, ownerScope: otherScope }
  const store = setup([assigned], true)
  store.updateLive(s => ({ ...s,
    conversations: s.conversations.map(c => c.id === 2 ? { ...c, tags: [ARCHIVED_TAG] } : c),
    pluginDocs: { ...s.pluginDocs, 'directory/all': { ...directory,
      groups: [...directory.groups, { id: 'bay', label: 'Bay' }], byConversation: { ...directory.byConversation, 6: 'bay' },
    } },
  }))
  await withStoreRoot(store, hostFor(6), async ({ host, rerender }) => {
    assert.ok(!host.querySelector('.work-ask-toggle'))
    assert.equal(changes(host).title, 'Related · Project · 0 pending, 1 change in total')
    await actClick(changes(host))
    assert.match(dialog().textContent!, /Execution conversation unavailable.*Quote.*#2/)
    assert.ok(!dialog().querySelector('form, [role="listitem"] button'))
    await actClick(mustQuery(dialog(), '[aria-label="Close"]'))
    await rerender(hostFor(1))
    assert.equal(changes(host).title, 'Related · Project · 0 pending, 1 change in total')
    await rerender(hostFor(7))
    await actClick(changes(host))
    await actClick(buttonByText(dialog(), /Global 2/))
    assert.match(dialog().textContent!, /Execution conversation unavailable.*Quote.*#2/)
    assert.doesNotMatch(dialog().textContent!, /Send quote|Unrelated/)
  })
})

test('mobile changes show live work phases alongside one copy of the existing run, blocker and pending request', async () => {
  viewport.set(390)
  const active = { ...bill, phase: 'active', ask: undefined, submissionId: 50 }
  const review = { ...active, workId: 'review', title: 'Guide', phase: 'review', targetConversationId: 6, submissionId: undefined }
  const blocked = { ...active, workId: 'qa', title: 'Device', phase: 'blocked', targetConversationId: 7, submissionId: 70, requiresUser: true as const }
  const store = setup([active, quote, review, blocked])
  store.updateLive(s => ({ ...s, pendingAsks: [approval], conversations: s.conversations.map(c =>
    c.id === 5 ? { ...c, status: 'working', runSubmissionId: 50 } : c.id === 7 ? { ...c, status: 'blocked', runSubmissionId: 70 } : c) }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    assert.equal(changes(host).title, 'Related · Global · 1 pending, 4 changes in total')
    await actClick(changes(host))
    assert.ok(dialog().querySelector('form.ask-dock'))
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 4)
    assert.deepEqual(Array.from(dialog().querySelectorAll('h3'), el => el.textContent), ['Needs attention 2', 'Running 1', 'Following 1'])
    assert.match(dialog().textContent!, /Guide.*Awaiting review/)
    assert.match(dialog().textContent!, /Device.*Blocked/)
    await actClick(buttonByText(dialog(), 'Mark as read'))
    assert.equal(changes(host).title, 'Related · Global · 1 pending, 2 changes in total')
    act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs,
      'tasks/live': { byConversation: {}, work: [active, quote, { ...review, phase: 'paused', updatedAt: 200 }, blocked] } } })))
    assert.match(dialog().textContent!, /Guide.*Paused/)
    assert.equal(changes(host).title, 'Related · Global · 1 pending, 3 changes in total')
  })
})

test('marking an unread completion read keeps its open review visible without counting it again', async () => {
  const review = { ...quote, phase: 'review', ask: undefined, resultEntryId: 40 }
  const store = setup([review])
  const done = makeConversation(2, { status: 'done', unread: true, stateChangeSeq: 11, lastEntryId: 40 })
  store.updateLive(s => ({ ...s, conversations: [makeConversation(1), done], pendingAsks: [],
    conversationDetails: { 2: makeConversationDetail({ ...done, entries: [makeAssistantEntry('Verified result', { id: 40 })] }) },
    pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: { 2: 'open' }, work: [review] } } }))
  await withFetchJson({ 'PATCH /api/conversations/2': () => {
    const read = { ...done, unread: false }
    store.updateLive(s => ({ ...s, conversations: [s.conversations[0]!, read] }))
    return read
  } }, async stub => withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Related · Global 1"]'))
    assert.match(dialog().textContent!, /Quote.*Awaiting review.*Verified result/)
    await actClick(buttonByText(dialog(), 'Mark as read'))
    assert.deepEqual(stub.calls.map(call => call.json), [{ unread: false, expectedStateSeq: 11 }])
    assert.equal(changes(host).title, 'Related · Global · 0 pending, 0 changes in total')
    assert.match(dialog().textContent!, /Quote.*Awaiting review/)
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 1)
  }))
})

test('work without an explicit owner never falls back to the source, and a deleted execution remains in global changes', async () => {
  const unassigned = { ...quote, ownerConversationId: undefined }
  const store = setup([unassigned])
  await withStoreRoot(store, hostFor(1), async ({ host, rerender }) => {
    assert.ok(!host.querySelector('.work-ask-toggle'))
    assert.equal(changes(host).title, 'Related · This conversation · 0 pending, 0 changes in total')
    await rerender(hostFor(7))
    assert.match(toggle(host).textContent!, /Quote/)
    act(() => store.updateLive(s => ({ ...s, pendingAsks: [], conversations: s.conversations.filter(c => ![2, 3, 4].includes(c.id)),
      pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: {}, work: [
        { ...unassigned, phase: 'blocked', scope }, { ...unassigned, phase: 'blocked', scope },
        { ...bill, workId: 'result', targetConversationId: 22, phase: 'review', ask: undefined },
      ] } },
    })))
    assert.ok(!host.querySelector('.work-ask-toggle'))
    assert.equal(changes(host).title, 'Related · Global · 0 pending, 2 changes in total')
    await actClick(changes(host))
    await actClick(buttonByText(dialog(), /Global 2/))
    assert.match(dialog().textContent!, /Execution conversation unavailable.*Refund.*#22.*Awaiting review.*Quote.*#2.*Work interrupted/)
    assert.ok(!dialog().querySelector('form, [role="listitem"] button'))
    act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: {}, work: [] } } })))
    assert.doesNotMatch(dialog().textContent!, /Execution conversation unavailable/)
  })
})

test('open work without execution and external waits stay in follow-up, quiet progress never becomes a work update', async () => {
  const active = { ...quote, phase: 'active', ask: undefined, submissionId: 21 }
  const waiting = { ...bill, phase: 'waiting', ask: undefined }
  const store = setup([active, waiting])
  const update = (quiet: boolean) => store.updateLive(s => ({ ...s, pendingAsks: [],
    conversations: [makeConversation(1), makeConversation(2, quiet ? { status: 'working', runSubmissionId: 21, quiet: true, doing: 'Internal review' } : {}), makeConversation(5)],
    pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: { 2: 'open', 5: 'open' }, work: [active, waiting] } },
  }))
  update(false)
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    const headings = () => Array.from(dialog().querySelectorAll('h3'), el => el.textContent)
    assert.deepEqual(headings(), ['Following 2'])
    assert.doesNotMatch(dialog().textContent!, /In progress/)
    act(() => update(true))
    assert.deepEqual(headings(), ['Following 2'])
    assert.doesNotMatch(dialog().textContent!, /In progress|Internal review/)
    act(() => store.updateLive(s => ({ ...s, conversations: [makeConversation(1), makeConversation(2, { status: 'working', runSubmissionId: 21, doing: 'Visible run' }), makeConversation(5)] })))
    assert.deepEqual(headings(), ['Running 1', 'Following 1'])
    assert.match(dialog().textContent!, /Quote.*Visible run/)
    act(() => store.updateLive(s => ({ ...s, conversations: [makeConversation(1), makeConversation(2, { status: 'done', unread: true }), makeConversation(5)] })))
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 3)
    assert.deepEqual(headings(), ['Unread completed 1', 'Following 1'])
  })
})

test('a blocker keeps its own work title when the same worker has a newer review, even after marking read', async () => {
  const blocked = { ...quote, phase: 'uncertain', ask: undefined, requiresUser: true as const }
  const review = { ...bill, targetConversationId: 2, phase: 'review', ask: undefined }
  const store = setup([blocked, review])
  store.updateLive(s => ({ ...s, pendingAsks: [], conversations: [makeConversation(1), makeConversation(2)],
    pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: { 2: 'open' }, attentionScopes: { 2: [null] }, work: [blocked, review] } } }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    const rows = () => Array.from(dialog().querySelectorAll('section'), el => el.textContent)
    assert.equal(rows().length, 1)
    assert.equal(dialog().querySelectorAll('article').length, 1)
    assert.match(rows()[0]!, /Refund.*Awaiting review/)
    assert.match(rows()[0]!, /Needs attention 1.*Quote.*Needs verification/)
    await actClick(buttonByText(dialog(), 'Mark as read'))
    assert.equal(changes(host).title, 'Related · Global · 0 pending, 1 change in total')
  })
})

test('work waiting for an external event never claims an unrelated active child or quiet blocker text', async () => {
  const waiting = { ...quote, ask: undefined }
  const store = setup([waiting])
  store.updateLive(s => ({ ...s, pendingAsks: [], conversations: [makeConversation(1), makeConversation(2),
    makeConversation(3, { parentConversationId: 2, status: 'working', doing: 'Other execution' })] }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    const row = () => buttonByText(dialog(), /Quote/).textContent!
    assert.match(row(), /Waiting/)
    assert.doesNotMatch(row(), /Other execution/)
    act(() => store.updateLive(s => ({ ...s, conversations: [makeConversation(1), makeConversation(2, { quiet: true, status: 'blocked', doing: 'Private wake' })] })))
    assert.match(dialog().textContent!, /Needs attention/)
    assert.doesNotMatch(dialog().textContent!, /Private wake/)
  })
})

test('marking one review read never acknowledges a different provider with the same work ID and timestamp', async () => {
  const review = { ...quote, phase: 'review', ask: undefined }
  const store = setup([review])
  store.updateLive(s => ({ ...s, pendingAsks: [], plugins: [...s.plugins, makePlugin({ id: 'other' })],
    uiContributions: [...s.uiContributions, { pluginId: 'other', surface: 'plugin.slot', spec: { id: 'state', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'live', client: { module: 'work.tsx', export: 'Status' } } }],
    pluginDocs: { ...s.pluginDocs, 'other/live': { byConversation: {}, work: [{ ...review, ownerConversationId: 6, targetConversationId: 5 }] } },
  }))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host, rerender }) => {
    await actClick(changes(host))
    await actClick(buttonByText(dialog(), 'Mark as read'))
    assert.equal(changes(host).title, 'Related · This conversation · 0 pending, 0 changes in total')
    await rerender(<ChangesButton conversationId={6} />)
    assert.equal(changes(host).title, 'Related · This conversation · 0 pending, 1 change in total')
  })
})

test('progress belongs only to a unique matching submission on the target, never a sibling job or a child with the same number', async () => {
  const active = { ...quote, ask: undefined, phase: 'active', submissionId: 21 }
  const newer = { ...active, workId: 'newer', title: 'Packing', updatedAt: 200, submissionId: 22 }
  const store = setup([active, newer])
  const update = (id: number, runSubmissionId?: number, second = newer) => store.updateLive(s => ({ ...s, pendingAsks: [],
    conversations: [makeConversation(1), ...[2, 3].map(cid => makeConversation(cid, {
      ...(cid === 3 && { parentConversationId: 2 }),
      ...(cid === id && { status: 'working', doing: 'Checking stock', runStartedAt: 30, runSubmissionId }),
    }))], pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: { 2: 'open' }, work: [second, active] } },
  }))
  update(3, 21)
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    const progress = () => buttonByText(dialog(), /Checking stock/).textContent!
    const separate = () => {
      assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 3)
      assert.doesNotMatch(progress(), /Quote|Packing/)
      assert.match(dialog().textContent!, /Packing.*Open/)
      assert.match(dialog().textContent!, /Quote.*Open/)
    }
    separate()
    await actClick(buttonByText(dialog(), 'Mark as read'))
    assert.match(dialog().textContent!, /Running 1/)
    act(() => update(2))
    separate()
    assert.match(dialog().textContent!, /Running 1/)
    act(() => update(2, 23))
    separate()
    act(() => update(2, 21, { ...newer, submissionId: 21 }))
    separate()
    act(() => update(2, 21))
    assert.match(progress(), /Quote/)
    assert.doesNotMatch(progress(), /Packing/)
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 2)
    assert.match(dialog().textContent!, /Packing.*Open/)
  })
})

test('ordinary unread results keep their preview, anchor and receipt apart from every unbound work phase', async () => {
  const phases = ['active', 'paused', 'waiting', 'review', 'blocked', 'uncertain']
  const work = phases.map((phase, i) => ({ ...quote, ask: undefined, workId: phase, title: `Item ${i}`, phase,
    ...(phase === 'review' && { resultEntryId: 39 }),
  }))
  const store = setup(work)
  const done = makeConversation(2, { status: 'done', unread: true, lastEntryId: 40, stateChangeSeq: 11 })
  store.updateLive(s => ({ ...s, conversations: [makeConversation(1), done], pendingAsks: [],
    conversationDetails: { 2: makeConversationDetail({ ...done, entries: [makeAssistantEntry('Ordinary reply', { id: 40 })] }) },
    pluginDocs: { ...s.pluginDocs, 'tasks/live': { byConversation: { 2: 'open' }, work } },
  }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 7)
    assert.match(dialog().textContent!, /Unread completed 1.*Ordinary reply.*Blocked.*Awaiting review.*Needs verification/)
    for (const row of work) {
      const trigger = buttonByText(dialog(), new RegExp(row.title))
      await actClick(trigger)
      assert.doesNotMatch(trigger.closest('[role="listitem"]')!.textContent!, /Ordinary reply|View original/)
    }
    for (const row of work.filter(row => row.phase === 'paused' || row.phase === 'waiting')) {
      act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs,
        'tasks/live': { byConversation: { 2: 'open' }, work: [row] },
      } })))
      assert.match(dialog().textContent!, /Unread completed 1.*Ordinary reply.*Item/)
      assert.doesNotMatch(buttonByText(dialog(), new RegExp(row.title)).textContent!, /Ordinary reply/)
    }
    assert.equal(store.getConversationSummary(2)?.unread, true)
    await actClick(buttonByText(dialog(), /Ordinary reply/))
    await actClick(buttonByText(dialog(), 'View original'))
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 40 })
  })
})

test('only the cited review shares a completion and it cannot borrow an earlier assistant reply', async () => {
  const review = { ...quote, phase: 'review', ask: undefined, resultEntryId: 40 }
  const other = { ...review, workId: 'newer', title: 'Packing', updatedAt: 200, resultEntryId: 39 }
  const store = setup([review, other])
  const done = makeConversation(2, { status: 'done', unread: true, lastEntryId: 40 })
  store.updateLive(s => ({ ...s, conversations: [makeConversation(1), done], pendingAsks: [],
    conversationDetails: { 2: makeConversationDetail({ ...done, entries: [makeAssistantEntry('Unrelated text', { id: 39 }), makeEntry({ kind: 'pi.tool-result', id: 40, model: [] })] }) },
  }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 2)
    assert.doesNotMatch(dialog().textContent!, /Unrelated text/)
    await actClick(buttonByText(dialog(), /Quote/))
    await actClick(buttonByText(dialog(), 'View original'))
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 40 })
  })
})

test('an expanded review stays on its work when a later unrelated completion arrives', async () => {
  const review = { ...quote, phase: 'review', ask: undefined, resultEntryId: 40 }
  const store = setup([review])
  const complete = (id: number, text: string) => {
    const done = makeConversation(2, { status: 'done', unread: true, lastEntryId: id, completionSeq: id })
    store.updateLive(s => ({ ...s, conversations: [makeConversation(1), done], pendingAsks: [],
      conversationDetails: { 2: makeConversationDetail({ ...done, entries: [makeAssistantEntry(text, { id })] }) },
    }))
  }
  complete(40, 'Quoted price')
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    await actClick(buttonByText(dialog(), /Quoted price/))
    assert.ok(buttonByText(dialog(), 'View original'))
    act(() => complete(41, 'Different job'))
    assert.match(dialog().textContent!, /Unread completed 1.*Different job/)
    const expanded = mustQuery(dialog(), '[aria-pressed="true"]').closest('[role="listitem"]')!
    assert.match(expanded.textContent!, /Quote/)
    assert.doesNotMatch(expanded.textContent!, /Different job|View original/)
    await actClick(buttonByText(expanded, 'Open conversation'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
    assert.equal(store.getNavSlice().highlightedEntry, null)
  })
})

test('unrelated native blockers, errors and pending approvals keep their own detail and actions', async () => {
  const blocked = { ...quote, phase: 'blocked', ask: undefined, submissionId: 21 }
  const store = setup([blocked])
  const worker = makeConversation(2, { status: 'blocked', runSubmissionId: 22, doing: 'Waiting for access' })
  store.updateLive(s => ({ ...s, conversations: [makeConversation(1), worker], pendingAsks: [] }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    const unbound = () => {
      assert.equal(dialog().querySelectorAll('[role="listitem"]').length, 2)
      assert.doesNotMatch(buttonByText(dialog(), /Quote/).textContent!, /Waiting for access|Access denied|Send quote/)
    }
    unbound()
    assert.match(dialog().textContent!, /Waiting for access/)
    act(() => store.updateLive(s => ({ ...s, conversations: [makeConversation(1), makeConversation(2, { status: 'error', lastError: 'Access denied' })] })))
    unbound()
    assert.match(dialog().textContent!, /Access denied/)
    act(() => store.updateLive(s => ({ ...s, conversations: [makeConversation(1), { ...worker, runSubmissionId: 21 }],
      pendingAsks: [{ ...approval, conversationId: 2 }],
    })))
    unbound()
    assert.equal(changes(host).title, 'Related · Global · 1 pending, 2 changes in total')
    assert.ok(!dialog().querySelector('form'))
    await actClick(buttonByText(dialog(), 'Review'))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: approval.id })
  })
})

test('a matching cross-project submission exposes the work but no remote generation or tool activity', async () => {
  const cross = { ...quote, ask: undefined, phase: 'active', submissionId: 12, sourceScope: scope, targetScope: otherScope, ownerScope: scope }
  const store = setup([cross], true)
  store.updateLive(s => ({ ...s, pendingAsks: [], conversations: s.conversations.map(c => c.id === 2
    ? { ...c, status: 'working', runSubmissionId: 12, doing: 'Internal tool' } : c), pluginDocs: { ...s.pluginDocs,
    'directory/all': { ...directory, groups: [...directory.groups, { id: 'bay', label: 'Bay' }], byConversation: { ...directory.byConversation, 2: 'bay' } },
  } }))
  await withStoreRoot(store, hostFor(1), async ({ host }) => {
    await actClick(changes(host))
    for (const scopeName of [/This conversation/, /Project/]) {
      await actClick(buttonByText(dialog(), scopeName))
      assert.match(dialog().textContent!, /Quote/)
      assert.doesNotMatch(dialog().textContent!, /Internal tool|Generating|In progress/)
      assert.ok(!dialog().querySelector('.conv-activity-line'))
    }
  })
})

test('a handoff stays actionable after the worker’s exact result is marked read', async () => {
  const review: Work = { ...quote, ask: undefined, phase: 'review', requiresUser: true, ownerConversationId: undefined,
    summary: 'Choose a new owner', resultEntryId: 40 }
  const store = setup([review])
  store.updateLive(s => ({ ...s, conversations: [makeConversation(1), makeConversation(2, { status: 'done', unread: true, lastEntryId: 40 })], pendingAsks: [] }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(changes(host))
    assert.match(dialog().textContent!, /Needs attention 1.*Choose a new owner.*Completed/)
    assert.doesNotMatch(dialog().textContent!, /Awaiting review/)
    act(() => store.updateLive(s => ({ ...s, conversations: [makeConversation(1), makeConversation(2, { status: 'done', unread: false, lastEntryId: 40 })] })))
    assert.match(dialog().textContent!, /Needs attention 1.*Choose a new owner/)
    assert.doesNotMatch(dialog().textContent!, /Completed 1|Mark as read/)
  })
})

test('cross-project execution failures reach the owner, ordinary blocker reports stay in follow-up', async () => {
  const failure: Work = { ...bill, ask: undefined, phase: 'blocked', ownerScope: scope, executionFailed: true, summary: 'Turn failed' }
  const store = setup([failure, { ...failure, workId: 'info', executionFailed: undefined, summary: 'Owner checking' }], true)
  store.updateLive(s => ({ ...s, pendingAsks: [] }))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(changes(host))
    assert.match(dialog().textContent!, /Needs attention 1.*Failed.*Turn failed.*Blocked.*Owner checking/)
  })
})
