import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createKeyedReactivePort, createProxyMock, createReactivePort, deferred, makeConversationSummary } from '@helmx/test-kit'
import { buttonByText, createReactDomHarness, ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { ConversationAttentionContext, PluginClientContext, PluginClientHostContext, type ConversationAttention, type PluginClientHostPort } from '@helmx/plugin-client'
import type { AskSpec, ConversationRelation, ConversationSummary, DraftScope, PluginClientContext as Context } from '@helmx/protocol/browser'
import type { DiscussionTopic } from '../src/collaboration/client/topic-model.ts'
import type { Message } from '../src/collaboration/message-contracts.ts'
import type { HandoffCandidatePage } from '../src/collaboration/handoff-candidates.ts'

ensureHappyDom()
const { MessageHistory } = await import('../src/collaboration/client/history.tsx')
const { CollaborationMessage } = await import('../src/collaboration/client/timeline.tsx')
const { TopicView } = await import('../src/collaboration/client/topics.tsx')
const { MessageHandoff } = await import('../src/collaboration/client/handoff.tsx')
const dom = createReactDomHarness({ react: React, act: fn => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => resetHappyDom())

const pluginId = 'builtin:collaboration'
const scope = { pluginId: 'test:groups', id: 'one' }
const second = { ...scope, id: 'two' }
const root = makeConversationSummary({ id: 1 })
const worker = makeConversationSummary({ id: 2, status: 'working', runSubmissionIds: [7], runStartedAt: 50, doing: 'Testing layouts' })
const quiet: ConversationAttention = { targets: [], hasError: false, hasRunning: false, hasUnread: false, hasWaiting: false }
const topic: DiscussionTopic = { sourceConversationId: 1, targetConversationId: 2, scope, createdAt: 5, canRemember: true }
const request = (text: string): Message => ({
  messageId: 'a'.repeat(32), rootMessageId: 'a'.repeat(32), sourceConversationId: 1, targetConversationId: 2,
  replyConversationId: 1, intent: 'request', text, requireReply: true, delivery: 'delivered', waiting: true, createdAt: 1,
})

type CandidateQuery = { currentOwnerId?: number; candidateId?: number; q?: string; after?: HandoffCandidatePage['next'] }
function fixture(items: ConversationRelation[], options: {
  messages?: Message[]
  topics?: DiscussionTopic[]; byConversation?: Record<number, string>; peer?: ConversationSummary; noDirectory?: boolean; coldSummaries?: boolean
  ownerCandidates?: (query: CandidateQuery) => HandoffCandidatePage | Promise<HandoffCandidatePage>
} = {}) {
  const conversations = createReactivePort(options.coldSummaries ? [] : [root, options.peer ?? worker, makeConversationSummary({ id: 3, parentConversationId: 2 })])
  const empty: ConversationSummary[] = []
  const docs = createKeyedReactivePort<string, unknown>([
    [`${pluginId}/revision`, { generation: 'first', revision: 1, recent: [] }],
    [`${pluginId}/scope-directory`, options.noDirectory ? null : { pluginId: scope.pluginId, doc: 'directory' }],
    [`${scope.pluginId}/directory`, { revision: 1, groups: [{ id: 'one', label: 'Design' }, { id: 'two', label: 'Mobile' }], byConversation: options.byConversation ?? { 1: 'one', 2: 'one' } }],
  ])
  const asks = createKeyedReactivePort<number, AskSpec[]>()
  const summaryState = new WeakMap<ConversationSummary, { summary: ConversationSummary }>()
  const host = createProxyMock<PluginClientHostPort>({
    getAuthenticated: () => true,
    markdown: { view: ({ text }: { text: string }) => <article>{text}</article>, codeBlock: () => null },
    getConversationWorkingSet: options.coldSummaries ? () => empty : conversations.get,
    subscribeConversationWorkingSet: options.coldSummaries ? () => assert.fail('Related conversations must subscribe by conversation ID') : conversations.subscribe,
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
  const opened: unknown[] = []
  const ctx = createProxyMock<Context>({ pluginId, locale: 'en', conversationId: 1, openArtifact: (...args: Parameters<Context['openArtifact']>) => { opened.push(args) }, callAction: async (id: string, input: unknown) => {
    calls.push(id)
    if (id === 'artifacts') return { items: [], total: 0 }
    if (id === 'topics') return { topics: options.topics ?? [] }
    if (id === 'relations') return { items }
    if (id === 'messages') return { items: options.messages ?? [{ ...request('Review this change'), attachments: ['recipient-file'] }], total: 1, unavailable: [] }
    if (id === 'handoff_candidates' && options.ownerCandidates) return options.ownerCandidates(input as CandidateQuery)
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
  return { view, wrap, row, outlet, actions, cardActions, calls, opened, docs, asks, facts, relations: () => relations, header: () => ({ related, completions }),
    publish: (summaries: ConversationSummary[]) => React.act(async () => { conversations.set(summaries) }),
    update: (peer: ConversationSummary) => React.act(async () => { conversations.set(rows => rows.map(row => row.id === peer.id ? peer : row)) }) }
}

test('handoff loads on demand and verifies a renamed candidate by ID while live summaries and the directory lag', async () => {
  const next = { pinned: false, cursor: 'page-two', revision: 'first' }
  const stale = makeConversationSummary({ id: 6, title: 'Old reviewer name', ownedBy: 'human', hasGroupMembership: true })
  let linked = { id: stale.id, title: 'Renamed reviewer', profileId: stale.profileId, scope: second, projectLabel: 'Mobile' }
  const searches: CandidateQuery[] = []
  const submitted: Array<[number, DraftScope | null]> = []
  const latePage = deferred<HandoffCandidatePage>()
  const firstVerification = deferred<HandoffCandidatePage>()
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
  const task = request('Review pending')
  const noop = () => {}
  await dom.withMountedRoot(h.wrap(<MessageHandoff task={task} pending={false} clearError={noop} close={noop}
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
  await dom.withMountedRoot(h.wrap(<MessageHandoff task={request('Review')} pending={false} clearError={noop} close={noop} submit={noop} />), async ({ host }) => {
    await dom.actClick(host.querySelector('button[aria-label="New owner"]'))
    assert.match(document.querySelector('[role=option]')?.textContent ?? '', /Previous first page/)
    await dom.actClick(buttonByText(document.body, 'Load more conversations'))
    assert.deepEqual([...document.querySelectorAll('[role=option]')].map(row => row.textContent), ['#5 · Moved before the cursor · assistant · Independent'])
  })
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

test('header merges discussion and message peers without loading message bodies or leaking restricted peers', async () => {
  const h = fixture([{ conversationId: 2, updatedAt: 6 }, { conversationId: 8, restricted: true, updatedAt: 5 }], { topics: [topic] })
  await dom.withMountedRoot(h.view('header'), async () => {
    assert.deepEqual(h.header(), { related: [2], completions: [] })
    assert.deepEqual(h.calls.toSorted(), ['relations', 'topics'])
  })
})

test('协作时间线按公开消息 ID 打开详情，隐藏投递协议与无关回复', async () => {
  const report: Message = { ...request('Verified result'), intent: 'result', sourceConversationId: 2, targetConversationId: 1, waiting: false, requireReply: false }
  const other = { ...report, messageId: 'b'.repeat(32), text: 'Not selected' }
  const h = fixture([], { messages: [other, report] })
  const render = (ids: string[]) => h.wrap(<CollaborationMessage conversationId={1} entry={{ kind: 'pi.assistant', id: 3,
    replySource: { label: 'Reply', detail: { renderer: 'collaboration:reply', ids, summary: 'Verify build' } } }} />)
  await dom.withMountedRoot(render([report.messageId]), async ({ host }) => {
    assert.deepEqual(h.calls, [])
    assert.match(host.textContent!, /Collaboration reply.*Verify build/)
    await dom.actClick(host.querySelector('button'))
    assert.deepEqual(h.calls, ['messages'])
    assert.match(document.body.textContent!, /Verified result/)
    assert.doesNotMatch(document.body.textContent!, /Not selected/)
    assert.ok(buttonByText(document.body, 'Source #2'))
  })
  await dom.withMountedRoot(render([report.messageId, other.messageId]), async ({ host }) => {
    await dom.actClick(host.querySelector('button'))
    assert.match(document.body.textContent!, /Verified result.*Not selected/)
  })
  await dom.withMountedRoot(h.wrap(<CollaborationMessage conversationId={2} entry={{ kind: 'helmx.input', id: 4,
    data: { text: '[request from #1, message abc]', meta: { requireReply: true, sourceConversationId: 1, summary: 'Review build' } } }} />), async ({ host }) => {
    assert.match(host.textContent!, /Assignment.*Review build.*#1/)
    assert.doesNotMatch(host.textContent!, /request from/)
  })
})

test('history opens the exact message on demand with independent reply and handoff controls', async () => {
  const h = fixture([])
  await dom.withMountedRoot(h.wrap(<MessageHistory targetConversationId={1} />), async ({ host }) => {
    assert.deepEqual(h.calls, ['messages'])
    await dom.actClick(buttonByText(host, 'Review this change'))
    assert.deepEqual(h.calls, ['messages', 'messages'])
    assert.ok(buttonByText(host, 'Stop waiting'))
    assert.ok(buttonByText(host, 'Hand off'))
    assert.ok(buttonByText(host, 'Source #1'))
    assert.ok(buttonByText(host, 'Recipient #2'))
    await dom.actClick(buttonByText(host, 'recipient-file'))
    assert.deepEqual(h.opened, [['recipient-file', { conversationId: 2, mode: 'modal' }]])
  })
})
