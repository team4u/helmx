/**
 * Behavior tests for Direction-5 & Mobile Input Composer upgrades.
 */
import './helpers/register-happy-dom.js'
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act, createElement as e } from 'react'
import { UI_STATE_STORAGE_PREFIX, UiStateStore } from '@helmx/ui'
import type { ArtifactMetadata, ConversationDetail, ConversationLive, ConversationSummary, Profile, QueuedConversationInput } from '@helmx/protocol'
import type { ModelDescriptor } from '../src/lib/api.js'
import { HELMX_ARTIFACT_DRAG_MIME, HELMX_CONTEXT_REF_MIME, HELMX_MAX_ATTACHMENT_BYTES } from '../src/conversation/composer-drag-drop.js'
import {
  clearPendingComposerInserts, consumePendingComposerInserts, dispatchComposerInsert,
  flushPendingComposerInserts,
} from '../src/conversation/composer-inserts.js'
import { resolveContextReferenceAction } from '../src/conversation/context-references.js'
import { containsSensitiveCredentialPattern } from '@helmx/plugin-client/pure'
import { isComposerLongDraft } from '../src/conversation/composer-model-layout.js'
import {
  COMPOSER_DRAFT_KEY, COMPOSER_INPUT_HISTORY_KEY, buildMergedInputHistory, parsePersistedInputHistory,
  MAX_HISTORY_TEXT_CHARS, conversationDraftScopeKey, pushSessionInputHistory, standbyDraftScopeKey,
  type InputHistoryItem,
} from '../src/conversation/composer-persistence.js'
import { partitionSlashMenuItems, resolvePinnedQuickActions } from '../src/conversation/composer-slash-prefs.js'
import { getRecoverableDraft, setRecoverableDraft, resetRecoverableDrafts } from '../src/conversation/composer-recovery.js'
import { resetStandbyDrafts, standbyDraftKey } from '../src/conversation/agent-standby/standby-drafts.js'
import { actClick, actKey, actType, buttonByText, flushAct, mockMatchMedia, resetHappyDom, settle, waitForCondition } from './helpers/dom-harness.js'
import { actPointerDown, findByRole, getByRole, openMenuAndClick, queryAllByRole } from './helpers/dom-interactions.js'
import { findVisibleComposerEditor, readComposerText, setComposerSelection, setComposerText, typeComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { withComposerEditor } from './helpers/composer-app.js'
import { deferred, makeConversation, makePlugin, makeSnapshot, makeTestStore, makeUserEntry } from './helpers/fixtures.js'
import { createMemoryUiStateStorage } from './helpers/store.js'
import { applyEventFrame, applySnapshot } from '../src/lib/live-state.js'

const { conversationsApi } = await import('../src/lib/api.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { CommandPopover } = await import('../src/conversation/ComposerPopover.js')
const { withStoreRoot } = await import('./helpers/host-store.js')

const makeConv = (id: number, extra: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `Topic ${id}`, profileId: 'coder', nodeId: 'gpu-1', cwd: '/work/helmx', model: 'anthropic/claude-sonnet-4-6', thinkingLevel: 'medium', createdAt: 100, updatedAt: 200, ...extra })

const makeArt = (id: string, conversationId: number, name: string, mimeType: string, size: number): ArtifactMetadata => ({
  id, conversationId, kind: 'upload', name, path: `artifacts/${conversationId}/${name}`, mimeType, size, createdAt: 1,
})

async function openPlusMenu(plusBtn: HTMLButtonElement): Promise<HTMLElement> {
  await actPointerDown(plusBtn)
  return findByRole(document.body, 'menu')
}

function checkPlusOrder(menu: HTMLElement, zh = false) {
  const labels = [...menu.querySelectorAll('[role="menuitem"]')].map(item => item.textContent ?? '')
  const order = zh ? ['上传附件', '引用', '提示模板', '输入历史', '全部命令'] : ['Upload attachment', 'Mention', 'Prompt templates', 'Input history', 'All commands']
  assert.equal(labels.length, order.length)
  order.forEach((text, index) => assert.ok(labels[index]?.includes(text), labels[index]))
  return labels
}

function makeDropEvent(entries: Record<string, string>, files: File[] = []): Event {
  const ev = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'dataTransfer', { value: { types: [...Object.keys(entries), ...(files.length ? ['Files'] : [])], files, getData: (m: string) => entries[m] ?? '' } })
  return ev
}

describe('composer experience upgrades', () => {
  afterEach(() => {
    resetRecoverableDrafts()
    resetStandbyDrafts()
    clearPendingComposerInserts()
    localStorage.clear()
    sessionStorage.clear()
    document.documentElement.removeAttribute('data-helmx-keyboard-open')
    document.documentElement.style.removeProperty('--composer-vvh')
    resetHappyDom()
  })

  test('drag-drop stages ContextReference & server-authorized artifacts, previews artifact ref, rejects spoofed/untrusted drops, and expands/collapses editor', async () => {
    const convParent = makeConv(10)
    const convChild = makeConv(11, { parentConversationId: 10 })
    const store = makeTestStore({
      conversations: [convParent, convChild, makeConv(99)],
      conversationArtifacts: {
        10: [makeArt('art-parent', 10, 'parent-spec.pdf', 'application/pdf', 1024)],
        11: [makeArt('art-self', 11, 'chart.png', 'image/png', 2048), makeArt('art-oversized', 11, 'huge.bin', 'application/octet-stream', HELMX_MAX_ATTACHMENT_BYTES + 1)],
        99: [makeArt('art-other', 99, 'secret.txt', 'text/plain', 10)],
      },
      conversationDetails: { 11: { ...convChild, entries: [{ id: 1, kind: 'helmx.input', createdAt: 1, data: { text: 'hi', origin: 'human' } }] as unknown as ConversationDetail['entries'] } },
      primaryTarget: { kind: 'conversation', conversationId: 11 },
    })

    await withComposerEditor(store, convChild, async ({ host, initialEditor: ta }) => {
      const box = host.querySelector<HTMLElement>('.composer-box')!

      // Plain drag ignored; supported MIME shows quiet drop overlay
      for (const [mime, expected] of [['text/plain', null], [HELMX_CONTEXT_REF_MIME, 'true']] as const) {
        await act(async () => { const ev = new Event('dragenter', { bubbles: true, cancelable: true }); Object.defineProperty(ev, 'dataTransfer', { value: { types: [mime], files: [] } }); box.dispatchEvent(ev) })
        assert.equal(box.getAttribute('data-dragging'), expected)
      }
      assert.ok(box.querySelector('.composer-drop-overlay') !== null)

      // Valid ContextReference + ancestor/self artifacts (server metadata wins over spoofed client name)
      await act(async () => {
        box.dispatchEvent(makeDropEvent({
          [HELMX_CONTEXT_REF_MIME]: JSON.stringify({ provider: 'builtin:mentions', kind: 'artifact', id: '10/art-ref-1', range: { startLine: 1, endLine: 5 }, label: 'design.md', target: 'artifact:art-ref-1' }),
          [HELMX_ARTIFACT_DRAG_MIME]: JSON.stringify([
            { artifactId: 'art-parent', name: 'spoofed.pdf', mimeType: 'text/plain', size: 1, conversationId: 10 },
            { artifactId: 'art-self', name: 'chart.png', mimeType: 'image/png', size: 2048, conversationId: 11 },
          ]),
        }))
      })
      await waitForCondition(() => host.querySelectorAll('.attachment-chip-name').length === 2)
      assert.deepEqual([...host.querySelectorAll('.composer-file-ref-label')].map((x) => x.textContent), ['design.md'])
      assert.deepEqual([...host.querySelectorAll('.attachment-chip-name')].map((x) => x.textContent), ['parent-spec.pdf', 'chart.png'])

      await actClick(host.querySelector('.composer-file-ref-preview'))
      const nav = store.getNavSlice()
      assert.equal((nav.activeModal?.kind === 'artifact' ? nav.activeModal : nav.rightStage.tabs.find((t) => t.kind === 'artifact'))?.artifactId, 'art-ref-1')

      // Reject cross-conv, oversized, and forged artifacts
      await act(async () => {
        box.dispatchEvent(makeDropEvent({
          [HELMX_ARTIFACT_DRAG_MIME]: JSON.stringify([
            { artifactId: 'art-other', name: 'secret.txt', mimeType: 'text/plain', size: 10, conversationId: 11 },
            { artifactId: 'art-oversized', name: 'huge.bin', mimeType: 'application/octet-stream', size: 10, conversationId: 11 },
            { artifactId: 'art-forged', name: 'forged.txt', mimeType: 'text/plain', size: 10 },
          ]),
        }))
      })
      await waitForCondition(() => store.getNotices().length >= 3)
      assert.equal(host.querySelectorAll('.attachment-chip-name').length, 2)
      const titles = store.getNotices().map((n) => n.title)
      for (const substr of ['unrelated conversation', '15 MiB limit', 'verified source metadata']) assert.ok(titles.some((t) => t.includes(substr)))

      // Quiet desktop toolbar: no inline @ / history / short-draft expand; Mod+Shift+E open the editor, long drafts surface the button
      assert.ok(host.querySelector('.composer-expand-btn') === null && host.querySelector('.composer-quick-triggers') === null)
      const plusTrigger = host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
      assert.ok(plusTrigger.classList.contains('btn-icon-sm') && plusTrigger.getAttribute('data-state') === 'closed' && host.querySelector('.composer-model-button') !== null)
      await actKey(ta, 'E', { ctrlKey: true, shiftKey: true })
      assert.deepEqual([box.getAttribute('data-expanded'), host.querySelector('.composer-expand-btn')], ['true', null])
      await typeComposerText(ta, 'line one\nline two')
      assert.ok(box.querySelector('.composer-expanded-stats')?.textContent?.includes('17 chars · 2 lines'))
      await actKey(ta, 'Escape')
      assert.deepEqual([box.getAttribute('data-expanded'), host.querySelector('.composer-expand-btn')], [null, null])
      await actKey(ta, 'E', { ctrlKey: true, shiftKey: true })
      assert.deepEqual([box.getAttribute('data-expanded'), host.querySelector('.composer-expand-btn')], ['true', null])
      await actKey(ta, 'Escape')
      await typeComposerText(ta, 'long draft '.repeat(12))
      assert.ok(host.querySelector<HTMLButtonElement>('.composer-expand-btn')!.title.includes('Shift+E'))
      await actClick(host.querySelector('.composer-expand-btn'))
      assert.equal(box.getAttribute('data-expanded'), 'true')
    })
  })

  test('slash fuzzy ranking, favorites/recent/pinned, and CommandPopover star/pin persistence', async () => {
    const items = [
      { id: 'cmd:/new', label: '/new', hint: 'Start a new conversation', apply: '/new' },
      { id: 'cmd:swarm/launch', label: '/swarm', searchText: 'multi agent orchestrate', hint: 'Launch swarm', run: () => {} },
      { id: 'cmd:/compact', label: '/compact', hint: 'Compress context window', apply: '/compact' },
    ]
    assert.deepEqual(partitionSlashMenuItems(items, '', { favoriteIds: [], recentIds: [] }).sections.map((s) => s.kind), ['all'])
    assert.deepEqual(partitionSlashMenuItems(items, 'swrm agnt', { favoriteIds: [], recentIds: [] }).flat.map((i) => i.id), ['cmd:swarm/launch'])
    const sec = partitionSlashMenuItems(items, '', { favoriteIds: ['cmd:/compact'], recentIds: ['cmd:swarm/launch', 'cmd:/compact'] })
    assert.deepEqual([sec.sections.map((s) => s.kind), sec.flat.map((i) => i.id)], [['favorites', 'recent', 'all'], ['cmd:/compact', 'cmd:swarm/launch', 'cmd:/new']])
    assert.deepEqual(resolvePinnedQuickActions(items, ['cmd:swarm/launch', 'cmd:/compact']).map((i) => i.id), ['cmd:swarm/launch', 'cmd:/compact'])
    assert.deepEqual(resolvePinnedQuickActions(items.filter((i) => i.id !== 'cmd:swarm/launch'), ['cmd:swarm/launch', 'cmd:/compact']).map((i) => i.id), ['cmd:/compact'])

    const store = makeTestStore()
    const anchor = document.createElement('div')
    document.body.appendChild(anchor)
    let picked: string | null = null
    try {
      await withStoreRoot(store, e(CommandPopover, { query: '', slashItems: items, anchorRef: { current: anchor }, onPick: (a: string) => { picked = a }, onClose: () => {} }), async () => {
        await flushAct()
        const favBtn = document.body.querySelector<HTMLButtonElement>('.composer-command-fav-btn')!
        assert.ok(favBtn.querySelector('svg.lucide-star') && !favBtn.querySelector('svg.lucide-circle'))
        await actClick(favBtn)
        await actClick(document.body.querySelector('.composer-command-pin-btn'))
        assert.ok(document.body.textContent?.includes('Favorites'))
        await actClick(document.body.querySelector('[role="option"]'))
        assert.equal(picked, '/new')
        assert.deepEqual(store.uiState.get<string[]>({ owner: 'host', key: 'composer-slash-favorites' }, [], { tier: 'local' }), ['cmd:/new'])
      })
    } finally { anchor.remove() }
  })

  test('history deduplicates the stored text across sends, reload and timeline reconstruction', () => {
    const text = 'a'.repeat(MAX_HISTORY_TEXT_CHARS + 10)
    const session = pushSessionInputHistory(pushSessionInputHistory([], text, [], 1), text, [], 2)
    assert.equal(session.length, 1)
    assert.deepEqual(parsePersistedInputHistory(session), session)
    const entry = { id: 21, kind: 'helmx.input', createdAt: 1000, data: { id: 'in-21', text, origin: 'human' } } as unknown as ConversationDetail['entries'][number]
    assert.deepEqual(buildMergedInputHistory(session, [entry]), session)
    assert.deepEqual(parsePersistedInputHistory([{ text: `${text} password=${'example-value'}` }]), [])
  })

  test('local history rejects credential quotes and server history recalls masked content as delivered', () => {
    const references = [{ provider: 'core:selection', kind: 'text', id: 'quote', label: 'Quote', quote: { text: 'password=' + 'example-value' } }]
    assert.deepEqual(pushSessionInputHistory([], 'Inspect this quote', references), [])
    assert.deepEqual(parsePersistedInputHistory([{ text: 'Inspect this quote', references }]), [])

    const masked = 'password={{HX_API_KEY_1234abcd}} and token=[REDACTED]'
    const entry = makeUserEntry(masked, { data: { origin: 'human', text: masked, references } })
    assert.deepEqual(buildMergedInputHistory([], [entry]).map(item => [item.text, item.references]), [[masked, references]])
  })

  test('composer suspends browser writes until the live catalog is known and across protection changes during send', async () => {
    const conversation = makeConv(71)
    const sessionStorage = createMemoryUiStateStorage()
    const uiState = new UiStateStore({ sessionStorage, localStorage: null, autoBindUnload: false })
    const store = makeTestStore({ conversations: [conversation], uiState, sseConnected: false })
    const protector = { ...makePlugin({ id: 'demo:content-filter', enabled: true, status: 'active' }), protectsContent: true as const }
    const disabled = { ...protector, enabled: false, status: 'disabled' as const }
    const updatePlugin = (plugin: typeof protector) => act(async () => {
      store.updateLive(state => applyEventFrame(state, { seq: state.seq + 1, event: { type: 'plugin.changed', plugin, ui: [] } }))
    })
    const read = (key: string) => sessionStorage.getItem(`${UI_STATE_STORAGE_PREFIX}host:${key}@conv%3A71`)
    let pending = deferred<Awaited<ReturnType<typeof conversationsApi.submitInput>>>()
    const submit = conversationsApi.submitInput
    const sent: string[] = []
    conversationsApi.submitInput = async (_id, { text }) => {
      sent.push(text)
      return pending.promise
    }
    try {
      await withComposerEditor(store, conversation, async ({ host, type, key, text }) => {
        await type('input before the initial snapshot')
        assert.equal(read(COMPOSER_DRAFT_KEY), null)
        await act(async () => store.runInBatch(() => {
          const snapshot = makeSnapshot({ conversations: [conversation], plugins: [disabled] })
          store.updateLive(state => applySnapshot(state, snapshot))
          store.setKernelBootId(snapshot.bootId)
          store.setSseConnected(true)
        }))
        await type('normal draft while disabled')
        assert.ok(read(COMPOSER_DRAFT_KEY)?.includes('normal draft while disabled'))

        await updatePlugin(protector)
        const original = 'an unstructured private identifier to send'
        await type(original)
        assert.equal(text(), original)
        uiState.flushAll()
        assert.ok(read(COMPOSER_DRAFT_KEY)?.includes('normal draft while disabled'))
        await key('Enter')
        await waitForCondition(() => sent[0] === original)
        await updatePlugin(disabled)
        await act(async () => pending.resolve({ status: 'accepted', submissionId: 1 }))
        assert.equal(read(COMPOSER_INPUT_HISTORY_KEY), null)
        assert.equal(read(COMPOSER_DRAFT_KEY), null)

        pending = deferred<Awaited<ReturnType<typeof conversationsApi.submitInput>>>()
        await type('input sent before protection changes')
        await key('Enter')
        await waitForCondition(() => sent.length === 2)
        await updatePlugin(protector)
        await updatePlugin(disabled)
        await act(async () => pending.resolve({ status: 'accepted', submissionId: 2 }))
        assert.equal(read(COMPOSER_INPUT_HISTORY_KEY), null)

        await updatePlugin({ ...protector, status: 'failed', error: { code: 'plugin_enable_failed', message: 'activation failed', stage: 'enable' } })
        await type('new draft after failed activation')
        assert.ok(read(COMPOSER_DRAFT_KEY)?.includes('new draft after failed activation'))
        await key('Enter')
        await waitForCondition(() => !!read(COMPOSER_INPUT_HISTORY_KEY)?.includes('new draft after failed activation'))

        await act(async () => store.setSseConnected(false))
        await type('input while reconnecting')
        assert.equal(read(COMPOSER_DRAFT_KEY), null)
        await act(async () => store.setSseConnected(true))
        await updatePlugin(protector)
        const maskedText = 'token={{HX_API_KEY_1234abcd}} fallback=[REDACTED]'
        await act(async () => store.updateLive(state => ({
          ...state, conversationDetails: { 71: { ...conversation, entries: [makeUserEntry(maskedText)] } },
        })))
        await openMenuAndClick(host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!, 'Input history')
        await waitForCondition(() => document.body.querySelector('.composer-history-popover') !== null)
        const history = document.body.querySelector('.composer-history-popover')!
        assert.ok(history.textContent?.includes(maskedText))
        assert.ok(!history.textContent?.includes('new draft after failed activation'))
      })
    } finally {
      conversationsApi.submitInput = submit
    }
  })

  test('the same saved history prefix keeps each distinct set of context references', () => {
    const prefix = 'x'.repeat(MAX_HISTORY_TEXT_CHARS)
    const entries = [1, 2].map(id => ({
      id, kind: 'helmx.input' as const, createdAt: id,
      data: { text: prefix + id, origin: 'human', references: [{ provider: 'test:files', kind: 'file', id: `f${id}`, label: `File ${id}` }] },
    }))
    const [first, second] = entries.map(entry => entry.data)
    const one = pushSessionInputHistory([], first!.text, first!.references, 1)
    const both = pushSessionInputHistory(one, second!.text, second!.references, 2)
    const timeline = entries as unknown as ConversationDetail['entries']
    const ids = (items: InputHistoryItem[]) => items.map(item => item.references?.[0]?.id)
    assert.deepEqual(ids(buildMergedInputHistory([], timeline)), ['f2', 'f1'])
    assert.deepEqual(ids(buildMergedInputHistory(one, timeline)), ['f1', 'f2'])
    assert.deepEqual(ids(parsePersistedInputHistory(both)), ['f2', 'f1'])
  })

  test('queued text and a direct insert in one render replace the selection once and keep arrival order', async () => {
    const conversation = makeConv(51)
    const store = makeTestStore({ conversations: [conversation] })
    await withComposerEditor(store, conversation, async ({ host, initialEditor }) => {
      await typeComposerText(initialEditor, 'a-b')
      setComposerSelection(initialEditor, 1, 2)
      await act(async () => {
        host.setAttribute('inert', '')
        assert.equal(dispatchComposerInsert({ conversationId: 51, insertText: '1' }), false)
        host.removeAttribute('inert')
        assert.equal(dispatchComposerInsert({ conversationId: 51, insertText: '2' }), true)
      })
      await flushAct()
      assert.equal(readComposerText(initialEditor), 'a12b')
    })
  })

  test('deleting a conversation releases all recoverable drafts for that conversation only', () => {
    const store = makeTestStore({ conversations: [makeConv(81), makeConv(82)] })
    for (const conversationId of [81, 82, 81]) setRecoverableDraft({ conversationId, text: 'retry', kind: 'failed', attachments: [] })
    store.pruneDeletedConversation(81)
    assert.equal(getRecoverableDraft(81), null)
    assert.equal(getRecoverableDraft(82)?.text, 'retry')
    store.prepareLogoutHistoryReset()
    assert.equal(getRecoverableDraft(82), null)
  })

  test('session draft recovery, input history popover, conversation-switch isolation, local credential checks, delete/logout eviction & inert bridge', async () => {
    // Local credential checks, history merge, and reference routing.
    for (const [text, sensitive] of [
      ['api_key={{HX_API_KEY_1234abcd}}', false], ['password=' + 'example-value', true],
      ['-----BEGIN OPENSSH PRIVATE KEY-----', true], ['normal engineering question about hooks', false],
    ] as const) assert.equal(containsSensitiveCredentialPattern(text), sensitive)
    assert.deepEqual(pushSessionInputHistory([], 'use api_key=' + 'example-value'), [])

    const entry = { id: 21, kind: 'helmx.input', createdAt: 1000, data: { id: 'in-21', text: 'prior prompt from timeline', origin: 'human', references: [{ ...workspaceFileRef({ cwd: '/repo' }, 'src/app.ts'), label: 'app.ts' }] } } as unknown as ConversationDetail['entries'][number]
    const merged = buildMergedInputHistory(pushSessionInputHistory([], 'session submitted prompt', [{ provider: 'core:conversation', kind: 'conversation', id: '4', label: '#4 Ref' }]), [entry, { id: 22, kind: 'helmx.input', createdAt: 1100, data: { text: 'auto', origin: 'trigger' } } as unknown as ConversationDetail['entries'][number]])
    assert.deepEqual(merged.map((i) => i.text), ['session submitted prompt', 'prior prompt from timeline'])

    assert.deepEqual(resolveContextReferenceAction({ provider: 'builtin:mentions', kind: 'artifact', id: '10/art-x', range: { startLine: 10, endLine: 20 }, target: 'artifact:art-x' }), { kind: 'artifact', artifactId: 'art-x' })
    assert.deepEqual(resolveContextReferenceAction({ provider: 'plugin:notes', kind: 'note', id: 'n1', target: 'screen:builtin:notes/library' }, undefined, { screens: [], sidebarItems: [], workbenchPanels: [] }), { kind: 'target', target: 'screen:builtin:notes/library', availability: 'pending' })
    assert.deepEqual(resolveContextReferenceAction({ provider: 'plugin:notes', kind: 'note', id: 'n1', target: 'screen:builtin:notes/library' }, [], { screens: [], sidebarItems: [], workbenchPanels: [] }), { kind: 'target', target: 'screen:builtin:notes/library', availability: 'unavailable' })
    assert.deepEqual(resolveContextReferenceAction({ provider: 'plugin:notes', kind: 'note', id: 'n1', target: 'screen:builtin:notes/library' }, [makePlugin({ id: 'builtin:notes' })], { screens: [], sidebarItems: [], workbenchPanels: [] }), { kind: 'target', target: 'screen:builtin:notes/library', availability: 'unavailable' })

    // Session draft recovery, credential checks, history recall, and scope eviction.
    const [convA, convB, convC] = [makeConv(81), makeConv(82), makeConv(83)]
    const store = makeTestStore({
      conversations: [convA, convB, convC],
      conversationDetails: { 81: { ...convA, entries: [entry] }, 82: { ...convB, entries: [] }, 83: { ...convC, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 81 },
    })
    const [scopeA, scopeB, scopeC] = [81, 82, 83].map(conversationDraftScopeKey) as [string, string, string]
    const readDraft = (scopeKey: string) => store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey }, null, { tier: 'session' })
    store.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scopeB }, { text: 'saved draft for B', references: [], updatedAt: 10 }, { tier: 'session' })

    await withComposerEditor(store, convA, async ({ host, initialEditor: ta }) => {
      await typeComposerText(ta, 'unsent draft after reload'); await flushAct()
      assert.deepEqual([localStorage.length, readDraft(scopeA)?.text], [0, 'unsent draft after reload'])
      // Credential clears persisted draft immediately, then restore normal draft
      await typeComposerText(ta, 'token=' + 'example-value'); await flushAct()
      assert.equal(readDraft(scopeA), null)
      await typeComposerText(ta, `${'x'.repeat(15_985)} password=${'example-value'}`); await flushAct()
      assert.equal(readDraft(scopeA), null)
      await typeComposerText(ta, 'unsent draft after reload'); await flushAct()
    })

    // Remount -> recovery banner -> Restore -> History popover -> Switch A->B->C
    await withComposerEditor(store, convA, async ({ host, show }) => {
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), '')
      const banner = host.querySelector<HTMLElement>('.composer-session-draft-banner')!
      assert.ok(banner.textContent?.includes('unsent draft after reload'))
      const restore = buttonByText(banner, /^Restore$/)
      assert.equal(restore.getAttribute('aria-label'), 'Restore draft')
      await actClick(restore)
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), 'unsent draft after reload')

      // Switch A -> B -> C preserves B's draft and keeps C clean
      await show(convB); await flushAct()
      assert.deepEqual([readDraft(scopeA)?.text, readDraft(scopeB)?.text], ['unsent draft after reload', 'saved draft for B'])
      const bannerB = host.querySelector<HTMLElement>('.composer-session-draft-banner')!
      await actClick(buttonByText(bannerB, /^Restore$/))
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), 'saved draft for B')
      await show(convC); await flushAct()
      assert.deepEqual([readDraft(scopeC), readComposerText(findVisibleComposerEditor(host)!)], [null, ''])

      // History popover on convA (desktop): reached from the `+` menu; `+` trigger is the sm anchor with neutral open state
      await show(convA); await flushAct()
      assert.ok(host.querySelector('.composer-history-trigger') === null)
      const histBtn = host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
      assert.ok(histBtn.classList.contains('btn-icon-sm') && !histBtn.classList.contains('is-active') && histBtn.getAttribute('data-state') === 'closed')
      const openHistoryFromPlus = async (): Promise<void> => {
        await openMenuAndClick(histBtn, 'Input history')
        await waitForCondition(() => document.body.querySelector('.composer-history-popover') !== null)
      }
      await openHistoryFromPlus()
      const histLayer = document.body.querySelector<HTMLElement>('.composer-history-popover')!
      assert.ok(
        histLayer.classList.contains('helmx-completion-popover') &&
        histLayer.classList.contains('composer-completion-popover') &&
        histBtn.getAttribute('data-state') === 'open' &&
        !histBtn.classList.contains('is-active') &&
        histLayer.querySelector('.popover-header .helmx-kbd') !== null &&
        histLayer.querySelector('.helmx-completion-search .search-box.search-box-subtle.search-box-sm') !== null &&
        histLayer.querySelector('[role="listbox"]') !== null,
      )
      const histInput = histLayer.querySelector<HTMLInputElement>('input')!
      const firstOpt = histLayer.querySelector<HTMLButtonElement>('[role="option"].composer-history-item')!
      const firstAppend = histLayer.querySelector<HTMLButtonElement>('.composer-history-append-btn')!
      assert.deepEqual([firstOpt.dataset.active, firstOpt.tabIndex, firstAppend.tabIndex], ['true', -1, 0])
      // Two-stage Esc: clears search query first, second Esc closes & returns focus to history trigger
      await actType(histInput, 'timeline')
      await flushAct()
      await actKey(histInput, 'Escape')
      await flushAct()
      assert.ok(document.body.querySelector('.composer-history-popover') !== null && histInput.value === '')
      await actKey(histInput, 'Escape')
      await waitForCondition(() => document.body.querySelector('.composer-history-popover') === null && document.activeElement === histBtn)
      assert.equal(histBtn.getAttribute('data-state'), 'closed')
      // Re-open, filter, and confirm active option with Enter
      await openHistoryFromPlus()
      const histInput2 = document.body.querySelector<HTMLInputElement>('.composer-history-popover input')!
      await actType(histInput2, 'timeline')
      await flushAct()
      await actKey(histInput2, 'Enter')
      await flushAct()
      assert.equal(readComposerText(findVisibleComposerEditor(host)!), 'prior prompt from timeline')
      assert.deepEqual([...host.querySelectorAll('.composer-file-ref-label')].map((x) => x.textContent), ['app.ts'])
      assert.ok(host.querySelector('.composer-edit-banner') === null)
    })

    // Evict scope, clearAll, and composer-insert queue pruning on delete/logout
    store.uiState.set({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scopeA }, pushSessionInputHistory([], 'h81'), { tier: 'session' })
    store.uiState.evictScope(scopeA)
    assert.deepEqual([readDraft(scopeA), store.uiState.get({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scopeA }, [], { tier: 'session' })], [null, []])
    const sbScope = standbyDraftScopeKey('primary:coder')
    store.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: sbScope }, { text: 's', references: [], updatedAt: 1 }, { tier: 'session' })
    store.uiState.clearAll()
    assert.equal(readDraft(sbScope), null)

    assert.equal(dispatchComposerInsert({ conversationId: 81, insertText: 'q81' }), false)
    assert.equal(dispatchComposerInsert({ conversationId: 82, insertText: 'q82' }), false)
    store.pruneDeletedConversation(81)
    assert.deepEqual([consumePendingComposerInserts(81).length, consumePendingComposerInserts(82).length], [0, 1])
    dispatchComposerInsert({ conversationId: 82, insertText: 'q82-logout' })
    store.prepareLogoutHistoryReset()
    assert.equal(consumePendingComposerInserts(82).length, 0)

    // Inert / aria-hidden Composer skips composer-insert until visible
    await withStoreRoot(store, e('div', { id: 'inert-wrap', inert: true }, e(Composer, { conversation: convA, prefill: null, staged: true })), async ({ host }) => {
      await waitForComposerEditor(host)
      const ta = host.querySelector<HTMLTextAreaElement>('textarea')!
      const wrap = host.querySelector<HTMLElement>('#inert-wrap')!
      let hit = false
      await act(async () => { hit = dispatchComposerInsert({ conversationId: 81, insertText: 'quoted from workbench', focus: true }) })
      assert.deepEqual([hit, readComposerText(ta)], [false, ''])
      await act(async () => { wrap.removeAttribute('inert'); wrap.setAttribute('aria-hidden', 'true'); assert.equal(flushPendingComposerInserts(81), 0) })
      await act(async () => { wrap.removeAttribute('aria-hidden'); assert.equal(flushPendingComposerInserts(81), 1) })
      await flushAct()
      assert.equal(readComposerText(ta), 'quoted from workbench')
    })
  })

  test('telemetry, queue recall (ArrowUp), upload retry, silent model Session/Temp switch, Temp badge, and standby commit-only draft/history', async t => {
    const [origWithdraw, origUpload, origPatch, origCreate, origSubmit] = [
      conversationsApi.withdraw, conversationsApi.uploadArtifact, conversationsApi.patch, conversationsApi.create, conversationsApi.submitInput,
    ]
    const withdrawn: Array<{ id: number; sub: string | number }> = []
    const patchCalls: Array<Record<string, unknown>> = []
    const submittedTexts: string[] = []
    let failUpload = true
    let failSubmit = true
    let nextId = 200
    conversationsApi.withdraw = (async (id, sub) => { withdrawn.push({ id, sub }); return { status: 'withdrawn' } }) as typeof conversationsApi.withdraw
    conversationsApi.uploadArtifact = (async (id, file) => { if (failUpload) { failUpload = false; throw new Error('network timeout') } return makeArt('art-ok', id, file.name, 'text/plain', file.size) }) as typeof conversationsApi.uploadArtifact
    conversationsApi.patch = (async (_id, body) => { patchCalls.push(body as Record<string, unknown>); return makeConv(30, body as Partial<ConversationSummary>) }) as typeof conversationsApi.patch
    conversationsApi.create = (async (init) => makeConv(++nextId, { profileId: init?.profileId ?? 'coder' })) as typeof conversationsApi.create
    conversationsApi.submitInput = (async (_id, body) => { if (failSubmit) throw new Error('submit network down'); submittedTexts.push(body.text); return { status: 'accepted', submissionId: 1 } }) as typeof conversationsApi.submitInput

    try {
      const queued: QueuedConversationInput[] = [
        { id: 'q1', submissionId: 501, text: 'first followUp check', mode: 'followUp', origin: 'human', createdAt: 10 },
        { id: 'q2', submissionId: 502, text: 'second steer note', mode: 'steer', origin: 'human', createdAt: 20 },
      ]
      const conv = makeConv(30, { status: 'working', nodeId: 'gpu-box', cwd: '/srv/project', runtimeModelOverride: true })
      const models: ModelDescriptor[] = [
        { id: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevels: ['off', 'medium', 'high'], available: true },
        { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', thinkingLevels: ['off', 'high'], available: true },
      ]
      const store = makeTestStore({
        conversations: [conv], models, nodes: [{ id: 'gpu-box', kind: 'byom', hostname: 'gpu-worker-01', online: false }],
        conversationDetails: { 30: { ...conv, entries: [{ id: 1, kind: 'helmx.input', createdAt: 1, data: { text: 'run', origin: 'human' } }] as unknown as ConversationDetail['entries'] } },
        conversationLives: { 30: { conversationId: 30, text: '', tools: [], updatedAt: 20, queuedInputs: queued } },
        primaryTarget: { kind: 'conversation', conversationId: 30 },
      })

      await withComposerEditor(store, conv, async ({ host, show, initialEditor: ta }) => {
        // Telemetry only reports what the top bar subtitle cannot: a non-default (remote, offline) node and its full directory.
        const tel = host.querySelector<HTMLElement>('.composer-env-telemetry-row')!
        assert.ok(tel.textContent?.includes('gpu-box') && !tel.textContent?.includes('gpu-worker-01') && tel.getAttribute('title')?.includes('gpu-box (gpu-worker-01)') && tel.textContent?.includes('offline') && tel.textContent?.includes('/srv/project'))
        assert.ok(host.querySelector('.composer-queue-bar') === null && host.querySelector('.composer-abort-button') !== null)
        assert.ok(host.querySelector('.composer-mode-badge') === null && host.querySelector('.composer-duration-status') === null)
        assert.equal(host.querySelector('.composer-model-label')?.textContent, 'claude-sonnet-4-6')
        assert.ok(host.querySelector('.composer-model-temp-badge') !== null)

        // ArrowUp withdraws & recalls latest queued input
        act(() => ta.focus()); await actKey(ta, 'ArrowUp'); await flushAct()
        assert.deepEqual([withdrawn, readComposerText(findVisibleComposerEditor(host)!)], [[{ id: 30, sub: 502 }], 'second steer note'])
        assert.ok(host.querySelector('.composer-split-main') !== null)

        // Failed upload -> Retry promotes to real attachment
        await act(async () => { host.querySelector('.composer-box')!.dispatchEvent(makeDropEvent({}, [new File(['abc'], 'broken.log', { type: 'text/plain' })])) })
        await waitForCondition(() => host.querySelector('.composer-upload-task-chip.is-failed') !== null)
        await actClick(host.querySelector('.composer-upload-retry-btn'))
        await waitForCondition(() => host.querySelector('.composer-upload-task-chip') === null)
        assert.ok(host.querySelector('.attachment-chip-name')?.textContent?.includes('broken.log'))

        // Model switch Session vs Temp without info toast (on idle conv without runtimeModelOverride)
        const idleConv = makeConv(30, { status: 'idle', model: 'anthropic/claude-sonnet-4-6', thinkingLevel: 'medium' })
        await show(idleConv)
        const notices0 = store.getNotices().length
        const modelBtn = host.querySelector<HTMLButtonElement>('button.composer-model-button')!
        assert.ok(modelBtn.title.includes('claude-sonnet-4-6') && (modelBtn.getAttribute('aria-label') ?? '').includes('claude-sonnet-4-6'))

        await actClick(modelBtn); await waitForCondition(() => document.body.querySelector('.composer-model-popover') !== null)
        await actClick(getByRole(document.body, 'button', { name: /gpt-5/i, selector: '.composer-model-row-main' }))
        await flushAct()
        assert.deepEqual([patchCalls.length, store.getNotices().length], [1, notices0])

        await settle()
        await actClick(modelBtn); await waitForCondition(() => document.body.querySelector('.composer-model-popover') !== null)
        await actClick(getByRole(document.body, 'radio', { name: 'Temp', exact: true, selector: '.composer-model-popover [role="radio"], .composer-model-popover button' }))
        await actClick(getByRole(document.body, 'button', { name: /sonnet/i, selector: '.composer-model-row-main' }))
        await flushAct()
        assert.ok(host.querySelector('.composer-picker-root[data-next-turn="true"]') !== null)
        assert.deepEqual([host.querySelector('.composer-model-temp-badge')?.textContent?.trim(), store.getNotices().length], ['Temp', notices0])
      })

      // Standby draft clearing & history recording only after real submit succeeds
      t.onTestFinished(stubFetch(async url => {
        assert.match(String(url), new RegExp(`^/api/conversations/${nextId}\\?view=summary`))
        return jsonOk(makeConv(nextId))
      }))
      const profile: Profile = { id: 'coder', name: 'Coder', model: 'anthropic/claude-sonnet-4-6', starters: [{ label: 'Quick Auto', prompt: 'run quick auto check', autoSend: true }] }
      const sbStore = makeTestStore({ profiles: [profile], assetsLoaded: true, models, primaryTarget: { kind: 'agent', profileId: 'coder' } })
      let scope = standbyDraftScopeKey(standbyDraftKey({ panel: 'primary', profileId: 'coder' }))
      const readSbDraft = () => sbStore.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope }, null, { tier: 'session' })
      const readSbHist = (scopeKey = conversationDraftScopeKey(nextId)) => sbStore.uiState.get<InputHistoryItem[]>({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey }, [], { tier: 'session' })

      const newEditor = () => {
        const draftId = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
        scope = standbyDraftScopeKey(draftId)
        return e(AgentStandbyPane, { key: draftId, draftId, profileId: 'coder' })
      }
      await withStoreRoot(sbStore, newEditor(), async ({ host, rerender }) => {
        const ta = await waitForComposerEditor(host)
        await typeComposerText(ta, '/clear'); await flushAct(); await actKey(ta, 'Enter'); await flushAct()
        assert.deepEqual(readSbHist(), [])

        await typeComposerText(ta, 'first standby prompt'); await flushAct()
        await actKey(ta, 'Enter')
        await waitForCondition(() => host.textContent?.includes('submit network down') === true)
        assert.deepEqual([readSbDraft()?.text, readSbHist()], ['first standby prompt', []])

        failSubmit = false
        await actClick(buttonByText(host, /^Retry$/))
        await waitForCondition(() => submittedTexts.includes('first standby prompt'))
        assert.deepEqual([readSbDraft(), readSbHist().map((x) => x.text)], [null, ['first standby prompt']])

        assert.deepEqual(readSbHist(scope), [])
        await rerender(newEditor())
        sbStore.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope }, { text: 'stale', references: [], updatedAt: 1 }, { tier: 'session' })
        await actClick(buttonByText(host, 'Quick Auto'))
        await waitForCondition(() => submittedTexts.includes('run quick auto check'))
        assert.deepEqual([readSbDraft(), readSbHist().map((x) => x.text)], [null, ['run quick auto check']])
        assert.deepEqual(readSbHist(scope), [])
        assert.deepEqual(readSbHist(conversationDraftScopeKey(201)).map(x => x.text), ['first standby prompt'])

        const protector = { ...makePlugin({ id: 'demo:standby-protector', status: 'active' }), protectsContent: true as const }
        await act(async () => sbStore.updateLive(state => ({ ...state, plugins: [protector] })))
        const original = 'private standby text with no recognizable credential pattern'
        await rerender(newEditor())
        const privateEditor = await waitForComposerEditor(host)
        await typeComposerText(privateEditor, original)
        assert.equal(readComposerText(privateEditor), original)
        assert.equal(readSbDraft(), null)
        await actKey(privateEditor, 'Enter')
        await waitForCondition(() => submittedTexts.includes(original))
        assert.deepEqual(readSbHist(), [])
      })
    } finally {
      conversationsApi.withdraw = origWithdraw; conversationsApi.uploadArtifact = origUpload
      conversationsApi.patch = origPatch; conversationsApi.create = origCreate; conversationsApi.submitInput = origSubmit
    }
  })

  test('mobile <=860px, coarse touch, visualViewport keyboard, Standby long-draft auto-expand, and narrow split toolbar collapse', async () => {
    assert.deepEqual([isComposerLongDraft('short'), isComposerLongDraft('a'.repeat(120)), isComposerLongDraft('1\n2\n3\n4')], [false, true, true])
    const origInnerHeight = window.innerHeight
    const origVv = window.visualViewport
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const vvListeners = new Map<string, Set<() => void>>()
    const mockVv = { height: 800, width: 390, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1, addEventListener: (ev: string, fn: () => void) => { (vvListeners.get(ev) ?? vvListeners.set(ev, new Set()).get(ev)!).add(fn) }, removeEventListener: (ev: string, fn: () => void) => { vvListeners.get(ev)?.delete(fn) } }
    let mediaMatcher: (q: string) => boolean = (q) => q.includes('max-width') || q.includes('coarse')
    const mm = mockMatchMedia((q) => mediaMatcher(q))
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true })

    try {
      // 1. Mobile + coarse touch: + menu order, no kbd hints, `/` popover, visualViewport keyboard sync, history popover focus
      const conv = makeConv(50, { status: 'working', nodeId: 'gpu-1', cwd: '/srv/app' })
      const mobStore = makeTestStore({
        conversations: [conv], templates: [{ id: 't1', label: 'Daily Summary', prompt: 'Summarize' }, { id: 't2', label: 'Slotted Review', prompt: 'Review {{path}} now' }],
        uiContributions: [{ pluginId: 'builtin:extra-cmd', surface: 'commandPalette', spec: { id: 'sync', title: 'Sync Notes', slash: 'sync', shortcut: 'Ctrl+.', actionId: 'sync' } }],
        conversationDetails: { 50: { ...conv, entries: [{ id: 1, kind: 'helmx.input', createdAt: 100, data: { text: 'prior mobile prompt', origin: 'human' } }] as unknown as ConversationDetail['entries'] } },
        primaryTarget: { kind: 'conversation', conversationId: 50 },
      })
      await withComposerEditor(mobStore, conv, async ({ host, initialEditor: ta }) => {
        const shell = host.querySelector<HTMLElement>('.composer-shell')!
        const plusBtn = host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
        assert.deepEqual([host.querySelectorAll('.composer-quick-trigger-btn').length, host.querySelector('.composer-history-trigger'), host.querySelector('.composer-expand-btn'), plusBtn.title], [0, null, null, 'Attachments and modes'])
        assert.ok(host.querySelector('.composer-mode-badge') === null && ta.placeholder === 'Steer or queue instructions…')

        await act(async () => { ta.focus() })
        await actPointerDown(plusBtn, { pointerType: 'touch', button: 0 })
        assert.ok(!document.querySelector('.composer-plus-menu'))
        await act(async () => {
          plusBtn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch' }))
        })
        await actClick(plusBtn)
        const menu = await findByRole(document.body, 'menu')
        const labels = checkPlusOrder(menu)
        assert.deepEqual([menu.querySelectorAll('.composer-plus-menu-slash-item').length, menu.querySelectorAll('.helmx-kbd').length], [1, 0])
        // Templates are a single entry, never a second long directory next to `/`
        assert.ok(menu.querySelector('.composer-plus-menu-templates-scroll') === null && menu.querySelector('.composer-plus-menu-templates-item[role="menuitem"]') !== null)
        assert.ok(!labels.some((l) => l.includes('Daily Summary')))
        await actClick(menu.querySelector('.composer-plus-menu-slash-item'))
        await flushAct()
        assert.equal(readComposerText(ta), '')
        await waitForCondition(() => document.body.querySelector('.composer-popover')?.textContent?.includes('/sync') === true)

        await act(async () => ta.focus())
        mockVv.height = 430
        await act(async () => { for (const fn of vvListeners.get('resize') ?? []) fn() })
        await flushAct()
        assert.deepEqual([document.documentElement.getAttribute('data-helmx-keyboard-open'), shell.style.getPropertyValue('--composer-vvh')], ['true', '430px'])

        await openMenuAndClick(plusBtn, 'Input history')
        await waitForCondition(() => document.body.querySelector('.composer-history-popover') !== null)
        const histPop = document.body.querySelector<HTMLElement>('.composer-history-popover')!
        const histSearch = histPop.querySelector<HTMLInputElement>('input')!
        assert.ok(document.activeElement === histPop && document.activeElement !== histSearch)
        await act(async () => histSearch.focus()); await flushAct()
        assert.equal(document.documentElement.getAttribute('data-helmx-keyboard-open'), 'true')
        await actKey(histSearch, 'Escape')
        await waitForCondition(() => document.body.querySelector('.composer-history-popover') === null && document.activeElement === plusBtn)

        await openMenuAndClick(plusBtn, 'Input history')
        await waitForCondition(() => document.body.querySelector('.composer-history-item') !== null)
        await actClick(document.body.querySelector('.composer-history-item')); await flushAct()
        assert.equal(readComposerText(ta), 'prior mobile prompt')
        assert.ok(document.activeElement === ta)

        // `+` → Prompt templates opens the searchable picker without editing the draft; coarse touch keeps the soft keyboard closed until the search is tapped
        const openTemplates = async (): Promise<HTMLElement> => {
          await openMenuAndClick(plusBtn, 'Prompt templates')
          await waitForCondition(() => document.body.querySelector('.composer-template-popover') !== null)
          return document.body.querySelector<HTMLElement>('.composer-template-popover')!
        }
        await typeComposerText(ta, ''); await flushAct()
        const tplLayer = await openTemplates()
        const tplSearch = tplLayer.querySelector<HTMLInputElement>('.helmx-completion-search input')!
        assert.ok(readComposerText(ta) === '' && plusBtn.getAttribute('data-state') === 'open' && !plusBtn.classList.contains('is-active'))
        assert.ok(document.activeElement === tplLayer && document.activeElement !== tplSearch)
        await actType(tplSearch, 'daily')
        const tplOpts = queryAllByRole(tplLayer, 'option')
        assert.deepEqual([tplOpts.length, tplOpts[0]?.textContent, tplOpts[0]?.dataset.active], [1, 'Daily SummaryGlobalSummarize', 'true'])
        await actClick(tplOpts[0]!)
        await flushAct()
        assert.equal(readComposerText(ta), 'Summarize')
        assert.ok(document.body.querySelector('.composer-template-popover') === null && document.activeElement === ta)
        // Coarse pointer: a slotted pick the draft guard rejects keeps text + selection and lands focus on the `+` trigger, never the editor (no soft keyboard)
        await act(async () => { setComposerText(ta, 'keep head keep tail'); setComposerSelection(ta, 5, 9) }); await flushAct()
        const rejPicker = await openTemplates()
        assert.ok(document.activeElement === rejPicker && readComposerText(ta) === 'keep head keep tail')
        await actClick(getByRole(rejPicker, 'option', { name: 'Slotted Review' }))
        await waitForCondition(() => document.body.querySelector('.composer-template-popover') === null && document.activeElement === plusBtn)
        assert.ok(readComposerText(ta) === 'keep head keep tail' && ta.selectionStart === 5 && ta.selectionEnd === 9)
        assert.ok(mobStore.getNotices().some((n) => n.level === 'warning' && /Clear or select existing text/.test(n.title)))
        // A plain pick still hands focus to the editor through the apply logic
        await actClick(getByRole(await openTemplates(), 'option', { name: 'Daily Summary' }))
        await waitForCondition(() => document.body.querySelector('.composer-template-popover') === null && document.activeElement === ta)
        assert.equal(readComposerText(ta), 'keep Summarize keep tail')
        await act(async () => ta.blur()); await flushAct()
        assert.equal(document.documentElement.getAttribute('data-helmx-keyboard-open'), null)
      })

      // 2. Mobile Standby (zh-CN): long-text auto-expand, single collapse affordance, switch to desktop
      mediaMatcher = (q) => q.includes('860px')
      const sbStore = makeTestStore({
        locale: 'zh-CN', assetsLoaded: true, primaryTarget: { kind: 'agent', profileId: 'coder' },
        profiles: [{ id: 'coder', name: 'Coder', model: 'anthropic/claude-sonnet-4-6', starters: [{ label: 'Quick Review', prompt: 'Review' }] }],
        models: [{ id: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevels: ['off', 'medium'], available: true }],
      })
      await withStoreRoot(sbStore, e(AgentStandbyPane, { profileId: 'coder' }), async ({ host, rerender }) => {
        const ta = await waitForComposerEditor(host)
        const box = host.querySelector<HTMLElement>('.composer-box')!
        const plusBtn = host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
        assert.deepEqual([plusBtn.title, ta.placeholder, host.querySelector('.agent-standby-shortcuts')], ['附件与模式', '输入消息开始新话题…', null])

        await typeComposerText(ta, 'line 1\nline 2\nline 3\nline 4'); await flushAct()
        const autoExp = host.querySelector<HTMLButtonElement>('.composer-expand-btn')!
        assert.equal(autoExp.title, '展开大编辑器')
        const longMenu = await openPlusMenu(plusBtn)
        checkPlusOrder(longMenu, true)
        await actKey(longMenu, 'Escape'); await flushAct()

        await actClick(autoExp)
        assert.deepEqual([box.getAttribute('data-expanded'), host.querySelector('.composer-expand-btn')], ['true', null])
        await actClick(box.querySelector('.composer-expanded-header button'))
        await typeComposerText(ta, 'short'); await flushAct()
        assert.ok(host.querySelector('.composer-expand-btn') === null)

        await actKey(ta, 'E', { ctrlKey: true, shiftKey: true }); await flushAct()
        assert.equal(box.getAttribute('data-expanded'), 'true')
        await actClick(box.querySelector('.composer-expanded-header button'))

        mediaMatcher = () => false
        await rerender(e(AgentStandbyPane, { profileId: 'coder' })); await flushAct()
        assert.deepEqual([host.querySelectorAll('.composer-quick-trigger-btn').length, host.querySelector('.composer-expand-btn'), host.querySelector('.composer-history-trigger')], [0, null, null])
        const desktopMenu = await openPlusMenu(host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!)
        checkPlusOrder(desktopMenu, true)
        await actKey(desktopMenu, 'Escape'); await flushAct()
        await typeComposerText(ta, 'short '.repeat(20)); await flushAct()
        assert.ok(host.querySelector<HTMLButtonElement>('.composer-expand-btn')!.title.includes('Shift+E'))
      })

      // 3. Narrow split container (>860px viewport, <=500px box) collapses toolbar with desktop shortcuts, widens back
      let mockBoxWidth = 440
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.classList?.contains('composer-box') ? mockBoxWidth : 0 } })
      const splitConv = makeConv(55, { status: 'working', nodeId: 'gpu-1', cwd: '/srv/app' })
      const splitStore = makeTestStore({ locale: 'zh-CN', conversations: [splitConv], conversationDetails: { 55: { ...splitConv, entries: [] } }, primaryTarget: { kind: 'conversation', conversationId: 55 } })
      await withStoreRoot(splitStore, e(Composer, { conversation: splitConv, prefill: null, isSplit: true }), async ({ host }) => {
        await waitForComposerEditor(host)
        const toolbar = host.querySelector<HTMLElement>('.composer-toolbar')!
        assert.equal(toolbar.getAttribute('data-compact-toolbar'), 'true')
        const splitMenu = await openPlusMenu(host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!)
        assert.ok(splitMenu.textContent?.includes('全部命令'))
        await actKey(splitMenu, 'Escape')

        mockBoxWidth = 640
        await act(async () => window.dispatchEvent(new Event('resize'))); await flushAct()
        assert.deepEqual([toolbar.getAttribute('data-compact-toolbar'), host.querySelectorAll('.composer-quick-trigger-btn').length], [null, 0])
        assert.ok(host.querySelector('.composer-mode-badge') === null && findVisibleComposerEditor(host)!.placeholder.includes('Enter 插话 · Ctrl+Enter 排队'))
      })

      // 4. Desktop `+` menu is the single entry for @ / templates / history; the picker leaves the draft alone, "All commands" reuses an open `/` list, pinned template chips keep working
      mediaMatcher = () => false
      const tplProfile: Profile = { id: 'coder', name: 'Coder', model: 'anthropic/claude-sonnet-4-6', starters: [{ label: 'Plan day', prompt: 'Plan the day' }] }
      const tplConv = makeConv(77)
      const tplStore = makeTestStore({
        profiles: [tplProfile], conversations: [tplConv], templates: [{ id: 'review', label: 'Code Review', prompt: 'Review {{path}} changes' }],
        conversationDetails: { 77: { ...tplConv, entries: [{ id: 1, kind: 'helmx.input', createdAt: 1, data: { text: 'earlier prompt', origin: 'human' } }] as unknown as ConversationDetail['entries'] } },
        primaryTarget: { kind: 'conversation', conversationId: 77 },
      })
      await withComposerEditor(tplStore, tplConv, async ({ host, initialEditor: ta }) => {
        const plusBtn = host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
        const menu = await openPlusMenu(plusBtn)
        checkPlusOrder(menu)
        assert.ok(plusBtn.getAttribute('data-state') === 'open' && !plusBtn.classList.contains('is-active'))
        await actClick(menu.querySelector('.composer-plus-menu-templates-item'))
        await waitForCondition(() => document.body.querySelector('.composer-template-popover') !== null)
        const layer = document.body.querySelector<HTMLElement>('.composer-template-popover')!
        const search = layer.querySelector<HTMLInputElement>('.helmx-completion-search input')!
        assert.deepEqual([layer.getAttribute('aria-label'), plusBtn.getAttribute('data-state')], ['Prompt templates', 'open'])
        assert.ok(document.activeElement === search && readComposerText(ta) === '')
        assert.deepEqual([...layer.querySelectorAll('[role="option"] .popover-item-label')].map((x) => x.textContent), ['Plan day', 'Code Review'])
        assert.deepEqual([...layer.querySelectorAll('.popover-item-badge')].map((x) => x.textContent), ['Profile', 'Global'])
        // Esc hands focus back to the editor and clears the trigger's open state
        await actKey(search, 'Escape')
        await waitForCondition(() => document.body.querySelector('.composer-template-popover') === null && document.activeElement === ta)
        assert.equal(plusBtn.getAttribute('data-state'), 'closed')
        // Typed `/` opens the full list; switching from the picker with "All commands" (keyboard path) keeps that list on the existing token
        await act(async () => { setComposerText(ta, '/'); setComposerSelection(ta, 1) })
        const fullSelector = '.composer-popover.composer-completion-popover[aria-label="Commands, templates & skills"]'
        await waitForCondition(() => document.body.querySelector(fullSelector) !== null)
        await act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'toggle-plus-menu', panel: 'primary' } })) })
        await waitForCondition(() => document.activeElement?.textContent === 'Upload attachment')
        await actKey(document.activeElement, 'End')
        await waitForCondition(() => document.activeElement?.classList.contains('composer-plus-menu-slash-item') === true)
        await actKey(document.activeElement!, 'Enter')
        await flushAct()
        assert.equal(readComposerText(ta), '/')
        await waitForCondition(() => document.activeElement === document.body.querySelector(`${fullSelector} input`) && document.body.querySelector('.composer-plus-menu') === null)
        // Pointer path from the open picker: `+` supersedes the picker, "All commands" shows the full list
        await actKey(document.activeElement!, 'Escape')
        await waitForCondition(() => document.body.querySelector(fullSelector) === null && document.activeElement === ta)
        await openMenuAndClick(plusBtn, 'Prompt templates')
        await waitForCondition(() => document.body.querySelector('.composer-template-popover') !== null)
        await openPlusMenu(plusBtn)
        await waitForCondition(() => document.body.querySelector('.composer-template-popover') === null)
        await actClick(document.body.querySelector('.composer-plus-menu-slash-item'))
        await waitForCondition(() => document.body.querySelector(fullSelector) !== null)
        assert.equal(readComposerText(ta), '/')
        // Pin "Code Review" from the open `/` list; the pinned chip runs the same template path (slot editor on a clean draft)
        await actKey(document.activeElement!, 'Escape')
        await waitForCondition(() => document.body.querySelector(fullSelector) === null && document.activeElement === ta)
        await act(async () => { setComposerText(ta, ''); setComposerSelection(ta, 0) })
        await waitForCondition(() => document.body.querySelector('.composer-popover') === null)
        await act(async () => { setComposerText(ta, '/'); setComposerSelection(ta, 1) })
        await waitForCondition(() => document.body.querySelector(fullSelector) !== null)
        const full = document.body.querySelector<HTMLElement>(fullSelector)!
        const reviewRow = [...full.querySelectorAll<HTMLElement>('.helmx-completion-row')].find((row) => (row.textContent ?? '').includes('Code Review'))!
        await actClick(reviewRow.querySelector<HTMLButtonElement>('.composer-command-pin-btn'))
        await actKey(ta, 'Escape')
        await waitForCondition(() => document.body.querySelector('.composer-popover') === null)
        // Pinned template chip runs the same template path: slotted template opens the slot editor on a clean draft
        const chip = host.querySelector<HTMLButtonElement>('.composer-pinned-bar .composer-pinned-trigger')!
        assert.ok(chip.textContent === 'Code Review' && host.querySelector('.composer-quick-triggers') === null)
        await typeComposerText(ta, ''); await flushAct()
        await actClick(chip)
        assert.ok(host.querySelector('[data-template-slot-composer]') !== null && host.querySelector('input[data-slot-name="path"]') !== null)
      })

      // 5. zh-CN <=860px narrow busy queue dropdown omits kbd & uses unified queue terminology
      mediaMatcher = (q) => q === '(max-width: 860px)'
      await withComposerEditor(splitStore, splitConv, async ({ host, initialEditor: ta }) => {
        assert.equal(ta.placeholder, '插话或排队指令…')
        await typeComposerText(ta, '测试')
        assert.equal(host.querySelector('.composer-split-main')?.getAttribute('title'), '当前步骤结束后发送')
        await actPointerDown(host.querySelector('.composer-split-trigger'))
        const dd = document.body.querySelector<HTMLElement>('.composer-busy-dropdown-content')!
        assert.deepEqual([dd.querySelectorAll('.helmx-kbd').length, dd.querySelector('.composer-queue-button')?.getAttribute('title')], [0, '当前回合结束后发送'])
      })
    } finally {
      mm.restore()
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true })
      Object.defineProperty(window, 'visualViewport', { value: origVv, configurable: true })
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
    }
  })
})
