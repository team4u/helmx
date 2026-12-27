import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { ConversationAttentionContext, type ConversationAttention } from '@helmx/plugin-client'
import { UiStateProvider } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeAsk, makeConversation, makeConversationDetail } from './helpers/fixtures.js'

ensureHappyDom()
type Anchors = { entryIds: readonly number[]; callIds: readonly string[] }
let View: ComponentType<Partial<Anchors> & {
  conversation: ConversationSummary; mode: 'map' | 'header' | 'inline'; mobile: boolean; isSplit: boolean; onBack: () => void
  registerAnchors?: (anchors: Anchors) => () => void
}>
beforeAll(async () => { View = (await loadCollaborationClient('topics.tsx')).TopicView as typeof View })
beforeEach(() => resetHappyDom())
const root = makeConversation(1, { title: 'First question' })
const props = { conversation: root, mobile: false, isSplit: false, onBack() {} }
const scope = { pluginId: 'builtin:groups', id: 'alpha' }
const directory = { revision: 1, groups: [{ id: 'alpha', label: 'Design' }], byConversation: { 1: 'alpha', 2: 'alpha', 3: 'alpha', 4: 'alpha', 5: 'alpha' } }
const topic = { sourceConversationId: 1, targetConversationId: 2, createdAt: 100, scope, canRemember: true }
const returned = { ...topic, sourceEntryId: 8, conclusion: { text: 'Tablet approved', entryId: 72, remembered: true, createdAt: 107 } }
const incoming = { ...topic, sourceConversationId: 3, targetConversationId: 1, sourceEntryId: 5 }
const task = { ...topic, revision: 1, ownerConversationId: 1, placement: 'inline', dispatchId: 'a'.repeat(32), text: 'Test the layout', reports: [], status: 'pending', submissionId: 15 }
function fixture(topics: object[], tasks: object[] = [], locale: 'en' | 'zh-CN' = 'zh-CN') {
  const state = { topics, tasks, replyDelay: undefined as Promise<void> | undefined, memoryFull: false,
    fullReply: undefined as string | undefined, fullTopics: undefined as object[] | undefined, fail: false, failIncoming: false,
    outgoingDelay: undefined as Promise<void> | undefined, incomingDelay: undefined as Promise<void> | undefined, delay: undefined as Promise<void> | undefined }
  let revision = 0
  const h = createBuiltinHostHarness({ pluginId, locale, conversationId: 1,
    conversations: [root, makeConversation(2, { title: 'Tablet', status: 'working', doing: 'Testing on iPad', runSubmissionId: 15, runStartedAt: 100 }),
      makeConversation(3, { title: 'Upstream' }), makeConversation(4, { title: 'Phone' }), makeConversation(5, { title: 'Desktop' })],
    docs: { revision: { generation: 'one', revision, recent: [] }, 'scope-directory': { pluginId: scope.pluginId, doc: 'groups' } },
    pluginDocs: { [`${scope.pluginId}/groups`]: directory },
    onAction: async (_, action, input) => {
      if (action === 'get') return makeConversationDetail(1, { entries: [{ id: 9, kind: 'pi.assistant', data: { truncated: true } }] })
      if (action === 'entry') {
        await state.replyDelay
        if (!state.fullReply) throw new Error('Reply unavailable')
        return { id: input.entryId, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: state.fullReply }] }] }
      }
      if (action === 'topics') {
        if (input.peerConversationId) return { topics: state.fullTopics ?? [] }
        const snapshot = state.topics
        await state.delay
        return { topics: snapshot }
      }
      if (action === 'work') {
        await state.incomingDelay
        if (state.failIncoming) throw new Error('Incoming unavailable')
        const items = state.tasks.map(row => {
          const d = row as Omit<typeof task, 'reports'> & { phase?: string; operations?: string[]; targetScope?: typeof scope; title?: string; ask?: object; local?: true; reports: { summary: string; reportId: string; createdAt: number }[] }
          const r = d.reports.at(-1)
          const phase = d.phase ?? ({ result: 'review', blocked: 'blocked', failed: 'blocked', closed: 'cancelled' }[d.status] ?? 'active')
          return { sourceConversationId: d.sourceConversationId, targetConversationId: d.targetConversationId, scope: d.scope, targetScope: d.targetScope,
            ownerConversationId: d.ownerConversationId, revision: d.revision, local: d.local, ask: d.ask, operations: d.operations, phase, workId: d.dispatchId,
            reportId: r?.reportId, next: d.ask ? 'user' : 'none', title: d.title ?? 'Work',
            summary: r?.summary ?? d.text, updatedAt: r?.createdAt ?? d.createdAt }
        })
        const offset = Number(input.offset ?? 0)
        return { total: items.length, items: items.slice(offset, offset + Number(input.limit)), unavailable: [] }
      }
      if (action === 'dispatches') {
        if (input.dispatchId) {
          const dispatches = state.tasks.filter(d => 'dispatchId' in d && d.dispatchId === input.dispatchId)
          return { total: dispatches.length, dispatches }
        }
        if (input.sourceConversationId) await state.outgoingDelay
        const offset = Number(input.offset ?? 0)
        return { total: state.tasks.length, dispatches: state.tasks.slice(offset, offset + Number(input.limit)) }
      }
      if (action === 'artifacts') return { total: 1, items: [{ artifact: { id: 'file1', name: 'Preview.html', conversationId: 2, mimeType: 'text/html', size: 35 } }] }
      assert.equal(action, 'bring_back')
      if (state.fail) throw new Error('connection lost')
      if (state.memoryFull && input.remember) throw Object.assign(new Error('Memory full'), { code: 'memory_limit_exceeded' })
      const selected = state.topics.find(row => 'sourceConversationId' in row && row.sourceConversationId === input.sourceConversationId)
      const result = { ...selected, conclusion: { text: input.text, remembered: input.remember, createdAt: 200, entryId: input.entryId } }
      state.topics = state.topics.map(row => row === selected ? result : row)
      return result
    },
  })
  h.port.conversationPane = ({ conversationId, entryId, staged }) =>
    <div data-reader={conversationId} data-active={staged} data-entry={entryId} />
  const nav = { active: false, canCompare: true, toggle() {}, openIfEmpty: () => false }
  h.port.workbenchNavigation = () => ({ getSnapshot: () => nav, subscribe: () => () => {} })
  const detail = makeConversationDetail(1, { entries: [
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Earlier reply' }] },
    { id: 6, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Latest reply' }, { type: 'thinking', text: 'Hidden' }] }] },
    { id: 7, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'Not a reply' }] }] },
  ] })
  h.port.getConversationDetail = id => id === 1 ? detail : undefined
  h.port.loadConversationDetail = () => assert.fail('No remote history loads')
  const revise = () => act(async () => h.publishDoc('revision', { generation: 'one', revision: ++revision, recent: [] }))
  return { ...h, state, revise }
}

test('header anchors and inline cards share reads, partition by call or entry and exclude rendered delegations', async () => {
  const h = fixture([returned, { ...topic, sourceCallId: 'c2', targetConversationId: 4 }, { ...topic, targetConversationId: 5 }, incoming],
    [{ ...task, sourceEntryId: 11 }, { ...task, dispatchId: 'manual', submissionId: 12, text: 'From editor' },
      { ...task, placement: undefined, dispatchId: 'other', text: 'Already rendered' }])
  const registered: Anchors[] = []
  let released = 0
  const registerAnchors = (anchors: Anchors) => { registered.push(anchors); return () => { released++ } }
  await h.withMount(<>
    <View {...props} mode="header" registerAnchors={registerAnchors} />
    <div id="entry"><View {...props} mode="inline" entryIds={[7, 8]} /></div>
    <div id="call"><View {...props} mode="inline" entryIds={[]} callIds={['c2']} /></div>
    <div id="manual"><View {...props} mode="inline" entryIds={[10, 11]} /></div>
    <div id="other"><View {...props} mode="inline" entryIds={[5]} /></div>
    <div id="tail"><View {...props} mode="inline" /></div>
  </>, async ({ container }) => {
    assert.deepEqual(registered, [{ entryIds: [8, 11], callIds: ['c2'] }])
    assert.deepEqual(h.logs.actions.map(a => a.actionId).sort(), ['dispatches', 'topics'])
    assert.match(container.querySelector('#entry')!.textContent!, /Testing on iPad/)
    assert.doesNotMatch(container.querySelector('#entry')!.textContent!, /Tablet approved|已记为项目约定/)
    assert.match(container.querySelector('#call')!.textContent!, /Phone.*独立讨论.*讨论详情/)
    assert.equal(container.querySelector('#other')!.textContent, '')
    const tail = container.querySelector('#tail')!
    assert.match(container.querySelector('#manual')!.textContent!, /已委托.*Testing on iPad/)
    assert.doesNotMatch(container.querySelector('#manual')!.textContent!, /Test the layout/)
    assert.match(tail.textContent!, /Desktop.*已委托.*From editor/)
    assert.equal([...container.querySelectorAll('button')].filter(button => button.textContent === '带回').length, 1)
    assert.doesNotMatch(tail.textContent!, /Tablet approved|Already rendered|Phone|Test the layout/)
    await actClick(buttonByText(container.querySelector('#entry')!, '讨论详情'))
    await actClick(buttonByText(dialog(), '查看原文'))
    assert.ok(dialog().querySelector('[data-reader="2"][data-entry="72"]'))
    assert.deepEqual(h.logs.splitScreens, [])
    await actClick(dialog().querySelector('[aria-label="在工作台打开"]'))
    await actClick(buttonByText(container.querySelector('#call')!, /Phone/))
    assert.ok(dialog().querySelector('[data-reader="4"]'))
    assert.equal(h.logs.actions.length, 3)
    await actClick(dialog().querySelector('[aria-label="打开会话"]'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:2?entry=72'])
    assert.deepEqual(h.logs.screens, ['conversation:4'])
    await h.revise()
    assert.equal(registered.length, 1)
    assert.equal(released, 0)
    assert.equal(h.logs.actions.length, 5)
  })
  assert.equal(released, 1)
})

test('map follows direct edges only, shows delivery separately from status and opens files on demand', async () => {
  const report = { ...task, kind: 'result', delivery: 'stored', reportId: 'r1', summary: 'Ready to ship', entryId: 83, createdAt: 120 }
  const h = fixture([returned, incoming, { ...topic, targetConversationId: 4 }, { ...topic, sourceConversationId: 4, targetConversationId: 5 }],
    [{ ...task, status: 'result', reports: [report] }], 'en')
  h.setConversationSummary(makeConversation(2, { title: 'Tablet', status: 'done' }))
  const previews: unknown[] = []
  h.port.openArtifactPreview = (...args) => previews.push(args)
  await h.withMount(<View {...props} mode="map" />, async ({ container }) => {
    assert.equal(container.querySelectorAll('article').length, 4)
    assert.match(container.textContent!, /First question.*Upstream.*Phone/)
    assert.match(container.textContent!, /Tablet approved.*Saved as a project decision/)
    assert.match(container.textContent!, /Ready to ship.*Report saved.*Awaiting review/)
    assert.doesNotMatch(container.textContent!, /Desktop/)
    assert.equal(h.logs.actions.length, 3)
    await actClick(buttonByText(container, /Upstream/))
    assert.ok(dialog().querySelector('[data-reader="3"]'))
    assert.deepEqual(h.logs.splitScreens, [])
    await actClick(dialog().querySelector('[aria-label="Open source"]'))
    await actClick(buttonByText(buttonByText(container, /Ready to ship/).closest('article')!, 'View result'))
    assert.match(dialog().textContent!, /Report saved.*Ready to ship.*Test the layout/)
    assert.ok(!dialog().querySelector('[data-reader]'))
    await actClick(buttonByText(document.body, /Preview.html/))
    assert.deepEqual(previews, [['file1', 2, undefined]])
    assert.deepEqual(h.logs.screens, ['conversation:3'])
  })
})

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const text = () => dialog().querySelector('textarea')!
async function select(index: number, part: string) {
  await actClick(dialog().querySelectorAll('[role="combobox"]')[index])
  await actClick([...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes(part)))
}

test('a scoped return keeps edits across dismissal and failures, retries with the same ID and links to the original', async () => {
  const h = fixture([incoming])
  h.state.fail = true
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    assert.equal(text().value, 'Latest reply')
    await select(1, 'Earlier reply')
    assert.equal(text().value, 'Earlier reply')
    await actType(text(), 'Reviewed answer')
    await actClick(dialog().querySelector('[role="checkbox"]'))
    await actClick(buttonByText(dialog(), '保留草稿'))
    await actClick(buttonByText(container, '带回'))
    assert.equal(text().value, 'Reviewed answer')
    await actClick(buttonByText(dialog(), '确认带回'))
    assert.match(dialog().textContent!, /connection lost/)
    assert.equal(text().value, 'Reviewed answer')
    h.state.fail = false
    await actClick(buttonByText(dialog(), '确认带回'))
    const writes = h.logs.actions.filter(a => a.actionId === 'bring_back').map(a => a.input)
    const requestId = writes[0]?.requestId
    assert.ok(requestId)
    assert.deepEqual(writes[0], { conversationId: 1, sourceConversationId: 3, scope, text: 'Reviewed answer', entryId: 4, remember: true, expectedCreatedAt: null, requestId })
    assert.deepEqual(writes[1], writes[0])
    await h.revise()
    await actClick(buttonByText(dialog(), '打开原会话'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:3?entry=5'])
    await actClick(buttonByText(container, '带回'))
    assert.equal(text().value, 'Reviewed answer')
    await actType(text(), 'New decision')
    await actClick(buttonByText(dialog(), '保存修订'))
    assert.equal(h.logs.actions.findLast(a => a.actionId === 'bring_back')?.input.expectedCreatedAt, 200)
  })
})

test('mobile keeps drafts per source and requires review before rebasing an edited conclusion', async () => {
  const other = { ...incoming, sourceConversationId: 4, canRemember: false }
  const h = fixture([incoming, other])
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" mobile /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    assert.ok(document.querySelector('.helmx-mobile-sheet'))
    await actType(text(), 'Draft one')
    await select(0, 'Phone')
    assert.ok(!dialog().querySelector('[role="checkbox"]'))
    assert.equal(text().value, 'Latest reply')
    await select(0, 'Upstream')
    assert.equal(text().value, 'Draft one')
    h.state.topics = [{ ...incoming, conclusion: returned.conclusion }, other]
    await h.revise()
    assert.match(dialog().textContent!, /Tablet approved/)
    assert.ok(buttonByText(dialog(), '保存修订').disabled)
    await actClick(buttonByText(dialog(), '用当前草稿修订'))
    await actClick(buttonByText(dialog(), '保存修订'))
    assert.equal(h.logs.actions.findLast(a => a.actionId === 'bring_back')?.input.expectedCreatedAt, 107)
  })
})

test('revise from the source with an explicit artifact, keeping the original decision opt-in separate', async () => {
  const h = fixture([returned])
  const detail = makeConversationDetail(2, { entries: [] })
  h.port.getConversationDetail = () => detail
  const preview: unknown[] = []
  h.port.openArtifactPreview = (...args) => preview.push(args)
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="inline" entryIds={[8]} /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '讨论详情'))
    await actClick(buttonByText(dialog(), '修订'))
    assert.equal(text().value, returned.conclusion.text)
    assert.equal(dialog().querySelector('[role="checkbox"]')?.getAttribute('aria-checked'), 'false')
    await actClick(buttonByText(dialog(), /预览/))
    assert.deepEqual(preview, [['file1', 2, undefined]])
    await actClick(dialog().querySelector('[aria-label="采用「Preview.html」"]'))
    assert.equal(text().value, returned.conclusion.text)
    await actType(text(), 'New tablet layout')
    await actClick(buttonByText(dialog(), '保存修订'))
    const write = h.logs.actions.findLast(a => a.actionId === 'bring_back')!.input
    assert.deepEqual(write, { requestId: write.requestId, conversationId: 2, sourceConversationId: 1, scope,
      text: 'New tablet layout', artifact: { id: 'file1', conversationId: 2 }, expectedCreatedAt: 107, entryId: 72, remember: false })
  })
})

test('do not prefill pre-reset or truncated replies, or silently drop a draft’s memory request', async () => {
  const h = fixture([incoming])
  const entries = [...h.port.getConversationDetail(1)!.entries,
    { id: 8, kind: 'pi.reset' }, { id: 10, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: 'Short…', truncated: true }] }] }]
  const detail = makeConversationDetail(1, { entries })
  h.port.getConversationDetail = () => detail
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    assert.equal(text().value, '')
    assert.match(dialog().textContent!, /Reply unavailable/)
    assert.ok(buttonByText(dialog(), '确认带回').disabled)
    await actType(text(), 'A new decision')
    await actClick(dialog().querySelector('[role="checkbox"]'))
    h.state.topics = [{ ...incoming, canRemember: false }]
    await h.revise()
    assert.ok(buttonByText(dialog(), '确认带回').disabled)
    assert.match(dialog().textContent!, /项目记忆不可用/)
    await actClick(dialog().querySelector('[role="checkbox"]'))
    assert.ok(!buttonByText(dialog(), '确认带回').disabled)
  })
})

test('membership changes remove stale links, dialogs and late results', async () => {
  const h = fixture([returned, incoming])
  const late = deferred<void>()
  await h.withMount(<><View {...props} mode="header" /><View {...props} mode="inline" entryIds={[8]} /></>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    await actType(text(), 'Private draft')
    h.state.delay = late.promise
    await h.revise()
    h.state.delay = undefined
    await act(async () => h.publishDoc('groups', { ...directory, revision: 2, byConversation: { 1: 'alpha' } }, scope.pluginId))
    assert.ok(!dialog())
    await act(async () => late.resolve())
    assert.doesNotMatch(document.body.textContent!, /Private draft|Upstream|Tablet approved|带回/)
  })
})

test('a single shared page walk registers older manual requests and deduplicates entry and call anchors', async () => {
  const history = Array.from({ length: 100 }, (_, i) => ({ ...task, placement: undefined, dispatchId: String(i) }))
  const h = fixture([returned, { ...topic, targetConversationId: 5, sourceEntryId: 8 },
    { ...topic, sourceCallId: 'same', targetConversationId: 4 }, { ...topic, sourceCallId: 'same', targetConversationId: 3 }],
    [...history, { ...task, sourceEntryId: 12 }])
  let anchors: Anchors | undefined
  await h.withMount(<>
    <View {...props} mode="header" registerAnchors={a => { anchors = a; return () => { anchors = undefined } }} />
    <View {...props} mode="inline" entryIds={[12]} />
    <View {...props} mode="inline" />
  </>, async ({ container }) => {
    assert.deepEqual(anchors, { entryIds: [8, 12], callIds: ['same'] })
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'dispatches').map(a => a.input.offset), [undefined, 100])
    assert.equal(container.textContent!.split('Testing on iPad').length, 2)
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 16, doing: 'Different task' }))
    assert.doesNotMatch(container.textContent!, /Different task/)
    assert.match(container.textContent!, /Test the layout/)
    assert.match(container.textContent!, /等待回报/)
  })
})

test('standalone manual text omits provenance, dismissal asks before closing and changing the draft gives a new request ID', async () => {
  const h = fixture([{ ...incoming, scope: null, canRemember: false }])
  h.publishDoc('scope-directory', null)
  h.state.fail = true
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    await select(1, '自行填写')
    await actType(text(), 'Manual draft')
    await actClick(dialog().querySelector('button[aria-label="Close"],button[aria-label="关闭"]'))
    const confirm = document.querySelector('[role="alertdialog"]')!
    await actClick(buttonByText(confirm, '继续编辑'))
    assert.equal(text().value, 'Manual draft')
    await actClick(buttonByText(dialog(), '确认带回'))
    await actType(text(), 'Edited manual draft')
    await actClick(buttonByText(dialog(), '确认带回'))
    const writes = h.logs.actions.filter(a => a.actionId === 'bring_back').map(a => a.input)
    assert.equal(writes.length, 2)
    assert.notEqual(writes[0]?.requestId, writes[1]?.requestId)
    assert.equal(writes[0]?.scope, null)
    assert.equal(writes[0]?.entryId, undefined)
    assert.equal(writes[0]?.remember, false)
  })
})

test('changing unrelated directory entries preserves the open editor, while logout disconnects it', async () => {
  const h = fixture([incoming])
  let signedIn = true
  const listeners = new Set<() => void>()
  h.port.getAuthenticated = () => signedIn
  h.port.subscribeAuthenticated = notify => { listeners.add(notify); return () => { listeners.delete(notify) } }
  await h.withMount(<View {...props} mode="header" />, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    await actType(text(), 'Keep editing')
    const editor = text()
    await act(async () => h.publishDoc('groups', { ...directory, revision: 2 }, scope.pluginId))
    assert.ok(text() === editor)
    assert.equal(text().value, 'Keep editing')
    await act(async () => { signedIn = false; listeners.forEach(notify => notify()) })
    assert.ok(!dialog())
    assert.equal(container.textContent, '')
  })
})

const quiet: ConversationAttention = { targets: [], hasRunning: false, hasWaiting: false, hasUnread: false, hasError: false, following: false }
const question: ConversationAttention = { ...quiet, hasWaiting: true, targets: [{ reason: 'question', since: 110, conversationId: 22, askId: 'ask' }] }
function mapView(facts?: ReadonlyMap<number, ConversationAttention>, mobile = false, onBack = props.onBack) {
  return <ConversationAttentionContext.Provider value={{ getSnapshot: () => facts, subscribe: () => () => {} }}>
    <View {...props} mode="map" mobile={mobile} onBack={onBack} />
  </ConversationAttentionContext.Provider>
}
function result(n: number, targetConversationId = 4, delivery = 'delivered') {
  const dispatchId = `task-${n}`
  return { ...task, targetConversationId, dispatchId, text: `[${n}]`, phase: 'completed', status: 'result', createdAt: 100 - n,
    reports: [{ scope, revision: 1, sourceConversationId: 1, dispatchId, targetConversationId, reportId: `report-${n}`, kind: 'result', summary: `Ready [${n}]`, delivery, createdAt: n }] }
}
const cards = (container: Element) => Array.from(container.querySelectorAll('article'),
  el => el.textContent!.match(/\[(\w+)\]/)?.[1] ?? el.getAttribute('aria-label'))

test('inline and map cards distinguish unread and read completions and keep delivery details off the card', async () => {
  const completed = result(1)
  const h = fixture([], [{ ...completed, reports: [{ ...completed.reports[0], recipientConversationId: 1 }] }])
  const peer = makeConversation(4, { title: 'Phone', status: 'done', unread: true })
  h.setConversationSummary(peer)
  await h.withMount(<>{mapView(new Map([[4, quiet]]))}<View {...props} mode="inline" /></>, async ({ container }) => {
    const rows = Array.from(container.querySelectorAll('article'))
    assert.equal(rows.length, 2)
    for (const row of rows) {
      assert.equal(row.querySelectorAll('button').length, 2)
      assert.match(row.textContent!, /Ready .*已完成/)
      assert.doesNotMatch(row.textContent!, /已送达|来源 #1|负责人 #1/)
      assert.ok(row.querySelector('[data-tone="done"]'))
      assert.match(buttonByText(row, '查看结果').getAttribute('aria-label')!, /未读完成/)
    }
    const action = buttonByText(rows[0]!, '查看结果')
    await actClick(action)
    assert.match(dialog().textContent!, /负责人 #1.*已送达 #1.*Ready/)
    await h.updateConversation({ ...peer, status: 'idle', unread: false })
    assert.ok(action.isConnected && dialog())
    for (const row of rows) {
      assert.match(row.textContent!, /已完成/)
      assert.ok(!row.querySelector('[data-tone="done"]'))
      assert.doesNotMatch(buttonByText(row, '查看结果').getAttribute('aria-label')!, /未读完成/)
    }
  })
})

test('a quiet discussion stays out of live work until the tree reports a visible run', async () => {
  const h = fixture([{ ...topic, targetConversationId: 3 }, topic, { ...topic, targetConversationId: 4 }], [], 'en')
  const wake = makeConversation(2, { title: 'Tablet', status: 'working', quiet: true, doing: 'Internal review' })
  h.setConversationSummary(wake)
  const view = (facts: ConversationAttention) => mapView(new Map([[2, facts], [3, quiet], [4, { ...quiet, hasRunning: true }]]))
  await h.withMount(view(quiet), async ({ container, rerender }) => {
    const tablet = () => buttonByText(container, /Tablet/).closest('article')!.textContent!
    assert.deepEqual(cards(container), ['Phone', 'Upstream', 'Tablet'])
    const light = () => buttonByText(container, /Tablet/).closest('article')!.querySelector('.helmx-status-light')?.getAttribute('data-tone')
    assert.match(tablet(), /Idle.*Discussion details/)
    assert.equal(light(), undefined)
    assert.doesNotMatch(tablet(), /Working|View progress|Internal review/)
    await rerender(view({ ...quiet, hasUnread: true }))
    assert.match(tablet(), /Unread child result/)
    assert.doesNotMatch(tablet(), /Idle|Internal review/)
    assert.equal(light(), 'done')
    await rerender(view({ ...quiet, hasRunning: true }))
    assert.match(tablet(), /Working.*Discussion details/)
    assert.equal(light(), 'background')
    assert.doesNotMatch(tablet(), /Internal review/)
    await rerender(view(quiet))
    await h.updateConversation({ ...wake, unread: true })
    assert.match(tablet(), /Turn complete/)
    assert.equal(light(), 'done')
    await h.updateConversation({ ...wake, pendingAskCount: 1 })
    assert.match(tablet(), /Waiting for input/)
    assert.equal(light(), 'blocked')
    await h.updateConversation({ ...wake, status: 'error', lastError: 'Failed to load' })
    assert.match(tablet(), /Failed to load.*Error/)
    assert.equal(light(), 'failed')
    assert.doesNotMatch(tablet(), /Internal review/)
  })
})

test('map ranks real questions, blockers, live work, open topics and results once all three reads finish', async () => {
  const h = fixture([{ ...topic, targetConversationId: 3 }, { ...topic, targetConversationId: 5 }, { ...topic, targetConversationId: 4 }], [
    result(9, 2), { ...task, dispatchId: 'old', text: '[old]', turnEnded: true },
    { ...task, dispatchId: 'other', text: '[other]', submissionId: 12 },
    { ...task, dispatchId: 'live', text: '[live]' }, { ...task, dispatchId: 'blocked', status: 'blocked', text: '[blocked]', targetConversationId: 3 },
    { ...task, dispatchId: 'failed', status: 'failed', text: '[failed]' },
    { ...task, sourceConversationId: 2, targetConversationId: 1, text: '[received]' },
    { ...task, dispatchId: 'late', sourceConversationId: 3, targetConversationId: 1, status: 'blocked', text: '[late]' },
  ])
  h.setConversationSummary(makeConversation(5, { title: 'Desktop', pendingAskCount: 1 }))
  h.setConversationSummary(makeConversation(2, { status: 'working', runSubmissionId: 15, runStartedAt: 100, doing: 'Running [live]' }))
  const late = deferred<void>()
  h.state.incomingDelay = late.promise
  const facts = new Map<number, ConversationAttention>([
    [2, { ...question, targets: [{ reason: 'question', since: 25, conversationId: 21, askId: 'old' }, ...question.targets] }], [3, quiet], [4, { ...quiet, hasRunning: true }],
    [5, { ...quiet, hasWaiting: true, targets: [{ reason: 'blocked', since: 105, conversationId: 5 }] }],
  ])
  await h.withMount(mapView(facts), async ({ container }) => {
    assert.doesNotMatch(container.textContent!, /项工作/)
    await act(async () => late.resolve())
    assert.deepEqual(cards(container),
      ['live', 'Desktop', 'blocked', 'failed', 'late', 'Phone', 'old', 'other', 'received', 'Upstream', '9'])
    assert.match(container.textContent!, /3 个关联话题 · 8 项工作/)
    assert.equal(h.logs.actions.length, 3)
  })
})

test('map folds only verified quiet outgoing results, by result time across topics and requests', async () => {
  const conclusion = { ...returned, targetConversationId: 5, conclusion: { ...returned.conclusion, text: '[decision]', createdAt: 6 } }
  const h = fixture([conclusion, { ...incoming, conclusion: { ...returned.conclusion, text: '[source]', createdAt: 1 } }], [
    result(7), result(2), result(5), result(3), result(10, 4, 'stored'), result(11, 4, 'pending'),
    { ...result(12), phase: 'cancelled', status: 'closed' }, { ...result(13), phase: 'blocked', status: 'failed' }, { ...task, targetConversationId: 4, text: '[pending]' },
    { ...result(14), sourceConversationId: 3, targetConversationId: 1 }, { ...result(15, 2), scope: undefined },
  ])
  h.publishDoc('groups', { ...directory, byConversation: { ...directory.byConversation, 2: 'beta' },
    groups: [...directory.groups, { id: 'beta', label: 'Other' }] }, scope.pluginId)
  const facts = new Map([[3, quiet], [4, quiet], [5, quiet]])
  const get = facts.get.bind(facts)
  facts.get = id => { assert.notEqual(id, 2, 'direct requests never read peer activity'); return get(id) }
  await h.withMount(mapView(facts, true), async ({ container }) => {
    assert.match(container.textContent!, /2 个关联话题 · 已带回 2 条结论 · 11 项工作/)
    assert.deepEqual(cards(container).sort(), ['10', '11', '12', '13', '14', '15', '5', '7', 'decision', 'pending', 'source'])
    const toggle = buttonByText(container, '展开较早的结果 · 2')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    await actClick(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.deepEqual(cards(container).slice(-6), ['7', 'decision', '5', 'source', '3', '2'])
    await actClick(buttonByText(container, /收起较早的结果/))
    assert.equal(cards(container).length, 11)
  })
})

test('an independent map reveals activity and revisions permanently, preserves card identity and recounts on explicit collapse', async () => {
  const conclusion = { ...returned, scope: null, targetConversationId: 5, conclusion: { ...returned.conclusion, text: '[old]', createdAt: 1 } }
  const requests = [3, 2, 6, 5, 4].map(n => ({ ...result(n, n === 2 ? 3 : 4), scope: undefined, independent: true }))
  const h = fixture([conclusion], requests, 'en')
  h.publishDoc('groups', { ...directory, byConversation: {} }, scope.pluginId)
  const facts = new Map([[3, quiet], [4, quiet], [5, quiet]])
  await h.withMount(mapView(facts), async ({ container, rerender }) => {
    assert.deepEqual(cards(container), ['6', '5', '4'])
    const focused = buttonByText(container, /\[5\]/)
    focused.focus()
    await rerender(mapView(new Map(facts).set(3, { ...quiet, hasUnread: true })))
    await rerender(mapView(facts))
    assert.deepEqual(cards(container), ['6', '5', '4', '2'])
    assert.ok(document.activeElement === focused)
    h.state.topics = [{ ...conclusion, conclusion: { ...conclusion.conclusion, text: '[updated]', createdAt: 8 } }]
    h.state.tasks = requests.toReversed()
    const pending = deferred<void>()
    h.state.delay = pending.promise
    await h.revise()
    assert.match(container.textContent!, /Related topics: 1 · Conclusions: 1 · Work: 5/)
    assert.ok(document.activeElement === focused)
    await act(async () => pending.resolve())
    assert.deepEqual(cards(container), ['6', '5', '4', '2', 'updated'])
    assert.ok(document.activeElement === focused)
    await actClick(buttonByText(container, /Show earlier results/))
    const older = buttonByText(container, /\[3\]/).closest('article')!
    await actClick(buttonByText(older, 'View result'))
    const opened = dialog()
    await rerender(mapView(new Map(facts).set(4, question)))
    await rerender(mapView(facts))
    assert.ok(dialog() === opened && older.isConnected)
    await actClick(buttonByText(dialog(), /Preview.html/))
    await actClick(buttonByText(container, /Hide earlier results/))
    assert.deepEqual(cards(container), ['6', '5', 'updated'])
    assert.ok(buttonByText(container, /\[5\]/) === focused)
  })
})

test('unknown or active trees stay visible and failed incoming reads never count as zero', async () => {
  const h = fixture([], [result(6), result(5), result(4), result(3, 3), result(2, 5), result(1, 2)])
  h.state.failIncoming = true
  h.setConversationSummary(makeConversation(2))
  const facts = new Map([[4, quiet], [3, { ...quiet, following: true }], [5, { ...quiet, hasError: true }]])
  await h.withMount(mapView(facts), async ({ container }) => {
    assert.match(container.textContent!, /Incoming unavailable/)
    assert.doesNotMatch(container.textContent!, /项工作|暂无关联/)
    h.state.failIncoming = false
    await actClick(buttonByText(container, '重试'))
    assert.match(container.textContent!, /6 项工作/)
    assert.equal(cards(container).length, 6)
  })
  await h.withMount(mapView(), ({ container }) => assert.equal(cards(container).length, 6))
})

test('map keeps an expanded conclusion editor and shows new results without disturbing the existing order', async () => {
  const conclusion = { ...returned, targetConversationId: 5, conclusion: { ...returned.conclusion, text: '[old]', createdAt: 1 } }
  const h = fixture([conclusion], [result(3), result(4), result(2)])
  const detail = makeConversationDetail(5)
  h.port.getConversationDetail = () => detail
  const facts = new Map([[4, quiet], [5, quiet]])
  const view = (activity: ConversationAttention) => <UiStateProvider store={h.store.uiState}>{mapView(new Map(facts).set(5, activity))}</UiStateProvider>
  await h.withMount(view(quiet), async ({ container, rerender }) => {
    await actClick(buttonByText(container, '展开较早的结果 · 1'))
    await actClick(buttonByText(buttonByText(container, /\[old\]/).closest('article')!, '查看结果'))
    await actClick(buttonByText(dialog(), '修订'))
    const editor = text()
    await actType(editor, 'In progress')
    h.state.tasks = [result(7), ...h.state.tasks]
    await h.revise()
    await rerender(view({ ...quiet, hasRunning: true }))
    await rerender(view(quiet))
    assert.deepEqual(cards(container), ['4', '3', '2', 'old', '7'])
    assert.ok(text() === editor)
    assert.equal(editor.value, 'In progress')
  })
})

test('tree activity reveals quiet history immediately and equal result times retain source order', async () => {
  const sameTime = result(8)
  const h = fixture([], [result(6), result(7), { ...sameTime, reports: [{ ...sameTime.reports[0], createdAt: 7 }] },
    result(1, 3), result(2, 5), result(3, 2)])
  h.setConversationSummary(makeConversation(2))
  const facts = new Map([[2, quiet], [3, quiet], [4, quiet], [5, quiet]])
  await h.withMount(mapView(facts), async ({ container, rerender }) => {
    assert.deepEqual(cards(container), ['7', '8', '6'])
    await rerender(mapView(new Map(facts).set(3, { ...quiet, hasRunning: true })))
    assert.deepEqual(cards(container), ['7', '8', '6', '1'])
    await rerender(mapView(new Map(facts).set(2, question).set(5, { ...quiet, hasWaiting: true })))
    await rerender(mapView(facts))
    assert.deepEqual(cards(container), ['7', '8', '6', '1', '2', '3'])
    await actClick(buttonByText(container, /收起较早的结果/))
    assert.deepEqual(cards(container), ['7', '8', '6'])
    await rerender(mapView(new Map([...facts].filter(([id]) => id !== 4))))
    assert.deepEqual(cards(container), ['7', '8', '6'])
    await rerender(mapView())
    assert.deepEqual(cards(container), ['7', '8', '6'])
    await rerender(mapView(facts))
    assert.deepEqual(cards(container), ['7', '8', '6'])
    assert.equal(h.logs.actions.length, 3)
  })
})

test('only current outgoing records link a verified descendant ask and release it during a ledger refresh', async () => {
  const h = fixture([returned], [task, { ...task, dispatchId: 'older', submissionId: 9, text: 'Older' }])
  const facts = new Map<number, ConversationAttention>([[2, { ...question, targets: [
    { reason: 'question', since: 40, conversationId: 21, askId: 'earlier' }, ...question.targets,
  ] }]])
  h.setConversationSummary(makeConversation(21, { parentConversationId: 2, createdAt: 40 }))
  h.setConversationSummary(makeConversation(22, { parentConversationId: 2, createdAt: 110 }))
  const current = makeAsk({ id: 'ask', kind: 'question', conversationId: 22, createdAt: 111, inputSchema: {}, title: 'Which release?' })
  const earlier = makeAsk({ id: 'earlier', kind: 'question', conversationId: 21, createdAt: 120, inputSchema: {}, title: 'Previous question?' })
  h.store.updateLive(live => ({ ...live, pendingAsks: [earlier, makeAsk({ conversationId: 22 }), current] }))
  const jumps: unknown[] = []
  h.port.openTarget = (address, options) => jumps.push([address, options?.split, options?.askId])
  const gate = deferred<void>()
  await h.withMount(mapView(facts), async ({ container }) => {
    const discussion = buttonByText(container, /话题待答/).closest('article')!
    const request = buttonByText(container, /执行会话待答/).closest('article')!
    assert.match(discussion.textContent!, /Previous question.*话题待答/)
    assert.doesNotMatch(discussion.textContent!, /Tablet approved|Testing on iPad/)
    assert.doesNotMatch(request.textContent!, /Testing on iPad|Test the layout|Previous question/)
    assert.match(request.textContent!, /Which release.*执行会话待答/)
    assert.doesNotMatch(buttonByText(container, /Older/).closest('article')!.textContent!, /Which release|前往回答/)
    await actClick(buttonByText(discussion, '前往回答'))
    await actClick(buttonByText(request, '前往回答'))
    assert.deepEqual(jumps, [['conversation:21', true, 'earlier'], ['conversation:22', true, 'ask']])
    h.state.outgoingDelay = gate.promise
    h.state.tasks = [{ ...task, status: 'closed' }]
    await h.revise()
    assert.doesNotMatch(request.textContent!, /Which release|前往回答/)
    await act(async () => gate.resolve())
    assert.match(request.textContent!, /已取消/)
    assert.doesNotMatch(request.textContent!, /Which release|前往回答/)
    await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [makeAsk({ conversationId: 22 })] })))
    assert.doesNotMatch(discussion.textContent!, /Previous question|Which release|前往回答|前往审批/)
  })
})

test('removing one of four quiet results reveals the previously hidden third result', async () => {
  const h = fixture([], [result(4), result(3), result(2), result(1)])
  await h.withMount(mapView(new Map([[4, quiet]])), async ({ container }) => {
    assert.deepEqual(cards(container), ['4', '3', '2'])
    h.state.tasks = h.state.tasks.slice(1)
    await h.revise()
    assert.deepEqual(cards(container), ['3', '2', '1'])
    assert.doesNotMatch(container.textContent!, /较早的结果/)
  })
})

test('the single header action fetches only the selected full reply and returns long text without editing', async () => {
  const h = fixture([incoming])
  const long = '完整回答\n' + '分段验证。'.repeat(10000) + '\n结尾'
  h.state.fullReply = long
  const detail = makeConversationDetail(1, { entries: [
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Earlier reply' }] },
    { id: 6, kind: 'pi.assistant', data: { truncated: true }, model: [{ role: 'assistant', content: [{ type: 'text', text: '预览…', truncated: true }] }] },
  ] })
  h.port.getConversationDetail = () => detail
  await h.withMount(<UiStateProvider store={h.store.uiState}>
    <View {...props} mode="header" mobile /><View {...props} mode="inline" mobile /><View {...props} mode="map" mobile />
  </UiStateProvider>, async ({ container }) => {
    assert.equal([...container.querySelectorAll('button')].filter(b => b.textContent === '带回').length, 1)
    assert.equal(h.logs.actions.filter(a => a.actionId === 'entry').length, 0)
    await actClick(buttonByText(container, '带回'))
    assert.ok(text().value === long)
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'entry').map(a => [a.pluginId, a.input]),
      [['core:conversations', { conversationId: 1, entryId: 6 }]])
    await actClick(buttonByText(dialog(), '确认带回'))
    const saved = h.logs.actions.find(a => a.actionId === 'bring_back')?.input
    assert.ok(saved?.text === long)
    assert.equal(saved.entryId, 6)
    assert.equal(saved.remember, false)
  })
})

test('the source card loads a long conclusion only for artifacts or revision and never submits a preview', async () => {
  const preview = { ...returned, conclusion: { ...returned.conclusion, text: '结论开头…', truncated: true } }
  const full = '结论开头' + '完整内容'.repeat(5000) + '最终结论'
  const h = fixture([preview])
  h.setConversationSummary(makeConversation(2, { status: 'done' }))
  h.state.fullTopics = [{ ...returned, conclusion: { ...returned.conclusion, text: full } }]
  const detail = makeConversationDetail(2)
  h.port.getConversationDetail = () => detail
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="inline" entryIds={[8]} /></UiStateProvider>, async ({ container }) => {
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'topics').map(a => a.input), [{ conversationId: 1, preview: true }])
    assert.match(container.textContent!, /结论开头…/)
    await actClick(buttonByText(container, '查看结果'))
    assert.ok(dialog().textContent?.includes(full))
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    const latest = h.state.fullTopics
    h.state.fullTopics = [{ ...returned, conclusion: { ...returned.conclusion, createdAt: 108, text: 'Concurrent change' } }]
    await actClick(buttonByText(container, '查看结果'))
    await actClick(buttonByText(dialog(), '修订'))
    assert.equal(text().value, '')
    assert.ok(buttonByText(dialog(), '保存修订').disabled)
    assert.match(dialog().textContent!, /结论已变更或不可用/)
    h.state.fullTopics = latest
    await actClick(buttonByText(dialog(), '重试'))
    assert.ok(text().value === full)
    await actClick(buttonByText(dialog(), '保存修订'))
    assert.ok(h.logs.actions.find(a => a.actionId === 'bring_back')?.input.text === full)
  })
})

test('late originals cannot overwrite a hand-written draft or a newly selected answer', async () => {
  const h = fixture([incoming])
  const gate = deferred<void>()
  h.state.replyDelay = gate.promise
  h.state.fullReply = 'Long report'.repeat(1200)
  const oldPage = makeConversationDetail(1, { newerCursor: 'newer', entries: [
    { id: 4, kind: 'pi.assistant', model: [{ role: 'assistant', content: 'Earlier reply' }] },
  ] })
  h.port.getConversationDetail = () => oldPage
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    assert.equal(text().value, '')
    assert.equal(h.logs.actions.filter(a => a.actionId === 'entry').length, 1)
    await select(1, 'Earlier reply')
    assert.equal(text().value, 'Earlier reply')
    await actType(text(), 'My draft')
    await act(async () => gate.resolve())
    assert.equal(text().value, 'My draft')
    await select(1, '#9')
    await actClick(buttonByText(document.body, '替换'))
    assert.ok(text().value === h.state.fullReply)
    h.state.memoryFull = true
    await actClick(dialog().querySelector('[role="checkbox"]'))
    await actClick(buttonByText(dialog(), '确认带回'))
    assert.match(dialog().textContent!, /项目记忆容量不足/)
    assert.ok(text().value === h.state.fullReply)
    await actClick(dialog().querySelector('[role="checkbox"]'))
    await actClick(buttonByText(dialog(), '确认带回'))
    const write = h.logs.actions.findLast(a => a.actionId === 'bring_back')?.input
    assert.ok(write?.text === h.state.fullReply && write.remember === false && write.entryId === 9)
  })
})

for (const mobile of [true, false]) test(`preview switches in place and leaves the source untouched on ${mobile ? 'mobile' : 'desktop'}`, async () => {
  const h = fixture([returned])
  await h.withMount(<View {...props} mobile={mobile} mode="map" />, async ({ container }) => {
    await actClick(buttonByText(container, /Tablet/))
    const window = dialog()
    assert.equal(window.classList.contains('helmx-mobile-sheet'), mobile)
    assert.match(window.textContent!, /Tablet.*进行中/)
    const reader = window.querySelector('[data-reader="2"][data-active="true"]')
    assert.ok(reader)
    assert.equal(h.logs.actions.filter(a => a.actionId === 'artifacts').length, 0)
    await actClick(buttonByText(window, '产物'))
    assert.ok(dialog() === window && reader.isConnected && reader.getAttribute('data-active') === 'false')
    assert.match(window.textContent!, /已记为项目约定.*Tablet approved.*Preview.html/)
    await actClick(buttonByText(window, '对话'))
    assert.ok(window.querySelector('[data-reader]') === reader && reader.getAttribute('data-active') === 'true')
    await actClick(window.querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    assert.ok(!dialog())
    assert.deepEqual(h.logs.screens, [])
    assert.deepEqual(h.logs.splitScreens, [])
    assert.deepEqual(h.logs.submissions, [])
    await actClick(buttonByText(container, /Tablet/))
    assert.ok(dialog())
    await act(async () => h.setConversationSummary(undefined, 2))
    assert.ok(!dialog())
  })
})

test('a child preview stays on the selected descendant across attention changes and closes permanently on lost lineage', async () => {
  const h = fixture([], [task])
  const child = makeConversation(22, { parentConversationId: 21, createdAt: 110, status: 'error', lastError: 'Offline' })
  h.setConversationSummary(makeConversation(21, { parentConversationId: 2, createdAt: 105 }))
  h.setConversationSummary(child)
  const original = new Map([[2, { ...quiet, hasError: true, targets: [{ reason: 'error' as const, since: 110, conversationId: 22 }] }]])
  await h.withMount(mapView(original), async ({ container, rerender }) => {
    await actClick(buttonByText(container, '查看原因'))
    const opened = dialog()
    assert.ok(opened.querySelector('[data-reader="22"]'))
    await rerender(mapView(new Map([[2, quiet]])))
    assert.ok(dialog() === opened)
    await rerender(mapView(new Map([[2, { ...question, targets: [{ reason: 'blocked', conversationId: 2, since: 112 }] }]])))
    assert.ok(dialog() === opened)
    await rerender(mapView())
    assert.ok(dialog() === opened)
    await rerender(mapView(original))
    await h.updateConversation(makeConversation(21, { parentConversationId: 3 }))
    assert.ok(!dialog())
    await h.updateConversation(makeConversation(21, { parentConversationId: 2 }))
    assert.ok(!dialog())
    await actClick(buttonByText(container, '查看原因'))
    await act(async () => h.setConversationSummary(undefined, 22))
    assert.ok(!dialog())
    await h.updateConversation(child)
    assert.ok(!dialog())
  })
})

test('a missing unrelated tree does not prevent the third most recent quiet result from moving up', async () => {
  const h = fixture([], [result(5), result(4), result(3), result(2), result(1, 3)])
  await h.withMount(mapView(new Map([[4, quiet]])), async ({ container }) => {
    assert.deepEqual(cards(container), ['5', '4', '3', '1'])
    h.state.tasks = h.state.tasks.slice(1)
    await h.revise()
    assert.deepEqual(cards(container), ['4', '3', '1', '2'])
  })
})

test('a new ledger generation and a failed page refresh do not erase folded results', async () => {
  const h = fixture([], [result(4), result(3), result(2), result(1)])
  await h.withMount(mapView(new Map([[4, quiet]])), async ({ container }) => {
    assert.deepEqual(cards(container), ['4', '3', '2'])
    const gate = deferred<void>()
    h.state.outgoingDelay = gate.promise
    await act(async () => h.publishDoc('revision', { generation: 'two', revision: 0, recent: [] }))
    await act(async () => gate.reject(new Error('Connection interrupted')))
    assert.match(container.textContent!, /Connection interrupted/)
    h.state.outgoingDelay = undefined
    await actClick(buttonByText(container, '重试'))
    assert.deepEqual(cards(container), ['4', '3', '2'])
  })
})


test('a blocker replaces the request text while a delivery failure and the full details stay accessible', async () => {
  const blocked = { ...result(8, 2, 'pending'), phase: 'blocked', status: 'blocked', text: 'Original task' }
  const report = { ...blocked.reports[0], kind: 'blocked', summary: 'No build slot', error: 'Recipient offline' }
  const h = fixture([], [{ ...blocked, reports: [report] }])
  await h.withMount(mapView(new Map([[2, quiet]])), async ({ container }) => {
    assert.match(container.textContent!, /No build slot.*待负责人排障/)
    assert.doesNotMatch(container.textContent!, /Original task|Testing on iPad|回报未送达/)
    assert.ok(!container.querySelector('.collab-state [data-tone="blocked"]'))
    await actClick(buttonByText(container, '查看原因'))
    assert.match(dialog().textContent!, /受阻原因.*No build slot.*负责人 #1.*Recipient offline.*Original task/)
  })
})

test('map merges local and delegated work by ID, keeping pending review visible and local details in the same pane', async () => {
  const local = { ...task, local: true, sourceEntryId: 8, targetConversationId: 1, title: '核对账单', text: '保留跨月退款', phase: 'paused' }
  const pending = { ...result(1), phase: 'review', title: '待复核的交付' }
  const h = fixture([], [local, pending, result(4), result(5), result(6), local])
  await h.withMount(mapView(new Map([[4, quiet]])), async ({ container }) => {
    assert.equal(container.querySelectorAll('article').length, 5)
    assert.match(container.textContent!, /5 项工作/)
    assert.match(container.textContent!, /核对账单.*本地工作.*已暂停/)
    assert.match(container.textContent!, /待复核的交付.*待验收/)
    assert.doesNotMatch(container.textContent!, /展开较早的结果/)
    await actClick(buttonByText(container, /核对账单/))
    assert.match(dialog().textContent!, /保留跨月退款/)
    assert.ok(!dialog().querySelector('[data-reader]'))
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('a standalone owner sees the original project request and follows only the exact current child ask', async () => {
  const routed = { ...task, sourceConversationId: 3, ownerConversationId: 1, title: '接手测试', phase: 'waiting',
    ask: { conversationId: 22, askId: 'current' } }
  const h = fixture([], [routed])
  h.publishDoc('groups', { ...directory, byConversation: { 2: 'alpha', 3: 'alpha' } }, scope.pluginId)
  h.setConversationSummary(makeConversation(22, { parentConversationId: 2 }))
  const ask = makeAsk({ conversationId: 22, kind: 'question', inputSchema: {}, id: 'current', title: 'Use the simulator?' })
  const other = makeAsk({ conversationId: 22, kind: 'question', inputSchema: {}, id: 'other', title: 'Other question?' })
  h.store.updateLive(s => ({ ...s, pendingAsks: [other, ask] }))
  const jumps: unknown[] = []
  h.port.openTarget = (target, options) => jumps.push([target, options?.askId])
  await h.withMount(mapView(), async ({ container }) => {
    assert.match(container.textContent!, /接手测试.*Use the simulator.*来源 #3 · 负责人 #1.*执行会话待答/)
    assert.doesNotMatch(container.textContent!, /Other question/)
    await actClick(buttonByText(container, '前往回答'))
    assert.deepEqual(jumps, [['conversation:22', 'current']])
    await h.updateConversation(makeConversation(22, { parentConversationId: 3 }))
    assert.doesNotMatch(container.textContent!, /前往回答|Use the simulator/)
    await h.updateConversation(makeConversation(22, { parentConversationId: 2 }))
    await act(async () => h.store.updateLive(s => ({ ...s, pendingAsks: [other] })))
    assert.doesNotMatch(container.textContent!, /前往回答|Other question|Use the simulator/)
    await actClick(buttonByText(container, '工作详情'))
    assert.match(dialog().textContent!, /#3 → #2.*负责人 #1.*Test the layout/)
    assert.equal(h.logs.actions.filter(a => a.input.dispatchId === routed.dispatchId).length, 1)
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    const report = { ...routed, reportId: 'review', kind: 'result', delivery: 'stored', summary: 'Check tablet' }
    h.state.tasks = [{ ...routed, status: 'result', phase: 'review', operations: ['accept'], reports: [report] }]
    await h.revise()
    await actClick(buttonByText(container, '查看结果并验收'))
    assert.match(dialog().textContent!, /验收通过.*Check tablet/)
    assert.equal(h.logs.actions.filter(a => a.input.dispatchId === routed.dispatchId).length, 2)
  })
})

test('inline and map cards use the exact cross-project approval and omit stored automatic notices after resolution', async () => {
  const targetScope = { ...scope, id: 'delivery' }
  const approval = makeAsk({ id: 'current', kind: 'approval', conversationId: 2, title: 'Allow quote?' })
  const automatic = { ...result(1).reports[0], revision: 1, kind: 'blocked', automaticAsk: true, delivery: 'stored' }
  const request = { ...task, scope: undefined, targetScope, phase: 'waiting', status: 'blocked',
    ask: { conversationId: 2, askId: approval.id }, reports: [automatic] }
  const h = fixture([], [request])
  h.publishDoc('groups', { ...directory, groups: [...directory.groups, { id: targetScope.id, label: 'Delivery' }],
    byConversation: { 1: 'alpha', 2: targetScope.id } }, scope.pluginId)
  h.store.updateLive(s => ({ ...s, pendingAsks: [makeAsk({ conversationId: 2, title: 'Unrelated' }), approval] }))
  const jumps: unknown[] = []
  h.port.openTarget = (route, options) => jumps.push([route, options?.askId])
  await h.withMount(<>{mapView()}<View {...props} mode="inline" /></>, async ({ container }) => {
    assert.equal(container.querySelectorAll('article').length, 2)
    for (const row of container.querySelectorAll('article')) {
      assert.match(row.textContent!, /Allow quote.*待审批/)
      assert.doesNotMatch(row.textContent!, /Unrelated|回报已保存|Testing on iPad/)
      await actClick(buttonByText(row, '前往审批'))
    }
    assert.deepEqual(jumps, [['conversation:2', 'current'], ['conversation:2', 'current']])
    h.state.tasks = [{ ...request, ask: undefined, phase: 'active', status: 'pending' }]
    await h.revise()
    assert.doesNotMatch(container.textContent!, /前往审批|Allow quote|回报已保存|发起了答复请求/)
  })
})

test('map labels personal cross-project links and work by verified destination and counts each work ID once', async () => {
  const targetScope = { ...scope, id: 'beta' }
  const cross = { ...task, scope: undefined, targetScope, title: 'Verify design', text: 'Review screens' }
  const h = fixture([{ ...topic, targetScope, canRemember: false }], [cross, cross,
    { ...cross, dispatchId: 'unrelated', title: 'Unrelated', sourceConversationId: 3, ownerConversationId: 3 },
    { ...cross, dispatchId: 'wrong', title: 'Other project', targetScope: scope }])
  const groups = [...directory.groups, { id: 'beta', label: 'Delivery' }]
  h.publishDoc('groups', { ...directory, groups, byConversation: { ...directory.byConversation, 2: 'beta' } }, scope.pluginId)
  await h.withMount(<View {...props} mode="map" />, async ({ container }) => {
    assert.match(container.textContent!, /1 个关联话题 · 1 项工作/)
    assert.match(container.textContent!, /Verify design.*项目 · Delivery/)
    assert.doesNotMatch(container.textContent!, /Unrelated|Other project|Testing on iPad/)
    assert.equal(container.querySelectorAll('article').length, 2)
    await act(async () => h.publishDoc('groups', { ...directory, revision: 2, byConversation: { 1: 'alpha' } }, scope.pluginId))
    assert.equal(container.querySelectorAll('article').length, 0)
    await act(async () => h.publishDoc('groups', { ...directory, revision: 3 }, scope.pluginId))
    assert.equal(container.querySelectorAll('article').length, 1)
    assert.match(container.textContent!, /Other project.*项目 · Design/)
  })
})

test('a project topic from a standalone assistant offers an explicit return with the exact destination and no memory option', async () => {
  const h = fixture([{ ...incoming, scope: null, targetScope: scope, canRemember: false }])
  h.publishDoc('groups', { ...directory, byConversation: { 1: 'alpha' } }, scope.pluginId)
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    assert.ok(!dialog().querySelector('[role="checkbox"]'))
    await actType(text(), 'Explicit conclusion')
    await actClick(buttonByText(dialog(), '确认带回'))
    const write = h.logs.actions.find(a => a.actionId === 'bring_back')!.input
    assert.deepEqual([write.scope, write.targetScope, write.remember, write.text], [null, scope, false, 'Explicit conclusion'])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('progress opens the worker, while review opens the current evidence and keeps source navigation in details', async () => {
  const h = fixture([], [{ ...task, sourceEntryId: 12 }])
  let back = 0
  await h.withMount(mapView(new Map([[2, quiet]]), true, () => { back++ }), async ({ container }) => {
    const card = container.querySelector('article')!
    assert.match(card.textContent!, /已委托 #2.*Testing on iPad.*进行中/)
    assert.doesNotMatch(card.textContent!, /产物|原问题|查看原文|预览|来源 #1|负责人 #1/)
    await actClick(buttonByText(card, 'Testing on iPad'))
    assert.ok(dialog().querySelector('[data-reader="2"][data-active="true"]'))
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    const report = { ...task, reportId: 'report', kind: 'result', entryId: 83, delivery: 'delivered', summary: 'Tablet OK',
      evidence: [{ conversationId: 2, entryId: 71 }] }
    const review = { ...task, sourceEntryId: 12, phase: 'review', status: 'result', operations: ['amend', 'accept'], reports: [report] }
    h.state.tasks = [review]
    await h.revise()
    assert.match(card.textContent!, /Tablet OK.*待验收/)
    assert.doesNotMatch(card.textContent!, /查看进展|原问题|验收通过|查看原文/)
    await actClick(buttonByText(card, '查看结果并验收'))
    assert.match(dialog().textContent!, /验收通过.*Tablet OK.*查看原文.*证据 #2 · 消息 71.*原问题/)
    assert.ok(!dialog().querySelector('[data-reader]'))
    await actClick(buttonByText(dialog(), '查看原文'))
    assert.ok(dialog().querySelector('[data-reader="2"][data-entry="83"]'))
    await actClick(buttonByText(dialog(), '产物'))
    await actClick(buttonByText(dialog(), '原问题'))
    assert.equal(back, 1)
    assert.deepEqual(h.logs.splitScreens, ['conversation:1?entry=12'])
    for (const change of [{ operations: [] }, { ownerConversationId: 3 }, { reports: [{ ...report, delivery: 'pending' }] }]) {
      h.state.tasks = [{ ...review, ...change }]
      await h.revise()
      assert.doesNotMatch(card.textContent!, /并验收/)
      await actClick(buttonByText(card, '查看结果'))
      assert.doesNotMatch(dialog().textContent!, /验收通过/)
      await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    }
    assert.ok(!h.logs.actions.some(a => a.actionId === 'work_update'))
  })
})

test('an exact approval takes priority over progress on received work without replacing the source preview', async () => {
  const approval = makeAsk({ id: 'permission', kind: 'approval', conversationId: 1, title: 'Allow this action?' })
  const h = fixture([], [{ ...task, sourceConversationId: 3, targetConversationId: 1, ownerConversationId: 3,
    phase: 'waiting', ask: { askId: approval.id, conversationId: 1 } }])
  h.store.updateLive(s => ({ ...s, pendingAsks: [approval] }))
  const jumps: unknown[] = []
  h.port.openTarget = (target, options) => jumps.push([target, options?.askId])
  await h.withMount(mapView(), async ({ container }) => {
    assert.match(container.textContent!, /收到委托 #3.*Allow this action.*待审批/)
    assert.doesNotMatch(container.textContent!, /查看进展|Test the layout/)
    await actClick(buttonByText(container, /收到委托/))
    assert.ok(dialog().querySelector('[data-reader="3"]'))
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    await actClick(buttonByText(container, '前往审批'))
    assert.deepEqual(jumps, [['conversation:1', 'permission']])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('the map distinguishes open work from a matching execution and hides quiet turn details', async () => {
  const h = fixture([], [{ ...task, phase: 'active' }], 'en')
  h.setConversationSummary(makeConversation(2, { title: 'Tablet', status: 'working', runSubmissionId: 16, doing: 'Another dispatch' }))
  await h.withMount(<View {...props} mode="map" />, async ({ container }) => {
    const card = () => container.querySelector('article')!.textContent!
    assert.doesNotMatch(card(), /In progress|Working|Another dispatch/)
    const run = makeConversation(2, { title: 'Tablet', status: 'working', runSubmissionId: 15, doing: 'Checking layout' })
    act(() => h.setConversationSummary({ ...run, quiet: true }))
    assert.doesNotMatch(card(), /Checking layout|Working|In progress/)
    act(() => h.setConversationSummary(run))
    assert.match(card(), /Checking layout.*Working/)
    h.state.tasks = [{ ...task, phase: 'waiting' }]
    await h.revise()
    assert.match(card(), /Waiting/)
    assert.doesNotMatch(card(), /Checking layout|Working|In progress/)
  })
})
