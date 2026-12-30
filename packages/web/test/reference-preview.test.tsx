import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { act, createElement as e } from 'react'
import { CORE_CONVERSATION_REF_PROVIDER, REFERENCE_PREVIEW_SLOT, type ContextReference, type PluginUiContribution, type ReferencePreviewSlotProps } from '@helmx/protocol/browser'
import type { HumanInputItem } from '../src/conversation/timeline-model.js'
import { actClick, actKey, mockMatchMedia, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { getByRole, queryByRole } from './helpers/dom-interactions.js'
import { makeConversation, makePlugin, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { withComposerEditor } from './helpers/composer-app.js'
import { withStoreRoot } from './helpers/host-store.js'

const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } = await import('../src/conversation/agent-standby/standby-drafts.js')
const { clearPendingComposerInserts, dispatchComposerInsert } = await import('../src/conversation/composer-inserts.js')
const { TimelineHumanMessage } = await import('../src/conversation/TimelineHumanMessage.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')

const provider = 'demo:reference'
const source = makeConversation(1, { profileId: 'coder' })
const reference: ContextReference = { provider, kind: 'document', id: 'example', label: 'Example reference', target: `screen:${provider}/reader?doc=example` }
const client = { module: 'reference.tsx', export: 'Preview' }
const ownSlot = { pluginId: provider, surface: 'plugin.slot', spec: { id: 'preview', target: REFERENCE_PREVIEW_SLOT, client } } satisfies PluginUiContribution
const screen = { pluginId: provider, surface: 'screen', spec: { id: 'reader', label: 'Reader', client } } satisfies PluginUiContribution
const plugin = makePlugin({ id: provider, clientHashes: { [client.module]: 'seeded' } })
const initialTarget = { kind: 'conversation', conversationId: source.id } as const
const primary = { conversations: [source], primaryTarget: initialTarget, locale: 'en' as const }

function message(references: ContextReference[], queued = false, conversation = source) {
  const item: HumanInputItem = {
    kind: 'human', key: 'message', entryId: 1, fallback: false, origin: 'human', text: 'See references', references,
    ...(queued ? { queuedMode: 'followUp', queuedSubmissionId: 7 } : {}),
  }
  return e(TimelineHumanMessage, { item, conversation, onRequestEdit() {}, async onForkFromHere() {}, async onWithdrawQueuedEdit() {} })
}

function seedPreview(report: (props: ReferencePreviewSlotProps) => void = () => {}) {
  seedPluginClientModule(provider, client.module, {
    Preview: (props: ReferencePreviewSlotProps) => {
      report(props)
      return e('div', null, e('p', null, `Preview of ${props.reference.id}`),
        e('button', { onClick: () => props.onClose() }, 'Done reading'),
        props.onOpenInWorkbench && e('button', { onClick: props.onOpenInWorkbench }, 'Keep side by side'))
    },
  })
}

const dialog = () => getByRole(document.body, 'dialog')
const findDialog = () => queryByRole(document.body, 'dialog')

async function closeDialog() {
  await actClick(getByRole(dialog(), 'button', { name: 'Close' }))
  await waitForCondition(() => !findDialog())
}

afterEach(() => {
  resetStandbyDrafts()
  clearPendingComposerInserts()
  resetHappyDom()
})

test('draft reference previews preserve the editor and selection and can be pinned in the workbench', async () => {
  seedPreview()
  const store = makeTestStore({ ...primary, plugins: [plugin], uiContributions: [screen, ownSlot] })
  await withComposerEditor(store, source, async ({ host, initialEditor: editor }) => {
    await typeComposerText(editor, 'Keep this draft')
    await act(async () => { dispatchComposerInsert({ conversationId: source.id, references: [reference], focus: false }) })
    const chip = getByRole(host, 'button', { name: reference.label })
    editor.focus()
    editor.setSelectionRange(2, 7)
    const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => { chip.dispatchEvent(mouseDown) })
    assert.equal(mouseDown.defaultPrevented, true)
    await actClick(chip)
    assert.ok(dialog().classList.contains('helmx-modal-lg') && !dialog().classList.contains('helmx-mobile-sheet'))
    assert.equal(dialog().querySelector('.helmx-modal-title')?.textContent, reference.label)
    assert.deepEqual(store.getNavSlice().primaryTarget, initialTarget)
    assert.equal(store.getNavSlice().rightOpen, false)
    await actKey(dialog(), 'Escape')
    await waitForCondition(() => !findDialog() && document.activeElement === editor)
    assert.ok(editor.isConnected)
    assert.deepEqual([editor.value, editor.selectionStart, editor.selectionEnd], ['Keep this draft', 2, 7])

    await actClick(chip)
    await actClick(getByRole(dialog(), 'button', { name: 'Keep side by side' }))
    assert.ok(!findDialog() && editor.isConnected)
    assert.equal(editor.value, 'Keep this draft')
    assert.deepEqual(store.getNavSlice().primaryTarget, initialTarget)
    assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'screen', pluginId: provider, screenId: 'reader', params: { doc: 'example' } })
    assert.equal(store.getNavSlice().rightStage.previewKey, undefined)
  })
})

test('an opted-in screen receives the conversation on both preview handoff and direct opening', async () => {
  seedPreview()
  const ref = { ...reference, target: `${reference.target}&anchor=L2-L5&sourceConversationId=99` }
  const requested = { ...screen, spec: { ...screen.spec, includeSourceConversationId: true } }
  const store = makeTestStore({ ...primary, plugins: [plugin], uiContributions: [requested, ownSlot] })
  await withStoreRoot(store, message([ref]), async ({ host }) => {
    const chip = getByRole(host, 'button', { name: ref.label })
    const target = { kind: 'screen', pluginId: provider, screenId: 'reader', params: { doc: 'example', anchor: 'L2-L5', sourceConversationId: String(source.id) } }
    await actClick(chip)
    await actClick(getByRole(dialog(), 'button', { name: 'Keep side by side' }))
    assert.deepEqual(store.getNavSlice().rightTarget, target)
    await actClick(chip, { metaKey: true })
    assert.deepEqual(store.getNavSlice().primaryTarget, target)
  })
})

test('queued and settled references only mount the active provider, with explicit failure and modifier routing', async () => {
  const received: ReferencePreviewSlotProps[] = []
  seedPreview(props => { received.push(props) })
  const competitor = makePlugin({ id: 'demo:competitor', clientHashes: { [client.module]: 'seeded' } })
  seedPluginClientModule(competitor.id, client.module, { Preview: () => e('p', null, 'Wrong provider') })
  const foreignSlot: PluginUiContribution = { pluginId: competitor.id, surface: 'plugin.slot', spec: { ...ownSlot.spec, priority: 1000 } }
  const store = makeTestStore({ ...primary, plugins: [plugin, competitor], uiContributions: [foreignSlot, ownSlot, screen] })
  const targetless = { provider, kind: 'document', id: 'queued', label: 'Queued reference' }
  await withStoreRoot(store, message([targetless], true), async ({ host, rerender }) => {
    const queuedChip = getByRole(host, 'button', { name: targetless.label })
    queuedChip.focus()
    await actClick(queuedChip)
    assert.ok(dialog().textContent?.includes('Preview of queued'))
    assert.deepEqual(received.at(-1)?.reference, targetless)
    assert.equal(received.at(-1)?.onOpenInWorkbench, undefined)
    await actClick(getByRole(dialog(), 'button', { name: 'Done reading' }))
    await waitForCondition(() => !findDialog() && document.activeElement === queuedChip)

    await rerender(message([reference]))
    const chip = getByRole(host, 'button', { name: reference.label })
    await actClick(chip, { metaKey: true })
    assert.ok(!findDialog())
    assert.equal(store.getNavSlice().primaryTarget.kind, 'screen')
    await actClick(chip)
    const staleOpen = received.at(-1)?.onOpenInWorkbench
    assert.ok(staleOpen)
    // Keep the manifest contribution in the snapshot to exercise the active-plugin guard.
    await act(async () => store.updateLive(live => ({ ...live, plugins: [{ ...plugin, status: 'failed' }, competitor] })))
    assert.match(getByRole(dialog(), 'alert').textContent ?? '', /Reference preview unavailable/)
    assert.doesNotMatch(dialog().textContent ?? '', /Wrong provider|Preview of example/)
    await act(async () => staleOpen())
    assert.equal(store.getNavSlice().rightOpen, false)
    await closeDialog()
    assert.equal(getByRole(host, 'link', { name: reference.label }).getAttribute('aria-disabled'), 'true')
    await act(async () => {
      store.updateLive(live => ({ ...live, plugins: [plugin, competitor] }))
      store.actions.openTarget(initialTarget)
    })
    await actClick(getByRole(host, 'button', { name: reference.label }))
    await act(async () => store.updateLive(live => ({ ...live, uiContributions: [foreignSlot, screen] })))
    assert.match(getByRole(dialog(), 'alert').textContent ?? '', /Reference preview unavailable/)
    await closeDialog()
    await actClick(getByRole(host, 'button', { name: reference.label }))
    assert.ok(!findDialog())
    assert.equal(store.getNavSlice().rightTarget?.kind, 'screen')
  })
})

test('a callback retained by a replaced slot cannot navigate its replacement', async () => {
  const received: ReferencePreviewSlotProps[] = []
  seedPreview(props => { received.push(props) })
  const tagged = { ...source, tags: ['review'] }
  const scoped: PluginUiContribution = { ...ownSlot, spec: { ...ownSlot.spec, id: 'scoped', priority: 1, scope: { tags: ['review'] } } }
  const store = makeTestStore({ ...primary, conversations: [tagged], plugins: [plugin], uiContributions: [ownSlot, scoped, screen] })
  await withStoreRoot(store, message([reference], false, tagged), async ({ host, rerender }) => {
    await actClick(getByRole(host, 'button', { name: reference.label }))
    const staleOpen = received.at(-1)?.onOpenInWorkbench
    assert.ok(staleOpen)
    await act(async () => store.updateLive(live => ({ ...live, conversations: [source] })))
    await rerender(message([reference]))
    await act(async () => staleOpen())
    assert.ok(findDialog())
    assert.equal(store.getNavSlice().rightOpen, false)
    await actClick(getByRole(dialog(), 'button', { name: 'Keep side by side' }))
    assert.ok(!findDialog())
    assert.equal(store.getNavSlice().rightTarget?.kind, 'screen')
  })
})

test('standby references open in the mobile sheet while the first-message draft stays mounted', async () => {
  seedPreview()
  const media = mockMatchMedia(query => query.includes('max-width'), { innerWidth: 420 })
  const agent = { kind: 'agent', profileId: 'coder' } as const
  const profile = { id: 'coder', name: 'Coder' }
  const key = standbyDraftKey({ panel: 'primary', profileId: profile.id })
  updateStandbyDraft(key, { text: 'First draft', references: [reference] })
  const store = makeTestStore({ primaryTarget: agent, locale: 'en', profiles: [profile], plugins: [plugin], uiContributions: [screen, ownSlot] })
  try {
    await withStoreRoot(store, e(AgentStandbyPane, { profileId: profile.id }), async ({ host }) => {
      const editor = await waitForComposerEditor(host)
      await actClick(getByRole(host, 'button', { name: reference.label }))
      assert.ok(dialog().classList.contains('helmx-mobile-sheet'))
      assert.deepEqual(store.getNavSlice().primaryTarget, { ...agent, draftId: key })
      await closeDialog()
      assert.ok(host.contains(editor))
      assert.equal(editor.value, 'First draft')
      assert.ok(getByRole(host, 'button', { name: reference.label }))
    })
  } finally { media.restore() }
})

test('ordinary conversation references open the full conversation composer and preserve entry anchors', async () => {
  const peer = makeConversation(2, { title: 'Peer', profileId: 'coder' })
  const self = { provider: CORE_CONVERSATION_REF_PROVIDER, kind: 'conversation', id: '2', label: 'Another peer entry', target: 'conversation:2?entry=9' }
  const peerReference = { provider: CORE_CONVERSATION_REF_PROVIDER, kind: 'conversation', id: '2', label: 'Quoted conversation', target: 'conversation:2?entry=8' }
  const store = makeTestStore({ ...primary, conversations: [source, peer], conversationDetails: {
    2: { ...peer, entries: [makeUserEntry('Quoted source', { id: 8 }), makeUserEntry('Another message', { id: 9, data: { text: 'Another message', origin: 'human', references: [self] } })] },
  } })
  await withStoreRoot(store, message([peerReference]), async ({ host }) => {
    const scroller = host.querySelector<HTMLElement>('.msg-human-row')!
    scroller.scrollTop = 42
    await actClick(getByRole(host, 'button', { name: peerReference.label }))
    const preview = dialog()
    const followUp = await waitForComposerEditor(preview)
    await waitForCondition(() => !!preview.querySelector('[data-entry-id="8"].entry-highlighted'))
    assert.ok(preview.textContent?.includes('Quoted source'))
    assert.equal(store.getNavSlice().rightOpen, false)
    await actClick(getByRole(preview, 'button', { name: self.label }))
    assert.ok(dialog() === preview && document.querySelectorAll('[role="dialog"]').length === 1)
    await waitForCondition(() => !!preview.querySelector('[data-entry-id="9"].entry-highlighted'))
    await typeComposerText(followUp, 'Follow up here')
    assert.equal(followUp.value, 'Follow up here')
    await actClick(getByRole(preview, 'button', { name: 'Open in workbench' }))
    assert.ok(!findDialog())
    assert.equal(scroller.scrollTop, 42)
    assert.deepEqual(store.getNavSlice().primaryTarget, initialTarget)
    assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'conversation', conversationId: 2, entryId: 9 })
  })
})

test('opening a referenced conversation from the composer keeps a historical edit available on transfer', async () => {
  const peer = makeConversation(2, { title: 'Peer', profileId: 'coder' })
  const ref = { provider: CORE_CONVERSATION_REF_PROVIDER, kind: 'conversation', id: '2', label: 'Conversation to inspect' }
  const store = makeTestStore({ ...primary, conversations: [source, peer], conversationDetails: {
    2: { ...peer, entries: [makeUserEntry('Original question', { id: 8 })] },
  } })
  await withComposerEditor(store, source, async ({ host, initialEditor, show }) => {
    await typeComposerText(initialEditor, 'Keep the source')
    await act(async () => { dispatchComposerInsert({ conversationId: source.id, references: [ref], focus: false }) })
    await actClick(getByRole(host, 'button', { name: ref.label }))
    const preview = dialog()
    const editor = await waitForComposerEditor(preview)
    await actClick(getByRole(preview, 'button', { name: 'Edit and resend' }))
    assert.equal(editor.value, 'Original question')
    await typeComposerText(editor, 'Edit in progress')
    await actClick(getByRole(preview, 'button', { name: 'Open conversation' }))
    assert.equal(initialEditor.value, 'Keep the source')
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: peer.id })
    await show(peer)
    assert.equal((await waitForComposerEditor(host)).value, 'Edit in progress')
    assert.ok(getByRole(host, 'button', { name: 'Update and regenerate' }))
  })
})
