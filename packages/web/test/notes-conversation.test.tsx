import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { act } from 'react'
import { afterEach, beforeAll, test, vi } from 'vitest'
import { ASSISTANT_ANSWER_ACTIONS_SLOT, type ConversationEntry, type PluginUiContribution } from '@helmx/protocol/browser'
import { conversationsApi } from '../src/lib/api.js'
import { actClick, actEvent, actKey, ensureHappyDom, mockMatchMedia, mustQuery, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { deferred, makeAssistantEntry, makeConversation, makePlugin, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { getByRole } from './helpers/dom-interactions.js'
import { withFetchJson } from './helpers/fetch-stub.js'

ensureHappyDom()
const { ConversationPane } = await import('../src/conversation/ConversationPane.js')
const { importBuiltinClientModule } = await import('./helpers/builtin-clients.js')
const { withStoreRoot } = await import('./helpers/host-store.js')
const { seedPluginClientModule, resetPluginClientCache } = await import('../src/lib/plugin-client.js')
const { takeNotesDocumentSeed } = await import('../../plugins/src/notes/client/notes-cache.js')
const pluginId = 'builtin:notes'
const actions = 'NoteAnswerActions.tsx', tools = 'NoteToolView.tsx'
const modules = new Map<string, Record<string, unknown>>()
beforeAll(async () => {
  for (const file of [actions, tools]) modules.set(file, await importBuiltinClientModule(pluginId, file))
})
afterEach(() => { resetPluginClientCache(); resetHappyDom() })
const uiContributions: PluginUiContribution[] = [
  { pluginId, surface: 'screen', spec: { id: 'library', label: 'Notes', includeSourceConversationId: true, workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'] } } },
  { pluginId, surface: 'plugin.slot', spec: { id: 'notes-answer-actions', target: ASSISTANT_ANSWER_ACTIONS_SLOT, client: { module: actions, export: 'NoteAnswerActions' } } },
  ...['create', 'edit'].map((actionId): PluginUiContribution => ({ pluginId, surface: 'tool.view', spec: {
    id: `note-${actionId}`, actionId, placement: 'record', toolNames: [`notes_${actionId}`], replaceRow: true,
    client: { module: tools, export: actionId === 'create' ? 'NoteCreateRow' : 'NoteEditRow' },
    detailClient: { module: tools, export: actionId === 'create' ? 'NoteCreateDetail' : 'NoteEditDetail' },
  } })),
]
const primaryTarget = { kind: 'conversation', conversationId: 71 } as const
const path = 'docs/Plan 2.md'
const note = { vault: 'work', nodeId: 'local', path, title: 'Plan 2', target: `screen:${pluginId}/library?vault=work&path=docs%2FPlan%202.md` }
const opened = { kind: 'screen', pluginId, screenId: 'library', params: { vault: 'work', path, sourceConversationId: '71' } }
const start = makeUserEntry('Write a plan', { id: 1 })
const pane = <ConversationPane conversationId={71} />
function fixture(entries: ConversationEntry[]) {
  for (const [file, mod] of modules) seedPluginClientModule(pluginId, file, mod)
  const conversation = makeConversation(71, { lastEntryId: entries.at(-1)?.id, status: 'done' })
  return makeTestStore({ locale: 'en', primaryTarget, conversations: [conversation], conversationDetails: { 71: { ...conversation, entries } },
    plugins: [makePlugin({ id: pluginId, clientHashes: { [actions]: 'seeded', [tools]: 'seeded' } })], uiContributions })
}

function call(action: string, input: unknown, details: unknown, extra = {}): ConversationEntry[] {
  return [start, { id: 2, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'toolUse', content: [
    { type: 'toolCall', name: 'run_action', id: 'note', arguments: { actionId: `${pluginId}.${action}`, input } },
  ] }] }, { id: 3, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolName: 'run_action', toolCallId: 'note', content: '{"path":"wrong.md","vault":"work"}', details, ...extra }] },
  makeAssistantEntry('Done', { id: 4 })]
}

test('the shared answer action creates verbatim Markdown once and opens the editor in a narrow workbench', async () => {
  const media = mockMatchMedia(query => query.includes('max-width'), { innerWidth: 400 })
  const content = '# Plan\n\n  * **A**  \n\n```ts\nconst n = 1\n```\n'
  const request = deferred<unknown>()
  const store = fixture([start, makeAssistantEntry(content, { id: 2 }), makeUserEntry('More', { id: 3 }), makeAssistantEntry('Next', { id: 4 })])
  try {
    await withFetchJson({ 'POST /api/actions/builtin%3Anotes/create': () => request.promise }, async ({ calls }) => {
      await withStoreRoot(store, pane, async ({ host }) => {
        const toolbar = mustQuery<HTMLElement>(host, '.msg-ai-footer')
        assert.equal(host.querySelectorAll('[aria-label="Save as note"]').length, 2)
        await actEvent(toolbar, new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }))
        await actClick(getByRole(document.body, 'menuitem', { name: 'Save as note' }))
        const button = getByRole(toolbar, 'button', { name: 'Save as note' })
        assert.ok(button.hasAttribute('disabled'))
        await actClick(button)
        assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.json), [{ conversationId: 71, input: { title: 'Plan', content } }])
        await act(async () => request.resolve({ ...note, content }))
        await waitForCondition(() => store.getNavSlice().rightOpen)
        assert.deepEqual(store.getNavSlice().primaryTarget, primaryTarget)
        assert.deepEqual(store.getNavSlice().rightTarget, opened)
        assert.deepEqual(takeNotesDocumentSeed(`work:${path}`), { note: { ...note, content }, editing: true, initialFocus: 'body' })
        await actClick(getByRole(toolbar, 'button', { name: 'Open saved note' }))
        assert.equal(calls.filter(c => c.method === 'POST').length, 1)
        await act(() => store.updateLive(state => ({ ...state, uiContributions: [] })))
        assert.ok(!host.querySelector(`[data-helmx-slot="${ASSISTANT_ANSWER_ACTIONS_SLOT}"]`))
      })
    })
  } finally { media.restore() }
})

test('regenerating a reply clears the saved destination, including when the replacement has identical text', async () => {
  const store = fixture([start, makeAssistantEntry('Original', { id: 2 })])
  await withFetchJson({ 'POST /api/actions/builtin%3Anotes/create': { ...note, content: 'Original' } }, async ({ calls }) => {
    await withStoreRoot(store, pane, async ({ host }) => {
      for (const [id, text] of [[3, 'Original'], [4, 'New answer']] as const) {
        await actClick(getByRole(host, 'button', { name: 'Save as note' }))
        assert.ok(getByRole(host, 'button', { name: 'Open saved note' }))
        takeNotesDocumentSeed(`work:${path}`)
        await act(() => store.updateLive(state => ({ ...state, conversationDetails: {
          71: { ...state.conversationDetails[71]!, entries: [start, makeAssistantEntry(text, { id })], lastEntryId: id },
        } })))
        assert.ok(getByRole(host, 'button', { name: 'Save as note' }))
        assert.ok(!host.querySelector('[aria-label="Open saved note"]'))
      }
      assert.equal(calls.filter(c => c.method === 'POST').length, 2)
    })
  })
})

test('a clipped answer only offers conversion after loading the full Markdown, and links use the current source', async () => {
  const content = `[Plan](${note.target}&sourceConversationId=20&anchor=L3)`
  const store = fixture([start, makeAssistantEntry('', { id: 2, model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Plan…', truncated: true }] }] })])
  const load = vi.spyOn(conversationsApi, 'getEntry').mockResolvedValue(makeAssistantEntry(content, { id: 2 }))
  try {
    await withStoreRoot(store, pane, async ({ host }) => {
      assert.ok(!host.querySelector('[aria-label="Save as note"]'))
      await actClick(getByRole(host, 'button', { name: 'Show full message' }))
      assert.ok(getByRole(host, 'button', { name: 'Save as note' }))
      const link = mustQuery(host, 'a.helmx-target-link')
      assert.match(link.getAttribute('href')!, /sp.sourceConversationId=71/)
      await actClick(link)
      assert.deepEqual(store.getNavSlice().rightTarget, { ...opened, params: { ...opened.params, anchor: 'L3' } })
    })
  } finally { load.mockRestore() }
})

test('only a new explicit create can reveal the returned path and focus stays in the conversation', async () => {
  for (const mode of ['new', 'save', 'history', 'occupied', 'mobile', 'background'] as const) {
    const mobile = mode === 'mobile'
    const media = mockMatchMedia(query => query.includes(mobile ? 'max-width' : 'min-width'), { innerWidth: mobile ? 400 : 1300 })
    try {
      const entries = call('create', { _truncated: true }, { vault: note.vault, path, nodeId: 'local', openInWorkbench: mode !== 'save' }, { truncated: true })
      const store = fixture(mode === 'history' ? entries : [start])
      if (mode === 'occupied') store.actions.openRightWorkbench({ conversationId: 71 })
      await withStoreRoot(store, mode === 'background' ? <ConversationPane conversationId={71} staged={false} /> : pane, async ({ host, rerender }) => {
        const previous = store.getNavSlice().rightTarget
        if (mode !== 'history') await act(() => store.updateLive(state => ({ ...state,
          conversationDetails: { 71: { ...state.conversationDetails[71]!, entries, lastEntryId: 4 } },
        })))
        if (mode === 'background') await rerender(pane)
        await waitForCondition(() => !!host.querySelector('.helmx-timeline-row-navigation'))
        assert.deepEqual(store.getNavSlice().rightTarget, mode === 'new' ? opened : previous, mode)
        if (mode === 'new') assert.equal(store.getNavSlice().focusedPanel, 'primary')
        await actClick(getByRole(host, 'button', { name: 'Open in workbench' }))
        assert.deepEqual(store.getNavSlice().rightTarget, opened)
      })
    } finally { media.restore() }
  }
})

test('edit details keep returned rows, gaps, counts and truncation even when arguments differ', async () => {
  const diff = { truncated: true, removedLines: 23, addedLines: 17, rows: [
    { kind: 'remove', oldLine: 7, text: 'old text' }, { kind: 'add', newLine: 7, text: 'persisted text' },
    { kind: 'context', oldLine: 80, newLine: 80, text: 'later heading' },
  ] }
  const store = fixture(call('edit', { path, newText: 'proposed' }, { ...note, replaced: true, diff }))
  await withStoreRoot(store, pane, async ({ host }) => {
    assert.equal(store.getNavSlice().rightOpen, false)
    await actClick(getByRole(host, 'button', { name: /View changes.*\+17.*23/ }))
    const detail = mustQuery<HTMLElement>(document.body, '.helmx-timeline-detail')
    assert.match(detail.textContent!, /Diff truncated/)
    const surface = mustQuery(detail, '.helmx-diff-surface')
    assert.equal(surface.querySelectorAll('.helmx-diff-hunk').length, 2)
    assert.match(surface.textContent!, /old text.*persisted text.*later heading/)
    assert.doesNotMatch(surface.textContent!, /proposed/)
    await actClick(getByRole(detail, 'button', { name: 'Open in workbench' }))
    assert.ok(!document.body.contains(detail))
    assert.deepEqual(store.getNavSlice().rightTarget, opened)
  })
})

test('no-op, failed and clipped tool results never present an invented diff', async () => {
  for (const mode of ['unchanged', 'error', 'truncated'] as const) {
    const diff = { truncated: false, addedLines: 0, removedLines: 0, rows: [] }
    const store = fixture(call('edit', { path }, mode === 'truncated' ? undefined : { ...note, replaced: false, diff }, { isError: mode === 'error', truncated: mode === 'truncated' }))
    await withStoreRoot(store, pane, async ({ host }) => {
      const row = getByRole(host, 'button', { name: /Edit note/ })
      assert.match(row.textContent!, mode === 'unchanged' ? /Unchanged/ : mode === 'truncated' ? /Tool result truncated/ : /Edit note/)
      if (mode !== 'unchanged') assert.ok(!host.querySelector('.helmx-timeline-row-navigation'))
      await actClick(row)
      const detail = mustQuery<HTMLElement>(document.body, '.helmx-timeline-detail')
      assert.ok(!detail.querySelector('.helmx-diff-surface'))
      if (mode === 'unchanged') assert.match(detail.textContent!, /No changes to the note body/)
      await actKey(detail, 'Escape')
    })
  }
})
