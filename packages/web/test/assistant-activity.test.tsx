import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, test, vi } from 'vitest'
import { ARCHIVED_TAG, CONVERSATION_THREADS_SLOT, OVERVIEW_CARD_META_SLOT } from '@helmx/protocol/browser'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { makeAsk, makeAssistantEntry, makeConversation, makeConversationDetail, makePlugin, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { openMenuAndClick } from './helpers/dom-interactions.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { createViewport } from './helpers/shell-viewport.js'

ensureHappyDom()
const { withStoreRoot } = await import('./helpers/host-store.js')
const { AssistantShortcut } = await import('../src/assistant/AssistantShortcut.js')
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { seedPluginClientModule, resetPluginClientCache } = await import('../src/lib/plugin-client.js')
const { Sidebar } = await import('../src/shell/Sidebar.js')
const { ChangesButton } = await import('../src/assistant/AssistantActivity.js')
const { coreRpc, conversationsApi } = await import('../src/lib/api.js')
const viewport = createViewport()
afterEach(() => { resetPluginClientCache(); vi.restoreAllMocks(); viewport.restore(); resetHappyDom() })

const pluginId = 'team'
const directory = {
  revision: 1, groups: [{ id: 'one', label: 'Alpine' }, { id: 'two', label: 'Canyon' }],
  byConversation: { 1: 'one', 3: 'one', 4: 'two' },
}
function setup() {
  const done = makeConversation(3, { title: 'Audit', status: 'done', unread: true, lastEntryId: 32, stateChangeSeq: 14 })
  const child = makeConversation(2, { parentConversationId: 1, ownedBy: 'helmx', title: 'Review', status: 'blocked', pendingAskCount: 2 })
  return makeTestStore({
    locale: 'zh-CN', plugins: [makePlugin({ id: pluginId })],
    uiContributions: [
      { pluginId, surface: 'sidebar.item', spec: { id: 'teams', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'follow', target: OVERVIEW_CARD_META_SLOT, trackingDoc: 'follow', client: { module: 'follow.tsx', export: 'Badge' } } },
    ],
    pluginDocs: {
      'team/groups': directory,
      'team/follow': { byConversation: { 4: 'open', 8: 'open', 9: 'resolved' }, attentionScopes: { 4: [{ pluginId, id: 'two' }] } },
    },
    conversations: [
      makeConversation(1, { title: 'Release' }), child, done, makeConversation(4, { title: 'Cross-team request' }),
      makeConversation(5, { title: 'Standalone', profileId: 'coder' }), makeConversation(6, { title: 'Lint', parentConversationId: 5, status: 'error', lastError: 'Missing types' }),
      makeConversation(7, { title: 'Another', status: 'done', unread: true }), makeConversation(8, { title: 'Check back' }), makeConversation(9, { title: 'Settled' }),
    ],
    pendingAsks: [
      makeAsk({ conversationId: 2, id: 'a', title: 'Older', createdAt: 80 }),
      makeAsk({ conversationId: 2, id: 'b', expectedStateSeq: 23, title: { en: 'Publish now?', 'zh-CN': '现在发布吗？' }, description: 'Two checks passed', createdAt: 100,
        decisions: [{ value: 'ok', label: 'Publish', recommended: true, validateAnswers: true }] }),
    ],
    conversationDetails: { 3: makeConversationDetail({ ...done, entries: [makeAssistantEntry('Found **three** cases.', { id: 32 })] }) },
  })
}

test('the fixed assistant entry reuses one real conversation tab, with a status light and one ordinary sidebar row', async () => {
  viewport.set(1280)
  const linked = makeConversation(7, { title: 'Linked', status: 'working' })
  const store = makeTestStore({ conversations: [linked, makeConversation(8, { title: 'Independent' })], primaryTarget: { kind: 'conversation', conversationId: 8 } })
  store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 7 })
  await withStoreRoot(store, <Sidebar />, async ({ host }) => {
    const entry = buttonByText(host, /My assistant/)
    assert.ok(entry.querySelector('[role="status"]'))
    assert.match(host.textContent!, /Independent/)
    assert.equal(host.querySelectorAll('[data-conversation-id="7"]').length, 1)
    await actClick(entry)
    assert.equal(entry.getAttribute('aria-current'), 'page')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    act(() => store.actions.openTarget('assistant'))
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key), ['c/8', 'c/7'])
    act(() => store.actions.openTarget('assistant', { split: true }))
    assert.equal(store.getNavSlice().rightOpen, false)
    act(() => store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 8 }))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    assert.match(host.textContent!, /Linked/)
    assert.equal(host.querySelectorAll('[data-conversation-id="8"]').length, 1)
    assert.equal(entry.getAttribute('aria-current'), null)
  }, { tooltip: true })
})

test('assistant chat, threads and workbench share the same tab, timeline and composer on mobile', async () => {
  viewport.set(390)
  const conv = makeConversation(7, { title: 'Long running chat' })
  const store = makeTestStore({ primaryTarget: { kind: 'assistant' }, conversations: [conv],
    conversationDetails: { 7: makeConversationDetail({ ...conv, entries: [makeUserEntry('Earlier input', { id: 11 })] }) },
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
  })
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads: () => null })
  store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 7 })
  await withStoreRoot(store, <ConversationPane conversationId={7} />, async ({ host }) => {
    const editor = await waitForComposerEditor(host)
    const timeline = mustQuery(host, '.timeline-scroll')
    await actType(editor, 'private note')
    await actClick(buttonByText(host, 'Threads'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7, view: 'map' })
    assert.equal(store.pendingHistoryMode, 'replace')
    assert.ok(editor === await waitForComposerEditor(host))
    await actClick(mustQuery(host, '.conv-workbench-btn'))
    assert.deepEqual(store.getLocationState().rightFrame, { kind: 'workbench', conversationId: 7, tab: 'artifacts' })
    await actClick(buttonByText(host, 'Chat'))
    assert.equal(editor.value, 'private note')
    assert.ok(timeline === mustQuery(host, '.timeline-scroll'))
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key), ['c/7'])
  })
})

test('assistant aliases resolve after the directory arrives, including a retained split and the locked source', () => {
  const store = setup()
  store.updateLive(s => ({ ...s, pluginDocs: {} }))
  store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 8 })
  store.actions.openTarget('assistant', { split: true })
  store.actions.openTarget({ kind: 'overview' })
  store.actions.openTarget('assistant')
  store.actions.openTarget({ kind: 'models' }, { split: true })
  store.actions.setRightLocked(true)
  store.updateLive(s => ({ ...s, pluginDocs: { 'team/groups': directory } }))
  assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/8')
  assert.equal(store.getNavSlice().rightLockKey, 'c/8')
  assert.equal(store.getRightTarget()?.kind, 'models')
  assert.equal(store.pendingHistoryMode, 'replace')
  store.actions.setRightLocked(false)
  store.actions.openTarget('conversation:1')
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 8 }])
})

test('a delayed catalog merges an existing conversation tab and preserves both workbenches without switching the selected frame', () => {
  const store = makeTestStore({ conversations: [makeConversation(1)] })
  store.setSseConnected(false)
  store.actions.openRightWorkbench({ tab: 'artifacts' })
  store.actions.openTarget('assistant')
  store.actions.openTarget({ kind: 'overview' }, { split: true })
  store.setSseConnected(true)
  assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key), ['c/1'])
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  assert.deepEqual(store.getRightTarget(), { kind: 'overview' })
  assert.deepEqual(store.getRightStage().tabs.map(frame => frame.kind), ['overview', 'workbench'])
  store.actions.collapseRightStage()
  store.navActions.applyExternalLocation({ primaryTarget: { kind: 'assistant' }, rightFrame: { kind: 'conversation', conversationId: 1 }, activeModal: null })
  assert.equal(store.getNavSlice().rightOpen, false)
  assert.equal(store.getRightStage().tabs.length, 2)
  assert.equal(store.pendingHistoryMode, 'replace')
})

test('assistant history searches personal roots, switches without writing preferences and changes the default in place', async () => {
  const one = makeConversation(1, { title: 'One', pinned: true })
  const two = makeConversation(2, { title: 'Two', updatedAt: 10 })
  const store = makeTestStore({ primaryTarget: { kind: 'conversation', conversationId: 1 }, conversations: [one, two,
    makeConversation(3, { title: 'Other', profileId: 'coder' }), makeConversation(4, { title: 'Group', hasGroupMembership: true }),
    makeConversation(5, { parentConversationId: 1 }), makeConversation(6, { tags: [ARCHIVED_TAG] }), makeConversation(7, { ownedBy: 'helmx' }),
  ], conversationDetails: { 1: makeConversationDetail(one), 2: makeConversationDetail(two) } })
  await withFetchJson({ 'PUT /api/preferences/ui': ({ json }: RecordedFetchCall) => json,
    'GET /api/skills/scoped/catalog': { nodeId: 'local', skills: [], shadowedNodeSkillIds: [] },
  }, async stub => withStoreRoot(store, <ConversationPane conversationId={1} />, async ({ host, rerender }) => {
    await openMenuAndClick(host.querySelector('.pane-more-menu button'), 'Assistant history')
    const picker = mustQuery(document, '.assistant-picker')
    const rows = () => [...picker.querySelectorAll('[role="listitem"]')]
    assert.deepEqual(rows().map(r => r.querySelector('.helmx-list-row-title')?.textContent), ['Two', 'One'])
    const input = mustQuery<HTMLInputElement>(picker, 'input')
    await actType(input, 'one')
    assert.equal(rows().length, 1)
    await actClick(buttonByText(picker, 'Set as default'))
    assert.equal(store.getPrefsSlice().uiPreferences.assistantHomeConversationId, 1)
    await actType(input, '#2')
    await actClick(buttonByText(picker, /Two/))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key), ['c/1', 'c/2'])
    await rerender(<ConversationPane conversationId={2} />)
    await openMenuAndClick(host.querySelector('.pane-more-menu button'), 'Assistant history')
    await actClick(buttonByText(document, 'Clear default'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
    await actClick(buttonByText(document, 'New assistant conversation'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
    assert.deepEqual(stub.calls.filter(c => c.method === 'PUT').map(c => (c.json as { assistantHomeConversationId?: number }).assistantHomeConversationId), [1, undefined])
  }))
})

test('assistant shortcut ignores other profiles, non-human roots, children, archived and grouped chats, including a stale default', () => {
  const store = setup()
  store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 1 })
  store.updateLive(s => ({ ...s, conversations: [
    makeConversation(1, { updatedAt: 99 }), makeConversation(2, { updatedAt: 98, parentConversationId: 1 }),
    makeConversation(3, { updatedAt: 97, hasGroupMembership: true }), makeConversation(4, { updatedAt: 96, ownedBy: 'helmx' }),
    makeConversation(5, { updatedAt: 95, tags: [ARCHIVED_TAG] }), makeConversation(6, { updatedAt: 94, profileId: 'coder' }),
    makeConversation(7, { pinned: true }), makeConversation(8, { updatedAt: 3 }), makeConversation(9, { updatedAt: 3 }),
  ] }))
  store.actions.openTarget('assistant')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 7 })
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  store.actions.openTarget('assistant')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
  store.updateLive(s => ({ ...s, conversations: s.conversations.filter(c => c.id < 7) }))
  store.actions.openTarget('assistant')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
  store.updateLive(s => ({ ...s, conversations: [...s.conversations, makeConversation(10)] }))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
})

test('a scoped assistant stays local while the sidebar can start a personal draft outside the project', async () => {
  const store = setup()
  store.actions.openTarget('conversation:1')
  await withStoreRoot(store, <><Sidebar /><ChangesButton conversationId={1} /></>, async ({ host }) => {
    assert.ok(host.querySelector('[aria-label="只看变化 3"]'))
    await actClick(mustQuery(host, '[aria-label="个人助手历史"]'))
    const history = mustQuery(document, '.assistant-picker')
    assert.match(history.textContent!, /Another/)
    assert.doesNotMatch(history.textContent!, /Release|Audit|Cross-team request|Standalone/)
    await actClick(mustQuery(document, '[role="dialog"] [aria-label="关闭"]'))
    await actClick(mustQuery(host, '[aria-label="新建个人助手会话"]'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant' })
  }, { tooltip: true })
})

test('offline assistant waits for a fresh snapshot and a stale picker action cannot overwrite another device', async () => {
  const store = makeTestStore({ conversations: [makeConversation(7), makeConversation(8)], primaryTarget: { kind: 'assistant' }, sseConnected: false })
  store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 7 })
  await withStoreRoot(store, <AssistantShortcut />, async ({ host, rerender }) => {
    assert.ok(!host.querySelector('textarea'))
    act(() => store.setSseConnected(true))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    await rerender(<Sidebar />)
    await actClick(mustQuery(host, '[aria-label="Assistant history"]'))
    const clear = buttonByText(document, 'Clear default')
    act(() => {
      store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 8 })
      clear.click()
    })
    assert.equal(store.getPrefsSlice().uiPreferences.assistantHomeConversationId, 8)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
  }, { tooltip: true })
})

test('a non-default assistant includes unrelated trees and accepts the original child approval in place without a work record', async () => {
  const store = setup()
  store.applyServerUiPreferences({ ...store.getPrefsSlice().uiPreferences, assistantHomeConversationId: 7 })
  store.actions.openTarget('conversation:8')
  await withFetchJson({ 'POST /api/asks/b/answer': { ok: true } }, async stub => withStoreRoot(store, <ChangesButton conversationId={8} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="只看变化 6"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.match(dialog.textContent!, /Alpine.*Release.*Review.*#2/)
    assert.match(dialog.textContent!, /Another/)
    assert.match(dialog.textContent!, /Missing types/)
    await actType(mustQuery<HTMLInputElement>(dialog, '.ask-dock input'), 'reviewed')
    await actClick(buttonByText(dialog, 'Publish'))
    assert.deepEqual(stub.calls.filter(c => c.method === 'POST').map(c => [c.pathname, c.json]), [
      ['/api/asks/b/answer', { answers: { confirm: 'reviewed' }, decision: 'ok', expectedStateSeq: 23 }],
    ])
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 8 })
  }))
})

test('project from descendant, global and independent counts follow directory membership, blockers and active requests', async () => {
  const store = setup()
  viewport.set(390)
  await withStoreRoot(store, <><ChangesButton /><ChangesButton conversationId={2} /><ChangesButton conversationId={5} /></>, async ({ host }) => {
    const buttons = () => [...host.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
    assert.deepEqual(buttons(), ['只看变化 6', '只看变化 3', '只看变化 1'])
    await actClick(mustQuery(host, '[aria-label="只看变化 1"]'))
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    assert.match(sheet.textContent!, /Standalone.*Lint.*Missing types/)
    assert.doesNotMatch(sheet.textContent!, /Another|Alpine|Cross-team|Check back/)
    await act(async () => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'team/groups': { ...directory, revision: 2, byConversation: { 1: 'two', 3: 'one', 4: 'two' } } } })))
    assert.deepEqual(buttons(), ['只看变化 6', '只看变化 3', '只看变化 1'])
    await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
    assert.deepEqual(buttons(), ['只看变化 5', '只看变化 2', '只看变化 1'])
  })
})

test('mobile changes keep the total and name, signal only real requests and jump to a collapsed approval', async () => {
  viewport.set(390)
  const store = setup()
  await withStoreRoot(store, <><ChangesButton /><ChangesButton conversationId={1} /><ChangesButton conversationId={5} /></>, async ({ host }) => {
    for (const [count, pending] of [[6, 2], [3, 2], [1, 0]] as const) {
      const button = mustQuery(host, `[aria-label="只看变化 ${count}"]`)
      assert.equal(button.textContent, `只看变化${count}`)
      assert.equal(button.title, `只看变化 · ${pending} 条待答，共 ${count} 条变化`)
      assert.equal(button.getAttribute('aria-description'), button.title)
      assert.ok(button.querySelector('svg'))
      assert.equal(!!button.querySelector('.badge-accent svg'), pending > 0)
    }
    await actClick(mustQuery(host, '[aria-label="只看变化 3"]'))
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    assert.equal(mustQuery(sheet, '.helmx-modal-title').textContent, '只看变化 · Alpine')
    assert.equal(mustQuery(sheet, 'h3').textContent, '等你决定 2')
    assert.equal(sheet.textContent!.split('现在发布吗？').length, 2)
    const [first, second] = sheet.querySelectorAll('[role="listitem"]')
    assert.match(first!.textContent!, /Alpine.*Release.*Review.*#2/)
    assert.match(first!.textContent!, /Two checks passed.*Publish建议/)
    assert.equal(sheet.querySelectorAll('[aria-pressed="true"]').length, 1)
    assert.ok(!sheet.querySelector('button button, form, input, textarea'))
    await actClick(buttonByText(second!, '去确认'))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: 'a' })
    assert.equal(store.getState().live.pendingAsks.length, 2)
    assert.equal(store.getConversationSummary(3)?.unread, true)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

test('one request previews all its prompts and localized choices once and jumps directly without answering', async () => {
  const ask = makeAsk({ id: 'release', kind: 'question', title: 'Questions', conversationId: 2, inputSchema: {
    type: 'object', additionalProperties: false, properties: {
      q1: { type: 'string', title: 'Which branch?' },
      q2: { type: 'string', title: 'Which channel?', oneOf: [
        ...Array.from({ length: 5 }, (_, i) => ({ const: `test${i}` })),
        { const: 'stable', title: 'Stable', description: 'Fully tested', 'x-helmx': { recommended: true } },
      ] },
    },
  } })
  const store = makeTestStore({ conversations: [makeConversation(2, { title: 'Deploy', profileId: 'coder' })], pendingAsks: [ask] })
  const call = vi.spyOn(coreRpc, 'call')
  await withStoreRoot(store, <ChangesButton conversationId={2} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Changes only 1"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.equal(mustQuery(dialog, 'h3').textContent, 'Waiting for you 1')
    assert.deepEqual(dialog.textContent!.match(/Which [a-z]+\?/g), ['Which branch?', 'Which channel?'])
    assert.match(dialog.textContent!, /test0.*test4.*StableRecommendedFully tested/)
    await actClick(buttonByText(dialog, 'Answer'))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: 'release' })
    assert.equal(call.mock.calls.length, 0)
  })
})

test('new requests leave the open question and focus in place, settled requests hand off without a stale action', async () => {
  viewport.set(1280)
  const first = makeAsk({ id: 'question', kind: 'question', title: 'Questions', description: 'Which channel?', inputSchema: {
    type: 'object', additionalProperties: false, properties: { channel: { title: 'Which channel?', type: 'string', enum: ['Stable', 'Beta'] } },
  } })
  const next = makeAsk({ id: 'approval', title: 'Approve rollout?', createdAt: 20, decisions: [{ value: 'allow', label: 'Allow rollout', validateAnswers: true }] })
  const store = makeTestStore({ conversations: [makeConversation(1, { title: 'Release', status: 'blocked', pendingAskCount: 2 })], pendingAsks: [first] })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    const button = mustQuery(host, 'button')
    await actClick(button)
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.equal(dialog.textContent!.split('Which channel?').length, 2)
    assert.match(dialog.textContent!, /Stable.*Beta/)
    const trigger = buttonByText(dialog, /Which channel/)
    act(() => trigger.focus())
    await actKey(trigger, 'ArrowRight')
    const answer = buttonByText(dialog, 'Answer')
    assert.ok(document.activeElement === answer)
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [next, first] })))
    assert.equal(button.title, 'Changes only · 2 pending, 2 changes in total')
    assert.match(dialog.textContent!, /Which channel.*Stable.*Approve rollout/)
    assert.doesNotMatch(dialog.textContent!, /Allow rollout/)
    assert.ok(document.activeElement === answer)
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [next] })))
    assert.ok(!answer.isConnected)
    assert.doesNotMatch(dialog.textContent!, /Which channel|Answer/)
    assert.match(dialog.textContent!, /Allow rollout/)
    assert.ok(document.activeElement === buttonByText(dialog, /Approve rollout/))
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [] })))
    assert.equal(button.title, 'Changes only · 0 pending, 1 change in total')
    assert.ok(!button.querySelector('.badge-accent'))
    assert.doesNotMatch(dialog.textContent!, /Approve rollout|Allow rollout/)
    assert.ok(dialog.contains(document.activeElement))
    assert.equal(store.getNavSlice().requestedAsk, undefined)
  })
})

test('a late first request can expand without stealing focus, and an explicit collapse lasts until the dialog closes', async () => {
  viewport.set(390)
  const store = makeTestStore({ conversations: [makeConversation(1)] })
  const ask = makeAsk({ title: 'Start release?', description: 'Staging passed.' })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    const button = mustQuery(host, '[aria-label="Changes only 0"]')
    act(() => button.focus())
    await actClick(button)
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    const close = mustQuery(sheet, 'button[aria-label="Close"]')
    act(() => close.focus())
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [ask] })))
    assert.match(sheet.textContent!, /Staging passed/)
    assert.ok(document.activeElement === close)
    await actClick(buttonByText(sheet, /Start release/))
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [makeAsk({ id: 'later', createdAt: 10 }), ask] })))
    assert.ok(!sheet.querySelector('[aria-pressed="true"]'))
    await actClick(close)
    await waitForCondition(() => document.activeElement === button)
    await actClick(button)
    assert.match(mustQuery(document, '[aria-pressed="true"]').textContent!, /Ask later/)
  })
})

test('the changes list keeps the full request count while mounting only a window and one set of options', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(66)
  const pendingAsks = Array.from({ length: 90 }, (_, i) => makeAsk({ id: `request-${i}`, createdAt: i, decisions: [
    { value: 'yes', label: `Option ${i}`, validateAnswers: true },
  ] }))
  const store = makeTestStore({ conversations: [makeConversation(1)], pendingAsks })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Changes only 90"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.equal(mustQuery(dialog, 'h3').textContent, 'Waiting for you 90')
    assert.ok(dialog.querySelectorAll('[role="listitem"]').length < 90)
    assert.deepEqual(dialog.textContent!.match(/Option [0-9]+/g), ['Option 89'])
    await actClick(buttonByText(dialog, /request-88/))
    assert.deepEqual(dialog.textContent!.match(/Option [0-9]+/g), ['Option 88'])
    await actClick(buttonByText(dialog, /request-88/))
    assert.doesNotMatch(dialog.textContent!, /Option/)
  })
})

test('desktop preview reads without touching the pane, scoped mark read sends CAS and preserves pending decisions', async () => {
  viewport.set(1280)
  const store = setup()
  const patch = vi.spyOn(conversationsApi, 'patch').mockImplementation(async id => {
    const read = { ...store.getConversationSummary(id)!, unread: false }
    store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => c.id === id ? read : c) }))
    return read
  })
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.ok(!dialog.classList.contains('helmx-mobile-sheet'))
    assert.match(dialog.textContent!, /Alpine.*等你决定.*已完成.*Found three cases/)
    assert.doesNotMatch(dialog.textContent!, /Canyon|Missing types|Another/)
    await actClick(buttonByText(dialog, /Audit/))
    assert.ok(buttonByText(dialog, '回到原文'))
    assert.equal(patch.mock.calls.length, 0)
    await actClick(buttonByText(dialog, '标为已读'))
    assert.deepEqual(patch.mock.calls, [[3, { unread: false, expectedStateSeq: 14 }]])
    assert.match(dialog.textContent!, /现在发布吗？.*Older/)
    assert.doesNotMatch(dialog.textContent!, /Audit|标为已读/)
    assert.ok(host.querySelector('[aria-label="只看变化 2"]'))
    const older = buttonByText(dialog, /Older/)
    await actClick(older)
    await actClick(buttonByText(older.closest('[role="listitem"]')!, '去确认'))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: 'a' })
  })
})

test('run receipts are shared across scopes and ignore tool traffic, while a new run counts again', async () => {
  const run = makeConversation(2, { status: 'working', runStartedAt: 12, doing: 'Checking types', lastEntryId: 4 })
  const store = makeTestStore({ conversations: [run] })
  const call = vi.spyOn(coreRpc, 'call')
  await withStoreRoot(store, <><ChangesButton /><ChangesButton conversationId={2} /></>, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.match(dialog.textContent!, /Checking types/)
    await actClick(buttonByText(dialog, 'Mark as read'))
    await act(async () => store.updateLive(s => ({ ...s, conversations: [{ ...run, lastEntryId: 5, updatedAt: 24, stateChangeSeq: 9 }] })))
    assert.equal(host.querySelectorAll('[aria-label="Changes only 0"]').length, 2)
    assert.match(dialog.textContent!, /Already seen/)
    await act(async () => store.updateLive(s => ({ ...s, conversations: [{ ...run, runStartedAt: 25 }] })))
    assert.equal(host.querySelectorAll('[aria-label="Changes only 1"]').length, 2)
    assert.equal(call.mock.calls.length, 0)
  })
})

test('only a few compact replies are fetched, never stale tool text, and a result links to its entry', async () => {
  const conversations = Array.from({ length: 40 }, (_, i) => makeConversation(i + 2, { status: 'done', unread: true, lastEntryId: 30, updatedAt: 99 - i }))
  const store = makeTestStore({ conversations })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValue(makeConversationDetail({ entries: [makeAssistantEntry('Finished audit', { id: 30 })] }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    assert.equal(call.mock.calls.length, 0)
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.equal(call.mock.calls.length, 4)
    assert.deepEqual(call.mock.calls[0]?.[1], { conversationId: 2, view: 'compact', limit: 8 })
    assert.equal(store.getConversationDetail(2), undefined)
    assert.equal(store.getConversationSummary(2)?.unread, true)
    assert.match(mustQuery(dialog, '[role="listitem"]').textContent!, /Finished audit/)
    await act(async () => store.updateLive(s => ({ ...s, conversationDetails: { 2: makeConversationDetail({ ...conversations[0], entries: [makeAssistantEntry('Previous result', { id: 29 }), makeUserEntry('New input', { id: 30 })] }) } })))
    assert.doesNotMatch(mustQuery(dialog, '[role="listitem"]').textContent!, /Previous result|Finished audit/)
    await actClick(mustQuery(dialog, '[aria-pressed]'))
    await actClick(buttonByText(dialog, 'View original'))
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 30 })
  })
})

test('quiet, already read and unattended automated completions leave no invented activity', async () => {
  const store = makeTestStore({ conversations: [makeConversation(1), makeConversation(2, { status: 'done' }), makeConversation(3, { ownedBy: 'helmx', status: 'done', unread: true })] })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    assert.match(mustQuery(document, '[role="dialog"]').textContent!, /No new updates/)
    assert.ok(!host.querySelector('article, [role="list"], form, textarea'))
    assert.ok(host.querySelector('[aria-label="Changes only 0"]'))
  })
})

test('a failed read stays visible with a diagnostic, and a broken directory cannot broaden the current scope', async () => {
  const store = setup()
  const patch = vi.spyOn(conversationsApi, 'patch').mockRejectedValue(new Error('State conflict'))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await actClick(buttonByText(dialog, '标为已读'))
    assert.match(mustQuery(dialog, '[role="alert"]').textContent!, /State conflict/)
    assert.ok(host.querySelector('[aria-label="只看变化 3"]'))
    await act(async () => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'team/groups': { revision: 2 } } })))
    assert.match(dialog.textContent!, /无法加载项目目录/)
    assert.equal(mustQuery(host, '[aria-label="只看变化 0"] .badge').textContent, '0')
    assert.doesNotMatch(dialog.textContent!, /Alpine|Another|Audit|标为已读/)
    assert.equal(patch.mock.calls.length, 1)
  })
})

test('an independent child only sees its own execution subtree, even when siblings need attention', async () => {
  const store = makeTestStore({ conversations: [
    makeConversation(1), makeConversation(2, { parentConversationId: 1 }),
    makeConversation(3, { parentConversationId: 1, status: 'error', lastError: 'Unrelated' }),
    makeConversation(4, { parentConversationId: 2, status: 'working', doing: 'Validating export' }),
  ] })
  await withStoreRoot(store, <ChangesButton conversationId={2} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Changes only 1"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.match(dialog.textContent!, /Validating export/)
    assert.doesNotMatch(dialog.textContent!, /Unrelated/)
  })
})

test('a burst of read receipts does not fetch every result passing through the front page', async () => {
  const conversations = Array.from({ length: 30 }, (_, i) => makeConversation(i + 2, { status: 'done', unread: true, lastEntryId: 18, updatedAt: 40 - i }))
  const store = makeTestStore({ conversations })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValue(makeConversationDetail({ entries: [makeAssistantEntry('Report', { id: 18 })] }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Changes only 30"]'))
    const fetched = () => new Set(call.mock.calls.map(([, input]) => (input as { conversationId: number }).conversationId))
    assert.equal(call.mock.calls.length, 4)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      for (const c of conversations.slice(0, 8)) {
        await act(async () => store.updateLive(s => ({ ...s, conversations: s.conversations.map(row => row.id === c.id ? { ...row, status: 'idle', unread: false } : row) })))
      }
      assert.ok(host.querySelector('[aria-label="Changes only 22"]'))
      assert.deepEqual(fetched(), new Set([2, 3, 4, 5]))
      await act(async () => vi.advanceTimersByTimeAsync(300))
      assert.deepEqual(fetched(), new Set([2, 3, 4, 5, 10, 11, 12, 13]))
    } finally { vi.useRealTimers() }
  })
})

test('a pending action keeps keyboard focus when the live list crosses the virtualization boundary', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(66)
  const pendingAsks = Array.from({ length: 60 }, (_, i) => makeAsk({ id: `request-${i}`, createdAt: i }))
  const store = makeTestStore({ conversations: [makeConversation(1)], pendingAsks })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const action = () => mustQuery<HTMLButtonElement>(document, '[aria-label="Review · Ask request-57 · #1"]')
    act(() => action().focus())
    for (const asks of [[...pendingAsks, makeAsk({ id: 'extra' })], pendingAsks]) {
      await act(async () => store.updateLive(s => ({ ...s, pendingAsks: asks })))
      assert.ok(document.activeElement === action())
    }
  })
})
