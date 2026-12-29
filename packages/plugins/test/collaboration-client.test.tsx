import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createKeyedReactivePort, createProxyMock, createReactivePort, deferred, makeConversationSummary } from '@helmx/test-kit'
import { buttonByText, createReactDomHarness, ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { ConversationAttentionContext, PluginClientContext, PluginClientHostContext, type ConversationAttention, type PluginClientHostPort } from '@helmx/plugin-client'
import type { AskSpec, ConversationRelation, ConversationSummary, DraftScope, PluginClientContext as Context } from '@helmx/protocol/browser'
import type { DiscussionTopic } from '../src/collaboration/client/topic-model.ts'
import type { WorkSummary, WorkDetail } from '../src/collaboration/work-contracts.ts'
import type { WorkOwnerCandidatePage } from '../src/collaboration/work-owner-candidates.ts'

ensureHappyDom()
const { TopicView } = await import('../src/collaboration/client/topics.tsx')
const { useExecutionRevision } = await import('../src/collaboration/client/work-query.ts')
const { WorkHandoff } = await import('../src/collaboration/client/work-handoff.tsx')
const dom = createReactDomHarness({ react: React, act: fn => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => resetHappyDom())

const pluginId = 'builtin:collaboration'
const scope = { pluginId: 'test:groups', id: 'one' }
const second = { ...scope, id: 'two' }
const root = makeConversationSummary({ id: 1 })
const worker = makeConversationSummary({ id: 2, status: 'working', runSubmissionId: 7, runStartedAt: 50, doing: 'Testing layouts' })
const quiet: ConversationAttention = { targets: [], hasError: false, hasRunning: false, hasUnread: false, hasWaiting: false }
const topic: DiscussionTopic = { sourceConversationId: 1, targetConversationId: 2, scope, createdAt: 5, canRemember: true }
const item = (id: string, overrides: Partial<WorkSummary> = {}): WorkSummary => ({
  workId: id, sourceConversationId: 1, targetConversationId: 2, ownerConversationId: 1, ownerVersion: 0, scope,
  title: id, summary: `Summary ${id}`, revision: 1, phase: 'active', next: 'worker', createdAt: 1, updatedAt: 10, submissionId: 7, operations: [], ...overrides,
})
const request = (work: WorkSummary): WorkDetail => ({ ...work, text: work.summary, reports: [], changes: [], deliveryIssues: [], unavailable: [] })
const ref = (workId: string) => ({ pluginId, trackingDoc: 'tracking-index', workId })

type CandidateQuery = { currentOwnerId?: number; candidateId?: number; q?: string; after?: WorkOwnerCandidatePage['next'] }
function fixture(items: WorkSummary[], options: {
  topics?: DiscussionTopic[]; details?: WorkDetail[]; byConversation?: Record<number, string>; peer?: ConversationSummary; noDirectory?: boolean; coldSummaries?: boolean
  workPage?: (offset: number) => Promise<{ items: WorkSummary[]; total: number; unavailable: string[] }>
  ownerCandidates?: (query: CandidateQuery) => WorkOwnerCandidatePage | Promise<WorkOwnerCandidatePage>
} = {}) {
  const conversations = createReactivePort(options.coldSummaries ? [] : [root, options.peer ?? worker, makeConversationSummary({ id: 3, parentConversationId: 2 })])
  const empty: ConversationSummary[] = []
  const docs = createKeyedReactivePort<string, unknown>([
    [`${pluginId}/revision`, { generation: 'first', revision: 1, recent: [] }],
    [`${pluginId}/tracking-index`, { byConversation: {} }],
    [`${pluginId}/scope-directory`, options.noDirectory ? null : { pluginId: scope.pluginId, doc: 'directory' }],
    [`${scope.pluginId}/directory`, { revision: 1, groups: [{ id: 'one', label: 'Design' }, { id: 'two', label: 'Mobile' }], byConversation: options.byConversation ?? { 1: 'one', 2: 'one' } }],
  ])
  const asks = createKeyedReactivePort<number, AskSpec[]>()
  const summaryState = new WeakMap<ConversationSummary, { summary: ConversationSummary }>()
  const host = createProxyMock<PluginClientHostPort>({
    getAuthenticated: () => true,
    getConversationWorkingSet: options.coldSummaries ? () => empty : conversations.get,
    subscribeConversationWorkingSet: options.coldSummaries ? () => assert.fail('Related work must subscribe by conversation ID') : conversations.subscribe,
    getConversationSummary: (id: number) => options.coldSummaries ? undefined : conversations.get().find(summary => summary.id === id),
    getConversationSummaryState: (id: number) => {
      const summary = conversations.get().find(value => value.id === id)
      if (!summary) return undefined
      let state = summaryState.get(summary)
      if (!state) summaryState.set(summary, state = { summary })
      return state
    },
    subscribeConversationSummaryState: (_id: number, notify: () => void) => conversations.subscribe(notify),
    getPluginDocValue: docs.get, hasPluginDoc: undefined, subscribePluginDoc: docs.subscribe,
    getConversationPendingAsks: (id: number) => asks.get(id) ?? [], subscribeConversationPendingAsks: asks.subscribe,
  })
  const calls: string[] = []
  const ctx = createProxyMock<Context>({ pluginId, locale: 'en', conversationId: 1, callAction: async (id: string, input: unknown) => {
    calls.push(id)
    if (id === 'artifacts') return { items: [], total: 0 }
    if (id === 'topics') return { topics: options.topics ?? [] }
    if (id === 'work_detail') return options.details?.find(d => d.workId === (input as WorkDetail).workId)
    if (id === 'work') return options.workPage?.((input as { offset?: number }).offset ?? 0) ?? { items, total: items.length, unavailable: [] }
    if (id === 'work_owner_candidates' && options.ownerCandidates) return options.ownerCandidates(input as CandidateQuery)
    assert.fail(`Unexpected action ${id}`)
  } })
  const outlet = document.createElement('div')
  const outlets = new Map([[2, outlet], [1, outlet]])
  const actions = document.createElement('div')
  const cardActions = new Map([[2, actions]])
  const facts = createReactivePort(new Map([[2, quiet]]))
  const attention = { subscribe: facts.subscribe, getSnapshot: facts.get }
  let relations: readonly ConversationRelation[] = []
  const registerChanges = (value: readonly ConversationRelation[]) => { relations = value; return () => { relations = [] } }
  let related: readonly number[] = []
  let completions: readonly (readonly [number, number])[] = []
  const registerRelated = (ids: typeof related, receipts: typeof completions) => {
    related = ids
    completions = receipts
    return () => { related = []; completions = [] }
  }
  const wrap = (child: React.ReactNode) => <PluginClientHostContext.Provider value={host}>
    <PluginClientContext.Provider value={ctx}><ConversationAttentionContext.Provider value={attention}>
      {child}
    </ConversationAttentionContext.Provider></PluginClientContext.Provider>
  </PluginClientHostContext.Provider>
  const view = (mode: 'inline' | 'changes' | 'header' = 'changes', representedAsks?: Map<string, number>) => wrap(
    <TopicView mode={mode} conversation={root} isSplit={false} mobile={false} registerChanges={registerChanges} registerRelated={registerRelated} outlets={outlets} cardActions={cardActions} representedAsks={representedAsks} />,
  )
  const row = (name: string) => {
    const result = outlet.querySelector(`[role=article][aria-label="${name}"]`)
    assert.ok(result, `Missing ${name} in ${outlet.textContent}`)
    return result
  }
  return { view, wrap, row, outlet, actions, cardActions, calls, docs, asks, facts, relations: () => relations, header: () => ({ related, completions }),
    publish: (summaries: ConversationSummary[]) => React.act(async () => { conversations.set(summaries) }),
    update: (peer: ConversationSummary) => React.act(async () => { conversations.set(rows => rows.map(row => row.id === peer.id ? peer : row)) }) }
}

test('handoff loads on demand and verifies a renamed candidate by ID while live summaries and the directory lag', async () => {
  const next = { pinned: false, cursor: 'page-two', revision: 'first' }
  const stale = makeConversationSummary({ id: 6, title: 'Old reviewer name', ownedBy: 'human', hasGroupMembership: true })
  let linked = { id: stale.id, title: 'Renamed reviewer', profileId: stale.profileId, scope: second, projectLabel: 'Mobile' }
  const searches: CandidateQuery[] = []
  const submitted: Array<[number, DraftScope | null]> = []
  const latePage = deferred<WorkOwnerCandidatePage>()
  const firstVerification = deferred<WorkOwnerCandidatePage>()
  let checks = 0
  const first = { id: 4, title: 'First', profileId: 'assistant', scope: null }
  const later = { ...first, id: 5, title: 'Later' }
  let pages = 0
  const h = fixture([], { coldSummaries: true, byConversation: { 6: 'two' }, ownerCandidates: query => {
    searches.push(query)
    if (query.candidateId !== undefined) {
      assert.equal(query.candidateId, linked.id)
      return ++checks === 1 ? firstVerification.promise : { items: [linked] }
    }
    if (query.q) return { items: [linked] }
    if (query.after) return ++pages === 1 ? { items: [later] } : latePage.promise
    return { items: [first], next }
  } })
  const task = request(item('Review pending'))
  const noop = () => {}
  await dom.withMountedRoot(h.wrap(<WorkHandoff task={task} pending={false} clearError={noop} close={noop}
    submit={(id, scope) => submitted.push([id, scope])} />), async ({ host }) => {
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="New owner"]')!
    const confirm = buttonByText(host, 'Confirm handoff')!
    const more = () => buttonByText(document.body, 'Load more conversations')
    const options = () => [...document.querySelectorAll('[role=option]')].map(el => el.textContent)
    const searchBox = () => document.querySelector<HTMLInputElement>('input[role=combobox]')!
    await h.publish([root, worker, stale])
    assert.deepEqual(searches, [])
    await dom.actClick(trigger)
    assert.deepEqual(searches, [{ currentOwnerId: 1 }])
    assert.deepEqual(options(), ['#4 · First · assistant · Independent'])
    await dom.actClick(more())
    assert.deepEqual(searches.at(-1), { currentOwnerId: 1, after: next })
    assert.deepEqual(options(), ['#4 · First · assistant · Independent', '#5 · Later · assistant · Independent'])

    await dom.actKey(searchBox(), 'Escape')
    await dom.actClick(trigger)
    await dom.actClick(more())
    await dom.actType(searchBox(), 'Mobile')
    await dom.waitForCondition(() => options().some(label => label?.includes('Mobile')))
    assert.deepEqual(searches.at(-1), { currentOwnerId: 1, q: 'Mobile' })
    await React.act(async () => latePage.resolve({ items: [later] }))
    assert.deepEqual(options(), [`#6 · Renamed reviewer · ${linked.profileId} · Mobile`])

    await dom.actClick(document.querySelector('[role=option]'))
    assert.deepEqual(searches.at(-1), { currentOwnerId: 1, candidateId: linked.id })
    assert.equal(confirm.disabled, true)
    assert.doesNotMatch(host.textContent!, /Destination changed/)
    await React.act(async () => firstVerification.resolve({ items: [linked] }))
    assert.equal(confirm.disabled, false)
    assert.match(host.textContent!, /Handoff summary.*Renamed reviewer.*Mobile/)

    linked = { ...linked, scope, projectLabel: 'Design' }
    await dom.actClick(confirm)
    assert.deepEqual(searches.at(-1), { currentOwnerId: 1, candidateId: linked.id })
    assert.deepEqual(submitted, [])
    assert.equal(confirm.disabled, true)
    assert.match(host.textContent!, /Destination changed/)

    await dom.actClick(trigger)
    await dom.actType(searchBox(), 'Design')
    await dom.waitForCondition(() => options().some(label => label?.includes('Design')))
    await dom.actClick(document.querySelector('[role=option]'))
    await dom.actClick(confirm)
    assert.deepEqual(submitted, [[linked.id, scope]])
  })
})

test('handoff replaces previously loaded rows when the server restarts a continuation', async () => {
  const next = { pinned: false, cursor: 'older', revision: 'original' }
  const previous = { id: 4, title: 'Previous first page', profileId: 'assistant', scope: null }
  const moved = { ...previous, id: 5, title: 'Moved before the cursor' }
  const h = fixture([], { coldSummaries: true, ownerCandidates: query => query.after
    ? { restarted: true, items: [moved] } : { items: [previous], next } })
  const noop = () => {}
  await dom.withMountedRoot(h.wrap(<WorkHandoff task={request(item('Review'))} pending={false} clearError={noop} close={noop} submit={noop} />), async ({ host }) => {
    await dom.actClick(host.querySelector('button[aria-label="New owner"]'))
    assert.match(document.querySelector('[role=option]')?.textContent ?? '', /Previous first page/)
    await dom.actClick(buttonByText(document.body, 'Load more conversations'))
    assert.deepEqual([...document.querySelectorAll('[role=option]')].map(row => row.textContent), ['#5 · Moved before the cursor · assistant · Independent'])
  })
})

test('a matching work title adds only a details action and loads the selected work on demand', async () => {
  const title = '核对手机与桌面的显示效果，保留所有现有操作并验证预览和工作交接'
  const peer = { ...worker, title, doing: 'bash: running' }
  const work = item('single', { title, summary: peer.doing, operations: ['amend'] })
  const h = fixture([work], { peer, details: [request(work)] })
  await dom.withMountedRoot(h.view(), async () => {
    assert.equal(h.outlet.childElementCount, 0)
    assert.equal(h.actions.querySelectorAll('button').length, 1)
    assert.equal(h.actions.textContent, '')
    assert.deepEqual(h.relations(), [{ conversationId: 2, updatedAt: 10, work: ref('single') }])
    assert.deepEqual(h.calls.toSorted(), ['topics', 'work'])
    await dom.actClick(h.actions.querySelector('[aria-label="Work details"]'))
    const dialog = document.querySelector('[role=dialog]')
    assert.ok(dialog?.querySelector('[aria-label="Work actions"]'))
    assert.deepEqual(h.calls.toSorted(), ['artifacts', 'topics', 'work', 'work_detail'])
    await h.update({ ...peer, title: 'Phone' })
    assert.equal(h.actions.childElementCount, 0)
    assert.equal(h.row('核对手机与桌面的显示效果').textContent, '核对手机与桌面的显示效果')
    assert.ok(document.querySelector('[role=dialog]') === dialog)
  })
})

test('execution start and finish during successive reads settle on the latest work page', async () => {
  const gates = [deferred(), deferred()]
  let count = 0
  const h = fixture([], { async workPage() {
    const index = count++
    await gates[index]?.promise
    return { total: 1, items: [item(index === 2 ? 'latest' : 'old', { workId: 'work' })], unavailable: [] }
  } })
  await dom.withMountedRoot(h.view(), async () => {
    for (const [i, gate] of gates.entries()) {
      await React.act(async () => h.docs.set(`${pluginId}/revision`, { generation: 'first', revision: 1, recent: [], executions: { revision: i + 1, recent: ['work'] } }))
      await React.act(async () => { gate.resolve() })
    }
    assert.equal(count, 3)
    assert.ok(h.row('latest'))
    assert.equal(h.calls.filter(a => a === 'topics').length, 1)
  })
})

test('execution changes invalidate matching related work without reloading topics or unrelated work', async () => {
  const h = fixture([item('related')])
  const publish = (revision: number, ...recent: string[]) => React.act(async () => {
    h.docs.set(`${pluginId}/revision`, { generation: 'first', revision: 1, recent: [], executions: { revision, recent } })
  })
  await dom.withMountedRoot(h.view(), async () => {
    await publish(1, 'other')
    assert.deepEqual(h.calls.toSorted(), ['topics', 'work'])
    await publish(3, 'related', 'other')
    assert.deepEqual(h.calls.toSorted(), ['topics', 'work', 'work'])
    await publish(80, 'other')
    assert.deepEqual(h.calls.toSorted(), ['topics', 'work', 'work', 'work'])
  })
})

test('an unrelated execution does not restart pagination, and a change on the last page refreshes the matching detail token', async () => {
  const gate = deferred()
  const offsets: number[] = []
  const h = fixture([], { async workPage(offset) {
    offsets.push(offset)
    if (offset) await gate.promise
    return { total: 2, items: [item(offset ? 'second' : 'first')], unavailable: [] }
  } })
  const publish = (revision: number, ...recent: string[]) => React.act(async () => {
    h.docs.set(`${pluginId}/revision`, { generation: 'first', revision: 1, recent: [], executions: { revision, recent } })
  })
  let token: number | undefined
  function Detail() {
    token = useExecutionRevision('second')
    return null
  }
  await dom.withMountedRoot(<>{h.view()}{h.wrap(<Detail />)}</>, async () => {
    const initial = token
    assert.deepEqual(offsets, [0, 1])
    await publish(1, 'unrelated')
    await React.act(async () => { gate.resolve() })
    assert.deepEqual(offsets, [0, 1])
    assert.equal(token, initial)
    await publish(2, 'second')
    assert.deepEqual(offsets, [0, 1, 0, 1])
    assert.notEqual(token, initial)
    assert.equal(h.calls.filter(a => a === 'topics').length, 1)
  })
})

test('related work loads scoped summaries without a global snapshot and keeps its details action', async () => {
  const work = item('Review layouts')
  const h = fixture([work], { coldSummaries: true, details: [request(work)] })
  await dom.withMountedRoot(h.view(), async ({ container }) => {
    assert.match(container.textContent!, /Loading/)
    assert.doesNotMatch(container.textContent!, /Conversation unavailable/)
    await h.publish([root, worker])
    assert.deepEqual(h.relations(), [{ conversationId: 2, updatedAt: 10, work: ref('Review layouts') }])
    await dom.actClick(h.outlet.querySelector('[aria-label^="Delegated #2"]'))
    assert.ok(document.querySelector('[role=dialog]'))
  })
})

test('a missing card action destination keeps details reachable without copying live text', async () => {
  const work = item('Testing layouts')
  const h = fixture([work], { details: [request(work)] })
  h.cardActions.clear()
  await dom.withMountedRoot(h.view(), async () => {
    assert.equal(h.outlet.textContent, '')
    await dom.actClick(h.outlet.querySelector('[aria-label="Work details"]'))
    assert.match(document.querySelector('[role=dialog]')!.textContent!, /Summary Testing layouts/)
  })
})

test('a completed assignment opens its details from the summary and keeps an action without a summary', async () => {
  const peer = { ...worker, status: 'done' as const, doing: undefined }
  for (const summary of ['Layout checked', undefined]) {
    const work = item('delivery', { title: peer.title, phase: 'completed', reportId: 'report', summary })
    const h = fixture([work], { peer, details: [request(work)] })
    await dom.withMountedRoot(h.view(), async () => {
      const actions = h.outlet.querySelectorAll('button')
      assert.equal(actions.length, 1)
      assert.equal(actions[0]!.textContent, summary ?? 'View result')
      if (summary) assert.equal(actions[0]!.getAttribute('aria-label'), `View result · ${summary}`)
      assert.deepEqual(h.calls.toSorted(), ['topics', 'work'])
      await dom.actClick(actions[0])
      assert.ok(document.querySelector('[role=dialog]'))
      assert.ok(h.calls.includes('work_detail'))
    })
  }
})

test('a verified report adds its result once, without copying the title or live activity', async () => {
  const work = item('delivery', { title: worker.title, phase: 'review', reportId: 'result', summary: 'Mobile layout passed', operations: ['accept'] })
  const h = fixture([work])
  await dom.withMountedRoot(h.view(), async () => {
    assert.doesNotMatch(h.outlet.textContent!, /Mobile layout passed|Testing layouts|Delegated|conv-2/)
    await h.update({ ...worker, status: 'done', doing: undefined })
    assert.equal(h.outlet.textContent!.match(/Mobile layout passed/g)?.length, 1)
    assert.match(h.outlet.textContent!, /Review result/)
    assert.doesNotMatch(h.outlet.textContent!, /Delegated|conv-2/)
    assert.equal(h.actions.childElementCount, 0)
  })
  const unverified = fixture([{ ...work, reportId: undefined }], { peer: { ...worker, status: 'done' } })
  await dom.withMountedRoot(unverified.view(), async () => {
    assert.doesNotMatch(unverified.outlet.textContent!, /Mobile layout passed|Review result/)
  })
})

test('only a unique current submission gets progress, even if another owner has a competing claim', async () => {
  const live = item('Live'), queued = item('Queue', { submissionId: 8 })
  const h = fixture([live, queued], { details: [request(live), request(queued)] })
  await dom.withMountedRoot(h.view(), async () => {
    const registrations = h.relations()
    assert.deepEqual(registrations, [live, queued].map(w => ({ conversationId: 2, updatedAt: 10, work: ref(w.workId) })))
    assert.equal(h.outlet.querySelectorAll('[role=article]').length, 1)
    assert.deepEqual(Array.from(h.row('Live').querySelectorAll('button'), b => b.textContent), ['Live', 'All 2 items'])
    assert.equal(h.actions.childElementCount, 0)
    assert.equal(h.row('Live').getAttribute('data-signal'), 'working')
    assert.doesNotMatch(h.outlet.textContent!, /Queue|Testing layouts/)
    await h.update({ ...worker, quiet: true, unread: true })
    assert.equal(h.row('Live').getAttribute('data-signal'), 'working')
    assert.doesNotMatch(h.outlet.innerHTML, /Testing layouts/)
    for (const change of [{ runSubmissionId: undefined }, { runSubmissionId: 99 }]) {
      await h.update({ ...worker, ...change })
      assert.doesNotMatch(h.outlet.textContent!, /Testing layouts/)
      assert.ok(!h.outlet.querySelector('[data-signal]'))
    }
    await h.update(worker)
    await React.act(async () => h.docs.set(`${pluginId}/tracking-index`, { work: [live, item('Other', { ownerConversationId: 4 })] }))
    assert.doesNotMatch(h.outlet.textContent!, /Testing layouts/)
    assert.ok(!h.outlet.querySelector('[data-signal]'))
    assert.ok(registrations === h.relations())
  })
})

test('one highlighted item keeps the two directions together and transferred work separate', async () => {
  const live = item('Active', { title: '核对显示，' + '其他工作要求。'.repeat(8) })
  const incoming = item('Incoming', { sourceConversationId: 2, targetConversationId: 1, phase: 'completed' })
  const transfer = item('Transfer', { sourceConversationId: 4, phase: 'completed' })
  const h = fixture([incoming, transfer, live])
  await dom.withMountedRoot(h.view(), async () => {
    const row = h.row('核对显示')
    assert.equal(h.outlet.querySelectorAll('[role=article]').length, 1)
    assert.doesNotMatch(row.textContent!, /其他工作要求|Incoming|Transfer|Testing layouts|Working|Delegated/)
    await dom.actClick(buttonByText(row, '2 direct'))
    const dialog = document.querySelector('[role=dialog]')!
    assert.match(dialog.textContent!, /Incoming/)
    assert.match(dialog.textContent!, /其他工作要求/)
    assert.doesNotMatch(dialog.textContent!, /Transfer/)
    await dom.actClick(dialog.querySelector('[aria-label="Close"]'))
    await dom.actClick(buttonByText(row, '1 taken over'))
    const transfers = document.querySelector('[role=dialog]')!
    assert.match(transfers.textContent!, /Transfer/)
    assert.doesNotMatch(transfers.textContent!, /Incoming|其他工作要求/)
    assert.deepEqual(h.calls.toSorted(), ['topics', 'work'])
  })
})

test('only the exact host approval replaces the action for a matching title', async () => {
  const ask = { conversationId: 2, askId: 'approve' }
  const h = fixture([item('request', { title: worker.title, phase: 'waiting', ask })])
  h.asks.set(2, [{ id: ask.askId, conversationId: 2, kind: 'approval', title: 'Allow change?', status: 'pending', createdAt: 51, inputSchema: {}, initialValues: {} }])
  await dom.withMountedRoot(h.view('changes', new Map([['approve', 3]])), async ({ rerender }) => {
    assert.ok(buttonByText(h.outlet, 'Review approval'))
    assert.match(h.outlet.textContent!, /Allow change/)
    assert.equal(h.actions.childElementCount, 0)
    await rerender(h.view('changes', new Map([['approve', 2]])))
    assert.equal(h.outlet.childElementCount, 0)
    assert.ok(h.actions.querySelector('[aria-label="Work details"]'))
  })
})

test('duplicate submissions do not get the worker’s reminders, explicit runs and work facts remain distinct', async () => {
  const h = fixture([item('A'), item('B'), item('Background', { runIds: ['run'], hasRunningExecution: true }), item('Owner', { requiresUser: true }),
    item('Failure', { phase: 'blocked', executionFailed: true }), item('Notice', { notification: { id: 'retry', reason: 'amend', error: 'offline' } })])
  await dom.withMountedRoot(h.view(), async () => {
    await h.update({ ...worker, status: 'blocked', pendingAskCount: 1 })
    assert.deepEqual(Array.from(h.outlet.querySelectorAll('[data-signal]'), row => [row.getAttribute('aria-label'), row.getAttribute('data-signal')]),
      [['Failure', 'failed']])
    assert.match(h.row('Failure').textContent!, /2 need attention.*All 6 items/)
    assert.deepEqual(h.relations().map(row => row.work), [ref('A'), ref('B'), ref('Background'), { ...ref('Owner'), requiresUser: true },
      { ...ref('Failure'), executionFailed: true }, ref('Notice')])
  })
})

test('running work wins over unread results while an idle execution holds its place without a running signal', async () => {
  const peer = { ...worker, status: 'done' as const, unread: true, completionSeq: 5 }
  const unread = item('Unread', { phase: 'completed', completionSeq: 5 })
  for (const running of [true, false]) {
    const run = item('Swarm', { phase: 'review', runIds: ['group'], ...(running && { hasRunningExecution: true as const }) })
    const h = fixture([unread, run], { peer })
    await dom.withMountedRoot(h.view(), async () => {
      assert.equal(h.row(running ? 'Swarm' : 'Unread').getAttribute('data-signal'), running ? 'working' : 'done')
    })
  }
})

test('a receipt represents only the live unread sequence and never a later answer or a received request', async () => {
  const peer = { ...worker, status: 'done' as const, unread: true, completionSeq: 5 }
  const h = fixture([item('Old', { phase: 'completed', completionSeq: 4 }), item('New', { phase: 'completed', completionSeq: 5 }),
    item('Incoming', { sourceConversationId: 2, targetConversationId: 1, sourceEntryId: 42, phase: 'completed', completionSeq: 5 })], { peer })
  await dom.withMountedRoot(h.view(), async () => {
    assert.deepEqual(h.relations().map(r => r.completionSeq), [undefined, 5, undefined])
    assert.equal(h.relations()[2]?.source, true)
    assert.match(h.row('New').textContent!, /All 3 items/)
    assert.equal(h.row('New').getAttribute('data-signal'), 'done')
    assert.doesNotMatch(h.outlet.textContent!, /Old|Incoming/)
    for (const change of [{ unread: false }, { completionSeq: 6 }]) {
      await h.update({ ...peer, ...change })
      assert.ok(h.relations().every(r => !r.completionSeq))
      assert.ok(!h.outlet.querySelector('[data-signal]'))
    }
  })
})

test('cross-project work and discussion share no execution facts, only the named worker approval', async () => {
  const ask = { conversationId: 3, askId: 'ask' }
  const cross = { scope: undefined, sourceScope: scope, targetScope: second }
  const h = fixture([item('Remote', cross), item('Review', { ...cross, phase: 'waiting', ask })], {
    topics: [{ ...topic, targetScope: second }], byConversation: { 1: 'one', 2: 'two' },
  })
  h.facts.get().get = () => assert.fail('A restricted relation cannot read the other project’s activity')
  const approval: AskSpec = { id: ask.askId, conversationId: 3, kind: 'approval', title: 'Allow change?', status: 'pending', createdAt: 51, inputSchema: {}, initialValues: {} }
  h.asks.set(3, [{ ...approval, id: 'other', title: 'Another approval' }, approval])
  await dom.withMountedRoot(h.view(), async ({ rerender }) => {
    assert.deepEqual(h.relations(), [{ conversationId: 2, restricted: true, updatedAt: 5 },
      { conversationId: 2, restricted: true, updatedAt: 10, work: ref('Remote') },
      { conversationId: 2, restricted: true, updatedAt: 10, work: { ...ref('Review'), ask } }])
    assert.match(h.row('Review').textContent!, /Review approval.*Allow change/)
    assert.doesNotMatch(h.outlet.textContent!, /Another approval|Testing layouts/)
    await rerender(h.view('changes', new Map([['ask', 3]])))
    assert.doesNotMatch(h.outlet.textContent!, /Review approval|Allow change/)
    await rerender(h.view())
    await React.act(async () => h.asks.set(3, []))
    assert.deepEqual(h.relations()[2]?.work, ref('Review'))
    assert.ok(!h.outlet.querySelector('[data-signal]'))
    await React.act(async () => h.asks.set(3, [approval]))
    assert.equal(h.row('Review').getAttribute('data-signal'), 'blocked')
    await h.update(makeConversationSummary({ id: 3, parentConversationId: 4 }))
    assert.doesNotMatch(h.outlet.textContent!, /Review approval|Allow change/)
    assert.deepEqual(h.relations()[2]?.work, ref('Review'))
  })
})

test('an owner outside the original project and an unverified directory cannot observe the worker execution', async () => {
  const handoff = item('Handoff', { sourceConversationId: 4 })
  for (const h of [fixture([handoff], { byConversation: { 2: 'one', 4: 'one' } }),
    fixture([item('Direct', { scope: undefined })], { noDirectory: true })]) {
    await dom.withMountedRoot(h.view(), async () => {
      assert.deepEqual(h.relations().map(r => [r.conversationId, 'restricted' in r && r.restricted]), [[2, true]])
      assert.doesNotMatch(h.outlet.textContent!, /Testing layouts/)
      assert.ok(!h.outlet.querySelector('[data-signal]'))
    })
  }
})

test('inline discussion reflects host facts and changes keeps the conclusion without duplicating tree state', async () => {
  const h = fixture([], { topics: [{ ...topic, targetScope: scope, conclusion: { text: 'Decision', remembered: false, createdAt: 10 } }] })
  await dom.withMountedRoot(h.view('inline'), async ({ container, rerender }) => {
    assert.match(container.textContent!, /Decision/)
    assert.doesNotMatch(container.textContent!, /Testing layouts/)
    await React.act(async () => { h.facts.set(new Map([[2, { ...quiet, hasRunning: true }]])) })
    assert.match(container.textContent!, /Testing layouts/)
    assert.ok(container.querySelector('[data-tone=working]'))
    await h.update({ ...worker, quiet: true })
    assert.ok(container.querySelector('[data-tone=working]'))
    assert.doesNotMatch(container.innerHTML, /Testing layouts/)
    await rerender(h.view())
    assert.deepEqual(h.relations(), [{ conversationId: 2, updatedAt: 10 }])
    assert.match(h.outlet.textContent!, /Decision/)
    assert.doesNotMatch(h.outlet.textContent!, /Testing layouts/)
  })
})


test('header checks accepted receipts against the worker and deduplicates verified peers without loading work', async () => {
  const peer = { ...worker, status: 'done' as const, unread: true, completionSeq: 5 }
  const h = fixture([], { peer, topics: [topic, { ...topic, targetScope: scope }] })
  h.docs.set(`${pluginId}/tracking-index`, { completions: { 1: [[2, 4], [2, 5]] } })
  await dom.withMountedRoot(h.view('header'), async () => {
    assert.deepEqual(h.header(), { related: [2], completions: [[2, 5]] })
    await h.update({ ...peer, completionSeq: 6 })
    assert.deepEqual(h.header(), { related: [2], completions: [] })
    await h.update({ ...peer, tags: ['helmx:archived'] })
    assert.deepEqual(h.header(), { related: [], completions: [] })
  })
})

test('a matched dispatch shows only a current execution child and releases it on loss of the submission', async () => {
  const live = item('Live')
  const h = fixture([live], { details: [request(live)] })
  h.facts.set(new Map([[2, { ...quiet, hasError: true, targets: [
    { conversationId: 2, reason: 'blocked', since: 55 },
    { conversationId: 3, reason: 'question', askId: 'old', since: 45 },
    { conversationId: 3, reason: 'error', since: 51 },
  ] }]]))
  await h.update(makeConversationSummary({ id: 3, parentConversationId: 2, status: 'error', lastError: 'Device unavailable' }))
  await dom.withMountedRoot(h.view(), async () => {
    assert.equal(h.row('Live').getAttribute('data-signal'), 'failed')
    assert.match(h.row('Live').textContent!, /View reason.*Device unavailable/)
    assert.deepEqual(h.relations()[0]?.work, ref('Live'))
    await h.update({ ...worker, runSubmissionId: undefined })
    assert.ok(!h.row('Live').hasAttribute('data-signal'))
    assert.doesNotMatch(h.outlet.textContent!, /Testing layouts|Device unavailable/)
  })
})
