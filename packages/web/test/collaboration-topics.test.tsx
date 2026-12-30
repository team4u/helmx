import './helpers/register-happy-dom.js'
import { ConversationAttentionHost } from '../src/overview/ConversationAttentionHost.js'
import { useActivity } from '../src/assistant/use-activity.js'
import { useConversationActivity } from '../src/overview/use-conversation-activity.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { afterEach, beforeAll, test } from 'vitest'
import { ConversationAttentionContext, type ConversationAttention } from '@helmx/plugin-client'
import { UiStateProvider } from '@helmx/ui'
import { RelatedConversations } from '../src/assistant/RelatedConversations.js'
import { useRelationOutlets } from '../src/assistant/related-conversations.js'
import type { ConversationThreadsSlotProps } from '@helmx/protocol/browser'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makeConversationDetail, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
type Anchors = { entryIds: readonly number[]; callIds: readonly string[] }
let View: ComponentType<ConversationThreadsSlotProps>
beforeAll(async () => { View = (await loadCollaborationClient('topics.tsx')).TopicView as typeof View })
afterEach(() => resetHappyDom())
const root = makeConversation(1, { title: 'First question' })
const props = { conversation: root, mobile: false, isSplit: false }
const scope = { pluginId: 'builtin:groups', id: 'alpha' }
const personal = { ...scope, id: 'personal' }
const directory = { defaultGroupId: personal.id, revision: 1, groups: [{ id: 'personal', label: 'Personal' }, { id: 'alpha', label: 'Design' }], byConversation: { 1: 'alpha', 2: 'alpha', 3: 'alpha', 4: 'alpha', 5: 'alpha' } }
const topic = { sourceConversationId: 1, targetConversationId: 2, createdAt: 100, scope, canRemember: true }
const returned = { ...topic, sourceEntryId: 8, conclusion: { text: 'Tablet approved', entryId: 72, remembered: true, createdAt: 107 } }
const incoming = { ...topic, sourceConversationId: 3, targetConversationId: 1, sourceEntryId: 5 }
function fixture(topics: object[], relations: object[] = [], locale: 'en' | 'zh-CN' = 'zh-CN') {
  const state = { topics, relations, requests: [] as object[], requestDelay: undefined as Promise<void> | undefined, messages: [] as { messageId: string }[], replyDelay: undefined as Promise<void> | undefined, memoryFull: false,
    fullReply: undefined as string | undefined, fullTopics: undefined as object[] | undefined, fail: false,
    relationDelay: undefined as Promise<void> | undefined, delay: undefined as Promise<void> | undefined }
  let revision = 0
  const h = createBuiltinHostHarness({ pluginId, locale, conversationId: 1,
    conversations: [root, makeConversation(2, { title: 'Tablet', status: 'working', doing: 'Testing on iPad', runSubmissionIds: [15], runStartedAt: 100 }),
      makeConversation(3, { title: 'Upstream' }), makeConversation(4, { title: 'Phone' }), makeConversation(5, { title: 'Desktop' })],
    plugins: [makePlugin({ id: pluginId }), makePlugin({ id: scope.pluginId })],
    uiContributions: [
      { pluginId: scope.pluginId, surface: 'sidebar.item', spec: { id: 'groups', label: 'Projects', target: 'screen:builtin:groups/list', conversationGroups: { doc: 'groups', label: 'Project', groupParam: 'group' } } },
    ],
    docs: { revision: { generation: 'one', revision }, 'scope-directory': { pluginId: scope.pluginId, doc: 'groups' } },
    pluginDocs: { [`${scope.pluginId}/groups`]: directory },
    onAction: async (_, action, input) => {
      if (action === 'get') return makeConversationDetail(1, { entries: [{ id: 9, kind: 'pi.assistant', data: { truncated: true } }] })
      if (action === 'entry') {
        await state.replyDelay
        if (!state.fullReply) throw new Error('Reply unavailable')
        return { id: input.entryId, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'text', text: state.fullReply }] }] }
      }
      if (action === 'relations') {
        const requests = input.peerConversationId ? state.requests.slice(Number(input.offset), Number(input.offset) + Number(input.limit)) : undefined
        if (requests) await state.requestDelay
        else await state.relationDelay
        return { items: state.relations, requests }
      }
      if (action === 'messages') return { items: state.messages.filter(m => m.messageId === input.messageId), total: 1, unavailable: [] }
      if (action === 'topics') {
        if (input.peerConversationId) return { topics: state.fullTopics ?? [] }
        const snapshot = state.topics
        await state.delay
        return { topics: snapshot }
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
  const revise = () => act(async () => h.publishDoc('revision', { generation: 'one', revision: ++revision }))
  const wrap = (child: React.ReactElement) => <ConversationAttentionHost conversationId={root.id}>{child}</ConversationAttentionHost>
  const withMount: typeof h.withMount = (child, run, params) => h.withMount(wrap(child), handle => run({
    ...handle, rerender: next => handle.rerender(wrap(next)),
  }), params)
  return { ...h, state, revise, withMount }
}

test('header anchors and inline rows share reads, partition by call or entry and keep communication peers in the header', async () => {
  const h = fixture([returned, { ...topic, sourceCallId: 'c2', targetConversationId: 4 }, { ...topic, targetConversationId: 5 }, incoming],
    [{ conversationId: 4, source: true, updatedAt: 1 }, { conversationId: 6, updatedAt: 2, restricted: true }])
  const registered: Anchors[] = []
  let released = 0
  let related: readonly number[] = []
  const registerAnchors = (anchors: Anchors) => { registered.push(anchors); return () => { released++ } }
  await h.withMount(<>
    <View {...props} mode="header" registerChanges={rows => { related = rows.filter(row => !row.restricted).map(row => row.conversationId).sort(); return () => {} }} registerAnchors={registerAnchors} />
    <div id="entry"><View {...props} mode="inline" entryIds={[7, 8]} /></div>
    <div id="call"><View {...props} mode="inline" entryIds={[]} callIds={['c2']} /></div>
    <div id="manual"><View {...props} mode="inline" entryIds={[10, 11]} /></div>
    <div id="other"><View {...props} mode="inline" entryIds={[5]} /></div>
    <div id="tail"><View {...props} mode="inline" /></div>
  </>, async ({ container }) => {
    assert.deepEqual(registered, [{ entryIds: [8], callIds: ['c2'] }])
    assert.deepEqual(h.logs.actions.map(a => a.actionId).sort(), ['relations', 'topics'])
    assert.match(container.querySelector('#entry')!.textContent!, /开启讨论.*Tablet/)
    assert.doesNotMatch(container.querySelector('#entry')!.textContent!, /Testing on iPad|Tablet approved/)
    assert.match(container.querySelector('#call')!.textContent!, /Phone/)
    assert.equal(container.querySelector('#other')!.textContent, '')
    assert.match(container.querySelector('#tail')!.textContent!, /Desktop/)
    assert.equal(container.querySelector('#manual')!.textContent, '')
    assert.deepEqual(related, [2, 3, 4, 5])
    await actClick(buttonByText(container.querySelector('#entry')!, /Tablet/))
    assert.deepEqual(h.logs.previews, [[2]])
    await h.revise()
    assert.equal(registered.length, 1)
    assert.equal(released, 0)
    assert.equal(h.logs.actions.length, 4)
  })
  assert.equal(released, 1)
})

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const text = () => dialog().querySelector('textarea')!
async function select(index: number, part: string) {
  await actClick(dialog().querySelectorAll('[role="combobox"]')[index])
  await actClick([...document.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes(part)))
}

test('checking sources while editing a conclusion previews the original entries and keeps the draft', async () => {
  const h = fixture([incoming])
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    await actType(text(), 'Edited conclusion')
    await actClick(buttonByText(dialog(), '核对原会话'))
    assert.ok(!dialog())
    await actClick(buttonByText(container, '带回'))
    assert.equal(text().value, 'Edited conclusion')
    await actClick(buttonByText(dialog(), '查看回答原文'))
    assert.ok(!dialog())
    assert.deepEqual(h.logs.previews, [[3, 5], [1, 6]])
    assert.deepEqual([h.logs.screens, h.logs.splitScreens], [[], []])
  })
})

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
    await actClick(buttonByText(dialog(), '保存'))
    assert.equal(h.logs.actions.findLast(a => a.actionId === 'bring_back')?.input.expectedCreatedAt, 200)
  })
})

test('revision shortcuts respect unchanged text, explicit decisions and reply source changes across reopening', async () => {
  const h = fixture([{ ...incoming, conclusion: returned.conclusion }], [], 'en')
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    const writes = () => h.logs.actions.filter(a => a.actionId === 'bring_back')
    await actClick(buttonByText(container, 'Bring back'))
    const save = () => buttonByText(dialog(), 'Save')
    assert.ok(save().disabled)
    for (const value of [' ', ` ${returned.conclusion.text} `, returned.conclusion.text]) {
      await actType(text(), value)
      assert.ok(save().disabled)
      await actKey(text(), 'Enter', { ctrlKey: true })
      assert.equal(writes().length, 0)
    }
    await actClick(dialog().querySelector('[role="checkbox"]'))
    assert.ok(!save().disabled)
    await actClick(dialog().querySelector('[role="checkbox"]'))
    assert.ok(save().disabled)
    await select(1, 'Manual text')
    assert.ok(!save().disabled)
    await actClick(buttonByText(dialog(), 'Keep draft'))
    await actClick(buttonByText(container, 'Bring back'))
    assert.ok(!save().disabled)
    await actKey(text(), 'Enter', { ctrlKey: true })
    assert.equal(writes().length, 1)
    assert.equal(writes()[0]?.input.entryId, undefined)
    assert.equal(writes()[0]?.input.text, returned.conclusion.text)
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
    assert.ok(buttonByText(dialog(), '保存').disabled)
    await actKey(text(), 'Enter', { metaKey: true })
    assert.ok(!h.logs.actions.some(a => a.actionId === 'bring_back'))
    await actClick(buttonByText(dialog(), '用当前草稿修订'))
    await actKey(text(), 'Enter', { metaKey: true })
    assert.equal(h.logs.actions.findLast(a => a.actionId === 'bring_back')?.input.expectedCreatedAt, 107)
  })
})

test('revise from the source with an explicit artifact, keeping the original decision opt-in separate', async () => {
  const h = fixture([returned])
  const detail = makeConversationDetail(2, { entries: [] })
  h.port.getConversationDetail = () => detail
  const preview: unknown[] = []
  h.port.openArtifactPreview = (...args) => preview.push(args)
  await h.withMount(<UiStateProvider store={h.store.uiState}><Related /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '修订'))
    assert.equal(text().value, returned.conclusion.text)
    assert.equal(dialog().querySelector('[role="checkbox"]')?.getAttribute('aria-checked'), 'false')
    await actClick(buttonByText(dialog(), /预览/))
    assert.deepEqual(preview, [['file1', 2, undefined]])
    await actClick(dialog().querySelector('[aria-label="采用「Preview.html」"]'))
    assert.equal(text().value, returned.conclusion.text)
    assert.ok(!buttonByText(dialog(), '保存').disabled)
    await actType(text(), 'New tablet layout')
    await actClick(buttonByText(dialog(), '保存'))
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

test('discussion anchors deduplicate entries and calls without loading message history', async () => {
  const h = fixture([returned, { ...topic, targetConversationId: 5, sourceEntryId: 8 },
    { ...topic, sourceCallId: 'same', targetConversationId: 4 }, { ...topic, sourceCallId: 'same', targetConversationId: 3 }])
  let anchors: Anchors | undefined
  await h.withMount(<>
    <View {...props} mode="header" registerAnchors={a => { anchors = a; return () => { anchors = undefined } }} />
    <View {...props} mode="inline" entryIds={[8, 12]} />
    <View {...props} mode="inline" />
  </>, async ({ container }) => {
    assert.deepEqual(anchors, { entryIds: [8], callIds: ['same'] })
    assert.deepEqual(h.logs.actions.map(a => a.actionId).sort(), ['relations', 'topics'])
    assert.equal(container.querySelectorAll('button').length, 2)
    assert.match(container.textContent!, /Tablet.*Desktop/)
  })
})

test('manual text omits provenance, dismissal asks before closing and changing the draft gives a new request ID', async () => {
  const h = fixture([{ ...incoming, canRemember: false }])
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
    assert.deepEqual(writes[0]?.scope, scope)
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
function Related({ mobile = false, onNavigate, representedAsks }: Pick<ConversationThreadsSlotProps, 'representedAsks'> & { mobile?: boolean; onNavigate?: () => void }) {
  const { relations, outlets, registerChanges, attach, attachActions, cardActions } = useRelationOutlets()
  const sources = useConversationActivity(root.id)
  const { items } = useActivity(sources, new Set(relations.filter(r => !r.restricted).map(r => r.conversationId)))
  return <>
    <View {...props} mode="changes" mobile={mobile} onNavigate={onNavigate} representedAsks={representedAsks} registerChanges={registerChanges} outlets={outlets} cardActions={cardActions} />
    <RelatedConversations sources={sources} currentId={root.id} items={items} relations={relations} actions={{ attachActions, attach, onExpand() {}, onPreview() {}, onLeave() {} }} />
  </>
}
function relatedView(facts?: ReadonlyMap<number, ConversationAttention>, mobile = false, onNavigate?: () => void) {
  return <ConversationAttentionContext.Provider value={{ getSnapshot: () => facts, subscribe: () => () => {} }}>
    <Related mobile={mobile} onNavigate={onNavigate} />
  </ConversationAttentionContext.Provider>
}
const rows = (container: Element, group?: string) => Array.from(container.querySelectorAll<HTMLElement>(group ? `[data-section="bucket:${group}"] [data-conversation-id]` : '[data-conversation-id]' ))
const rowFor = (container: Element, text: string) => {
  const row = rows(container).find(row => row.textContent?.includes(text) || row.getAttribute('aria-label') === text)
  assert.ok(row, `Missing row ${text}: ${container.textContent}`)
  return row
}

test('messages and discussions share one source card, while message-only peers retain their own live status', async () => {
  const h = fixture([returned, incoming], [
    { conversationId: 2, source: true, updatedAt: 80 },
    { conversationId: 3, updatedAt: 90 },
    { conversationId: 4, updatedAt: 100 },
  ])
  await h.withMount(<Related />, async ({ container }) => {
    assert.equal(rows(container).length, 3)
    assert.equal(container.querySelectorAll('[data-section="source"] [data-conversation-id]').length, 2)
    assert.match(rowFor(container, 'Tablet').textContent!, /Tablet approved/)
    await actClick(buttonByText(rowFor(container, 'Upstream'), '原问题'))
    assert.deepEqual(h.logs.previews, [[3, 5]])
    await h.updateConversation(makeConversation(4, { title: 'Phone', status: 'working', quiet: true, doing: 'Private progress' }))
    assert.ok(rows(container, 'running').includes(rowFor(container, 'Phone')))
    assert.doesNotMatch(container.textContent!, /Private progress/)
    assert.deepEqual(h.logs.actions.map(a => a.actionId).sort(), ['relations', 'topics'])
  })
})

test('同会话按需展开分页，查看结果按消息定位，刷新分组保留正文和证据', async () => {
  const peer = { conversationId: 4, updatedAt: 10, requestCount: 9, activity: 'running' }
  const h = fixture([], [peer, { conversationId: 5, restricted: true, requestCount: 1, updatedAt: 8 }])
  h.state.requests = Array.from({ length: 9 }, (_, n) => ({ rootMessageId: `root${n}`, latestMessageId: `append${n}`,
    sourceConversationId: 1, targetConversationId: 4, sourceEntryId: n + 10, updatedAt: 12, title: `Draft ${n}`,
    activity: n === 2 ? 'running' : 'idle', waiting: n >= 2, resultMessageId: n < 2 ? `answer${n}` : undefined }))
  h.state.messages = [0, 1].map(n => ({ messageId: `answer${n}`, intent: 'result', text: `Verified ${n}`,
    sourceConversationId: 4, targetConversationId: 1, sourceEntryId: 50 + n, evidence: [{ conversationId: 4, entryId: 70 + n }] }))
  await h.withMount(<Related />, async ({ container }) => {
    assert.deepEqual(h.logs.actions.map(a => a.actionId).sort(), ['relations', 'topics'])
    assert.equal(container.querySelectorAll('.collab-requests').length, 1)
    await actClick(buttonByText(container, /请求 · 9/))
    assert.deepEqual(h.logs.actions.at(-1)?.input, { conversationId: 1, peerConversationId: 4, offset: 0, limit: 8 })
    assert.match(container.textContent!, /尚未收到回复/)
    assert.doesNotMatch(container.textContent!, /Draft 8/)
    await actClick(container.querySelector<HTMLButtonElement>('[aria-label="下一页"]')!)
    assert.match(container.textContent!, /Draft 8/)
    await h.revise()
    assert.match(container.textContent!, /Draft 8/)
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'relations' && a.input.peerConversationId === 4).map(a => a.input.offset), [0, 8, 8])
    await actClick(container.querySelector<HTMLButtonElement>('[aria-label="上一页"]')!)
    const first = container.querySelector<HTMLElement>('.collab-requests .helmx-list-row')!
    await actClick(buttonByText(first, '原问题'))
    assert.deepEqual(h.logs.previews, [[1, 10]])
    const prior = h.logs.actions.length
    await actClick(buttonByText(first, '查看结果'))
    assert.deepEqual(h.logs.actions.slice(prior).map(a => [a.actionId, a.input.messageId]), [['messages', 'answer0']])
    h.state.relations = [{ ...peer, activity: 'idle' }]
    await h.revise()
    assert.match(document.body.textContent!, /Verified 0/)
    assert.ok(rows(container, 'idle').includes(rowFor(container, 'Phone')))
    await actClick(buttonByText(document.body, /证据 #4/))
    assert.deepEqual(h.logs.previews.at(-1), [4, 70])
  })
})

test('阻塞单独计入角标，刷新期间保留冷会话登记，原问题跳回当前会话时关闭遮挡', async () => {
  const h = fixture([], [{ conversationId: 4, updatedAt: 1, requestCount: 1, activity: 'needs_attention' }])
  h.state.requests = [{ rootMessageId: 'root', title: 'Blocked', sourceConversationId: 1, sourceEntryId: 42, activity: 'needs_attention' }]
  const changes = deferred<void>()
  let badge: readonly number[] = [], closed = 0
  await h.withMount(<><View {...props} mode="header" registerChanges={rows => { badge = rows.filter(row => !row.restricted && row.activity === 'needs_attention').map(row => row.conversationId); return () => { badge = [] } }} />
    <Related onNavigate={() => closed++} /></>, async ({ container }) => {
    assert.deepEqual(badge, [4])
    await actClick(buttonByText(container, /请求 · 1/))
    await actClick(buttonByText(container, '原问题'))
    assert.deepEqual(h.logs.previews, [[1, 42]])
    assert.equal(closed, 1)
    h.state.relationDelay = changes.promise
    await h.revise()
    assert.equal(rows(container).length, 1)
    await act(async () => changes.resolve())
    assert.match(container.textContent!, /Blocked/)
  })
})

test('跨范围后丢弃迟到的请求页，恢复后不显示上次展开的旧正文', async () => {
  const peer = { conversationId: 4, updatedAt: 1, requestCount: 1, activity: 'idle' }
  const h = fixture([], [peer])
  const old = deferred<void>()
  h.state.requestDelay = old.promise
  h.state.requests = [{ rootMessageId: 'root', latestMessageId: 'old', title: 'Private draft', activity: 'idle' }]
  await h.withMount(<Related />, async ({ container }) => {
    await actClick(buttonByText(container, /请求 · 1/))
    assert.equal(h.logs.actions.at(-1)?.input.peerConversationId, 4)
    h.state.relations = [{ conversationId: 4, restricted: true, updatedAt: 2 }]
    await h.revise()
    await act(async () => old.resolve())
    assert.doesNotMatch(container.textContent!, /Private draft|请求 · 1/)
    h.state.requestDelay = undefined
    h.state.requests = [{ rootMessageId: 'root', latestMessageId: 'new', title: 'Current draft', activity: 'idle' }]
    h.state.relations = [peer]
    await h.revise()
    assert.match(container.textContent!, /Current draft/)
    assert.doesNotMatch(container.textContent!, /Private draft/)
  })
})

test('discussion groups observe child signals, silent turns and idle peers', async () => {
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
    expect('running', 'working')
    await h.updateConversation({ ...wake, status: 'idle' })
    expect('idle')
    const child = makeConversation(20, { parentConversationId: 2, status: 'working' })
    await h.updateConversation(child)
    await rerender(view({ ...quiet, hasRunning: true }))
    expect('running', 'working')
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

test('an expanded conclusion editor keeps both draft and identity as a discussion changes groups', async () => {
  const conclusion = { ...returned, targetConversationId: 5, conclusion: { ...returned.conclusion, text: '[old]', createdAt: 1 } }
  const h = fixture([conclusion, incoming], [{ conversationId: 4, updatedAt: 4 }])
  const detail = makeConversationDetail(5)
  h.port.getConversationDetail = () => detail
  const facts = new Map([[4, quiet], [5, quiet]])
  const view = (activity: ConversationAttention) => <UiStateProvider store={h.store.uiState}>{relatedView(new Map(facts).set(5, activity))}</UiStateProvider>
  await h.withMount(view(quiet), async ({ container, rerender }) => {
    await actClick(buttonByText(rowFor(container, '[old]'), '修订'))
    const editor = text()
    await actType(editor, 'In progress')
    h.state.relations = [{ conversationId: 4, updatedAt: 7 }]
    await h.revise()
    await h.updateConversation(makeConversation(5, { title: 'Desktop', status: 'working' }))
    await rerender(view({ ...quiet, hasRunning: true }))
    assert.ok(rows(container, 'running').includes(rowFor(container, 'Desktop')))
    await h.updateConversation(makeConversation(5, { title: 'Desktop' }))
    await rerender(view(quiet))
    assert.equal(rows(container, 'idle').length, 2)
    assert.ok(text() === editor)
    assert.equal(editor.value, 'In progress')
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

test('the related panel loads a long conclusion only for revision and never submits a preview', async () => {
  const preview = { ...returned, conclusion: { ...returned.conclusion, text: '结论开头…', truncated: true } }
  const full = '结论开头' + '完整内容'.repeat(5000) + '最终结论'
  const h = fixture([preview])
  h.setConversationSummary(makeConversation(2, { status: 'done' }))
  h.state.fullTopics = [{ ...returned, conclusion: { ...returned.conclusion, text: full } }]
  const detail = makeConversationDetail(2)
  h.port.getConversationDetail = () => detail
  await h.withMount(<UiStateProvider store={h.store.uiState}><Related /></UiStateProvider>, async ({ container }) => {
    assert.deepEqual(h.logs.actions.filter(a => a.actionId === 'topics').map(a => a.input), [{ conversationId: 1, preview: true }])
    assert.match(container.textContent!, /结论开头…/)
    await actClick(buttonByText(container, '查看结论'))
    assert.deepEqual(h.logs.previews, [[2, 72]])
    const latest = h.state.fullTopics
    h.state.fullTopics = [{ ...returned, conclusion: { ...returned.conclusion, createdAt: 108, text: 'Concurrent change' } }]
    await actClick(buttonByText(container, '修订'))
    assert.equal(text().value, '')
    assert.ok(buttonByText(dialog(), '保存').disabled)
    assert.match(dialog().textContent!, /结论已变更或不可用/)
    h.state.fullTopics = latest
    await actClick(buttonByText(dialog(), '重试'))
    assert.ok(text().value === full)
    assert.ok(buttonByText(dialog(), '保存').disabled)
    await actType(text(), `${full}（修订）`)
    await actClick(buttonByText(dialog(), '保存'))
    assert.ok(h.logs.actions.find(a => a.actionId === 'bring_back')?.input.text === `${full}（修订）`)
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

test('a project topic from a personal assistant offers an explicit return with the exact destination and no memory option', async () => {
  const h = fixture([{ ...incoming, scope: personal, targetScope: scope, canRemember: false }])
  h.publishDoc('groups', { ...directory, byConversation: { 1: 'alpha', 3: personal.id } }, scope.pluginId)
  await h.withMount(<UiStateProvider store={h.store.uiState}><View {...props} mode="header" /></UiStateProvider>, async ({ container }) => {
    await actClick(buttonByText(container, '带回'))
    assert.ok(!dialog().querySelector('[role="checkbox"]'))
    await actType(text(), 'Explicit conclusion')
    await actClick(buttonByText(dialog(), '确认带回'))
    const write = h.logs.actions.find(a => a.actionId === 'bring_back')!.input
    assert.deepEqual([write.scope, write.targetScope, write.remember, write.text], [personal, scope, false, 'Explicit conclusion'])
    assert.deepEqual(h.logs.submissions, [])
  })
})
