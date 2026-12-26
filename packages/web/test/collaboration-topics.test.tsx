import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { UiStateProvider } from '@helmx/ui'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { collaboration as pluginId, loadCollaborationClient } from './collaboration-fixture.js'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { deferred, makeConversation, makeConversationDetail } from './helpers/fixtures.js'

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
const task = { ...topic, placement: 'inline', dispatchId: 'a'.repeat(32), text: 'Test the layout', reports: [], status: 'pending', submissionId: 15 }
function fixture(topics: object[], tasks: object[] = [], locale: 'en' | 'zh-CN' = 'zh-CN') {
  const state = { topics, tasks, fail: false, delay: undefined as Promise<void> | undefined }
  let revision = 0
  const h = createBuiltinHostHarness({ pluginId, locale, conversationId: 1,
    conversations: [root, makeConversation(2, { title: 'Tablet', status: 'working', doing: 'Testing on iPad', runSubmissionId: 15 }),
      makeConversation(3, { title: 'Upstream' }), makeConversation(4, { title: 'Phone' }), makeConversation(5, { title: 'Desktop' })],
    docs: { revision: { generation: 'one', revision, recent: [] }, 'scope-directory': { pluginId: scope.pluginId, doc: 'groups' } },
    pluginDocs: { [`${scope.pluginId}/groups`]: directory },
    onAction: async (_, action, input) => {
      if (action === 'topics') {
        const snapshot = state.topics
        await state.delay
        return { topics: snapshot }
      }
      if (action === 'dispatches') {
        const offset = Number(input.offset ?? 0)
        return { total: tasks.length, dispatches: tasks.slice(offset, offset + Number(input.limit)) }
      }
      if (action === 'artifacts') return { total: 1, items: [{ artifact: { id: 'file1', name: 'Preview.html', conversationId: 2, mimeType: 'text/html', size: 35 } }] }
      assert.equal(action, 'bring_back')
      if (state.fail) throw new Error('connection lost')
      const selected = state.topics.find(row => 'sourceConversationId' in row && row.sourceConversationId === input.sourceConversationId)
      const result = { ...selected, conclusion: { text: input.text, remembered: input.remember, createdAt: 200, entryId: input.entryId } }
      state.topics = state.topics.map(row => row === selected ? result : row)
      return result
    },
  })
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
    [{ ...task, sourceEntryId: 11 }, { ...task, dispatchId: 'manual', text: 'From editor' },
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
    assert.match(container.querySelector('#entry')!.textContent!, /Tablet approved.*已记为项目约定/)
    assert.match(container.querySelector('#call')!.textContent!, /Phone.*继续讨论/)
    assert.equal(container.querySelector('#other')!.textContent, '')
    const tail = container.querySelector('#tail')!
    assert.match(container.querySelector('#manual')!.textContent!, /已委托.*Testing on iPad.*Test the layout/)
    assert.match(tail.textContent!, /Desktop.*已委托.*From editor.*待带回至/)
    assert.doesNotMatch(tail.textContent!, /Tablet approved|Already rendered|Phone|Test the layout/)
    await actClick(buttonByText(container, '查看原文'))
    await actClick(buttonByText(container.querySelector('#call')!, '继续讨论'))
    assert.deepEqual(h.logs.splitScreens, ['conversation:2?entry=72', 'conversation:4'])
    await h.revise()
    assert.equal(registered.length, 1)
    assert.equal(released, 0)
    assert.equal(h.logs.actions.length, 4)
  })
  assert.equal(released, 1)
})

test('map follows direct edges only, shows delivery separately from status and opens files on demand', async () => {
  const report = { ...task, kind: 'result', delivery: 'stored', reportId: 'r1', summary: 'Ready to ship', entryId: 83, createdAt: 120 }
  const h = fixture([returned, incoming, { ...topic, targetConversationId: 4 }, { ...topic, sourceConversationId: 4, targetConversationId: 5 }],
    [{ ...task, status: 'result', reports: [report] }], 'en')
  const previews: unknown[] = []
  h.port.openArtifactPreview = (...args) => previews.push(args)
  let back = 0
  await h.withMount(<View {...props} mode="map" onBack={() => { back++ }} />, async ({ container }) => {
    assert.equal(container.querySelectorAll('article').length, 4)
    assert.match(container.textContent!, /First question.*Tablet approved.*Upstream.*Phone.*Reported.*Ready to ship.*Report saved/)
    assert.doesNotMatch(container.textContent!, /Desktop/)
    assert.equal(h.logs.actions.length, 3)
    await actClick(buttonByText(container, /Upstream/))
    await actClick(buttonByText(container, 'Reports & files'))
    await actClick(buttonByText(document.body, /Preview.html/))
    assert.deepEqual(previews, [['file1', 2, undefined]])
    assert.deepEqual(h.logs.splitScreens, ['conversation:3'])
    await actClick(buttonByText(container, 'Back to conversation'))
    assert.equal(back, 1)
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
    await actClick(buttonByText(container, '修订'))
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
    assert.match(dialog().textContent!, /部分回答被截断/)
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
    assert.equal(container.textContent!.split('Test the layout').length, 2)
    await h.updateConversation(makeConversation(2, { status: 'working', runSubmissionId: 16, doing: 'Different task' }))
    assert.doesNotMatch(container.textContent!, /Different task/)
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
