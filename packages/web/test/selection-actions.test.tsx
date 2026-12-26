import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act, type ComponentType } from 'react'
import { beforeAll, beforeEach, test } from 'vitest'
import { createPluginClientContext, PluginClientContext } from '@helmx/plugin-client'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/conversation-stores.js'
import { ConversationSelection, ConversationSelectionBar } from '../src/conversation/ConversationSelection.js'
import { TimelineFixture } from './helpers/timeline-fixture.js'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { openMenuAndClick } from './helpers/dom-interactions.js'
import { createViewport } from './helpers/shell-viewport.js'
import { deferred, makeAssistantEntry, makeConversation, makePlugin, makeUserEntry } from './helpers/fixtures.js'
import { assistantEntry, toolCall, toolRes } from './helpers/timeline-entries.js'

ensureHappyDom()
const collaboration = 'builtin:collaboration'
const team = 'test:team'
const alpha = { pluginId: team, id: 'a' }
const btw = 'builtin:btw'
const clients = new Map<string, ComponentType<Record<string, unknown>>>()
beforeAll(async () => {
  clients.set(collaboration, (await importBuiltinClientModule(collaboration, 'selection.tsx')).SelectionActions as ComponentType)
  clients.set(btw, (await importBuiltinClientModule(btw, 'selection.tsx')).BtwSelectionActions as ComponentType)
})
beforeEach(() => resetHappyDom())
const conversation = makeConversation(1, { profileId: 'author' })
const reference = { provider: collaboration, id: 'source', label: 'Plan' }
const dialog = () => mustQuery<HTMLElement>(document.body, '[role="dialog"]')
const textarea = () => mustQuery<HTMLTextAreaElement>(dialog(), 'textarea')
const click = (label: string) => actClick(buttonByText(document.body, label))

function fixture(canCompare = true) {
  const state = { fail: false, delay: undefined as Promise<void> | undefined, wrongEntry: false }
  const h = createBuiltinHostHarness({ pluginId: collaboration, conversationId: 1, locale: 'zh-CN', conversations: [conversation],
    plugins: [collaboration, btw, team].map(id => makePlugin({ id, enabled: true })),
    uiContributions: [{ pluginId: team, surface: 'sidebar.item', spec: {
      id: 'teams', label: 'Teams', target: 'screen:test:team/teams',
      conversationGroups: { doc: 'directory', label: 'Team', groupParam: 'team' },
    } }],
    onAction: async (_, actionId, input) => {
      await state.delay
      if (state.fail) throw new Error('offline')
      if (actionId === 'ask') return { btwConversationId: 53 }
      if (actionId === 'dispatch') return { sourceConversationId: 1, targetConversationId: 42, dispatchId: 'a'.repeat(32), scope: input.expectedScope ?? undefined }
      const entry = state.wrongEntry ? 71 : input.sourceEntryId
      return { ...input, profileId: 'author', scope: null, reference: { ...reference, target: `conversation:1${entry ? `?entry=${entry}` : ''}` } }
    },
  })
  const profiles = [{ id: 'author' }]
  h.port.getProfiles = () => profiles
  const navigation = { active: false, canCompare, toggle() {}, openIfEmpty: () => false }
  h.port.workbenchNavigation = () => ({ getSnapshot: () => navigation, subscribe: () => () => {} })
  const drafts: unknown[] = []
  h.port.openAgentStandby = (profileId, options) => { drafts.push({ profileId, options }); return true }
  h.port.slots = {
    collectItems: target => target !== 'builtin:conversation/selection' ? [] : h.port.getPluginsSnapshot().plugins.filter(p => clients.has(p.id)).map(({ id }) => ({
      pluginId: id, contributionId: 'selection', spec: { id: 'selection', target, client: { module: 'selection.tsx', export: 'SelectionActions' } },
    })),
    renderItem: ({ pluginId }, { slotProps, conversationId }) => {
      const Component = clients.get(pluginId)!
      return <PluginClientContext.Provider value={createPluginClientContext(h.port, pluginId, conversationId)}><Component {...slotProps} /></PluginClientContext.Provider>
    },
  }
  const move = (id?: string) => act(() => h.publishDoc('directory', {
    revision: 1, groups: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }], byConversation: id ? { 1: id } : {},
  }, team))
  move()
  return { ...h, state, drafts, move }
}

async function select(node: Node, end: Node = node) {
  await act(async () => {
    const range = document.createRange()
    range.setStart(node, 0)
    range.setEnd(end, end.textContent!.length)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
}

test('timeline limits actions to message bodies and anchors the editable draft to the answer after tools', async () => {
  const h = fixture()
  const entries = [makeUserEntry('Question', { id: 5 }), assistantEntry(6, [toolCall('read', 'read', {})]),
    toolRes(7, 'read', 'read'), makeAssistantEntry('Answer', { id: 8 })]
  await h.withMount(<TimelineFixture readingActive conversation={conversation} detailEntries={entries} onRequestEdit={() => {}} />, async ({ container }) => {
    const question = mustQuery(container, '.msg-human-pill .msg-ai-body p').firstChild!
    const answer = mustQuery(container, '.msg-ai-block .msg-ai-body[data-answer-block] p').firstChild!
    await select(question, answer)
    assert.ok(!container.querySelector('[data-helmx-selection-bar]'))
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    editor.textContent = 'Private draft'
    answer.parentElement!.append(editor)
    await select(editor.firstChild!)
    assert.ok(!container.querySelector('[data-helmx-selection-bar]'))
    await select(question)
    assert.deepEqual([...container.querySelectorAll('[data-selection-action]')].map(b => b.textContent), ['临时问', '单独讨论', '交给 AI'])
    await click('单独讨论')
    assert.equal(textarea().value, 'Question')
    assert.ok(!container.querySelector('[data-helmx-selection-bar]'))
    await click('取消')
    await select(answer)
    await click('单独讨论')
    assert.equal(textarea().value, 'Answer')
    assert.equal(h.logs.actions.length, 0)
    await actType(textarea(), 'Follow up')
    h.state.wrongEntry = true
    await click('打开草稿')
    assert.equal(h.drafts.length, 0)
    h.state.wrongEntry = false
    await click('打开草稿')
    assert.deepEqual(h.logs.actions.at(-1), { pluginId: collaboration, actionId: 'suggest_discussion',
      input: { conversationId: 1, expectedScope: null, sourceEntryId: 8, suggestions: [{ title: 'Follow up', draft: 'Follow up' }] } })
    assert.deepEqual(h.drafts, [{ profileId: 'author', options: { split: true, onlyIfEmpty: true,
      appendText: 'Follow up', references: [{ ...reference, target: 'conversation:1?entry=8' }] } }])
    assert.deepEqual(h.logs.submissions, [])
  })
})

test('inline dispatch freezes the human source entry when the native selection disappears', async () => {
  const h = fixture(false)
  const entries = [makeUserEntry('Investigate this', { id: 15 })]
  await h.withMount(<TimelineFixture readingActive conversation={conversation} detailEntries={entries} onRequestEdit={() => {}} />, async ({ container }) => {
    await select(mustQuery(container, '.msg-human-pill .msg-ai-body p').firstChild!)
    await click('交给 AI')
    assert.equal(h.logs.actions.length, 0)
    assert.ok(!container.querySelector('[data-helmx-selection-bar]'))
    await click('确认委托')
    const call = h.logs.actions[0]!
    assert.equal(call.actionId, 'dispatch')
    assert.deepEqual(call.input, {
      sourceConversationId: 1, expectedScope: null, placement: 'inline', sourceEntryId: 15, title: 'Investigate this', text: 'Investigate this', requestId: call.input.requestId,
    })
    await click('查看会话')
    assert.deepEqual(h.logs.screens, ['conversation:42'])
  })
})

test('delegate requires confirmation, deduplicates pending and retried requests and links to the admitted target', async () => {
  const h = fixture()
  const draft = <ConversationSelection conversationId={1} isSplit={false} text="Research" />
  await h.withMount(draft, async ({ container }) => {
    const open = () => openMenuAndClick(mustQuery(container, '[aria-label="草稿操作"]'), '交给 AI')
    await open()
    await click('取消')
    await open()
    assert.equal(h.logs.actions.length, 0)
    await actType(textarea(), 'Research alternatives')
    const gate = deferred<void>()
    h.state.delay = gate.promise
    h.state.fail = true
    await click('确认委托')
    assert.ok(buttonByText(dialog(), '确认委托').disabled)
    assert.equal(h.logs.actions.length, 1)
    await act(async () => { gate.resolve() })
    assert.match(dialog().textContent!, /offline/)
    h.state.fail = false
    await click('确认委托')
    const call = h.logs.actions[0]!
    assert.equal(call.actionId, 'dispatch')
    assert.ok(call.input.requestId)
    assert.equal(call.input.text, 'Research alternatives')
    assert.equal(call.input.sourceConversationId, 1)
    assert.equal(call.input.placement, 'inline')
    assert.ok(!('sourceEntryId' in call.input))
    assert.deepEqual(h.logs.actions[1], call)
    assert.match(dialog().textContent!, /#42/)
    await click('查看会话')
    assert.deepEqual(h.logs.splitScreens, ['conversation:42'])
  })
})

test('preview retains Ask AI, opens native BTW, and removes disabled actions and dialogs', async () => {
  const h = fixture(false)
  let asked = false
  const bar = (conversationId = 1) => <ConversationSelectionBar conversationId={conversationId} isSplit text="Excerpt" placement="bottom-dock"
    clear={() => {}} anchorRect={null} onAskSelection={() => { asked = true }} />
  await h.withMount(bar(), async ({ container, rerender }) => {
    await click('问 AI')
    assert.ok(asked)
    await click('临时问')
    assert.equal(textarea().value, 'Excerpt')
    await actType(textarea(), 'What does it mean?')
    assert.equal(h.logs.actions.length, 0)
    await click('提问')
    assert.deepEqual(h.logs.actions, [{ pluginId: btw, actionId: 'ask', input: { conversationId: 1, expectedScope: null, question: 'What does it mean?', keepOpen: true, wait: false } }])
    assert.deepEqual(h.logs.screens, ['conversation:53'])
    await click('交给 AI')
    await rerender(bar(2))
    assert.ok(!document.querySelector('[role="dialog"]'))
    await click('单独讨论')
    const snapshot = { ...h.port.getPluginsSnapshot(), plugins: [] }
    h.port.getPluginsSnapshot = () => snapshot
    await rerender(bar(2))
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.ok(!container.querySelector('[data-selection-action]'))
    assert.ok(buttonByText(container, '问 AI'))
    await rerender(<ConversationSelection conversationId={1} isSplit={false} text="Draft" />)
    assert.ok(!container.querySelector('button'))
  })
})

test('mobile discussion keeps existing drafts, omits entry for composer text and ignores a late response after navigation', async t => {
  const viewport = createViewport()
  t.onTestFinished(viewport.restore)
  viewport.set(320)
  const h = fixture()
  const draft = (id: number) => <ConversationSelection conversationId={id} isSplit={false} text="Plan" />
  await h.withMount(draft(1), async ({ container, rerender }) => {
    const open = () => openMenuAndClick(mustQuery(container, '[aria-label="草稿操作"]'), '单独讨论')
    await open()
    await click('打开草稿')
    assert.deepEqual(h.logs.actions[0]?.input, { conversationId: 1, expectedScope: null, suggestions: [{ title: 'Plan', draft: 'Plan' }] })
    assert.deepEqual(h.drafts, [{ profileId: 'author', options: { onlyIfEmpty: true, appendText: 'Plan', references: [{ ...reference, target: 'conversation:1' }] } }])
    const gate = deferred<void>()
    h.state.delay = gate.promise
    await open()
    await click('打开草稿')
    await rerender(draft(2))
    await act(async () => { gate.resolve() })
    assert.equal(h.drafts.length, 1)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

const actions = [['交给 AI', '确认委托'], ['单独讨论', '打开草稿'], ['临时问', '提问']] as const

test('draft actions keep the original composer membership even when opened after a move', async () => {
  const h = fixture()
  h.move('b')
  await h.withMount(<ConversationSelection conversationId={1} isSplit={false} text="Alpha draft" draftGroups={[alpha]} />, async ({ container }) => {
    for (const [label, submit] of actions) {
      await openMenuAndClick(mustQuery(container, '[aria-label="草稿操作"]'), label)
      assert.match(dialog().textContent!, /归属.*Alpha.*Beta/)
      assert.ok(buttonByText(dialog(), submit).disabled)
      await click('取消')
    }
    assert.deepEqual(h.logs.actions, [])
  })
})

test('an open selection keeps its source, reacts to moves and never adopts another entry or group', async () => {
  const h = fixture()
  const bar = (entryId: number) => <ConversationSelectionBar conversationId={1} entryId={entryId} isSplit={false}
    text={`Text ${entryId}`} placement="bottom-dock" clear={() => {}} anchorRect={null} />
  h.move('a')
  await h.withMount(bar(8), async ({ rerender }) => {
    for (const [label, submit] of actions) {
      await click(label)
      await actType(textarea(), 'Edited')
      h.move('b')
      await rerender(bar(9))
      assert.equal(textarea().value, 'Edited')
      assert.match(dialog().textContent!, /归属.*Alpha.*Beta/)
      assert.ok(buttonByText(dialog(), submit).disabled)
      h.move('a')
      await click(submit)
      const input = h.logs.actions.at(-1)!.input
      assert.deepEqual(input.expectedScope, alpha)
      if (label !== '临时问') assert.equal(input.sourceEntryId, 8)
      if (label === '交给 AI') await click('关闭')
      if (label === '单独讨论') {
        assert.match(dialog().textContent!, /归属已变更/)
        assert.deepEqual(h.drafts, [])
        await click('取消')
      }
      await rerender(bar(8))
    }
  })
})

test('a discussion response cannot navigate after an independent source joins a group', async () => {
  const h = fixture()
  const gate = deferred<void>()
  h.state.delay = gate.promise
  await h.withMount(<ConversationSelection conversationId={1} isSplit={false} text="Plan" draftGroups={[]} />, async ({ container }) => {
    await openMenuAndClick(mustQuery(container, '[aria-label="草稿操作"]'), '单独讨论')
    await actType(textarea(), 'Follow up')
    await click('打开草稿')
    h.move('a')
    await act(async () => { gate.resolve() })
    assert.match(dialog().textContent!, /归属.*Alpha/)
    assert.equal(textarea().value, 'Follow up')
    assert.deepEqual(h.drafts, [])
  })
})

test('occupied standby retains edited opening text and the source dialog until prefill succeeds', async t => {
  resetStandbyDrafts()
  t.onTestFinished(resetStandbyDrafts)
  const h = fixture(false)
  const key = standbyDraftKey({ panel: 'primary', profileId: 'author' })
  const prior = updateStandbyDraft(key, { text: 'Existing draft' })
  h.port.openAgentStandby = createPluginClientHostPort(h.store).openAgentStandby
  const before = h.store.getPrimaryTarget()
  let navigated = false
  await h.withMount(<ConversationSelectionBar conversationId={1} isSplit={false} text="Original" placement="bottom-dock"
    clear={() => {}} anchorRect={null} onNavigate={() => { navigated = true }} />, async () => {
    await click('单独讨论')
    await actType(textarea(), 'Edited opening')
    await click('打开草稿')
    assert.match(dialog().textContent!, /请先处理.*已有的草稿/)
    assert.equal(textarea().value, 'Edited opening')
    assert.equal(getStandbyDraft(key), prior)
    assert.equal(h.store.getPrimaryTarget(), before)
    assert.equal(navigated, false)
    updateStandbyDraft(key, { text: '' })
    await click('打开草稿')
    assert.ok(!document.querySelector('[role="dialog"]'))
    assert.equal(navigated, true)
    assert.equal(getStandbyDraft(key).text, 'Edited opening')
    assert.deepEqual(h.logs.submissions, [])
  })
})
