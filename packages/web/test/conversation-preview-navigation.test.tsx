import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { useState, type ReactNode } from 'react'
import { afterEach, test, vi } from 'vitest'
import { ConversationPreview } from '@helmx/plugin-client'
import { conversationsApi } from '../src/lib/api.js'
import { ContextReferenceChip } from '../src/conversation/ContextReferenceChip.js'
import { useOptionalStoreActions, useStoreActions } from '../src/lib/store-context.js'
import { resetStandbyDrafts } from '../src/conversation/agent-standby/standby-drafts.js'
import { actClick, actType, buttonByText, mustQuery, resetHappyDom } from './helpers/dom-harness.js'
import { openMenuAndClick } from './helpers/dom-interactions.js'
import { makeAsk, makeConversationDetail, makePlugin, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'

afterEach(() => {
  vi.restoreAllMocks()
  resetStandbyDrafts()
  resetHappyDom()
})

function fixture(lastError?: string) {
  const conversations = [
    makeConversationDetail(2, { title: 'Source', profileId: 'coder', parentConversationId: 3, forkedFrom: { conversationId: 4 },
      entries: [makeUserEntry('original')], ...(lastError && { lastError, status: 'error', nodeId: 'worker' }) }),
    makeConversationDetail(3, { title: 'Parent' }), makeConversationDetail(4, { title: 'Fork source' }),
    makeConversationDetail(5, { title: 'Child', parentConversationId: 2 }),
  ]
  return makeTestStore({ conversations, conversationDetails: Object.fromEntries(conversations.map(c => [c.id, c])),
    profiles: [{ id: 'coder', name: 'Coder', tags: [] }] })
}

function Preview({ actions }: { actions?: ReactNode }) {
  const [visible, setVisible] = useState(true)
  return visible && <ConversationPreview conversationId={2} title="Source" view="chat" actions={actions} onClose={() => setVisible(false)} />
}

const dialog = () => mustQuery(document, '.conversation-preview[role="dialog"]')
const page = () => mustQuery(dialog(), '.conversation-preview-page:not([inert])')
const back = () => actClick(mustQuery(dialog(), '[aria-label="Go back"]'))

test('preview follows parent and fork source in place and restores the same draft on back', async () => {
  const store = fixture()
  await withStoreRoot(store, <Preview />, async () => {
    const input = mustQuery<HTMLTextAreaElement>(page(), '.composer-textarea')
    await actType(input, 'unsent')
    for (const [selector, title] of [[':not(.mono)', 'Parent'], ['.mono', 'Fork source']] as const) {
      await actClick(mustQuery(page(), '.pane-title-btn'))
      await actClick(mustQuery(document, `.pane-title-popover button.pane-title-meta-link${selector}`))
      assert.equal(store.getRightTarget(), null)
      assert.equal(mustQuery(page(), '.pane-title-btn').textContent, title)
      await back()
      assert.ok(page().querySelector('.composer-textarea') === input)
      assert.equal(input.value, 'unsent')
    }
  })
})

test('an already visible parent reuses its workspace pane and dismisses the reader', async () => {
  const store = fixture()
  store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
  await withStoreRoot(store, <Preview />, async () => {
    await actClick(mustQuery(page(), '.pane-title-btn'))
    await actClick(mustQuery(document, '.pane-title-popover button.pane-title-meta-link:not(.mono)'))
    assert.ok(!document.querySelector('.conversation-preview'))
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })
    assert.equal(store.getRightTarget(), null)
  })
})

test('AskCard source and timeline fork stay in the preview without opening workspace tabs', async () => {
  const store = fixture()
  store.updateLive(state => ({ ...state, pendingAsks: [makeAsk({ conversationId: 5 })] }))
  vi.spyOn(conversationsApi, 'fork').mockResolvedValue(store.getConversationSummary(4)!)
  await withStoreRoot(store, <Preview />, async () => {
    await actClick(mustQuery(page(), '.ask-dock-source-btn'))
    assert.equal(mustQuery(page(), '.pane-title-btn').textContent, 'Child')
    await back()
    await actClick(mustQuery(page(), '.msg-hover-bar button[aria-label^="Fork"]'))
    assert.equal(mustQuery(page(), '.pane-title-btn').textContent, 'Fork source')
    assert.equal(store.getRightTarget(), null)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 1 })
  })
})

test('new topic hands the preview off to the standby editor for the source profile', async () => {
  const store = fixture()
  await withStoreRoot(store, <Preview />, async () => {
    await openMenuAndClick(mustQuery(page(), '.pane-more-menu button'), /New topic/)
    const target = store.getRightTarget()
    assert.ok(target?.kind === 'agent' && target.profileId === 'coder' && target.draftId)
    assert.ok(!document.querySelector('.conversation-preview'))
  })
})

test('a failed project lookup keeps the preview and the draft open', async () => {
  const store = fixture()
  store.updateLive(state => ({ ...state, plugins: [makePlugin({ id: 'team' })],
    uiContributions: [{ pluginId: 'team', surface: 'sidebar.item', spec: { id: 'teams', label: 'Teams', target: 'screen:team/list',
      conversationGroups: { doc: 'groups', label: 'Team', groupParam: 'team' } } }],
    pluginDocs: { 'team/groups': { revision: 1, groups: [], byConversation: {} } },
  }))
  await withStoreRoot(store, <Preview />, async () => {
    await actType(mustQuery<HTMLTextAreaElement>(page(), '.composer-textarea'), 'keep me')
    await openMenuAndClick(mustQuery(page(), '.pane-more-menu button'), /New topic/)
    assert.equal(store.getNotices().at(-1)?.title, 'Could not load the selected scope')
    assert.equal(mustQuery<HTMLTextAreaElement>(page(), '.composer-textarea').value, 'keep me')
    assert.equal(store.getRightTarget(), null)
  })
})

for (const [error, label, target] of [
  ['unauthorized', 'Models & credentials', { kind: 'models' }],
  ['node_offline', 'Inspect node', { kind: 'nodes', nodeId: 'worker' }],
] as const) test(`preview error recovery reveals ${label}`, async () => {
  const store = fixture(error)
  await withStoreRoot(store, <Preview />, async () => {
    await actClick(buttonByText(page(), label))
    assert.deepEqual(store.getPrimaryTarget(), target)
    assert.ok(!document.querySelector('.conversation-preview'))
  })
})

test('unresolved references stay open and explicit composer and message links retain their destinations', async () => {
  for (const surface of ['composer', 'message'] as const) {
    const store = fixture()
    const chip = (label: string, target: string) => <ContextReferenceChip surface={surface}
      reference={{ provider: 'core:conversation', kind: 'conversation', id: label, label, target }}>{label}</ContextReferenceChip>
    const actions = <>{chip('Missing', 'conversation:tag:unknown')}{chip('Locate', 'conversation:4?entry=9')}</>
    await withStoreRoot(store, <Preview actions={actions} />, async () => {
      await actClick(buttonByText(dialog(), 'Missing'))
      assert.equal(store.getNotices().at(-1)?.body, 'conversation:tag:unknown')
      await actClick(buttonByText(dialog(), 'Locate'), { ctrlKey: true })
      const target = surface === 'composer' ? store.getRightTarget() : store.getPrimaryTarget()
      assert.deepEqual(target, { kind: 'conversation', conversationId: 4, entryId: 9 })
      assert.ok(!document.querySelector('.conversation-preview'))
    })
  }
})

function WorkbenchActions() {
  const { openTarget } = useStoreActions()
  const actions = useOptionalStoreActions()!
  return <>
    <button onClick={() => openTarget({ kind: 'models' }, { split: true, focus: false })}>Background</button>
    <button onClick={() => actions.openRightWorkbench({ conversationId: 2, focus: false })}>Background workbench</button>
    <button onClick={() => actions.openRightWorkbench({ conversationId: 0 })}>Invalid</button>
    <button onClick={() => actions.openRightWorkbench({ conversationId: 2 })}>Workbench</button>
  </>
}

test('only a successful foreground workbench request dismisses the preview', async () => {
  const store = fixture()
  await withStoreRoot(store, <Preview actions={<WorkbenchActions />} />, async () => {
    await actClick(buttonByText(dialog(), 'Background'))
    assert.deepEqual(store.getRightTarget(), { kind: 'models' })
    await actClick(buttonByText(dialog(), 'Background workbench'))
    assert.ok(store.getNavSlice().workbenchOpen)
    await actClick(buttonByText(dialog(), 'Invalid'))
    await actClick(buttonByText(dialog(), 'Workbench'))
    assert.equal(store.getFocusedPanel(), 'split')
    assert.ok(!document.querySelector('.conversation-preview'))
  })
})
