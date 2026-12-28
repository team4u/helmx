import './helpers/register-happy-dom.js'
import { ConversationAttentionHost } from '../src/overview/ConversationAttentionHost.js'
import { useActivity } from '../src/assistant/use-activity.js'
import { useConversationActivity } from '../src/overview/use-conversation-activity.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { ConversationAttentionContext, type ConversationAttention } from '@helmx/plugin-client'
import { UiStateProvider } from '@helmx/ui'
import { RelatedConversations } from '../src/assistant/RelatedConversations.js'
import { useRelationOutlets } from '../src/assistant/related-conversations.js'
import { OVERVIEW_CARD_META_SLOT, type ConversationThreadsSlotProps } from '@helmx/protocol/browser'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAsk, makeConversation, makeConversationDetail, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
type Anchors = { entryIds: readonly number[]; callIds: readonly string[] }
let View: ComponentType<ConversationThreadsSlotProps>
beforeAll(async () => { View = (await loadCollaborationClient('topics.tsx')).TopicView as typeof View })
beforeEach(() => resetHappyDom())
const root = makeConversation(1, { title: 'First question' })
const props = { conversation: root, mobile: false, isSplit: false }
const scope = { pluginId: 'builtin:groups', id: 'alpha' }
const directory = { revision: 1, groups: [{ id: 'alpha', label: 'Design' }], byConversation: { 1: 'alpha', 2: 'alpha', 3: 'alpha', 4: 'alpha', 5: 'alpha' } }
const topic = { sourceConversationId: 1, targetConversationId: 2, createdAt: 100, scope, canRemember: true }
const returned = { ...topic, sourceEntryId: 8, conclusion: { text: 'Tablet approved', entryId: 72, remembered: true, createdAt: 107 } }
const incoming = { ...topic, sourceConversationId: 3, targetConversationId: 1, sourceEntryId: 5 }
const task = { ...topic, revision: 1, ownerConversationId: 1, dispatchId: 'a'.repeat(32), text: 'Test the layout', reports: [], status: 'pending', submissionId: 15 }
function fixture(topics: object[], tasks: object[] = [], locale: 'en' | 'zh-CN' = 'zh-CN') {
  const state = { topics, tasks, unavailable: [] as string[], onPage: (_offset: number) => {}, replyDelay: undefined as Promise<void> | undefined, memoryFull: false,
    fullReply: undefined as string | undefined, fullTopics: undefined as object[] | undefined, fail: false, failIncoming: false,
    incomingDelay: undefined as Promise<void> | undefined, delay: undefined as Promise<void> | undefined }
  let revision = 0
  const h = createBuiltinHostHarness({ pluginId, locale, conversationId: 1,
    conversations: [root, makeConversation(2, { title: 'Tablet', status: 'working', doing: 'Testing on iPad', runSubmissionId: 15, runStartedAt: 100 }),
      makeConversation(3, { title: 'Upstream' }), makeConversation(4, { title: 'Phone' }), makeConversation(5, { title: 'Desktop' })],
    plugins: [makePlugin({ id: pluginId }), makePlugin({ id: scope.pluginId })],
    uiContributions: [
      { pluginId, surface: 'plugin.slot', spec: { id: 'status', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'tracking-index', client: { module: 'tracking.tsx', export: 'TrackingBadge' } } },
      { pluginId: scope.pluginId, surface: 'sidebar.item', spec: { id: 'groups', label: 'Projects', target: 'screen:builtin:groups/list', conversationGroups: { doc: 'groups', label: 'Project', groupParam: 'group' } } },
    ],
    docs: { 'tracking-index': { byConversation: {} }, revision: { generation: 'one', revision, recent: [] }, 'scope-directory': { pluginId: scope.pluginId, doc: 'groups' } },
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
        state.onPage(Number(input.offset ?? 0))
        const items = state.tasks.map(row => {
          const d = row as Omit<typeof task, 'reports'> & { phase?: string; executionFailed?: true; requiresUser?: true; sourceEntryId?: number; runIds?: string[]; completionSeq?: number; operations?: string[]; targetScope?: typeof scope; title?: string; ask?: object; local?: true; reports: { summary: string; reportId: string; createdAt: number; delivery: string }[] }
          const r = d.reports.at(-1)
          const phase = d.phase ?? ({ result: 'review', blocked: 'blocked', failed: 'blocked', closed: 'cancelled' }[d.status] ?? 'active')
          return { sourceConversationId: d.sourceConversationId, sourceEntryId: d.sourceEntryId, targetConversationId: d.targetConversationId, scope: d.scope, targetScope: d.targetScope,
            ownerConversationId: d.ownerConversationId, revision: d.revision, local: d.local, ask: d.ask, operations: d.operations, phase, workId: d.dispatchId,
            executionFailed: d.executionFailed, requiresUser: d.requiresUser, runIds: d.runIds, completionSeq: d.completionSeq, submissionId: d.submissionId, delivery: r?.delivery, reportId: r?.reportId, next: d.ask ? 'user' : 'none', title: d.title ?? 'Work',
            summary: r?.summary ?? d.text, updatedAt: r?.createdAt ?? d.createdAt }
        }).filter(w => (!input.workId || w.workId === input.workId) && (!input.q || w.title.includes(String(input.q)) || w.summary.includes(String(input.q))))
        const offset = Number(input.offset ?? 0)
        return { total: items.length, items: items.slice(offset, offset + Number(input.limit)), unavailable: state.unavailable }
      }
      if (action === 'dispatches') {
        if (input.dispatchId) {
          const dispatches = state.tasks.filter(d => 'dispatchId' in d && d.dispatchId === input.dispatchId)
          return { total: dispatches.length, dispatches }
        }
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
  const track = (byConversation: Record<number, 'open' | 'resolved'>) => h.publishDoc('tracking-index', { byConversation })
  const wrap = (child: React.ReactElement) => <ConversationAttentionHost conversationId={root.id}>{child}</ConversationAttentionHost>
  const withMount: typeof h.withMount = (child, run, params) => h.withMount(wrap(child), handle => run({
    ...handle, rerender: next => handle.rerender(wrap(next)),
  }), params)
  return { ...h, state, revise, track, withMount }
}

test('header anchors and inline cards share reads, partition by call or entry and exclude rendered delegations', async () => {
  const h = fixture([returned, { ...topic, sourceCallId: 'c2', targetConversationId: 4 }, { ...topic, targetConversationId: 5 }, incoming],
    [{ ...task, sourceEntryId: 11 }, { ...task, dispatchId: 'manual', submissionId: 12, text: 'From editor' },
      { ...task, dispatchId: 'other', text: 'Already rendered' }])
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
    assert.deepEqual(registered, [{ entryIds: [8], callIds: ['c2'] }])
    assert.deepEqual(h.logs.actions.map(a => a.actionId).sort(), ['topics'])
    assert.match(container.querySelector('#entry')!.textContent!, /Testing on iPad/)
    assert.doesNotMatch(container.querySelector('#entry')!.textContent!, /Tablet approved|已记为项目约定/)
    assert.match(container.querySelector('#call')!.textContent!, /Phone.*独立讨论.*讨论详情/)
    assert.equal(container.querySelector('#other')!.textContent, '')
    const tail = container.querySelector('#tail')!
    assert.equal(container.querySelector('#manual')!.textContent, '')
    assert.match(tail.textContent!, /Desktop/)
    assert.equal([...container.querySelectorAll('button')].filter(button => button.textContent === '带回').length, 1)
    assert.doesNotMatch(tail.textContent!, /Tablet approved|From editor|Already rendered|Phone|Test the layout/)
    await actClick(buttonByText(container.querySelector('#entry')!, '讨论详情'))
    await actClick(buttonByText(dialog(), '查看原文'))
    assert.ok(dialog().querySelector('[data-reader="2"][data-entry="72"]'))
    assert.deepEqual(h.logs.splitScreens, [])
    await actClick(dialog().querySelector('[aria-label="在工作台打开"]'))
    await actClick(buttonByText(container.querySelector('#call')!, /Phone/))
    assert.ok(dialog().querySelector('[data-reader="4"]'))
    assert.equal(h.logs.actions.length, 2)
    await actClick(dialog().querySelector('[aria-label="打开会话"]'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:2?entry=72'])
    assert.deepEqual(h.logs.screens, ['conversation:4'])
    await h.revise()
    assert.equal(registered.length, 1)
    assert.equal(released, 0)
    assert.equal(h.logs.actions.length, 3)
  })
  assert.equal(released, 1)
})

test('timeline discussions put the signal after navigation and expose status in its accessible name', async () => {
  const h = fixture([topic])
  await h.withMount(<View {...props} mode="inline" />, async ({ container }) => {
    const card = container.querySelector('article')!
    const check = (tone: string, label: RegExp) => {
      assert.equal(card.querySelectorAll('.helmx-status-light').length, 1)
      assert.ok(card.querySelector(`.helmx-action-card-actions + .helmx-status-light[data-tone="${tone}"]`))
      assert.match(card.querySelector('.collab-action')!.getAttribute('aria-label')!, label)
      assert.doesNotMatch(card.textContent!, /进行中|本轮完成|未读完成|出错|空闲/)
    }
    check('working', /进行中.*讨论详情.*Tablet/)
    assert.match(card.textContent!, /Testing on iPad/)
    await h.updateConversation(makeConversation(2, { title: 'Tablet', status: 'done', unread: true }))
    check('done', /未读完成.*讨论详情/)
    await h.updateConversation(makeConversation(2, { title: 'Tablet', status: 'error', lastError: 'No build slot' }))
    check('failed', /出错.*查看原因/)
    assert.match(card.textContent!, /No build slot/)
    await h.updateConversation(makeConversation(2, { title: 'Tablet', status: 'idle' }))
    assert.ok(!card.querySelector('.helmx-status-light'))
    assert.doesNotMatch(card.textContent!, /空闲/)
  })
})

test('changes follows direct edges only, shows delivery separately from status and opens files on demand', async () => {
  const report = { ...task, kind: 'result', delivery: 'stored', reportId: 'r1', summary: 'Ready to ship', entryId: 83, createdAt: 120 }
  const h = fixture([returned, incoming, { ...topic, targetConversationId: 4 }, { ...topic, sourceConversationId: 4, targetConversationId: 5 }],
    [{ ...task, status: 'result', reports: [report] }], 'en')
  h.setConversationSummary(makeConversation(2, { title: 'Tablet', status: 'done' }))
  const previews: unknown[] = []
  h.port.openArtifactPreview = (...args) => previews.push(args)
  await h.withMount(<Related />, async ({ container }) => {
    assert.equal(rows(container).length, 4)
    assert.ok(rowFor(container, 'Upstream'))
    assert.ok(rowFor(container, 'Phone'))
    assert.match(container.textContent!, /Saved as a project decision.*Tablet approved/)
    assert.match(container.textContent!, /Report saved.*Ready to ship/)
    assert.doesNotMatch(container.textContent!, /Desktop/)
    assert.equal(h.logs.actions.length, 2)
    await actClick(rowFor(container, 'Upstream').querySelector('button'))
    assert.ok(dialog().querySelector('[data-reader="3"]'))
    assert.deepEqual(h.logs.splitScreens, [])
    await actClick(dialog().querySelector('[aria-label="Open source"]'))
    await actClick(buttonByText(rowFor(container, 'Ready to ship'), /Ready to ship/))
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

test('discussion anchors deduplicate entries and calls without paging through work history', async () => {
  const history = Array.from({ length: 100 }, (_, i) => ({ ...task, dispatchId: String(i) }))
  const h = fixture([returned, { ...topic, targetConversationId: 5, sourceEntryId: 8 },
    { ...topic, sourceCallId: 'same', targetConversationId: 4 }, { ...topic, sourceCallId: 'same', targetConversationId: 3 }],
    [...history, { ...task, sourceEntryId: 12 }])
  let anchors: Anchors | undefined
  await h.withMount(<>
    <View {...props} mode="header" registerAnchors={a => { anchors = a; return () => { anchors = undefined } }} />
    <View {...props} mode="inline" entryIds={[8, 12]} />
    <View {...props} mode="inline" />
  </>, async ({ container }) => {
    assert.deepEqual(anchors, { entryIds: [8], callIds: ['same'] })
    assert.deepEqual(h.logs.actions.map(a => a.actionId), ['topics'])
    assert.match(container.textContent!, /Testing on iPad/)
    assert.doesNotMatch(container.textContent!, /Test the layout/)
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

const quiet: ConversationAttention = { targets: [], hasRunning: false, hasWaiting: false, hasUnread: false, hasError: false }
const question: ConversationAttention = { ...quiet, hasWaiting: true, targets: [{ reason: 'question', since: 110, conversationId: 22, askId: 'ask' }] }
function Related({ mobile = false, onNavigate, representedAsks }: Pick<ConversationThreadsSlotProps, 'representedAsks'> & { mobile?: boolean; onNavigate?: () => void }) {
  const { relations, outlets, registerChanges, attach, attachActions, cardActions, resolvedCards } = useRelationOutlets()
  const sources = useConversationActivity(root.id)
  const { items } = useActivity(sources, new Set(relations.filter(r => !r.restricted).map(r => r.conversationId)))
  return <>
    <View {...props} mode="changes" mobile={mobile} onNavigate={onNavigate} representedAsks={representedAsks} registerChanges={registerChanges} outlets={outlets} cardActions={cardActions} resolvedCards={resolvedCards} />
    <RelatedConversations sources={sources} currentId={root.id} items={items} relations={relations} actions={{ attachActions, attach, onExpand() {}, onPreview() {}, onLeave() {} }} />
  </>
}
function relatedView(facts?: ReadonlyMap<number, ConversationAttention>, mobile = false, onNavigate?: () => void) {
  return <ConversationAttentionContext.Provider value={{ getSnapshot: () => facts, subscribe: () => () => {} }}>
    <Related mobile={mobile} onNavigate={onNavigate} />
  </ConversationAttentionContext.Provider>
}
function result(n: number, targetConversationId = 4, delivery = 'delivered') {
  const dispatchId = `task-${n}`
  return { ...task, completionSeq: n, targetConversationId, dispatchId, text: `[${n}]`, phase: 'completed', status: 'result', createdAt: 100 - n,
    reports: [{ scope, revision: 1, sourceConversationId: 1, dispatchId, targetConversationId, reportId: `report-${n}`, kind: 'result', summary: `Ready [${n}]`, delivery, createdAt: n }] }
}
const rows = (container: Element, group?: string) => Array.from(container.querySelectorAll<HTMLElement>(group ? `[data-section="bucket:${group}"] [role=article]` : '[role=article]' ))
const rowFor = (container: Element, text: string) => {
  const row = rows(container).find(row => row.textContent?.includes(text) || row.getAttribute('aria-label') === text)
  assert.ok(row, `Missing row ${text}: ${container.textContent}`)
  return row
}
const sections = (container: Element) => Array.from(container.querySelectorAll('[data-section] .screen-section-toggle'), el => el.textContent?.replaceAll(' ', ''))
const openFiles = async (row: Element, label = '产物') => {
  await actClick(row.querySelector('button'))
  await actClick(buttonByText(dialog(), label))
}
const stateOf = (row: Element) => row.querySelector('button')!.getAttribute('aria-description')!
const tone = (row: Element) => row.getAttribute('data-signal') ?? undefined

test('read completion moves to history without closing the conversation', async () => {
  const completed = result(1)
  const h = fixture([], [{ ...completed, reports: [{ ...completed.reports[0], recipientConversationId: 1 }] }])
  h.track({ 4: 'resolved' })
  const peer = makeConversation(4, { title: 'Phone', status: 'done', unread: true, completionSeq: 1 })
  h.setConversationSummary(peer)
  await h.withMount(<>{relatedView(new Map([[4, quiet]]))}<View {...props} mode="inline" /></>, async ({ container }) => {
    const row = rowFor(container, 'Ready')
    assert.ok(!container.querySelector('.collab-inline article'))
    assert.equal(row.querySelectorAll('button').length, 2)
    const resultButton = buttonByText(row, 'Ready [1]')
    assert.equal(resultButton.getAttribute('aria-label'), '查看结果 · Ready [1]')
    assert.doesNotMatch(row.textContent!, /查看结果/)
    assert.doesNotMatch(row.textContent!, /已完成|未读/)
    assert.equal(container.querySelectorAll('.overview-card .helmx-status-light').length, 1)
    assert.ok(!row.querySelector('.helmx-status-light'))
    assert.doesNotMatch(container.textContent!, /已送达|来源 #1|负责人 #1/)
    assert.equal(tone(row), 'done')
    assert.deepEqual(sections(container), ['未读完成1'])
    assert.equal(stateOf(row), '未读完成')
    await openFiles(row)
    assert.match(dialog().textContent!, /负责人 #1.*已送达 #1.*Ready/)
    const opened = dialog()
    await h.updateConversation({ ...peer, status: 'idle', unread: false })
    assert.ok(dialog() === opened)
    assert.deepEqual(sections(container), ['已解决1'])
    const card = container.querySelector('[data-conversation-id="4"]')!
    assert.doesNotMatch(card.textContent!, /Ready|查看结果/)
    assert.ok(!card.querySelector('.collab-change'))
    const details = card.querySelector('[aria-label="工作详情"]')
    assert.ok(details)
    await actClick(opened.querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    await actClick(details)
    assert.match(dialog().textContent!, /Ready \[1\]/)
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    act(() => h.track({ 4: 'open' }))
    assert.deepEqual(sections(container), ['跟进中1'])
    assert.ok(buttonByText(rowFor(container, 'Ready'), 'Ready [1]'))
    assert.ok(!container.querySelector('.overview-card .helmx-status-light'))
  })
})

test('discussion groups observe child signals, silent turns and follow-up changes', async () => {
  const h = fixture([topic], [], 'en')
  const wake = makeConversation(2, { title: 'Tablet', status: 'working', quiet: true, doing: 'Internal review' })
  h.setConversationSummary(wake)
  const view = (facts: ConversationAttention) => relatedView(new Map([[2, facts]]))
  await h.withMount(view(quiet), async ({ container, rerender }) => {
    const expect = (group: string, light?: string) => {
      const row = rowFor(container, 'Tablet')
      assert.ok(rows(container, group).includes(row))
      assert.equal(row.closest('.overview-card')?.querySelector('.overview-card-status-slot [data-tone]')?.getAttribute('data-tone') ?? undefined, light)
      assert.doesNotMatch(row.textContent!, /Internal review/)
    }
    expect('quiet')
    act(() => h.track({ 2: 'open' }))
    expect('following')
    act(() => h.track({ 2: 'resolved' }))
    expect('resolved')
    act(() => h.track({}))
    const child = makeConversation(20, { parentConversationId: 2, status: 'working' })
    await h.updateConversation(child)
    await rerender(view({ ...quiet, hasRunning: true }))
    expect('running')
    assert.ok(container.querySelector('.conv-activity-line'))
    await h.updateConversation({ ...child, status: 'idle' })
    await rerender(view(quiet))
    await h.updateConversation({ ...wake, status: 'done', unread: true })
    expect('unread_done', 'done')
    await h.updateConversation({ ...wake, pendingAskCount: 1 })
    expect('needs_attention', 'blocked')
    await h.updateConversation({ ...wake, status: 'error', lastError: 'Failed to load' })
    expect('needs_attention', 'failed')
    assert.match(container.textContent!, /Failed to load/)
  })
})

test('one worker can have a live submission, a queued request, paused and waiting work, review and history', async () => {
  const h = fixture([{ ...topic, targetConversationId: 3 }], [
    { ...task, title: 'Live' }, { ...task, dispatchId: 'queue', title: 'Queue', submissionId: 16 },
    { ...task, dispatchId: 'pause', title: 'Pause', phase: 'paused', submissionId: 13 },
    { ...task, dispatchId: 'wait', title: 'Wait', phase: 'waiting', submissionId: 14 },
    { ...task, dispatchId: 'run', title: 'Background', submissionId: undefined, runIds: ['wf_1'], turnEnded: true },
    { ...result(3, 2), title: 'Review', phase: 'review' }, { ...result(2, 2), title: 'Read' },
    { ...result(4), title: 'Unread' }, { ...task, title: 'Broken', dispatchId: 'failed', submissionId: undefined, status: 'failed', executionFailed: true },
  ])
  h.setConversationSummary(makeConversation(4, { status: 'done', unread: true, completionSeq: 4 }))
  h.publishDoc('tracking-index', { byConversation: { 2: 'open' }, work: [{ workId: 'failed', title: 'Broken', phase: 'blocked', sourceConversationId: 1, targetConversationId: 2, scope, updatedAt: 130, executionFailed: true }] })
  const delayed = deferred<void>()
  h.state.incomingDelay = delayed.promise
  await h.withMount(relatedView(new Map([[2, quiet], [3, quiet], [4, quiet]])), async ({ container }) => {
    assert.deepEqual(sections(container), ['需处理1', '空闲1'])
    await act(async () => delayed.resolve())
    assert.deepEqual(sections(container), ['需处理1', '未读完成1', '空闲1'])
    assert.equal(container.querySelectorAll('article').length, 3)
    assert.equal(container.querySelector('article[data-conversation-id="2"]')?.querySelectorAll('[role=article]').length, 1)
    assert.equal(tone(rowFor(container, 'Broken')), 'failed')
    assert.equal(tone(rowFor(container, 'Unread')), 'done')
    assert.equal(container.querySelectorAll('[data-conversation-id="2"] .helmx-status-light').length, 1)
    assert.equal(rows(container).length, 3)
    assert.equal(h.logs.actions.length, 2)
    await actClick(buttonByText(container, '全部 8 项'))
    for (const name of ['Live', 'Queue', 'Pause', 'Wait', 'Read', 'Background', 'Review', 'Broken']) assert.ok(dialog().textContent!.includes(name))
    assert.doesNotMatch(dialog().textContent!, /Unread/)
    assert.equal(h.logs.actions.length, 2)
  })
})

test('unread belongs to the matching completion, even when another submission uses the same worker', async () => {
  const h = fixture([], [result(1), result(2), { ...task, targetConversationId: 4, dispatchId: 'queued', title: 'Queued' }])
  const worker = makeConversation(4, { status: 'done', unread: true, completionSeq: 1 })
  h.setConversationSummary(worker)
  await h.withMount(relatedView(new Map([[4, { ...quiet, hasUnread: true }]])), async ({ container }) => {
    assert.equal(tone(rowFor(container, '[1]')), 'done')
    const checkUnread = (unread: number, read: number) => {
      assert.equal(container.querySelectorAll('.overview-card .helmx-status-light').length, 1)
      assert.equal(rows(container).length, 1)
      assert.match(rowFor(container, `[${unread}]`).textContent!, /全部 3 项/)
      assert.ok(!container.textContent!.includes(`[${read}]`))
      assert.match(stateOf(rowFor(container, `[${unread}]`)), /未读完成/)
    }
    checkUnread(1, 2)
    await h.updateConversation({ ...worker, completionSeq: 2 })
    assert.equal(tone(rowFor(container, '[2]')), 'done')
    checkUnread(2, 1)
    await h.updateConversation({ ...worker, completionSeq: 3 })
    assert.equal(rows(container, 'unread_done').length, 1)
    assert.ok(rows(container).every(row => !tone(row)))
  })
})

test('all results remain reachable, cross-scope requests never read an unrelated activity tree', async () => {
  const h = fixture([incoming], [result(7), result(2), result(5), result(3), result(10, 4, 'stored'), result(11, 4, 'pending'),
    { ...result(12), phase: 'cancelled', status: 'closed' }, { ...result(14), sourceConversationId: 3, targetConversationId: 1 },
    { ...result(15, 2), scope: undefined }])
  h.publishDoc('groups', { ...directory, byConversation: { ...directory.byConversation, 2: 'beta' },
    groups: [...directory.groups, { id: 'beta', label: 'Other' }] }, scope.pluginId)
  h.track({ 4: 'resolved' })
  const facts = new Map([[3, quiet], [4, quiet]])
  const get = facts.get.bind(facts)
  facts.get = id => { assert.notEqual(id, 2); return get(id) }
  await h.withMount(relatedView(facts, true), async ({ container }) => {
    const toggle = buttonByText(container, '已解决')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    await actClick(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(rows(container, 'resolved').length, 1)
    assert.equal(tone(rowFor(container, '[11]')), undefined)
    await actClick(buttonByText(container, '全部 7 项'))
    assert.ok(dialog().classList.contains('helmx-mobile-sheet'))
    for (const n of [7, 2, 5, 3, 10, 11, 12]) assert.ok(dialog().textContent!.includes(`[${n}]`))
    assert.doesNotMatch(dialog().textContent!, /\[14\]|\[15\]/)
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    await actClick(toggle)
    assert.equal(rows(container, 'resolved').length, 0)
  })
})

test('a visible preview follows its work through a collapsed section and a partial refresh without remounting', async () => {
  const pending = { ...result(6), title: 'Ready', phase: 'review' }
  const h = fixture([incoming], [result(5), pending], 'en')
  h.track({ 4: 'open' })
  await h.withMount(relatedView(), async ({ container }) => {
    const trigger = buttonByText(container, 'Ready')
    await actClick(trigger)
    await actClick(buttonByText(dialog(), 'Conversation'))
    const reader = dialog().querySelector('[data-reader="4"]')
    assert.ok(reader)
    h.state.failIncoming = true
    await h.revise()
    assert.match(container.textContent!, /Incoming unavailable/)
    assert.ok(dialog().contains(reader))
    h.state.failIncoming = false
    const gate = deferred<void>()
    h.state.incomingDelay = gate.promise
    h.state.tasks = [result(7), result(6), result(5)]
    act(() => h.track({ 4: 'resolved' }))
    await h.revise()
    assert.ok(dialog().contains(reader))
    await act(async () => gate.resolve())
    assert.ok(dialog().contains(reader))
    assert.equal(buttonByText(container, 'Resolved').getAttribute('aria-expanded'), 'false')
    await actClick(buttonByText(dialog(), 'Artifacts'))
    await actClick(buttonByText(dialog(), /Preview.html/))
    await actClick(buttonByText(container, 'Resolved'))
    assert.equal(rows(container, 'resolved').length, 1)
  })
})

test('a failed work lookup stays explicit and retry recovers the actual count', async () => {
  const h = fixture([], [result(6), result(5), result(4), result(3, 3), result(2, 5), result(1, 2)])
  h.state.failIncoming = true
  h.track({ 3: 'resolved', 4: 'resolved', 5: 'resolved' })
  await h.withMount(relatedView(), async ({ container }) => {
    assert.match(container.textContent!, /Incoming unavailable/)
    assert.doesNotMatch(container.textContent!, /暂无关联/)
    h.state.failIncoming = false
    await actClick(buttonByText(container, '重试'))
    assert.deepEqual(sections(container), ['进行中1', '已解决3'])
    await actClick(buttonByText(container, '已解决'))
    assert.equal(container.querySelectorAll('.overview-card').length, 4)
    assert.equal(rows(container, 'resolved').length, 1)
    assert.ok(buttonByText(container, '全部 3 项'))
  })
})

test('an expanded conclusion editor keeps both draft and identity as a discussion changes groups', async () => {
  const conclusion = { ...returned, targetConversationId: 5, conclusion: { ...returned.conclusion, text: '[old]', createdAt: 1 } }
  const h = fixture([conclusion, incoming], [result(3), result(4), result(2)])
  h.track({ 4: 'resolved', 5: 'resolved' })
  const detail = makeConversationDetail(5)
  h.port.getConversationDetail = () => detail
  const facts = new Map([[4, quiet], [5, quiet]])
  const view = (activity: ConversationAttention) => <UiStateProvider store={h.store.uiState}>{relatedView(new Map(facts).set(5, activity))}</UiStateProvider>
  await h.withMount(view(quiet), async ({ container, rerender }) => {
    await actClick(buttonByText(container, '已解决'))
    await openFiles(rowFor(container, '[old]'))
    await actClick(buttonByText(dialog(), '修订'))
    const editor = text()
    await actType(editor, 'In progress')
    h.state.tasks = [result(7), ...h.state.tasks]
    await h.revise()
    await h.updateConversation(makeConversation(5, { title: 'Desktop', status: 'working' }))
    await rerender(view({ ...quiet, hasRunning: true }))
    assert.ok(rows(container, 'running').includes(rowFor(container, 'Desktop')))
    await h.updateConversation(makeConversation(5, { title: 'Desktop' }))
    await rerender(view(quiet))
    assert.equal(rows(container, 'resolved').length, 2)
    assert.ok(text() === editor)
    assert.equal(editor.value, 'In progress')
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
  await h.withMount(relatedView(facts), async ({ container }) => {
    const discussion = container.querySelector('[data-request-key="ask:earlier"]')!
    assert.ok(discussion)
    const request = rowFor(container, 'Which release')
    assert.match(discussion.textContent!, /Previous question/)
    assert.doesNotMatch(discussion.textContent!, /Tablet approved|Testing on iPad/)
    assert.doesNotMatch(request.textContent!, /Testing on iPad|Test the layout|Previous question/)
    assert.match(request.textContent!, /前往回答.*Which release/)
    assert.match(request.textContent!, /全部 2 项/)
    assert.doesNotMatch(container.textContent!, /Older/)
    await actClick(discussion.querySelector('button'))
    await actClick(buttonByText(request, '前往回答'))
    assert.deepEqual(jumps, [['conversation:21', undefined, 'earlier'], ['conversation:22', true, 'ask']])
    h.state.incomingDelay = gate.promise
    h.state.tasks = [{ ...task, status: 'closed' }]
    await h.revise()
    assert.doesNotMatch(request.textContent!, /Which release|前往回答/)
    await act(async () => gate.resolve())
    assert.match(rowFor(container, 'Work').textContent!, /已取消/)
    assert.doesNotMatch(request.textContent!, /Which release|前往回答/)
    await act(async () => h.store.updateLive(live => ({ ...live, pendingAsks: [makeAsk({ conversationId: 22 })] })))
    assert.ok(!container.querySelector('[data-request-key="ask:earlier"]'))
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
    <View {...props} mode="header" mobile /><View {...props} mode="inline" mobile /><Related mobile />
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
  await h.withMount(<Related mobile={mobile} />, async ({ container }) => {
    await actClick(rowFor(container, 'Tablet').querySelector('button'))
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
    await actClick(rowFor(container, 'Tablet').querySelector('button'))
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
  await h.withMount(relatedView(original), async ({ container, rerender }) => {
    await actClick(buttonByText(container, '查看原因'))
    const opened = dialog()
    assert.ok(opened.querySelector('[data-reader="22"]'))
    await rerender(relatedView(new Map([[2, quiet]])))
    assert.ok(dialog() === opened)
    await rerender(relatedView(new Map([[2, { ...question, targets: [{ reason: 'blocked', conversationId: 2, since: 112 }] }]])))
    assert.ok(dialog() === opened)
    await rerender(relatedView())
    assert.ok(dialog() === opened)
    await rerender(relatedView(original))
    await h.updateConversation(makeConversation(21, { parentConversationId: 3 }))
    assert.ok(!dialog())
    await h.updateConversation(makeConversation(21, { parentConversationId: 2 }))
    assert.ok(!dialog())
    await actClick(buttonByText(container, '查看原因'))
    await act(async () => h.store.runInBatch(() => {
      h.store.requestActions.conversationSummaries.observeFrame(22, 1, true)
      h.setConversationSummary(undefined, 22)
    }))
    assert.ok(!dialog())
    await act(async () => h.store.runInBatch(() => {
      h.store.requestActions.conversationSummaries.observeFrame(22, 2, false)
      h.setConversationSummary(child)
    }))
    assert.ok(!dialog())
  })
})

test('a new ledger generation and a failed page refresh do not erase folded results', async () => {
  const h = fixture([incoming], [result(4), result(3), result(2), result(1)])
  h.track({ 4: 'resolved' })
  await h.withMount(relatedView(new Map([[4, quiet]])), async ({ container }) => {
    assert.equal(buttonByText(container, '已解决').getAttribute('aria-expanded'), 'false')
    const gate = deferred<void>()
    h.state.incomingDelay = gate.promise
    await act(async () => h.publishDoc('revision', { generation: 'two', revision: 0, recent: [] }))
    await act(async () => gate.reject(new Error('Connection interrupted')))
    assert.match(container.textContent!, /Connection interrupted/)
    h.state.incomingDelay = undefined
    await actClick(buttonByText(container, '重试'))
    assert.equal(buttonByText(container, '已解决').getAttribute('aria-expanded'), 'false')
  })
})


test('a blocker replaces the request text while a delivery failure and the full details stay accessible', async () => {
  const blocked = { ...result(8, 2, 'pending'), phase: 'blocked', status: 'blocked', text: 'Original task' }
  const report = { ...blocked.reports[0], kind: 'blocked', summary: 'No build slot', error: 'Recipient offline' }
  const h = fixture([], [{ ...blocked, reports: [report] }])
  h.setConversationSummary(makeConversation(2))
  await h.withMount(relatedView(new Map([[2, quiet]])), async ({ container }) => {
    assert.match(container.textContent!, /待负责人排障.*查看原因.*No build slot/)
    assert.doesNotMatch(container.textContent!, /Original task|Testing on iPad|回报未送达/)
    assert.ok(!container.querySelector('.overview-card .helmx-status-light'))
    await actClick(buttonByText(container, '查看原因'))
    assert.match(dialog().textContent!, /受阻原因.*No build slot.*负责人 #1.*Recipient offline.*Original task/)
  })
})

test('changes merges local and delegated work by ID, keeping pending review visible and local details in the same pane', async () => {
  const local = { ...task, local: true, sourceEntryId: 8, targetConversationId: 1, title: '核对账单', text: '保留跨月退款', phase: 'paused' }
  const pending = { ...result(1), phase: 'review', title: '待复核的交付' }
  const h = fixture([], [local, pending, result(4), result(5), result(6), local])
  h.track({ 4: 'open' })
  await h.withMount(relatedView(new Map([[4, quiet]])), async ({ container }) => {
    assert.deepEqual(sections(container), ['跟进中1'])
    assert.ok(!container.querySelector('[data-conversation-id="1"]'))
    assert.match(container.textContent!, /本会话工作.*核对账单.*已暂停/)
    assert.ok(buttonByText(container, '全部 4 项'))
    await actClick(buttonByText(container, '全部 4 项'))
    assert.match(dialog().textContent!, /待复核的交付.*待验收/)
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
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
  await h.withMount(relatedView(), async ({ container }) => {
    assert.match(container.textContent!, /接手测试.*来源 #3 · 负责人 #1.*Use the simulator/)
    assert.doesNotMatch(container.textContent!, /Other question/)
    await actClick(buttonByText(container, '前往回答'))
    assert.deepEqual(jumps, [['conversation:22', 'current']])
    await h.updateConversation(makeConversation(22, { parentConversationId: 3 }))
    assert.doesNotMatch(container.textContent!, /前往回答|Use the simulator/)
    await h.updateConversation(makeConversation(22, { parentConversationId: 2 }))
    await act(async () => h.store.updateLive(s => ({ ...s, pendingAsks: [other] })))
    assert.doesNotMatch(container.textContent!, /前往回答|Other question|Use the simulator/)
    await openFiles(rowFor(container, '接手测试'))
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

test('only the matching host reminder takes over approval navigation from related work', async () => {
  const approval = makeAsk({ id: 'approval', kind: 'approval', conversationId: 2, title: 'Allow change?' })
  const h = fixture([], [{ ...task, phase: 'waiting', ask: { conversationId: 2, askId: approval.id } }])
  h.store.updateLive(s => ({ ...s, pendingAsks: [approval] }))
  const jumps: unknown[] = []
  h.port.openTarget = (route, options) => jumps.push([route, options?.askId])
  await h.withMount(<Related representedAsks={new Map([[approval.id, 2]])} />, async ({ container, rerender }) => {
    const row = rowFor(container, 'Work')
    assert.doesNotMatch(row.textContent!, /前往审批|待审批|Allow change/)
    assert.match(stateOf(row), /待审批/)
    await actClick(buttonByText(row, 'Work'))
    assert.ok(dialog().querySelector('[data-reader="2"]'))
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    await rerender(<Related representedAsks={new Map([[approval.id, 3], ['other', 2]])} />)
    assert.match(row.textContent!, /前往审批.*Allow change/)
    await actClick(buttonByText(row, '前往审批'))
    assert.deepEqual(jumps, [['conversation:2', approval.id]])
  })
})

test('related cards use the exact cross-project approval and omit stored automatic notices after resolution', async () => {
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
  await h.withMount(<>{relatedView()}<View {...props} mode="inline" /></>, async ({ container }) => {
    const both = container.querySelectorAll('.collab-inline article, [role=article]')
    assert.equal(both.length, 1)
    for (const row of both) {
      assert.match(row.textContent!, /Allow quote/)
      assert.doesNotMatch(row.textContent!, /Unrelated|回报已保存|Testing on iPad/)
      await actClick(buttonByText(row, '前往审批'))
    }
    assert.deepEqual(jumps, [['conversation:2', 'current']])
    h.state.tasks = [{ ...request, ask: undefined, phase: 'active', status: 'pending' }]
    await h.revise()
    assert.doesNotMatch(container.textContent!, /前往审批|Allow quote|回报已保存|发起了答复请求/)
  })
})

test('changes labels personal cross-project links and work by verified destination and counts each work ID once', async () => {
  const targetScope = { ...scope, id: 'beta' }
  const cross = { ...task, scope: undefined, targetScope, title: 'Verify design', text: 'Review screens' }
  const h = fixture([{ ...topic, targetScope, canRemember: false }], [cross, cross,
    { ...cross, dispatchId: 'unrelated', title: 'Unrelated', sourceConversationId: 3, ownerConversationId: 3 },
    { ...cross, dispatchId: 'wrong', title: 'Other project', targetScope: scope }])
  const groups = [...directory.groups, { id: 'beta', label: 'Delivery' }]
  h.publishDoc('groups', { ...directory, groups, byConversation: { ...directory.byConversation, 2: 'beta' } }, scope.pluginId)
  await h.withMount(<Related />, async ({ container }) => {
    assert.match(container.textContent!, /Verify design.*项目 · Delivery/)
    assert.doesNotMatch(container.textContent!, /Unrelated|Other project|Testing on iPad/)
    assert.equal(rows(container).length, 2)
    await act(async () => h.publishDoc('groups', { ...directory, revision: 2, byConversation: { 1: 'alpha' } }, scope.pluginId))
    assert.equal(rows(container).length, 0)
    await act(async () => h.publishDoc('groups', { ...directory, revision: 3 }, scope.pluginId))
    assert.equal(rows(container).length, 1)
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
  await h.withMount(relatedView(new Map([[2, quiet]]), true, () => { back++ }), async ({ container }) => {
    let card = rows(container)[0]!
    assert.equal(tone(card), 'working')
    assert.doesNotMatch(card.textContent!, /产物|原问题|查看原文|预览|来源 #1|负责人 #1/)
    await actClick(buttonByText(card, 'Work'))
    assert.ok(dialog().querySelector('[data-reader="2"][data-active="true"]'))
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    const report = { ...task, reportId: 'report', kind: 'result', entryId: 83, delivery: 'delivered', summary: 'Tablet OK',
      evidence: [{ conversationId: 2, entryId: 71 }] }
    const review = { ...task, sourceEntryId: 12, phase: 'review', status: 'result', operations: ['amend', 'accept'], reports: [report] }
    h.state.tasks = [review]
    await h.revise()
    card = rows(container)[0]!
    assert.match(card.textContent!, /待验收.*查看结果并验收/)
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
  await h.withMount(relatedView(), async ({ container }) => {
    assert.match(container.textContent!, /前往审批.*Allow this action/)
    assert.doesNotMatch(container.textContent!, /查看进展|Test the layout/)
    await actClick(buttonByText(container, 'Work'))
    assert.ok(dialog().querySelector('[data-reader="3"]'))
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    await actClick(buttonByText(container, '前往审批'))
    assert.deepEqual(jumps, [['conversation:1', 'permission']])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('the changes panel distinguishes open work from a matching execution and hides quiet turn details', async () => {
  const h = fixture([], [{ ...task, phase: 'active' }], 'en')
  h.setConversationSummary(makeConversation(2, { title: 'Tablet', status: 'working', runSubmissionId: 16, doing: 'Another dispatch' }))
  await h.withMount(<Related />, async ({ container }) => {
    const card = () => rows(container)[0]!.textContent!
    assert.doesNotMatch(card(), /In progress|Working|Another dispatch/)
    const run = makeConversation(2, { title: 'Tablet', status: 'working', runSubmissionId: 15, doing: 'Checking layout' })
    act(() => h.setConversationSummary({ ...run, quiet: true }))
    assert.doesNotMatch(card(), /Checking layout|Working|In progress/)
    act(() => h.setConversationSummary(run))
    assert.equal(tone(rows(container)[0]!), 'working')
    assert.deepEqual(sections(container), ['Running1'])
    assert.doesNotMatch(card(), /Working|In progress/)
    assert.equal(stateOf(rows(container)[0]!), 'Working')
    assert.equal(container.querySelectorAll('.overview-card .helmx-status-light').length, 1)
    h.state.tasks = [{ ...task, phase: 'waiting' }]
    await h.revise()
    assert.deepEqual(sections(container), ['Running1'])
    assert.equal(tone(rows(container)[0]!), undefined)
    assert.doesNotMatch(card(), /Checking layout|Working|In progress/)
  })
})

test('header counts exact unread receipts for non-inline work and drops archived targets in both surfaces', async () => {
  const h = fixture([], [result(4)])
  h.publishDoc('tracking-index', { byConversation: {}, completions: { 1: [[4, 4]] } })
  const worker = makeConversation(4, { status: 'done', unread: true, completionSeq: 4 })
  h.setConversationSummary(worker)
  let receipts: readonly (readonly [number, number])[] = []
  const register: ConversationThreadsSlotProps['registerRelated'] = (_, completed) => { receipts = completed; return () => { receipts = [] } }
  await h.withMount(<><View {...props} mode="header" registerRelated={register} /><Related /></>, async ({ container }) => {
    assert.deepEqual(receipts, [[4, 4]])
    assert.equal(rows(container).length, 1)
    await h.updateConversation({ ...worker, completionSeq: 5 })
    await act(async () => h.publishDoc('tracking-index', { byConversation: {} }))
    assert.deepEqual(receipts, [])
    await h.updateConversation({ ...worker, tags: ['helmx:archived'] })
    assert.deepEqual(receipts, [])
    assert.equal(rows(container).length, 0)
  })
})

test('verified sources precede status groups, merge work and discussion, and retain each original after acceptance', async () => {
  const received = { ...result(20), targetConversationId: 1, sourceConversationId: 3, ownerConversationId: 4, title: 'First request', sourceEntryId: 88 }
  const second = { ...received, title: 'Second request', dispatchId: 'another', sourceEntryId: 89 }
  const h = fixture([incoming, { ...incoming, sourceConversationId: 5 }, topic], [received, second])
  await h.withMount(relatedView(), async ({ container }) => {
    assert.deepEqual(sections(container), ['来源会话2', '进行中1'])
    const sources = container.querySelector('[data-conversation-id="3"]')!
    assert.equal(container.querySelectorAll('[data-section=source] article').length, 2)
    assert.equal(container.querySelectorAll('article[data-conversation-id="3"]').length, 1)
    assert.match(sources.textContent!, /负责人 #4/)
    assert.ok(sources.querySelector('[aria-label^="收到委托 #3"]'))
    for (const [name, entry] of [['First request', 88], ['Second request', 89], ['Upstream', 5]] as const) {
      if (entry === 88) {
        await actClick(buttonByText(sources, '全部 2 项'))
        await actClick(buttonByText(dialog(), name))
        assert.ok(buttonByText(dialog(), '原问题'))
        await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
        continue
      }
      const row = rowFor(sources, name)
      await actClick(buttonByText(row, '原问题'))
      assert.ok(dialog().querySelector(`[data-reader="3"][data-entry="${entry}"]`))
      await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    }
    await h.updateConversation(makeConversation(3, { tags: ['helmx:archived'] }))
    assert.deepEqual(sections(container), ['来源会话1', '进行中1'])
    assert.doesNotMatch(container.textContent!, /First request|Second request/)
    await act(async () => h.setConversationSummary(undefined, 5))
    assert.deepEqual(sections(container), ['进行中1'])
  })
})

test('an earlier work failure does not become a new submission’s execution error', async () => {
  const failure = { ...task, dispatchId: 'failed', title: 'Earlier', executionFailed: true, phase: 'blocked', submissionId: undefined }
  const h = fixture([], [failure, { ...task, title: 'Current' }])
  h.setConversationSummary(makeConversation(2, { status: 'working', runStartedAt: 100, updatedAt: 120, runSubmissionId: 15, doing: 'Current progress' }))
  h.publishDoc('tracking-index', { byConversation: { 2: 'open' }, work: [{ ...failure, workId: 'failed', ownerScope: scope, updatedAt: 80 }] })
  await h.withMount(<Related />, async ({ container }) => {
    assert.equal(tone(rowFor(container, 'Earlier')), 'failed')
    assert.doesNotMatch(rowFor(container, 'Earlier').textContent!, /Current progress/)
    h.state.tasks = [h.state.tasks[1]!]
    await h.revise()
    assert.equal(tone(rowFor(container, 'Current')), 'working')
    assert.doesNotMatch(rowFor(container, 'Current').textContent!, /Earlier|查看原因/)
  })
})

test('internal notifications, owner blockers and reviews stay neutral while a failure outranks an actionable approval', async () => {
  const report = { ...result(9, 2, 'pending').reports[0], error: 'Offline', kind: 'blocked' }
  const blocker = { ...task, status: 'blocked', phase: 'blocked', title: 'Blocked', reports: [report] }
  const h = fixture([], [blocker, { ...result(8, 2), title: 'Review', phase: 'review' }, { ...task, phase: 'uncertain', title: 'Checking', dispatchId: 'uncertain' }])
  h.setConversationSummary(makeConversation(2))
  h.track({ 2: 'open' })
  await h.withMount(relatedView(), async ({ container }) => {
    assert.deepEqual(sections(container), ['跟进中1'])
    assert.ok(!container.querySelector('[data-tone=blocked],[data-tone=failed]'))
    await actClick(buttonByText(rowFor(container, 'Checking'), '全部 3 项'))
    assert.match(dialog().textContent!, /Blocked.*待负责人排障.*Review.*待验收/)
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    const approval = makeAsk({ id: 'review-now', kind: 'approval', conversationId: 2, title: 'Approve?' })
    act(() => h.store.updateLive(s => ({ ...s, pendingAsks: [approval] })))
    act(() => h.publishDoc('tracking-index', { byConversation: { 2: 'open' }, work: [{ workId: task.dispatchId, sourceConversationId: 1, targetConversationId: 2, title: 'Blocked', scope, phase: 'blocked', executionFailed: true, updatedAt: 120 }] }))
    h.state.tasks = [{ ...blocker, executionFailed: true }, { ...task, phase: 'waiting', dispatchId: 'ask-task', ask: { askId: approval.id, conversationId: 2 } }]
    await h.revise()
    assert.deepEqual(sections(container), ['需处理1'])
    assert.ok(container.querySelector('.overview-card-status-slot [data-tone=failed]'))
    assert.ok(buttonByText(container, '前往审批'))
  })
})

test('a compact card counts both directions beyond page one and searches only its own history', async () => {
  const long = '统一会话状态，' + '核对执行状态和确认位置。'.repeat(10)
  const items = Array.from({ length: 103 }, (_, i) => ({ ...result(i + 1), title: i === 100 ? '远端匹配' : long }))
  const request = (id: string) => ({ ...task, dispatchId: id, title: `请求 ${id}`, targetConversationId: 4,
    phase: 'waiting', ask: { conversationId: 4, askId: id } })
  const h = fixture([], [{ ...result(400, 3), title: '其他会话匹配' }, ...items,
    { ...result(104), sourceConversationId: 4, targetConversationId: 1, title: '收到的匹配' }, request('A'), request('B')])
  const asks = ['A', 'B'].map(id => makeAsk({ id, conversationId: 4, kind: 'approval', title: `审批 ${id}` }))
  h.store.updateLive(s => ({ ...s, pendingAsks: asks }))
  const jumps: unknown[] = []
  h.port.openTarget = (target, options) => jumps.push([target, options?.askId])
  await h.withMount(<Related mobile />, async ({ container }) => {
    const card = container.querySelector('[data-conversation-id="4"]')!
    assert.ok(card.closest('[data-section="source"]'))
    assert.equal(rows(card).length, 1)
    assert.match(rowFor(card, '请求 A').textContent!, /2 项需处理.*全部 106 项/)
    assert.doesNotMatch(card.textContent!, /核对执行状态|其他会话匹配/)
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'work').map(a => a.input.offset), [undefined, 100])
    assert.ok(!h.logs.actions.some(a => a.actionId === 'dispatches'))
    await actClick(buttonByText(card, '全部 106 项'))
    assert.ok(dialog().classList.contains('helmx-mobile-sheet'))
    assert.match(dialog().textContent!, /#1 ↔ #4.*请求 A.*请求 B/)
    assert.doesNotMatch(dialog().textContent!, /其他会话匹配|全部会话/)
    assert.equal(dialog().querySelectorAll('.helmx-list-row-trigger').length, 10)
    await actClick(dialog().querySelector('[aria-label="下一页"]'))
    assert.match(dialog().textContent!, /Ready \[9\]/)
    assert.equal(h.logs.actions.filter(a => a.actionId === 'work').length, 2)
    await actType(dialog().querySelector('input')!, '匹配')
    await waitForCondition(() => !!dialog().textContent?.includes('远端匹配'))
    assert.match(dialog().textContent!, /远端匹配.*收到的匹配/)
    assert.doesNotMatch(dialog().textContent!, /其他会话匹配|请求 A/)
    await actType(dialog().querySelector('input')!, '')
    const actions = Array.from(dialog().querySelectorAll('button')).filter(el => el.textContent === '前往审批')
    assert.equal(actions.length, 2)
    await actClick(actions[1])
    assert.deepEqual(jumps, [['conversation:4', 'B']])
    assert.ok(!dialog())
    h.state.tasks = items
    await h.revise()
    const short = rowFor(container, '统一会话状态')
    assert.match(short.textContent!, /全部 103 项/)
    assert.doesNotMatch(short.textContent!, /核对执行状态/)
  })
})

test('pair history isolates transferred work and unavailable IDs, and identifies the exact unread result behind a failure', async () => {
  const h = fixture([], [{ ...result(1), title: '更早的结果' }, { ...result(2), title: '最新的结果' },
    { ...result(3), title: '失败任务', phase: 'blocked', executionFailed: true },
    { ...result(4), sourceConversationId: 3, sourceEntryId: 44, ownerConversationId: 1, title: '第三方交接' }])
  h.state.unavailable = ['unrelated-id']
  h.setConversationSummary(makeConversation(4, { status: 'done', unread: true, completionSeq: 2 }))
  await h.withMount(<Related />, async ({ container }) => {
    const card = rowFor(container, '失败任务')
    await actClick(buttonByText(card, '双方 3 项'))
    assert.match(dialog().textContent!, /更早的结果.*已完成.*最新的结果.*未读完成/)
    assert.doesNotMatch(dialog().textContent!, /第三方交接|unrelated-id/)
    await actType(dialog().querySelector('input')!, '第三方')
    await waitForCondition(() => !!dialog().textContent?.includes('暂无工作记录'))
    await actClick(dialog().querySelector('[aria-label="Close"],[aria-label="关闭"]'))
    await actClick(buttonByText(card, '接手 1 项'))
    await actClick(buttonByText(dialog(), '第三方交接'))
    assert.ok(buttonByText(dialog(), '原问题'))
    await act(async () => h.setConversationSummary(undefined, 3))
    assert.doesNotMatch(dialog().textContent!, /原问题|打开会话 #3/)
  })
})

test('a changing page count restarts the summary scan and omits vanished matches', async () => {
  const h = fixture([], Array.from({ length: 101 }, (_, i) => ({ ...result(i + 1), title: `编号 ${i + 1}` })))
  h.state.onPage = offset => { if (offset === 100) h.state.tasks.shift() }
  await h.withMount(<Related />, async ({ container }) => {
    assert.equal(rows(container).length, 1)
    assert.match(rowFor(container, '编号 101').textContent!, /全部 100 项/)
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'work').map(a => a.input.offset), [undefined, 100, undefined])
  })
})
