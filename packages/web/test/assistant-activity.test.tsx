import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { standbyDraftKey } from '../src/conversation/agent-standby/standby-drafts.js'
import { act, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, test, vi } from 'vitest'
import { ARCHIVED_TAG, CONVERSATION_THREADS_SLOT, CONVERSATION_TREE_DEFAULT_LIMIT, type ConversationRelation, type ConversationThreadsSlotProps, type ConversationTreeQuery } from '@helmx/protocol/browser'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAsk, makeAssistantEntry, makeConversation, makeConversationDetail, makePlugin, makeTestStore, makeUserEntry, stubStoreActions } from './helpers/fixtures.js'
import { waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { withFetchJson, type RecordedFetchCall } from './helpers/fetch-stub.js'
import { archiveQueryFixture, withOverviewStoreRoot } from './helpers/overview-harness.js'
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
  revision: 1, defaultGroupId: 'home', groups: [{ id: 'home', label: 'My space' }, { id: 'one', label: 'Alpine' }, { id: 'two', label: 'Canyon' }],
  byConversation: { 1: 'one', 3: 'one', 4: 'two' },
}
function setup(point = false) {
  const done = makeConversation(3, { title: 'Audit', status: 'done', unread: true, lastEntryId: 32, stateChangeSeq: 14 })
  const child = makeConversation(2, { parentConversationId: 1, ownedBy: 'helmx', title: 'Review', status: 'blocked', pendingAskCount: 2 })
  return makeTestStore({
    locale: 'zh-CN', profiles: [{ id: 'assistant', name: '个人助手' }, { id: 'coder', name: '编码' }], plugins: [makePlugin({ id: pluginId })],
    uiContributions: [
      { pluginId, surface: 'sidebar.item', spec: { id: 'teams', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team',
        ...(point && { membershipDoc: 'membership', membershipField: 'teamId' }) } } },
    ],
    pluginDocs: {
      'team/groups': directory,
    },
    conversations: [
      makeConversation(1, { title: 'Release' }), child, done, makeConversation(4, { title: 'Cross-team request', status: 'blocked' }),
      makeConversation(5, { title: 'Standalone', profileId: 'coder' }), makeConversation(6, { title: 'Lint', parentConversationId: 5, status: 'error', lastError: 'Missing types' }),
      makeConversation(7, { hasGroupMembership: true, inDefaultGroup: true, title: 'Another', status: 'done', unread: true }), makeConversation(8, { hasGroupMembership: true, inDefaultGroup: true, title: 'Check back', updatedAt: 100 }), makeConversation(9, { hasGroupMembership: true, inDefaultGroup: true, title: 'Settled' }),
    ],
    pendingAsks: [
      makeAsk({ conversationId: 2, id: 'a', title: 'Older', createdAt: 80 }),
      makeAsk({ conversationId: 2, id: 'b', expectedStateSeq: 23, title: { en: 'Publish now?', 'zh-CN': '现在发布吗？' }, description: 'Two checks passed', createdAt: 100,
        decisions: [{ value: 'ok', label: 'Publish', recommended: true, validateAnswers: true }] }),
    ],
    conversationDetails: { 3: makeConversationDetail({ ...done, entries: [makeAssistantEntry('Found **three** cases.', { id: 32 })] }) },
  })
}

test('the assistant route reuses one real conversation tab and one ordinary sidebar row', async () => {
  viewport.set(1280)
  const linked = makeConversation(7, { hasGroupMembership: true, inDefaultGroup: true, title: 'Linked', status: 'working', updatedAt: 100 })
  const store = makeTestStore({ conversations: [linked, makeConversation(8, { hasGroupMembership: true, inDefaultGroup: true, title: 'Independent', updatedAt: 90 })], primaryTarget: { kind: 'conversation', conversationId: 8 } })
  await withStoreRoot(store, <Sidebar />, async ({ host }) => {
    assert.match(host.textContent!, /Independent/)
    assert.equal(host.querySelectorAll('[data-conversation-id="7"]').length, 1)
    act(() => store.actions.openTarget('assistant', { tabMode: 'pinned' }))
    assert.equal(host.querySelector('[data-conversation-id="7"] .nav-open')?.getAttribute('aria-current'), 'page')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    act(() => store.actions.openTarget('assistant'))
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key), ['c/8', 'c/7'])
    act(() => store.actions.openTarget('assistant', { split: true }))
    assert.equal(store.getNavSlice().rightOpen, false)
    act(() => store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => c.id === 8 ? { ...c, updatedAt: 110 } : c) })))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    assert.match(host.textContent!, /Linked/)
    assert.equal(host.querySelectorAll('[data-conversation-id="8"]').length, 1)
  }, { tooltip: true })
})

test('assistant chat, changes and workbench share the same tab, timeline and composer on mobile', async () => {
  viewport.set(390)
  const conv = makeConversation(7, { hasGroupMembership: true, inDefaultGroup: true, title: 'Long running chat' })
  const store = makeTestStore({ primaryTarget: { kind: 'assistant' }, conversations: [conv],
    conversationDetails: { 7: makeConversationDetail({ ...conv, entries: [makeUserEntry('Earlier input', { id: 11 })] }) },
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
  })
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads: () => null })
  await withStoreRoot(store, <ConversationPane conversationId={7} />, async ({ host }) => {
    const editor = await waitForComposerEditor(host)
    const timeline = mustQuery(host, '.timeline-scroll')
    await actType(editor, 'private note')
    await actClick(buttonByText(host, 'Related'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
    await actClick(mustQuery(document, '[role=dialog] [aria-label=Close]'))
    assert.ok(editor === await waitForComposerEditor(host))
    await actClick(mustQuery(host, '.conv-workbench-btn'))
    assert.deepEqual(store.getLocationState().rightFrame, { kind: 'workbench', conversationId: 7, tab: 'artifacts' })
    assert.equal(editor.value, 'private note')
    assert.ok(timeline === mustQuery(host, '.timeline-scroll'))
    assert.deepEqual(store.getWorkspaceTabs().strip.tabs.map(tab => tab.key), ['c/7'])
  })
})

test('assistant aliases resolve after the directory arrives, including a retained split and the locked source', () => {
  const store = setup()
  store.setSseConnected(false)
  store.actions.openTarget('assistant', { split: true })
  store.actions.openTarget({ kind: 'overview' })
  store.actions.openTarget('assistant')
  store.actions.openTarget({ kind: 'models' }, { split: true })
  store.actions.setRightLocked(true)
  store.setSseConnected(true)
  assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/8')
  assert.equal(store.getNavSlice().rightLockKey, 'c/8')
  assert.equal(store.getRightTarget()?.kind, 'models')
  assert.equal(store.pendingHistoryMode, 'replace')
  store.actions.setRightLocked(false)
  store.actions.openTarget('conversation:1')
  assert.deepEqual(store.getRightStage().tabs, [{ kind: 'conversation', conversationId: 8 }])
})

test('a delayed catalog merges an existing conversation tab and preserves both workbenches without switching the selected frame', () => {
  const store = makeTestStore({ conversations: [makeConversation(1, { inDefaultGroup: true })] })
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

test('assistant shortcut ignores other profiles, non-human roots, children, archived and grouped chats', () => {
  const store = setup()
  store.updateLive(s => ({ ...s, conversations: [
    makeConversation(1, { updatedAt: 99 }), makeConversation(2, { updatedAt: 98, parentConversationId: 1 }),
    makeConversation(3, { updatedAt: 97, hasGroupMembership: true }), makeConversation(4, { updatedAt: 96, ownedBy: 'helmx' }),
    makeConversation(5, { updatedAt: 95, tags: [ARCHIVED_TAG] }), makeConversation(6, { updatedAt: 94, profileId: 'coder' }),
    makeConversation(7, { hasGroupMembership: true, inDefaultGroup: true, pinned: true }), makeConversation(8, { hasGroupMembership: true, inDefaultGroup: true, updatedAt: 3 }), makeConversation(9, { hasGroupMembership: true, inDefaultGroup: true, updatedAt: 3 }),
  ] }))
  store.actions.openTarget('assistant')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => c.id === 7 ? { ...c, updatedAt: 100 } : c) }))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 9 })
  store.actions.openTarget('assistant')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 7 })
  store.updateLive(s => ({ ...s, conversations: s.conversations.filter(c => c.id < 7) }))
  store.actions.openTarget('assistant')
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftScope: { pluginId, id: 'home' }, draftId: standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: { pluginId, id: 'home' } }) })
  store.updateLive(s => ({ ...s, conversations: [...s.conversations, makeConversation(10)] }))
  assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftScope: { pluginId, id: 'home' }, draftId: standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: { pluginId, id: 'home' } }) })
})

test('a scoped assistant keeps project changes while the shortcut opens a personal conversation', async () => {
  const store = setup()
  store.actions.openTarget('conversation:1')
  await withStoreRoot(store, <><Sidebar /><ChangesButton conversationId={1} /></>, async ({ host }) => {
    assert.ok(host.querySelector('[aria-label="关联 · 本会话"]'))
    act(() => store.actions.openTarget('assistant'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 8 })
    await actClick(mustQuery(host, '.sidebar-new-topic-btn'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'assistant', draftScope: { pluginId, id: 'home' }, draftId: standbyDraftKey({ panel: 'primary', profileId: 'assistant', draftScope: { pluginId, id: 'home' } }) })
  }, { tooltip: true })
})

test('offline assistant waits for a fresh snapshot before resolving the shortcut', async () => {
  const store = makeTestStore({ conversations: [makeConversation(7, { hasGroupMembership: true, inDefaultGroup: true })], primaryTarget: { kind: 'assistant' }, sseConnected: false })
  await withStoreRoot(store, <AssistantShortcut />, async ({ host }) => {
    assert.ok(!host.querySelector('textarea'))
    act(() => store.updateLive(s => ({ ...s, conversations: [makeConversation(8, { hasGroupMembership: true, inDefaultGroup: true })] })))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'assistant' })
    act(() => store.setSseConnected(true))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 8 })
  })
})

test('a personal assistant includes unrelated trees and opens the original child approval without a work record', async () => {
  const store = setup()
  store.actions.openTarget('conversation:8')
  await withFetchJson({}, async stub => withStoreRoot(store, <ChangesButton conversationId={8} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="关联 · 本会话"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.doesNotMatch(dialog.textContent!, /Another|Review/)
    await actClick(buttonByText(dialog, /全局 2/))
    assert.match(dialog.textContent!, /Alpine.*Review.*#2/)
    assert.match(dialog.textContent!, /Another/)
    assert.match(dialog.textContent!, /Missing types/)
    assert.ok(!dialog.querySelector('form, input, textarea'))
    await actClick(buttonByText(dialog, /现在发布吗/))
    assert.ok(!stub.calls.some(c => c.method === 'POST'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: 'b' })
  }))
})

test('only the standalone trigger counts global unread results across directory changes', async () => {
  const store = setup()
  viewport.set(390)
  await withStoreRoot(store, <><ChangesButton /><ChangesButton conversationId={2} /><ChangesButton conversationId={5} /></>, async ({ host }) => {
    const buttons = () => [...host.querySelectorAll('button')].map(button => button.getAttribute('aria-label'))
    assert.deepEqual(buttons(), ['关联 · 全局 2', '关联 · 本会话', '关联 · 本会话'])
    await actClick(mustQuery(host, '[aria-label="关联 · 本会话"]:has([data-tone="failed"])'))
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    assert.match(sheet.textContent!, /Lint.*Missing types/)
    assert.ok(sheet.querySelector('[data-conversation-id="6"]'))
    assert.ok(!sheet.querySelector('[data-conversation-id="5"]'))
    assert.doesNotMatch(sheet.textContent!, /Another|Alpine|Cross-team|Check back/)
    await act(async () => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'team/groups': { ...directory, revision: 2, byConversation: { 1: 'two', 3: 'one', 4: 'two' } } } })))
    assert.deepEqual(buttons(), ['关联 · 全局 2', '关联 · 本会话', '关联 · 本会话'])
    await act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
    assert.deepEqual(buttons(), ['关联 · 全局 2', '关联 · 本会话', '关联 · 本会话'])
  })
})

test('mobile separates unread counts from request and error lights and opens the chosen approval', async () => {
  viewport.set(390)
  const store = setup()
  await withStoreRoot(store, <><ChangesButton /><ChangesButton conversationId={1} /><ChangesButton conversationId={5} /></>, async ({ host }) => {
    const [global, local, failed] = host.querySelectorAll<HTMLButtonElement>('.conversation-changes-trigger')
    assert.equal(global!.textContent, '关联2')
    assert.equal(local!.textContent, '关联')
    assert.equal(local!.title, '关联 · 本会话 · 需处理 · 2 条待答，0 条未读')
    assert.equal(local!.getAttribute('aria-description'), local!.title)
    assert.ok(local!.querySelector('[data-tone="blocked"]'))
    assert.ok(failed!.querySelector('[data-tone="failed"]'))
    await actClick(local!)
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    assert.equal(mustQuery(sheet, '.helmx-modal-title').textContent, '关联')
    await actClick(buttonByText(sheet, /整个项目 1/))
    assert.equal(mustQuery(sheet, '.helmx-modal-title').textContent, '关联 · Alpine')
    assert.equal(mustQuery(sheet, '.screen-section-toggle').textContent, '需处理1')
    assert.ok(sheet.querySelector('[data-conversation-id="1"] [data-request-key="ask:a"]'))
    assert.equal(sheet.textContent!.split('现在发布吗？').length, 2)
    const [first, second] = sheet.querySelectorAll('[role="listitem"]')
    assert.match(second!.textContent!, /现在发布吗/)
    assert.match(first!.textContent!, /Alpine.*Review.*#2/)
    assert.doesNotMatch(first!.textContent!, /Publish建议/)
    assert.equal(sheet.querySelectorAll('[aria-pressed="true"]').length, 0)
    assert.ok(!sheet.querySelector('button button, form, input, textarea'))
    await actClick(buttonByText(first!, /Older/))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: 'a' })
    assert.equal(store.getState().live.pendingAsks.length, 2)
    assert.equal(store.getConversationSummary(3)?.unread, true)
    assert.ok(!document.querySelector('[role="dialog"]'))
  })
})

test('deleting the last related peer clears the badge while the project still has an unread result', async () => {
  const store = setup()
  const owner = makeConversation(1, { profileId: 'coder', forkedFrom: { conversationId: 3 } })
  const unrelated = makeConversation(10, { status: 'done', unread: true })
  store.updateLive(s => ({ ...s, pendingAsks: [], conversations: [owner, unrelated, store.getConversationSummary(3)!],
    pluginDocs: { 'team/groups': { ...directory, byConversation: { ...directory.byConversation, 10: 'one' } } } }))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    const trigger = mustQuery(host, '.conversation-changes-trigger')
    assert.equal(trigger.textContent, '关联1')
    await actClick(trigger)
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.ok(buttonByText(dialog, '本会话关联 1'))
    assert.ok(dialog.querySelector('[data-conversation-id="3"] .overview-unread-mark-btn'))
    act(() => store.updateLive(s => ({ ...s, conversations: [owner, unrelated] })))
    assert.equal(trigger.textContent, '关联')
    assert.ok(buttonByText(dialog, '本会话关联 0'))
    assert.ok(buttonByText(dialog, '整个项目 1'))
  })
})

test('only the current related scope excludes the viewer across status changes, including a pending request', async () => {
  const store = setup()
  const mine = makeConversation(1, { title: 'Current', profileId: 'coder', status: 'working' })
  const ask = makeAsk({ id: 'self', conversationId: 1 })
  store.updateLive(s => ({ ...s, conversations: [mine], pendingAsks: [] }))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    for (const status of ['working', 'idle', 'done', 'error', 'blocked'] as const) {
      act(() => store.updateLive(s => ({ ...s, conversations: [{ ...mine, status, unread: status === 'done', pendingAskCount: Number(status === 'blocked') }],
        pendingAsks: status === 'blocked' ? [ask] : [] })))
      assert.ok(!host.querySelector('.conversation-changes-trigger .badge'), status)
      assert.match(dialog.textContent!, /暂无关联会话/)
      assert.ok(buttonByText(dialog, '本会话关联 0'))
      assert.ok(!dialog.querySelector('article, .overview-mark-all-read-btn'))
    }
    await actClick(buttonByText(dialog, '整个项目 0'))
    assert.ok(mustQuery(dialog, '[data-conversation-id="1"] [data-request-key="ask:self"]'))
    assert.equal(store.getState().live.pendingAsks.length, 1)
  })
})

test('the personal assistant stays in Global and never appears in its own related list', async () => {
  const store = makeTestStore({ conversations: [makeConversation(1, { status: 'working', inDefaultGroup: true })] })
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.match(dialog.textContent!, /No related conversations/)
    await actClick(buttonByText(dialog, /Global/))
    assert.ok(dialog.querySelector('[data-conversation-id="1"]'))
    await actClick(buttonByText(dialog, /This conversation/))
    assert.ok(!dialog.querySelector('article'))
  })
})

test('concurrent descendants retain their own cards, exact read receipts and approval target while the owner runs', async () => {
  viewport.set(390)
  const store = makeTestStore({ conversations: [
    makeConversation(1, { status: 'working', profileId: 'coder' }),
    makeConversation(2, { parentConversationId: 1, status: 'working', ownedBy: 'helmx', doing: 'Exporting' }),
    makeConversation(3, { parentConversationId: 2, status: 'blocked', pendingAskCount: 2 }),
    makeConversation(4, { parentConversationId: 1, status: 'error', lastError: 'Invalid file' }),
    makeConversation(5, { parentConversationId: 2, ownedBy: 'helmx', status: 'done', unread: true, stateChangeSeq: 72 }),
    makeConversation(6, { parentConversationId: 1, status: 'working', ownedBy: 'helmx', tags: [ARCHIVED_TAG] }),
  ], pendingAsks: [makeAsk({ conversationId: 3, id: 'first' }), makeAsk({ conversationId: 3, id: 'second' })] })
  const patch = vi.spyOn(conversationsApi, 'patch').mockResolvedValue(makeConversation(5))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Related · This conversation 1"]'))
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    const ids = () => Array.from(sheet.querySelectorAll('article[data-conversation-id]'), el => el.getAttribute('data-conversation-id')).sort()
    assert.deepEqual(ids(), ['2', '3', '4', '5'])
    assert.match(mustQuery(sheet, '[data-conversation-id="4"]').textContent!, /Invalid file/)
    assert.equal(mustQuery(sheet, '[data-section="bucket:needs_attention"] .screen-section-count').textContent, '2')
    await actClick(mustQuery(sheet, '[data-conversation-id="5"] .overview-unread-mark-btn'))
    assert.deepEqual(patch.mock.calls, [[5, { unread: false, expectedStateSeq: 72 }]])
    assert.ok(!mustQuery(sheet, '[data-section="bucket:running"]').querySelector('.overview-mark-all-read-btn'))
    assert.deepEqual(ids(), ['2', '3', '4', '5'])
    assert.ok(!sheet.querySelector('[data-conversation-id="2"] .overview-unread-mark-btn'))
    await actClick(mustQuery(sheet, '[data-conversation-id="3"] [data-request-key="ask:second"] button'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 3, id: 'second' })
  })
})

test('one question links to the complete original form from its first prompt', async () => {
  const ask = makeAsk({ id: 'release', kind: 'question', title: 'Questions', conversationId: 2, inputSchema: {
    type: 'object', additionalProperties: false, properties: {
      q1: { type: 'string', title: 'Which branch?' },
      q2: { type: 'string', title: 'Which channel?', oneOf: [
        ...Array.from({ length: 5 }, (_, i) => ({ const: `test${i}` })),
        { const: 'stable', title: 'Stable', description: 'Fully tested', 'x-helmx': { recommended: true } },
      ] },
    },
  } })
  const store = makeTestStore({ conversations: [makeConversation(1, { profileId: 'coder' }), makeConversation(2, { title: 'Deploy', parentConversationId: 1 })], pendingAsks: [ask] })
  const call = vi.spyOn(coreRpc, 'call')
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Related · This conversation"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.equal(mustQuery(dialog, '.screen-section-toggle').textContent, 'Needs attention1')
    assert.doesNotMatch(dialog.textContent!, /Which channel|Stable|Fully tested/)
    await actClick(buttonByText(dialog, /Which branch/))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: 'release' })
    assert.equal(call.mock.calls.length, 0)
  })
})

test('new requests leave the open question and focus in place, settled requests hand off without a stale action', async () => {
  viewport.set(1280)
  const first = makeAsk({ id: 'question', kind: 'question', createdAt: 10, title: 'Questions', description: 'Which channel?', inputSchema: {
    type: 'object', additionalProperties: false, properties: { channel: { title: 'Which channel?', type: 'string', enum: ['Stable', 'Beta'] } },
  } })
  const next = makeAsk({ id: 'approval', title: 'Approve rollout?', createdAt: 20, decisions: [{ value: 'allow', label: 'Allow rollout', validateAnswers: true }] })
  const store = makeTestStore({ conversations: [makeConversation(1, { title: 'Release', status: 'blocked', pendingAskCount: 2 })], pendingAsks: [first] })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    const button = mustQuery(host, 'button')
    await actClick(button)
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.equal(dialog.textContent!.split('Which channel?').length, 2)
    assert.doesNotMatch(dialog.textContent!, /Stable|Beta/)
    const answer = buttonByText(dialog, /Which channel/)
    act(() => answer.focus())
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [next, first] })))
    assert.equal(button.title, 'Related · Global · Needs attention · 2 pending, 0 unread')
    assert.match(dialog.textContent!, /Which channel.*Approve rollout/)
    assert.doesNotMatch(dialog.textContent!, /Allow rollout/)
    assert.ok(document.activeElement === answer)
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [next] })))
    assert.ok(!answer.isConnected)
    assert.doesNotMatch(dialog.textContent!, /Which channel|Answer/)
    assert.doesNotMatch(dialog.textContent!, /Allow rollout/)
    assert.ok(document.activeElement === buttonByText(dialog, /Approve rollout/))
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [] })))
    assert.equal(button.title, 'Related · Global · Needs attention · 0 pending, 0 unread')
    assert.ok(!button.querySelector('.badge-accent'))
    assert.doesNotMatch(dialog.textContent!, /Approve rollout|Allow rollout/)
    assert.ok(dialog.contains(document.activeElement))
    assert.equal(store.getNavSlice().requestedAsk, undefined)
  })
})

test('a late request leaves focus on close and the trigger receives it back', async () => {
  viewport.set(390)
  const store = makeTestStore({ conversations: [makeConversation(1)] })
  const ask = makeAsk({ title: 'Start release?', description: 'Staging passed.' })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    const button = mustQuery(host, '[aria-label="Related · Global"]')
    act(() => button.focus())
    await actClick(button)
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    const close = mustQuery(sheet, 'button[aria-label="Close"]')
    act(() => close.focus())
    await act(async () => store.updateLive(s => ({ ...s, pendingAsks: [ask] })))
    assert.match(sheet.textContent!, /Start release/)
    assert.ok(document.activeElement === close)
    await actClick(close)
    await waitForCondition(() => document.activeElement === button)
  })
})

test('the changes list keeps the full request count while mounting only a window of reminders', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(66)
  const pendingAsks = Array.from({ length: 90 }, (_, i) => makeAsk({ id: `request-${i}`, createdAt: 100 - i, decisions: [
    { value: 'yes', label: `Option ${i}`, validateAnswers: true },
  ] }))
  const store = makeTestStore({ conversations: [makeConversation(1)], pendingAsks })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Related · Global"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.equal(mustQuery(dialog, '.screen-section-toggle').textContent, 'Needs attention1')
    assert.ok(dialog.querySelectorAll('[role="listitem"]').length < 90)
    assert.doesNotMatch(dialog.textContent!, /Option/)
    await actClick(buttonByText(dialog, /request-88/))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 1, id: 'request-88' })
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
    assert.doesNotMatch(dialog.textContent!, /Audit/)
    await actClick(buttonByText(dialog, /整个项目 1/))
    await waitForCondition(() => dialog.textContent!.includes('Found three cases'))
    assert.match(dialog.textContent!, /Alpine.*需处理.*已完成.*Found three cases/)
    assert.doesNotMatch(dialog.textContent!, /Canyon|Missing types|Another/)
    assert.ok(buttonByText(dialog, '直达结果'))
    assert.equal(patch.mock.calls.length, 0)
    await actClick(buttonByText(dialog, '标为已读'))
    assert.deepEqual(patch.mock.calls, [[3, { unread: false, expectedStateSeq: 14, expectedScope: 'groups:team/groups/one' }]])
    assert.match(dialog.textContent!, /Older.*现在发布吗？/)
    assert.doesNotMatch(dialog.textContent!, /Found three cases|标为已读/)
    assert.match(dialog.textContent!, /空闲.*Audit/)
    assert.ok(host.querySelector('[aria-label="关联 · 本会话"]'))
    const older = buttonByText(dialog, /Older/)
    await actClick(older)
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 2, id: 'a' })
  })
})

function assignPeers(store: ReturnType<typeof makeTestStore>, ...ids: number[]) {
  store.updateLive(s => ({ ...s,
    uiContributions: [...s.uiContributions, { pluginId, surface: 'sidebar.item', spec: {
      id: 'teams', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' },
    } }],
    pluginDocs: { 'team/groups': { ...directory, byConversation: Object.fromEntries(ids.map(id => [id, 'one'])) } },
  }))
}

function mountThreads(store: ReturnType<typeof makeTestStore>, Threads: (props: ConversationThreadsSlotProps) => React.ReactNode) {
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads })
  store.updateLive(s => ({ ...s, plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [...s.uiContributions, { pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
  }))
}

test('header separates requests from unread results and clears both on removal', async () => {
  const owner = makeConversation(1, { profileId: 'coder' })
  const done = makeConversation(2, { status: 'done', unread: true })
  const running = makeConversation(3, { status: 'working' })
  const archived = makeConversation(4, { tags: [ARCHIVED_TAG] })
  const store = makeTestStore({ conversations: [owner, done, running, archived],
    conversationDetails: { 1: makeConversationDetail(owner) } })
  assignPeers(store, 1, 2, 3, 4)
  mountThreads(store, function Threads({ registerChanges }) {
    useLayoutEffect(() => registerChanges?.([1, 2, 3, 4].map(conversationId => ({ conversationId, updatedAt: 1,
      activity: conversationId === 2 ? 'idle' : 'needs_attention' }))), [registerChanges])
    useLayoutEffect(() => registerChanges?.([{ conversationId: 3, updatedAt: 1, activity: 'needs_attention' }]), [registerChanges])
    return null
  })
  await withStoreRoot(store, <ConversationPane conversationId={1} />, async ({ host }) => {
    const badge = () => host.querySelector('.conversation-changes-trigger .badge')?.textContent
    const tone = () => host.querySelector('.conversation-changes-trigger [data-tone]')?.getAttribute('data-tone')
    await waitForCondition(() => badge() === '1')
    assert.equal(tone(), 'blocked')
    act(() => store.updateLive(s => ({ ...s, conversations: [owner, running, archived] })))
    assert.equal(badge(), undefined)
    act(() => store.updateLive(s => ({ ...s, conversations: [owner, done, running, archived] })))
    assert.equal(badge(), '1')
    act(() => store.updateLive(s => ({ ...s, conversations: [owner, { ...done, unread: false }, running, archived] })))
    assert.equal(badge(), undefined)
    assert.equal(tone(), 'blocked')
    act(() => store.updateLive(s => ({ ...s, uiContributions: [] })))
    assert.equal(tone(), undefined)
    assert.equal(badge(), undefined)
  })
})

test('the header checks cold peers needing attention in one membership batch and does not load histories', async () => {
  const store = setup(true)
  const doc = { groups: directory.groups, membership: 'session', revision: 1 }
  const owner = makeConversation(1, { profileId: 'coder' })
  store.updateLive(s => ({ ...s, conversations: [owner], pendingAsks: [], pluginDocs: { 'team/groups': doc } }))
  const batches: number[][] = []
  stubStoreActions(store, { readGroupMemberships: async ({ conversationIds }) => {
    batches.push(conversationIds)
    return { items: conversationIds.map(conversationId => ({ conversationId, status: 'known', groupId: conversationId === 4 ? 'two' : 'one' })) }
  } })
  const call = vi.spyOn(coreRpc, 'call')
  const related: ConversationRelation[] = [2, 3, 4, 5].map(conversationId => ({ conversationId, updatedAt: 1,
    activity: [3, 4].includes(conversationId) ? 'needs_attention' : 'idle' }))
  await withStoreRoot(store, <ChangesButton conversationId={1} related={related} />, async ({ host }) => {
    await waitForCondition(() => !!host.querySelector('[aria-label="关联 · 本会话"] [data-tone="blocked"]'))
    assert.deepEqual(batches.filter(ids => ids.includes(3)), [[3, 4]])
    assert.equal(call.mock.calls.length, 0)
  })
})

test('a cold viewer resolves its own project before showing any related peer', async () => {
  const store = setup()
  const viewer = makeConversation(1, { profileId: 'coder', forkedFrom: { conversationId: 3 } })
  store.updateLive(s => ({ ...s, conversations: s.conversations.filter(c => c.id !== 1 && c.id !== 2), pendingAsks: [] }))
  const release = deferred<void>()
  await withFetchJson({ 'GET /api/conversations': async () => {
    await release.promise
    return { conversations: [viewer], watermark: { bootId: 'fixture', seq: 1 } }
  } }, async () => {
    await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
      await actClick(mustQuery(host, 'button'))
      const dialog = mustQuery(document, '[role="dialog"]')
      assert.ok(!dialog.querySelector('article'))
      await act(async () => release.resolve())
      await waitForCondition(() => !!dialog.querySelector('[data-section="source"] [data-conversation-id="3"]'))
      assert.ok(buttonByText(dialog, '整个项目 1'))
      assert.doesNotMatch(dialog.textContent!, /Cross-team|Another/)
      assert.equal(store.getConversationSummary(1), undefined)
    })
  })
})

test('related cards keep requests visible and follow the conversation when viewed, running, waiting or completed', async () => {
  const owner = makeConversation(1, { profileId: 'coder' })
  const peer = makeConversation(2, { status: 'done', unread: true, lastEntryId: 15 })
  const native = makeConversation(3, { status: 'done', unread: true, stateChangeSeq: 12 })
  const store = makeTestStore({ conversations: [owner, peer, native], primaryTarget: { kind: 'conversation', conversationId: 2 } })
  const rows: ConversationRelation[] = [
    { conversationId: 1, source: true, activity: 'needs_attention', updatedAt: 1 },
    { conversationId: 2, activity: 'idle', requestCount: 3, updatedAt: 2 },
    { conversationId: 2, activity: 'idle', updatedAt: 1 },
    { conversationId: 3, activity: 'idle', updatedAt: 3 },
  ]
  mountThreads(store, function Threads({ registerChanges, cardActions, outlets }) {
    useLayoutEffect(() => registerChanges?.(rows), [registerChanges])
    const actions = cardActions?.get(2), outlet = outlets?.get(2)
    return <>{actions && createPortal(<button>Show requests</button>, actions)}{outlet && createPortal(<span>Message results</span>, outlet)}</>
  })
  const patch = vi.spyOn(conversationsApi, 'patch').mockResolvedValue(native)
  const call = vi.spyOn(coreRpc, 'call')
  assignPeers(store, 1, 2, 3)
  await withStoreRoot(store, <ChangesButton conversationId={1} related={rows} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    const check = (bucket: string, light?: string) => {
      const card = mustQuery(dialog, `[data-section="bucket:${bucket}"] [data-conversation-id="2"]`)
      assert.equal(card.querySelector('.overview-card-status-slot [data-tone]')?.getAttribute('data-tone'), light)
      assert.ok(buttonByText(card, 'Show requests'))
      assert.match(card.textContent!, /Message results/)
      assert.equal(!!card.querySelector('.overview-unread-mark-btn'), bucket === 'unread_done')
      assert.equal(dialog.querySelectorAll('article[data-conversation-id="2"]').length, 1)
      assert.ok(!dialog.querySelector('[data-conversation-id="1"]'))
    }
    await waitForCondition(() => !!dialog.querySelector('.assistant-card-actions button'))
    check('idle')
    assert.equal(call.mock.calls.length, 0)
    await actClick(buttonByText(dialog, 'Mark all read (1)'))
    assert.deepEqual(patch.mock.calls, [[3, { unread: false, expectedStateSeq: 12, expectedScope: 'groups:team/groups/one' }]])
    const update = (changes: Partial<typeof peer>) => act(() => store.updateLive(s => ({ ...s, conversations: [owner, { ...peer, ...changes }, native] })))
    update({ status: 'working', quiet: true, doing: 'Private progress' })
    check('running', 'working')
    assert.doesNotMatch(dialog.textContent!, /Private progress/)
    update({ status: 'blocked', pendingAskCount: 1 })
    check('needs_attention', 'blocked')
    act(() => store.actions.openTarget('conversation:1'))
    update({ status: 'done' })
    check('unread_done', 'done')
    update({ unread: false })
    check('idle')
    assert.equal(patch.mock.calls.length, 1)
  })
})

test('relation urgency combines with native child activity, preserves source order and hides restricted signals', async () => {
  const conversations = Array.from({ length: 7 }, (_, i) => makeConversation(i + 1, { profileId: 'coder' }))
  const store = makeTestStore({ conversations: [...conversations, makeConversation(8, { hasGroupMembership: true, inDefaultGroup: true, parentConversationId: 3, status: 'working' }),
    makeConversation(9, { hasGroupMembership: true, inDefaultGroup: true, parentConversationId: 4, status: 'error', lastError: 'Tree error' })] })
  assignPeers(store, 1, 2, 3, 4, 5, 6, 7)
  mountThreads(store, function Threads({ registerChanges }) {
    useLayoutEffect(() => registerChanges?.([
      { conversationId: 2, activity: 'running', updatedAt: 1 },
      { conversationId: 3, activity: 'idle', updatedAt: 1 },
      { conversationId: 4, activity: 'running', updatedAt: 1 },
      { conversationId: 5, activity: 'needs_attention', failed: true, updatedAt: 1 },
      { conversationId: 6, activity: 'needs_attention', failed: true, restricted: true, updatedAt: 1 },
      { conversationId: 7, activity: 'idle', source: true, updatedAt: 1 },
    ]), [registerChanges])
    return null
  })
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await waitForCondition(() => !!dialog.querySelector('[data-section="source"]'))
    assert.deepEqual([...dialog.querySelectorAll('section[data-section]')].map(el => el.getAttribute('data-section')),
      ['source', 'bucket:needs_attention', 'bucket:running', 'bucket:idle'])
    const card = (id: number) => mustQuery(dialog, `[data-conversation-id="${id}"]`)
    assert.ok(card(7).closest('[data-section="source"]'))
    for (const id of [2, 3]) assert.ok(card(id).querySelector('[data-tone="working"]'))
    for (const id of [4, 5]) assert.ok(card(id).querySelector('[data-tone="failed"]'))
    assert.match(card(4).textContent!, /Tree error/)
    assert.ok(!card(5).querySelector('.overview-error-clear-btn'))
    assert.ok(!card(6).querySelector('[data-tone], [aria-haspopup="menu"], .overview-unread-mark-btn'))
    assert.ok(!dialog.querySelector('.overview-mark-all-read-btn'))
  })
})

test.each([true, false])('sparse wide range pages idle roots on demand only, project=%s', async project => {
  const store = setup()
  const owner = makeConversation(project ? 1 : 8, { inDefaultGroup: !project })
  const live = [owner, makeConversation(3, { status: 'working' })]
  const cold = Array.from({ length: CONVERSATION_TREE_DEFAULT_LIMIT + 1 }, (_, i) => makeConversation(100 + i, { title: `Older ${i}`, createdAt: 100 + i }))
  const byConversation = { ...directory.byConversation, ...Object.fromEntries(cold.map(c => [c.id, 'one'])) }
  store.updateLive(s => ({ ...s, seq: 1, conversations: live, pendingAsks: [], pluginDocs: { 'team/groups': { ...directory, byConversation } } }))
  store.observeConversationSnapshot({ bootId: store.getAuthSlice().kernelBootId ?? 'fixture-boot', seq: 0, conversationCoverage: 'sparse' }, live)
  const queries: ConversationTreeQuery[] = []
  await withFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    const input = call.json as ConversationTreeQuery
    queries.push(input)
    return archiveQueryFixture(store, input, [...live, ...cold, makeConversation(4, { title: 'Other group' })])
  } }, async () => {
    await withStoreRoot(store, <ChangesButton conversationId={owner.id} />, async ({ host }) => {
      await actClick(mustQuery(host, 'button'))
      const dialog = mustQuery(document, '[role="dialog"]')
      assert.equal(queries.length, 0)
      await actClick(buttonByText(dialog, project ? /整个项目/ : /全局/))
      await waitForCondition(() => dialog.textContent!.includes('加载更多会话') || dialog.textContent!.includes('重试'))
      assert.ok(dialog.textContent!.includes('加载更多会话'), dialog.textContent!)
      assert.equal(queries.length, 1)
      assert.equal(queries[0]?.scope, project ? 'groups:team/groups/one' : undefined)
      assert.equal(queries[0]?.bucket, 'idle')
      assert.equal(queries[0]?.limit, CONVERSATION_TREE_DEFAULT_LIMIT)
      assert.ok(dialog.querySelector('[data-conversation-id="3"] .status-dot-working'))
      assert.ok(dialog.querySelector(`[data-conversation-id="${100 + CONVERSATION_TREE_DEFAULT_LIMIT}"]`))
      await actClick(buttonByText(dialog, /加载更多会话/))
      await waitForCondition(() => !dialog.textContent!.includes('加载更多会话'))
      assert.equal(queries.length, 2)
      assert.ok(queries[1]?.after && queries[1]?.rowsRevision)
      assert.equal(dialog.querySelectorAll('article').length, live.length + cold.length + Number(!project))
      assert.equal(dialog.textContent!.includes('Other group'), !project)
      assert.equal(store.getConversationWorkingSet().length, live.length)
    })
  })
})

test('a cold fork source is retained without inheriting its peers and disappears when it moves outside the project', async () => {
  const store = setup()
  const owner = makeConversation(1, { profileId: 'coder', forkedFrom: { conversationId: 3, entryId: 45 } })
  const source = makeConversation(3, { title: 'Original fork source', forkedFrom: { conversationId: 4 } })
  store.updateLive(s => ({ ...s, conversations: [owner], pendingAsks: [] }))
  await withFetchJson({ 'GET /api/conversations': () => ({ conversations: [source], watermark: { bootId: store.getAuthSlice().kernelBootId ?? 'fixture', seq: 1 } }) }, async ({ calls }) => {
    await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
      await actClick(mustQuery(host, 'button'))
      const dialog = mustQuery(document, '[role="dialog"]')
      await waitForCondition(() => !!dialog.querySelector('[data-section="source"] [data-conversation-id="3"]'))
      assert.equal(calls.length, 1)
      assert.equal(dialog.querySelectorAll('article').length, 1)
      assert.ok(dialog.querySelector('[aria-haspopup="menu"]'))
      act(() => store.updateLive(s => ({ ...s, pluginDocs: { 'team/groups': { ...directory, revision: 2, byConversation: { 1: 'one', 3: 'two' } } } })))
      assert.doesNotMatch(dialog.textContent!, /Original fork source/)
      assert.ok(!dialog.querySelector('article'))
    })
  })
})

test('the related dialog retains an older source outside the live set, opens its preview and releases it on close', async () => {
  function Threads({ registerChanges }: ConversationThreadsSlotProps) {
    useLayoutEffect(() => registerChanges?.([{ conversationId: 42, source: true, updatedAt: 1 }]), [registerChanges])
    return null
  }
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads })
  const store = makeTestStore({ conversations: [makeConversation(1, { profileId: 'coder' })], kernelBootId: 'sparse',
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
  })
  assignPeers(store, 1, 42)
  const cold = makeConversation(42, { title: 'Original discussion' })
  await withFetchJson([{ match: 'GET /api/conversations', respond: () => ({ conversations: [cold], watermark: { bootId: 'sparse', seq: 1 } }) }], async ({ calls }) => {
    await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
      assert.equal(calls.length, 0)
      await actClick(mustQuery(host, 'button'))
      const dialog = mustQuery(document, '[role="dialog"]')
      await waitForCondition(() => !!dialog.querySelector('[data-section="source"] [data-conversation-id="42"]'))
      const card = mustQuery(dialog, '[data-conversation-id="42"]')
      assert.match(card.textContent!, /Original discussion/)
      assert.equal(calls.length, 1)
      await actClick(mustQuery(card, '.overview-card-open'))
      assert.equal(document.querySelectorAll('[role="dialog"]').length, 2)
      await actKey(document.activeElement, 'Escape')
      await actClick(mustQuery(dialog, '[aria-label="Close"]'))
      assert.equal(store.requestActions.conversationSummaries.getConversationSummaryState(42), undefined)
      assert.deepEqual(store.getConversationWorkingSet().map(c => c.id), [1])
    })
  })
})

test('a plugin-rendered completion keeps the host read actions without a second summary or extra lookup', async () => {
  const done = makeConversation(2, { status: 'done', unread: true, completionSeq: 9, lastEntryId: 13, stateChangeSeq: 18 })
  const store = makeTestStore({ conversations: [makeConversation(1, { profileId: 'coder' }), done],
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [{ pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
  })
  function Threads({ registerChanges, outlets }: ConversationThreadsSlotProps) {
    useLayoutEffect(() => registerChanges?.([{ conversationId: 2, updatedAt: 1, completionSeq: 9 }]), [registerChanges])
    const outlet = outlets?.get(2)
    return outlet ? createPortal(<span>Build verified</span>, outlet) : null
  }
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads })
  const call = vi.spyOn(coreRpc, 'call')
  assignPeers(store, 1, 2)
  const patch = vi.spyOn(conversationsApi, 'patch').mockResolvedValue({ ...done, unread: false })
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    await waitForCondition(() => !!document.querySelector('.assistant-relations span'))
    const card = mustQuery(document, '[data-conversation-id="2"]')
    assert.match(card.textContent!, /Build verified/)
    assert.ok(!card.querySelector('.overview-card-sub-summary'))
    assert.equal(call.mock.calls.length, 0)
    assert.ok(buttonByText(card, 'View result'))
    await actClick(buttonByText(card, 'Mark read'))
    assert.deepEqual(patch.mock.calls, [[2, { unread: false, expectedStateSeq: 18, expectedScope: 'groups:team/groups/one' }]])
  })
})

test('related peers keep native receipts and requests in scope, an exact external receipt never reveals sibling activity', async () => {
  const done = makeConversation(3, { title: 'Audit', status: 'done', unread: true, completionSeq: 12 })
  const remote = makeConversation(4, { title: 'External', status: 'done', unread: true, completionSeq: 9, stateChangeSeq: 19 })
  const patch = vi.spyOn(conversationsApi, 'patch').mockImplementation(async (id, input) => {
    if (id === 3 && input.expectedScope === 'groups:team/groups/one') throw new Error('Project membership changed')
    return { ...remote, unread: false }
  })
  function Threads({ registerChanges }: ConversationThreadsSlotProps) {
    useLayoutEffect(() => registerChanges?.([
      { conversationId: 3, updatedAt: 1 },
      { conversationId: 4, updatedAt: 2, restricted: true, completionSeq: 9 },
      { conversationId: 4, updatedAt: 1, restricted: true, completionSeq: 8 },
    ]), [registerChanges])
    return null
  }
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads })
  const store = makeTestStore({ conversations: [makeConversation(1, { profileId: 'coder' }), done, remote,
    makeConversation(5, { parentConversationId: 4, status: 'working', doing: 'Hidden work' })],
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [
      { pluginId, surface: 'sidebar.item', spec: { id: 'teams', label: 'Teams', target: 'screen:team/list', conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' } } },
      { pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT, client: { module: 'threads.tsx', export: 'Threads' } } },
    ], pluginDocs: { 'team/groups': directory },
  })
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    await waitForCondition(() => !!document.querySelector('[data-conversation-id="4"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    const card = (id: number) => mustQuery(dialog, `[data-conversation-id="${id}"]`)
    assert.ok(!card(4).querySelector('.conv-activity-line'))
    assert.ok(!card(4).querySelector('.helmx-status-light, .overview-unread-mark-btn'))
    assert.doesNotMatch(dialog.textContent!, /Hidden work/)
    act(() => store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => c.id === 5 ? { ...c, status: 'idle' } : c) })))
    assert.ok(card(4).querySelector('.status-dot-done'))
    assert.ok(card(3).querySelector('.overview-unread-mark-btn'))
    await actClick(buttonByText(dialog, 'Mark all read (2)'))
    assert.deepEqual(patch.mock.calls.sort(([a], [b]) => a - b), [
      [3, { unread: false, expectedStateSeq: 1, expectedScope: 'groups:team/groups/one' }],
      [4, { unread: false, expectedStateSeq: 19 }],
    ])
    assert.match(mustQuery(dialog, '[role="alert"]').textContent!, /Project membership changed/)
    patch.mockClear()
    act(() => store.updateLive(s => ({ ...s, pendingAsks: [makeAsk({ conversationId: 3, id: 'native', title: 'Allow audit?' }),
      makeAsk({ conversationId: 4, id: 'remote', title: 'Unrelated approval' })] })))
    assert.ok(card(3).querySelector('[data-request-key="ask:native"]'))
    assert.doesNotMatch(dialog.textContent!, /Hidden work|Unrelated approval/)
    assert.ok(!card(3).querySelector('.overview-unread-mark-btn'))
    assert.ok(!card(4).querySelector('.overview-unread-mark-btn'))
    assert.equal(patch.mock.calls.length, 0)
    act(() => store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => c.id === 4 ? { ...c, completionSeq: 10 } : c) })))
    assert.ok(!card(4).querySelector('.overview-unread-mark-btn, .helmx-status-light'))
    assert.ok(!dialog.querySelector('.overview-mark-all-read-btn'))
  })
})

test('related read actions apply to one card or only the eligible cards in the chosen group, even when collapsed', async () => {
  viewport.set(390)
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, conversations: [
    ...[1, 2, 3].map(id => makeConversation(id, { status: 'done', unread: true, stateChangeSeq: id + 20 })),
    makeConversation(4, { status: 'working', runStartedAt: 42 }),
    makeConversation(5, { status: 'blocked', pendingAskCount: 1 }),
  ], pendingAsks: [makeAsk({ id: 'confirm', conversationId: 5 })] })
  const patch = vi.spyOn(conversationsApi, 'patch').mockImplementation(async id => {
    const next = { ...store.getConversationSummary(id)!, unread: id === 3, stateChangeSeq: 30, completionSeq: 2 }
    store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => c.id === id ? next : c) }))
    if (id === 3) throw new Error('New completion')
    return next
  })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const sheet = mustQuery(document, '.helmx-mobile-sheet')
    const group = mustQuery(sheet, '[data-section="bucket:unread_done"]')
    assert.equal(sheet.querySelectorAll('[data-section="bucket:unread_done"] .overview-unread-mark-btn').length, 3)
    assert.ok(buttonByText(group, 'Mark all read (3)'))
    assert.ok(!mustQuery(sheet, '[data-section="bucket:needs_attention"]').querySelector('.overview-mark-all-read-btn'))
    await actClick(buttonByText(mustQuery(sheet, '[data-conversation-id="1"]'), 'Mark read'))
    assert.deepEqual(patch.mock.calls, [[1, { unread: false, expectedStateSeq: 21 }]])
    await actClick(mustQuery(group, '.screen-section-toggle'))
    assert.ok(!sheet.querySelector('[data-section="bucket:unread_done"] article'))
    await actClick(buttonByText(group, 'Mark all read (2)'))
    assert.deepEqual(patch.mock.calls.slice(1).sort(([a], [b]) => a - b), [
      [2, { unread: false, expectedStateSeq: 22 }], [3, { unread: false, expectedStateSeq: 23 }],
    ])
    assert.match(mustQuery(sheet, '[role="alert"]').textContent!, /New completion/)
    assert.ok(buttonByText(group, 'Mark all read (1)'))
    assert.ok(!mustQuery(sheet, '[data-conversation-id="4"]').querySelector('.overview-unread-mark-btn'))
    assert.ok(mustQuery(sheet, '[data-request-key="ask:confirm"]'))
    assert.ok(host.querySelector('[aria-label="Related · Global 1"]'))
  })
})

test.each([390, 1280])('overview, sidebar and related share completion eligibility through another run at %ipx', async width => {
  viewport.set(width)
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  const runs = [2, 3, 4].map(id => makeConversation(id, { status: 'working', unread: false, runStartedAt: 12, doing: `Checking ${id}` }))
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, conversations: runs })
  const update = (patch: Partial<typeof runs[number]>) => store.updateLive(s => ({ ...s,
    conversations: s.conversations.map(c => c.id === 2 ? { ...c, ...patch } : c),
  }))
  const patch = vi.spyOn(conversationsApi, 'patch').mockImplementation(async id => {
    update({ unread: false })
    return store.getConversationSummary(id)!
  })
  await withOverviewStoreRoot(store, <><Sidebar /><ConversationOverview /><ChangesButton /></>, async ({ host }) => {
    const trigger = mustQuery(host, '.conversation-changes-trigger')
    await actClick(trigger)
    const panel = () => mustQuery(document, width === 390 ? '.helmx-mobile-sheet' : '[role="dialog"]')
    const dialog = panel()
    const check = (bucket: string) => {
      const unread = bucket === 'unread_done'
      assert.equal(trigger.getAttribute('aria-label'), unread ? 'Related · Global 1' : 'Related · Global')
      assert.ok(host.querySelector(`.sidebar-overview-item-${bucket}[data-conversation-id="2"]`))
      for (const surface of [host, panel()]) {
        assert.equal(surface.querySelectorAll('.overview-unread-mark-btn').length, Number(unread))
        assert.equal(surface.querySelectorAll('.overview-mark-all-read-btn').length, Number(unread))
        assert.equal(surface.querySelectorAll('.overview-card-running').length, bucket === 'running' ? 3 : 2)
        if (unread) assert.ok(buttonByText(surface, 'Mark all read (1)'))
      }
    }
    check('running')
    assert.equal(mustQuery(dialog, '.screen-section-toggle').textContent, 'Running3')
    await act(() => update({ lastEntryId: 5, updatedAt: 24, stateChangeSeq: 9 }))
    check('running')
    await act(() => update({ status: 'done', unread: true, stateChangeSeq: 10, completionSeq: 1, lastEntryId: undefined }))
    check('unread_done')
    assert.equal(patch.mock.calls.length, 0)
    await actClick(buttonByText(dialog, 'Mark read'))
    check('idle')
    await act(() => update({ status: 'working', runStartedAt: 25 }))
    check('running')
    await act(() => update({ status: 'done', unread: true, completionSeq: 2, stateChangeSeq: 15 }))
    check('unread_done')
    await actClick(mustQuery(dialog, '[aria-label="Close"]'))
    await actClick(buttonByText(host, 'Mark all read (1)'))
    await actClick(trigger)
    check('idle')
    assert.deepEqual(patch.mock.calls, [[2, { unread: false, expectedStateSeq: 10 }], [2, { unread: false, expectedStateSeq: 15 }]])
  }, { tooltip: true })
})

test('mixed unread flags only offer the same settled result to related, overview and select all', async () => {
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  const { setOverviewBatchMode } = await import('./helpers/overview-harness.js')
  const done = makeConversation(1, { status: 'done', unread: true, stateChangeSeq: 15 })
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, conversations: [done,
    { ...done, id: 2, status: 'working' }, { ...done, id: 3 }, makeConversation(31, { parentConversationId: 3, status: 'working' }),
    { ...done, id: 4, contextUsage: { tokens: 42, compacting: true } }, { ...done, id: 5 },
    { ...done, id: 6, status: 'error', lastError: 'No output' }, { ...done, id: 7, status: 'idle' },
    { ...done, id: 8, status: 'blocked' }, { ...done, id: 9 },
  ], pendingAsks: [makeAsk({ id: 'publish', conversationId: 5 })] })
  store.actions.openTarget('conversation:9', { split: true })
  const patch = vi.spyOn(conversationsApi, 'patch').mockResolvedValue({ ...done, unread: false })
  await withOverviewStoreRoot(store, <><ConversationOverview /><ChangesButton /></>, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Related · Global 1"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.ok(dialog.querySelector('[data-request-key="ask:publish"]'))
    assert.ok(dialog.querySelector('[data-conversation-id="4"] .status-dot-working'))
    assert.ok(!dialog.querySelector('[data-conversation-id="3"] .status-dot-done'))
    for (const surface of [host, dialog]) {
      assert.equal(surface.querySelectorAll('.overview-unread-mark-btn').length, 1)
      assert.ok(buttonByText(surface, 'Mark all read (1)'))
    }
    await actClick(buttonByText(dialog, 'Mark all read (1)'))
    await actClick(mustQuery(dialog, '[aria-label="Close"]'))
    await setOverviewBatchMode(host, true)
    const bar = mustQuery(host, '.overview-batch-bar')
    await actClick(buttonByText(bar, 'Select all'))
    await actClick(buttonByText(bar, 'Mark selected read (1)'))
    assert.deepEqual(patch.mock.calls, Array(2).fill([1, { unread: false, expectedStateSeq: 15 }]))
  })
})

test('source relations suppress duplicate progress but preserve requests and native results', async () => {
  const store = setup()
  const owner = makeConversation(1, { profileId: 'coder', status: 'working' })
  const peer = makeConversation(3, { title: 'Upstream', status: 'working', doing: 'Checking output' })
  function Threads({ registerChanges, outlets }: ConversationThreadsSlotProps) {
    useLayoutEffect(() => registerChanges?.([
      { conversationId: 3, updatedAt: 1, source: true },
      { conversationId: 3, updatedAt: 2 },
    ]), [registerChanges])
    const source = outlets?.get(3)
    return source ? createPortal(<span>Source message</span>, source) : null
  }
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads })
  store.updateLive(s => ({ ...s, pendingAsks: [], conversations: [owner, peer, makeConversation(2, { parentConversationId: 1, status: 'working' })],
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [...s.uiContributions, { pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
  }))
  const patch = vi.spyOn(conversationsApi, 'patch')
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="关联 · 本会话"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await waitForCondition(() => dialog.querySelectorAll('.assistant-relations span').length === 1)
    const source = () => mustQuery(dialog, '[data-section="source"]')
    assert.ok(dialog.querySelector('section') === source())
    assert.ok(dialog.querySelector('[data-conversation-id="2"]'))
    assert.match(dialog.textContent!, /Source message/)
    assert.equal(source().querySelectorAll('.conv-activity-line').length, 1)
    assert.ok(!source().querySelector('.assistant-list'))
    assert.ok(!dialog.querySelector('.overview-unread-mark-btn, .overview-mark-all-read-btn'))
    const change = (status: 'idle' | 'done', ask = false) => act(() => store.updateLive(s => ({ ...s,
      conversations: s.conversations.map(c => c.id === 3 ? { ...peer, status, unread: status === 'done', lastEntryId: 32 } : c),
      pendingAsks: ask ? [makeAsk({ id: 'allow', conversationId: 3 })] : [],
    })))
    change('idle')
    assert.ok(!source().querySelector('.assistant-list'))
    change('done', true)
    assert.ok(source().querySelector('[data-request-key="ask:allow"]'))
    assert.ok(!dialog.querySelector('.overview-unread-mark-btn'))
    change('done')
    assert.ok(buttonByText(source(), '全部标已读 (1)'))
    assert.equal(dialog.querySelectorAll('.overview-unread-mark-btn').length, 1)
    await actClick(buttonByText(source(), '直达结果'))
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 3, entryId: 32 })
    assert.equal(patch.mock.calls.length, 0)
  })
})

test('a late project receipt cannot change a new result or the active related range', async () => {
  const store = setup()
  const first = deferred<void>()
  const patch = vi.spyOn(conversationsApi, 'patch').mockImplementationOnce(async () => {
    await first.promise
    throw new Error('Old result conflict')
  })
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, '.conversation-changes-trigger'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await actClick(buttonByText(dialog, '整个项目 1'))
    await actClick(buttonByText(dialog, '标为已读'))
    await actClick(buttonByText(dialog, /本会话关联/))
    act(() => store.updateLive(s => ({ ...s, conversations: s.conversations.map(c => c.id === 3 ? { ...c, completionSeq: 9, stateChangeSeq: 21 } : c) })))
    await act(async () => first.resolve())
    assert.ok(!dialog.querySelector('[role="alert"], .overview-unread-mark-btn'))
    await actClick(buttonByText(dialog, '整个项目 1'))
    assert.ok(!dialog.querySelector('[role="alert"]'))
    assert.ok(!mustQuery<HTMLButtonElement>(dialog, '.overview-unread-mark-btn').disabled)
    assert.equal(store.getConversationSummary(3)?.unread, true)
    assert.deepEqual(patch.mock.calls, [[3, { unread: false, expectedStateSeq: 14, expectedScope: 'groups:team/groups/one' }]])
  })
})

test('only a few compact replies are fetched, never stale tool text, and a result links to its entry', async () => {
  const conversations = Array.from({ length: 40 }, (_, i) => makeConversation(i + 2, { status: 'done', unread: true, lastEntryId: 30, createdAt: 90 - i, updatedAt: 99 - i }))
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
    assert.match(mustQuery(dialog, '.overview-card').textContent!, /Finished audit/)
    await act(async () => store.updateLive(s => ({ ...s, conversationDetails: { 2: makeConversationDetail({ ...conversations[0], entries: [makeAssistantEntry('Previous result', { id: 29 }), makeUserEntry('New input', { id: 30 })] }) } })))
    assert.doesNotMatch(mustQuery(dialog, '.overview-card').textContent!, /Previous result|Finished audit/)
    await actClick(buttonByText(mustQuery(dialog, '.overview-card'), 'Open latest update'))
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 30 })
  })
})

test('quiet, already read and unattended automated completions leave no invented activity', async () => {
  const store = makeTestStore({ conversations: [makeConversation(1), makeConversation(2, { status: 'done' }), makeConversation(3, { ownedBy: 'helmx', status: 'done', unread: true })] })
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    assert.match(mustQuery(document, '[role="dialog"]').textContent!, /No related conversations/)
    assert.ok(!host.querySelector('article, [role="list"], form, textarea'))
    assert.ok(host.querySelector('[aria-label="Related · Global"]'))
  })
})

test('a failed read stays visible with a diagnostic, and a broken directory cannot broaden the current scope', async () => {
  const store = setup()
  const patch = vi.spyOn(conversationsApi, 'patch').mockRejectedValue(new Error('State conflict'))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await actClick(buttonByText(dialog, /整个项目 1/))
    await actClick(buttonByText(dialog, '标为已读'))
    assert.match(mustQuery(dialog, '[role="alert"]').textContent!, /State conflict/)
    assert.ok(host.querySelector('[aria-label="关联 · 本会话"]'))
    await act(async () => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'team/groups': { revision: 2 } } })))
    assert.match(dialog.textContent!, /无法加载项目目录/)
    assert.ok(!mustQuery(host, '[aria-label="关联 · 本会话"]').querySelector('.badge'))
    assert.doesNotMatch(dialog.textContent!, /Alpine|Another|Audit|标为已读/)
    assert.equal(patch.mock.calls.length, 1)
  })
})

test('a personal child only sees its own execution subtree, even when siblings need attention', async () => {
  const store = makeTestStore({ conversations: [
    makeConversation(1), makeConversation(2, { parentConversationId: 1 }),
    makeConversation(3, { parentConversationId: 1, status: 'error', lastError: 'Unrelated' }),
    makeConversation(4, { parentConversationId: 2, status: 'working' }),
  ], conversationLives: { 4: { conversationId: 4, text: 'Validating export', thinking: '', tools: [], updatedAt: 30 } } })
  await withStoreRoot(store, <ChangesButton conversationId={2} />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Related · This conversation"]'))
    const dialog = mustQuery(document, '[role="dialog"]')
    assert.match(dialog.textContent!, /Validating export/)
    assert.doesNotMatch(dialog.textContent!, /Unrelated/)
  })
})

test('a burst of read receipts does not fetch every result passing through the front page', async () => {
  const conversations = Array.from({ length: 30 }, (_, i) => makeConversation(i + 2, { status: 'done', unread: true, lastEntryId: 18, createdAt: 35 - i, updatedAt: 40 - i }))
  const store = makeTestStore({ conversations })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValue(makeConversationDetail({ entries: [makeAssistantEntry('Report', { id: 18 })] }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, '[aria-label="Related · Global 30"]'))
    const fetched = () => new Set(call.mock.calls.map(([, input]) => (input as { conversationId: number }).conversationId))
    assert.equal(call.mock.calls.length, 4)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      for (const c of conversations.slice(0, 8)) {
        await act(async () => store.updateLive(s => ({ ...s, conversations: s.conversations.map(row => row.id === c.id ? { ...row, status: 'idle', unread: false } : row) })))
      }
      assert.ok(host.querySelector('[aria-label="Related · Global 22"]'))
      assert.deepEqual(fetched(), new Set([2, 3, 4, 5]))
      await act(async () => vi.advanceTimersByTimeAsync(300))
      assert.deepEqual(fetched(), new Set([2, 3, 4, 5, 10, 11, 12, 13]))
    } finally { vi.useRealTimers() }
  })
})

test('a pending action keeps keyboard focus when the live list crosses the virtualization boundary', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(66)
  const pendingAsks = Array.from({ length: 60 }, (_, i) => makeAsk({ id: `request-${i}`, createdAt: 100 - i }))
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

test('the same grid ranks pinned rows, addresses sibling failures and opens exact approvals in both containers', async () => {
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, conversations: [
    makeConversation(1, { title: 'Release', createdAt: 300 }),
    makeConversation(2, { parentConversationId: 1, status: 'error', lastError: 'Build failed', lastEntryId: 84, stateChangeSeq: 50 }),
    makeConversation(3, { parentConversationId: 1, status: 'blocked', pendingAskCount: 2 }),
    makeConversation(4, { status: 'working', createdAt: 400, doing: 'Checking' }),
    makeConversation(5, { status: 'working', createdAt: 200, pinned: true }),
    makeConversation(6, { status: 'working', createdAt: 500 }),
  ], pendingAsks: [makeAsk({ id: 'later', conversationId: 3, createdAt: 20 }), makeAsk({ id: 'earlier', conversationId: 3, createdAt: 10 })] })
  const patch = vi.spyOn(conversationsApi, 'patch').mockResolvedValue(makeConversation(2))
  await withOverviewStoreRoot(store, <><ConversationOverview /><ChangesButton /></>, async ({ host }) => {
    const trigger = mustQuery(host, '.conversation-changes-trigger')
    await actClick(trigger)
    const dialog = mustQuery(document, '[role="dialog"]')
    for (const surface of [host, dialog]) {
      const expected = surface === host ? ['5', '1', '6', '4'] : ['1', '5', '6', '4']
      assert.deepEqual([...surface.querySelectorAll('.overview-card')].map(el => el.getAttribute('data-conversation-id')), expected)
      assert.equal(surface.textContent!.split('Build failed').length, 2)
      assert.ok(mustQuery(surface, '.overview-error-jump-btn').textContent!.includes('#2'))
      assert.equal(mustQuery(surface, '[data-request-key]').getAttribute('data-request-key'), 'ask:earlier')
      assert.equal(surface.querySelectorAll('.overview-unread-mark-btn,.overview-mark-all-read-btn').length, 0)
      await actClick(mustQuery(surface, '.overview-error-clear-btn'))
    }
    assert.deepEqual(patch.mock.calls, Array(2).fill([2, { clearError: true, expectedStateSeq: 50 }]))
    await actClick(mustQuery(dialog, '[data-request-key="ask:later"] button'))
    assert.deepEqual(store.getNavSlice().requestedAsk, { conversationId: 3, id: 'later' })
    assert.ok(!dialog.isConnected)
    await actClick(trigger)
    await actClick(mustQuery(document, '[role="dialog"] .overview-error-jump-btn'))
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 2, entryId: 84 })
  }, { tooltip: true })
})

test('a stale relation cannot expose or acknowledge a moved peer, even before the directory update commits', async () => {
  const store = setup()
  function Threads({ registerChanges, cardActions }: ConversationThreadsSlotProps) {
    useLayoutEffect(() => registerChanges?.([{ conversationId: 3, updatedAt: 1 }]), [registerChanges])
    const action = cardActions?.get(3)
    return action && createPortal(<button>Message history</button>, action)
  }
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads })
  store.updateLive(s => ({ ...s, plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [...s.uiContributions, { pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
  }))
  const patch = vi.spyOn(conversationsApi, 'patch')
  const change = (doc: unknown) => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs, 'team/groups': doc } }))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await waitForCondition(() => !!dialog.querySelector('.assistant-card-actions button'))
    const card = mustQuery(dialog, '[data-conversation-id="3"]')
    const trigger = mustQuery<HTMLButtonElement>(card, '.overview-card-open')
    const actions = [...card.querySelectorAll('button')].filter(el => el.closest('.overview-card-actions'))
    assert.equal(actions.length, 3)
    act(() => trigger.focus())
    for (const action of actions) {
      await actKey(document.activeElement, 'ArrowRight')
      assert.ok(document.activeElement === action)
    }
    for (const previous of [actions[1], actions[0], trigger]) {
      await actKey(document.activeElement, 'ArrowLeft')
      assert.ok(document.activeElement === previous)
    }
    await actClick(buttonByText(dialog, /整个项目/))
    assert.ok(buttonByText(dialog, 'Message history'))
    const { openDropdownTrigger } = await import('./helpers/overview-harness.js')
    await openDropdownTrigger(mustQuery(dialog, '[data-conversation-id="3"] [aria-haspopup="menu"]'))
    const pin = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el => el.textContent?.trim() === '置顶')!
    assert.ok(pin)
    await act(async () => {
      change({ ...directory, byConversation: { ...directory.byConversation, 3: 'two' } })
      pin.click()
    })
    assert.equal(patch.mock.calls.length, 0)
    act(() => change(directory))
    await actClick(buttonByText(dialog, /本会话关联/))
    const read = buttonByText(dialog, '标为已读')
    await act(async () => {
      change({ ...directory, byConversation: { ...directory.byConversation, 3: 'two' } })
      read.click()
    })
    assert.equal(patch.mock.calls.length, 0)
    assert.doesNotMatch(dialog.textContent!, /Audit|Message history|标为已读/)
    act(() => change(directory))
    assert.ok(buttonByText(dialog, '标为已读'))
    act(() => change({ revision: 2 }))
    assert.match(dialog.textContent!, /无法加载项目目录/)
    assert.doesNotMatch(dialog.textContent!, /Audit|Message history|标为已读/)
  })
})

test('both lists can reach the first and last approval outside the rendered window', async () => {
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(66)
  const pendingAsks = Array.from({ length: 90 }, (_, i) => makeAsk({ id: `q${i}`, createdAt: i + 1 }))
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, conversations: [makeConversation(1)], pendingAsks })
  await withOverviewStoreRoot(store, <><ConversationOverview /><ChangesButton /></>, async ({ host }) => {
    await actClick(buttonByText(host, /89 more pending/))
    for (const container of [host, document]) {
      if (container === document) await actClick(mustQuery(host, '.conversation-changes-trigger'))
      const root = container === document ? mustQuery(document, '[role="dialog"]') : host
      const request = (id: number) => mustQuery<HTMLButtonElement>(root, `[data-request-key="ask:q${id}"] button`)
      act(() => request(0).focus())
      for (const [key, index] of [['End', 89], ['ArrowUp', 88], ['Home', 0]] as const) {
        await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) })
        assert.ok(document.activeElement === request(index))
      }
      await act(async () => { request(0).dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })) })
      await act(async () => store.updateLive(s => ({ ...s, pendingAsks: pendingAsks.slice(-60) })))
      assert.ok(document.activeElement === request(89))
      await act(async () => store.updateLive(s => ({ ...s, pendingAsks })))
      assert.ok(document.activeElement === request(89))
    }
  }, { tooltip: true })
})

test('moving into the result preview window retains focus and does not refetch the new first row', async () => {
  const conversations = Array.from({ length: 5 }, (_, i) => makeConversation(i + 2, { status: 'done', unread: true, lastEntryId: 30, createdAt: 90 - i, updatedAt: 99 - i }))
  const store = makeTestStore({ conversations })
  const call = vi.spyOn(coreRpc, 'call').mockResolvedValue(makeConversationDetail({ entries: [makeAssistantEntry('Finished', { id: 30 })] }))
  await withStoreRoot(store, <ChangesButton />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const open = () => mustQuery<HTMLButtonElement>(document, '[data-conversation-id="6"] .overview-card-open')
    act(() => open().focus())
    await act(async () => store.updateLive(s => ({ ...s, conversations: s.conversations.slice(1) })))
    await waitForCondition(() => call.mock.calls.length >= 5)
    assert.ok(document.activeElement === open())
    assert.deepEqual(call.mock.calls.map(([, input]) => (input as { conversationId: number }).conversationId), [2, 3, 4, 5, 6])
  })
})

test('overview and related agree on the unread status of a collapsed workbench target', async () => {
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, rightTarget: { kind: 'conversation', conversationId: 2 }, rightCollapsed: true,
    conversations: [makeConversation(2, { status: 'done', unread: true })] })
  await withOverviewStoreRoot(store, <><ConversationOverview /><ChangesButton /></>, async ({ host }) => {
    await actClick(mustQuery(host, '.conversation-changes-trigger'))
    for (const root of [host, mustQuery(document, '[role="dialog"]')]) assert.ok(root.querySelector('.overview-mark-all-read-btn,.overview-unread-mark-btn'))
    assert.ok(!store.getNavSlice().rightOpen)
  }, { tooltip: true })
})

test('both list surfaces keep row actions and expose every failed member before dismissal', async () => {
  const { ConversationOverview } = await import('../src/overview/ConversationOverview.js')
  const errors = [2, 3, 4, 5].map(id => makeConversation(id, { parentConversationId: 1, status: 'error', lastError: `Error ${id}`, lastEntryId: 100 + id }))
  const store = makeTestStore({ primaryTarget: { kind: 'overview' }, conversations: [makeConversation(1), ...errors] })
  await withOverviewStoreRoot(store, <><ConversationOverview /><ChangesButton /></>, async ({ host }) => {
    await actClick(mustQuery(host, '.conversation-changes-trigger'))
    const dialog = mustQuery(document, '[role="dialog"]')
    for (const root of [host, dialog]) {
      assert.ok(root.querySelector('.overview-card-actions [aria-haspopup="menu"]'))
      const buttons = root.querySelectorAll('.overview-error-jump-btn')
      assert.equal(buttons.length, errors.length)
      for (const { id } of errors) assert.ok([...buttons].some(button => button.textContent?.includes(`#${id}`)))
    }
    await actClick(buttonByText(dialog, /#5/))
    assert.deepEqual(store.getNavSlice().highlightedEntry, { conversationId: 5, entryId: 105 })
  }, { tooltip: true })
})

test.each(['session', 'directory'])('queued %s project receipts stop if the viewer leaves while earlier requests are in flight', async mode => {
  const store = setup(mode === 'session')
  const done = Array.from({ length: 7 }, (_, i) => makeConversation(i + 2, { status: 'done', unread: true, stateChangeSeq: 11 }))
  const group = { ...directory, byConversation: Object.fromEntries([1, ...done.map(c => c.id)].map(id => [id, 'one'])) }
  let moved = false
  const doc = () => mode === 'session' ? { groups: group.groups, membership: 'session', revision: moved ? 2 : 1 }
    : moved ? { ...group, byConversation: { ...group.byConversation, 1: 'two' } } : group
  stubStoreActions(store, { readGroupMemberships: async ({ conversationIds }) => ({ items: conversationIds.map(conversationId => ({
    conversationId, status: 'known', groupId: moved && conversationId === 1 ? 'two' : 'one',
  })) }) })
  store.updateLive(s => ({ ...s, conversations: [makeConversation(1, { profileId: 'coder' }), ...done], pendingAsks: [],
    pluginDocs: { 'team/groups': doc() } }))
  const release = deferred<void>()
  const patch = vi.spyOn(conversationsApi, 'patch').mockImplementation(async id => {
    await release.promise
    return store.getConversationSummary(id)!
  })
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await actClick(buttonByText(dialog, /整个项目/))
    await actClick(buttonByText(dialog, /全部标已读/))
    assert.equal(patch.mock.calls.length, 6)
    moved = true
    act(() => store.updateLive(s => ({ ...s, pluginDocs: { ...s.pluginDocs,
      'team/groups': doc(),
    } })))
    await act(async () => release.resolve())
    assert.equal(patch.mock.calls.length, 6)
  })
})

test('project approvals stay with the originating conversation when a related source is present', async () => {
  const store = setup()
  function Threads({ registerChanges }: ConversationThreadsSlotProps) {
    useLayoutEffect(() => registerChanges?.([{ conversationId: 3, updatedAt: 1, source: true }]), [registerChanges])
    return null
  }
  seedPluginClientModule(pluginId, 'threads.tsx', { Threads })
  store.updateLive(s => ({ ...s, conversations: [1, 3, 6].map(id => makeConversation(id, { profileId: 'coder' })),
    pendingAsks: [makeAsk({ conversationId: 1, id: 'files', title: 'Share files?' })],
    plugins: [makePlugin({ id: pluginId, clientHashes: { 'threads.tsx': 'seeded' } })],
    uiContributions: [...s.uiContributions, { pluginId, surface: 'plugin.slot', spec: { id: 'threads', target: CONVERSATION_THREADS_SLOT,
      client: { module: 'threads.tsx', export: 'Threads' } } }],
    pluginDocs: { 'team/groups': { ...directory, byConversation: { 1: 'one', 3: 'one', 6: 'one' } } },
  }))
  await withStoreRoot(store, <ChangesButton conversationId={1} />, async ({ host }) => {
    await actClick(mustQuery(host, 'button'))
    const dialog = mustQuery(document, '[role="dialog"]')
    await waitForCondition(() => !!dialog.querySelector('.assistant-relations'))
    await actClick(buttonByText(dialog, /整个项目/))
    assert.ok(dialog.querySelector('[data-conversation-id="1"] [data-request-key="ask:files"]'))
    assert.ok(buttonByText(dialog, /空闲/))
    assert.ok(dialog.querySelector('[data-conversation-id="3"]'))
    assert.equal(dialog.querySelectorAll('[data-request-key="ask:files"]').length, 1)
  })
})
