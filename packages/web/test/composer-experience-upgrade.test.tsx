/**
 * Comprehensive behavior tests for Direction-5 & Mobile Input Composer upgrades:
 * - Drag-drop structured references, authorized artifacts, and cross-conversation rejection
 * - artifact:<id> context reference preview routing
 * - Slash fuzzy search, favorites/recent sections, and live pinned quick actions
 * - Expandable large editor (button + Mod+Shift+E / Esc)
 * - Session-scoped draft recovery & searchable input history popover
 * - Read-only node/cwd telemetry & busy mode visibility (desktop vs mobile/touch)
 * - Unified busy send controls (Stop + Steer SplitButton + dropdown) & live ComposerQueueBar (promote / edit / cancel)
 * - Per-file upload failure Retry / Dismiss + explicit model switch notices
 * - Mobile toolbar quick triggers (@ / /) & visualViewport soft-keyboard coordination
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  ArtifactMetadata,
  ConversationDetail,
  ConversationLive,
  ConversationSummary,
  NodeInfo,
  Profile,
  QueuedConversationInput,
} from '@helmx/protocol'
import type { ModelDescriptor } from '../src/lib/api.js'
import {
  HELMX_ARTIFACT_DRAG_MIME,
  HELMX_CONTEXT_REF_MIME,
  HELMX_MAX_ATTACHMENT_BYTES,
} from '../src/conversation/composer-drag-drop.js'
import {
  clearPendingComposerInserts,
  consumePendingComposerInserts,
  dispatchComposerInsert,
  flushPendingComposerInserts,
} from '../src/conversation/composer-insert-bridge.js'
import { resolveContextReferenceAction } from '../src/conversation/context-references.js'
import {
  formatMiddleEllipsisModelName,
  isComposerLongDraft,
} from '../src/conversation/composer-model-layout.js'
import {
  COMPOSER_DRAFT_KEY,
  COMPOSER_INPUT_HISTORY_KEY,
  buildMergedInputHistory,
  containsSensitiveCredentialPattern,
  conversationDraftScopeKey,
  pushSessionInputHistory,
  standbyDraftScopeKey,
  type InputHistoryItem,
} from '../src/conversation/composer-history-draft.js'
import {
  partitionSlashMenuItems,
  resolvePinnedQuickActions,
} from '../src/conversation/composer-slash-prefs.js'
import { resetRecoverableDrafts } from '../src/conversation/composer-send/recoverable-draft.js'
import { resetStandbyDrafts, standbyDraftKey } from '../src/conversation/standby-model.js'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  flushAct,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
} from './helpers/dom-harness.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()

const { conversationsApi } = await import('../src/lib/api.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { CommandPopover } = await import('../src/conversation/CommandPopover.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const e = React.createElement

function makeConv(id: number, extra: Partial<ConversationSummary> = {}): ConversationSummary {
  return makeConversation(id, {
    title: `Topic ${id}`,
    profileId: 'coder',
    nodeId: 'gpu-1',
    cwd: '/work/helmx',
    model: 'anthropic/claude-sonnet-4-6',
    thinkingLevel: 'medium',
    createdAt: 100,
    updatedAt: 200,
    ...extra,
  })
}

async function openPlusMenuByPointer(plusBtn: HTMLButtonElement): Promise<HTMLElement> {
  await act(async () => {
    plusBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
  })
  await waitForCondition(() => document.body.querySelector('.composer-plus-menu') !== null)
  return document.body.querySelector<HTMLElement>('.composer-plus-menu')!
}

function makeDropEvent(entries: Record<string, string>, files: File[] = []): Event {
  const ev = new Event('drop', { bubbles: true, cancelable: true })
  const types = [...Object.keys(entries), ...(files.length > 0 ? ['Files'] : [])]
  Object.defineProperty(ev, 'dataTransfer', {
    value: {
      types,
      files,
      getData: (mime: string) => entries[mime] ?? '',
    },
  })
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

  test('drag-drop stages ContextReference and verified server-authorized artifacts while rejecting spoofed/untrusted drops', async () => {
    const convParent = makeConv(10)
    const convChild = makeConv(11, { parentConversationId: 10 })
    const convUnrelated = makeConv(99)
    const parentMeta: ArtifactMetadata = {
      id: 'art-parent',
      conversationId: 10,
      kind: 'upload',
      name: 'parent-spec.pdf',
      path: 'artifacts/10/parent-spec.pdf',
      mimeType: 'application/pdf',
      size: 1024,
      createdAt: 1,
    }
    const selfMeta: ArtifactMetadata = {
      id: 'art-self',
      conversationId: 11,
      kind: 'upload',
      name: 'chart.png',
      path: 'artifacts/11/chart.png',
      mimeType: 'image/png',
      size: 2048,
      createdAt: 2,
    }
    const oversizedMeta: ArtifactMetadata = {
      id: 'art-oversized',
      conversationId: 11,
      kind: 'upload',
      name: 'huge.bin',
      path: 'artifacts/11/huge.bin',
      mimeType: 'application/octet-stream',
      size: HELMX_MAX_ATTACHMENT_BYTES + 1,
      createdAt: 3,
    }
    const otherMeta: ArtifactMetadata = {
      id: 'art-other',
      conversationId: 99,
      kind: 'upload',
      name: 'secret.txt',
      path: 'artifacts/99/secret.txt',
      mimeType: 'text/plain',
      size: 10,
      createdAt: 4,
    }
    const store = makeTestStore({
      conversations: [convParent, convChild, convUnrelated],
      conversationArtifacts: {
        10: [parentMeta],
        11: [selfMeta, oversizedMeta],
        99: [otherMeta],
      },
      conversationDetails: { 11: { ...convChild, entries: [{ id: 'e1', kind: 'helmx.input', createdAt: 1, data: { text: 'hi', origin: 'human' } }] as unknown as ConversationDetail['entries'] } },
      primaryTarget: { kind: 'conversation', conversationId: 11 },
    })
    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: convChild, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)
      const box = m.host.querySelector<HTMLElement>('.composer-box')!

      // Drag enter shows quiet drop overlay for supported MIME, ignores plain text drag
      await act(async () => {
        const plainDrag = new Event('dragenter', { bubbles: true, cancelable: true })
        Object.defineProperty(plainDrag, 'dataTransfer', { value: { types: ['text/plain'], files: [] } })
        box.dispatchEvent(plainDrag)
      })
      assert.equal(box.getAttribute('data-dragging'), null)

      await act(async () => {
        const refDrag = new Event('dragenter', { bubbles: true, cancelable: true })
        Object.defineProperty(refDrag, 'dataTransfer', { value: { types: [HELMX_CONTEXT_REF_MIME], files: [] } })
        box.dispatchEvent(refDrag)
      })
      assert.equal(box.getAttribute('data-dragging'), 'true')
      assert.ok(box.querySelector('.composer-drop-overlay') !== null)

      // Drop valid ContextReference + ancestor & self artifacts using canonical HELMX_ARTIFACT_DRAG_MIME (server metadata wins over spoofed name/size)
      await act(async () => {
        box.dispatchEvent(
          makeDropEvent({
            [HELMX_CONTEXT_REF_MIME]: JSON.stringify({
              provider: 'builtin:mentions',
              id: 'artifact:art-ref-1#L1-L5',
              label: 'design.md',
              target: 'artifact:art-ref-1#L1-L5',
            }),
            [HELMX_ARTIFACT_DRAG_MIME]: JSON.stringify([
              {
                artifactId: 'art-parent',
                name: 'spoofed-client-name.pdf',
                mimeType: 'text/plain',
                size: 1,
                conversationId: 10,
              },
              {
                artifactId: 'art-self',
                name: 'chart.png',
                mimeType: 'image/png',
                size: 2048,
                conversationId: 11,
              },
            ]),
          }),
        )
      })
      await waitForCondition(() => m.host.querySelectorAll('.attachment-chip-name').length === 2)

      const refLabels = [...m.host.querySelectorAll('.composer-file-ref-label')].map((el) => el.textContent)
      assert.deepEqual(refLabels, ['design.md'])
      const attNames = [...m.host.querySelectorAll('.attachment-chip-name')].map((el) => el.textContent)
      assert.deepEqual(attNames, ['parent-spec.pdf', 'chart.png'])

      // Clicking artifact:<id>#L... reference chip routes via shared resolveContextReferenceAction -> openArtifactPreview
      const previewBtn = m.host.querySelector<HTMLButtonElement>('.composer-file-ref-preview')!
      await actClick(previewBtn)
      const nav = store.getNavSlice()
      const openedModal = nav.activeModal?.kind === 'artifact-preview' ? nav.activeModal : null
      const openedRightTab = nav.rightStage.tabs.find((t) => t.kind === 'artifact') ?? null
      assert.ok(openedModal !== null || openedRightTab !== null)
      assert.equal((openedModal ?? openedRightTab)?.artifactId, 'art-ref-1')

      // Drop spoofed cross-conv (claims conv 11 for conv 99 artifact), spoofed oversized (claims 10 bytes), and untrusted source
      await act(async () => {
        box.dispatchEvent(
          makeDropEvent({
            [HELMX_ARTIFACT_DRAG_MIME]: JSON.stringify([
              { artifactId: 'art-other', name: 'secret.txt', mimeType: 'text/plain', size: 10, conversationId: 11 },
              { artifactId: 'art-oversized', name: 'huge.bin', mimeType: 'application/octet-stream', size: 10, conversationId: 11 },
              { artifactId: 'art-forged', name: 'forged.txt', mimeType: 'text/plain', size: 10 },
            ]),
          }),
        )
      })
      await waitForCondition(() => store.getNotices().length >= 3)
      assert.equal(m.host.querySelectorAll('.attachment-chip-name').length, 2)
      const noticeTitles = store.getNotices().map((n) => n.title)
      assert.ok(noticeTitles.some((title) => title.includes('unrelated conversation')))
      assert.ok(noticeTitles.some((title) => title.includes('15 MiB limit')))
      assert.ok(noticeTitles.some((title) => title.includes('verified source metadata')))
    } finally {
      m.unmount()
    }
  })

  test('slash fuzzy ranking, recent/favorite partitioning, and live pinned quick actions obey plugin enablement', async () => {
    const items = [
      { id: 'cmd:/new', label: '/new', hint: 'Start a new conversation', apply: '/new' },
      { id: 'cmd:swarm/launch', label: '/swarm', searchText: 'multi agent orchestrate', hint: 'Launch swarm', run: () => {} },
      { id: 'cmd:/compact', label: '/compact', hint: 'Compress context window', apply: '/compact' },
    ]
    const emptyPrefs = { favoriteIds: [], recentIds: [] }
    const flat = partitionSlashMenuItems(items, '', emptyPrefs)
    assert.equal(flat.sections.length, 1)
    assert.equal(flat.sections[0]!.kind, 'all')

    const fuzzy = partitionSlashMenuItems(items, 'swrm agnt', emptyPrefs)
    assert.equal(fuzzy.flat.length, 1)
    assert.equal(fuzzy.flat[0]!.id, 'cmd:swarm/launch')

    const sectioned = partitionSlashMenuItems(items, '', {
      favoriteIds: ['cmd:/compact'],
      recentIds: ['cmd:swarm/launch', 'cmd:/compact'],
    })
    assert.deepEqual(
      sectioned.sections.map((s) => s.kind),
      ['favorites', 'recent', 'all'],
    )
    assert.deepEqual(
      sectioned.flat.map((i) => i.id),
      ['cmd:/compact', 'cmd:swarm/launch', 'cmd:/new'],
    )

    // Disabled plugin item disappears immediately from pinned bar
    const resolvedBefore = resolvePinnedQuickActions(items, ['cmd:swarm/launch', 'cmd:/compact'])
    assert.deepEqual(resolvedBefore.map((i) => i.id), ['cmd:swarm/launch', 'cmd:/compact'])
    const itemsWithoutSwarm = items.filter((i) => i.id !== 'cmd:swarm/launch')
    const resolvedAfterDisable = resolvePinnedQuickActions(itemsWithoutSwarm, ['cmd:swarm/launch', 'cmd:/compact'])
    assert.deepEqual(resolvedAfterDisable.map((i) => i.id), ['cmd:/compact'])

    // CommandPopover star/pin interaction writes IDs into UiStateStore and triggers run/recent
    const store = makeTestStore()
    const anchor = document.createElement('div')
    document.body.appendChild(anchor)
    let picked: string | null = null
    const m = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(CommandPopover, {
          query: '',
          slashItems: items,
          anchorRef: { current: anchor },
          onPick: (apply: string) => {
            picked = apply
          },
          onClose: () => {},
        }),
      ),
    )
    try {
      await flushAct()
      const favBtn = document.body.querySelector<HTMLButtonElement>('.composer-command-fav-btn')!
      const pinBtn = document.body.querySelector<HTMLButtonElement>('.composer-command-pin-btn')!
      await actClick(favBtn)
      await actClick(pinBtn)
      assert.ok(document.body.textContent?.includes('Favorites'))

      const firstOption = document.body.querySelector<HTMLButtonElement>('[role="option"]')!
      await actClick(firstOption)
      assert.equal(picked, '/new')
      const storedFavs = store.uiState.get<string[]>({ owner: 'host', key: 'composer-slash-favorites' }, [], { tier: 'local' })
      assert.deepEqual(storedFavs, ['cmd:/new'])
    } finally {
      m.unmount()
      anchor.remove()
    }
  })

  test('expandable large editor toggles via button and Mod+Shift+E and collapses cleanly on Esc', async () => {
    const conv = makeConv(12)
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 12: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 12 },
    })
    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)
      const box = m.host.querySelector<HTMLElement>('.composer-box')!
      const ta = findVisibleComposerEditor(m.host)!
      const expandBtn = m.host.querySelector<HTMLButtonElement>('.composer-expand-btn')!

      await actClick(expandBtn)
      assert.equal(box.getAttribute('data-expanded'), 'true')
      await act(async () => setComposerText(ta, 'line one\nline two'))
      assert.ok(box.querySelector('.composer-expanded-stats')?.textContent?.includes('17 chars · 2 lines'))

      // Esc collapses expanded editor back to compact mode
      await actKey(ta, 'Escape')
      assert.equal(box.getAttribute('data-expanded'), null)

      // Mod+Shift+E toggles expanded state again
      await actKey(ta, 'E', { ctrlKey: true, shiftKey: true })
      assert.equal(box.getAttribute('data-expanded'), 'true')
    } finally {
      m.unmount()
    }
  })

  test('session draft recovery and searchable input history popover never pollute localStorage or enter editing mode', async () => {
    const conv = makeConv(15)
    const timelineEntry = {
      id: 21,
      kind: 'helmx.input',
      createdAt: 1000,
      data: {
        id: 'in-21',
        text: 'prior prompt from timeline',
        origin: 'human',
        references: [{ provider: 'core:workspace', id: 'src/app.ts', label: 'app.ts' }],
      },
    } as unknown as ConversationDetail['entries'][number]

    // Pure merge test skips non-human entries and deduplicates trimmed text
    const sessionSeed = pushSessionInputHistory([], 'session submitted prompt', [
      { provider: 'core:conversation', id: '4', label: '#4 Ref' },
    ])
    const mergedPure = buildMergedInputHistory(sessionSeed, [
      timelineEntry,
      { id: 22, kind: 'helmx.input', createdAt: 1100, data: { text: 'auto trigger prompt', origin: 'trigger' } } as unknown as ConversationDetail['entries'][number],
    ])
    assert.deepEqual(mergedPure.map((i) => i.text), ['session submitted prompt', 'prior prompt from timeline'])

    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 15: { ...conv, entries: [timelineEntry] } },
      primaryTarget: { kind: 'conversation', conversationId: 15 },
    })

    const m1 = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    let m2: Awaited<ReturnType<typeof mountDomRoot>> | undefined
    try {
      await waitForComposerEditor(m1.host)
      const ta1 = findVisibleComposerEditor(m1.host)!
      await act(async () => setComposerText(ta1, 'unsent draft after reload'))
      await flushAct()
      // Unsent draft stored in session tier, NEVER in localStorage
      assert.equal(localStorage.length, 0)
      const storedSession = store.uiState.get<{ text: string } | null>(
        { owner: 'host', key: 'composer-draft', scopeKey: conversationDraftScopeKey(15) },
        null,
        { tier: 'session' },
      )
      assert.equal(storedSession?.text, 'unsent draft after reload')
      m1.unmount()

      // Remount Composer (simulates reload/reopen): shows non-destructive recovery banner without mutating textarea until Restore clicked
      m2 = await mountDomRoot(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
      )
      await waitForComposerEditor(m2.host)
      assert.equal(readComposerText(findVisibleComposerEditor(m2.host)!), '')
      const banner = m2.host.querySelector<HTMLElement>('.composer-session-draft-banner')!
      assert.ok(banner !== null)
      assert.ok(banner.textContent?.includes('unsent draft after reload'))

      const restoreBtn = [...banner.querySelectorAll('button')].find((b) => b.textContent?.includes('Restore draft'))!
      await actClick(restoreBtn)
      assert.equal(readComposerText(findVisibleComposerEditor(m2.host)!), 'unsent draft after reload')
      assert.ok(m2.host.querySelector('.composer-session-draft-banner') === null)

      // Open Input History popover, filter, and fill without entering editing mode
      const historyBtn = m2.host.querySelector<HTMLButtonElement>('.composer-history-trigger')!
      await actClick(historyBtn)
      await waitForCondition(() => document.body.querySelector('.composer-history-popover') !== null)
      const searchInput = document.body.querySelector<HTMLInputElement>('.composer-history-popover input')!
      await actType(searchInput, 'timeline')
      await flushAct()

      const historyItem = document.body.querySelector<HTMLButtonElement>('.composer-history-item')!
      await actClick(historyItem)
      await flushAct()
      assert.equal(readComposerText(findVisibleComposerEditor(m2.host)!), 'prior prompt from timeline')
      assert.deepEqual(
        [...m2.host.querySelectorAll('.composer-file-ref-label')].map((el) => el.textContent),
        ['app.ts'],
      )
      // Must NOT show the historical-rollback editing banner
      assert.ok(m2.host.querySelector('.composer-edit-banner') === null)
    } finally {
      m1.unmount()
      m2?.unmount()
    }
  })

  test('locked node/cwd telemetry row displays offline warning and busy queue bar handles promote, edit, and cancel', async () => {
    const origPromote = conversationsApi.promote
    const origWithdraw = conversationsApi.withdraw
    const promoted: Array<{ id: number; sub: string | number }> = []
    const withdrawn: Array<{ id: number; sub: string | number }> = []
    conversationsApi.promote = (async (id, sub) => {
      promoted.push({ id, sub })
      return { status: 'promoted' }
    }) as typeof conversationsApi.promote
    conversationsApi.withdraw = (async (id, sub) => {
      withdrawn.push({ id, sub })
      return { status: 'withdrawn' }
    }) as typeof conversationsApi.withdraw

    const queued: QueuedConversationInput[] = [
      { id: 'q1', submissionId: '501', text: 'first followUp check', mode: 'followUp', origin: 'human', createdAt: 10 },
      { id: 'q2', submissionId: '502', text: 'second steer note', mode: 'steer', origin: 'human', createdAt: 20 },
    ]
    const conv = makeConv(30, { status: 'working', nodeId: 'gpu-box', cwd: '/srv/project' })
    const live: ConversationLive = { conversationId: 30, text: '', tools: [], updatedAt: 20, queuedInputs: queued }
    const offlineNode: NodeInfo = { id: 'gpu-box', kind: 'byom', hostname: 'gpu-worker-01', online: false }
    const store = makeTestStore({
      conversations: [conv],
      nodes: [offlineNode],
      conversationDetails: {
        30: { ...conv, entries: [{ id: 1, kind: 'helmx.input', createdAt: 1, data: { text: 'run', origin: 'human' } }] as unknown as ConversationDetail['entries'] },
      },
      conversationLives: { 30: live },
      primaryTarget: { kind: 'conversation', conversationId: 30 },
    })

    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)

      // Node/CWD read-only telemetry with offline badge + busy mode hint
      const telemetryRow = m.host.querySelector<HTMLElement>('.composer-env-telemetry-row')!
      assert.ok(telemetryRow !== null)
      assert.ok(telemetryRow.textContent?.includes('gpu-worker-01'))
      assert.ok(telemetryRow.textContent?.includes('offline'))
      assert.ok(telemetryRow.textContent?.includes('/srv/project'))
      assert.ok(telemetryRow.textContent?.includes('Enter steers'))

      // ComposerQueueBar lists both items, uses registered edit-3 icon (never hollow circle fallback), promotes followUp -> steer, edits -> withdraws into composer, cancels q2
      const queueBar = m.host.querySelector<HTMLElement>('.composer-queue-bar')!
      assert.ok(queueBar !== null)
      assert.equal(queueBar.querySelectorAll('.composer-queue-item').length, 2)
      const badgeTexts = [...queueBar.querySelectorAll('.composer-queue-badge')].map((el) => el.textContent?.trim())
      assert.deepEqual(badgeTexts, ['Queued', 'Steer'])
      const editSvg = queueBar.querySelector<SVGElement>('.composer-queue-edit-btn svg')
      assert.ok(editSvg !== null)
      assert.equal(editSvg.classList.contains('lucide-circle'), false)
      assert.equal(editSvg.classList.contains('lucide-pen-line'), true)

      const promoteBtn = queueBar.querySelector<HTMLButtonElement>('.composer-queue-promote-btn')!
      await actClick(promoteBtn)
      assert.deepEqual(promoted, [{ id: 30, sub: '501' }])
      assert.ok(store.getNotices().some((n) => n.title.includes('Promoted to steer')))

      // Editing a queued item locks the entire row (mutually exclusive with promote/cancel) while withdraw is in flight
      let resolveEditWithdraw!: (res: { status: 'withdrawn' }) => void
      const editWithdrawPromise = new Promise<{ status: 'withdrawn' }>((resolve) => {
        resolveEditWithdraw = resolve
      })
      let withdrawCallsDuringEdit = 0
      conversationsApi.withdraw = (async (id, sub) => {
        withdrawCallsDuringEdit += 1
        withdrawn.push({ id, sub })
        if (sub === '501') return editWithdrawPromise
        return { status: 'withdrawn' }
      }) as typeof conversationsApi.withdraw

      const editButtons = queueBar.querySelectorAll<HTMLButtonElement>('.composer-queue-edit-btn')
      await actClick(editButtons[0]!)
      assert.equal(withdrawCallsDuringEdit, 1)
      const cancelButtonsWhileLocked = queueBar.querySelectorAll<HTMLButtonElement>('.composer-queue-cancel-btn')
      const promoteBtnWhileLocked = queueBar.querySelector<HTMLButtonElement>('.composer-queue-promote-btn')!
      assert.equal(editButtons[0]!.disabled, true)
      assert.equal(cancelButtonsWhileLocked[0]!.disabled, true)
      assert.equal(cancelButtonsWhileLocked[1]!.disabled, true)
      assert.equal(promoteBtnWhileLocked.disabled, true)
      // Clicking locked cancel/promote must not trigger concurrent API calls
      await actClick(cancelButtonsWhileLocked[0]!)
      await actClick(promoteBtnWhileLocked)
      assert.equal(withdrawCallsDuringEdit, 1)
      assert.equal(promoted.length, 1)

      await act(async () => {
        resolveEditWithdraw({ status: 'withdrawn' })
        await editWithdrawPromise
      })
      await flushAct()
      assert.equal(readComposerText(findVisibleComposerEditor(m.host)!), 'first followUp check')

      const cancelButtons = queueBar.querySelectorAll<HTMLButtonElement>('.composer-queue-cancel-btn')
      assert.equal(cancelButtons[1]!.disabled, false)
      await actClick(cancelButtons[1]!)
      assert.ok(withdrawn.some((w) => w.sub === '501'))
      assert.ok(withdrawn.some((w) => w.sub === '502'))
      assert.ok(store.getNotices().some((n) => n.title.includes('cancelled')))

      // Standalone busy queue button is removed; only Stop + Steer SplitButton render in busy actions
      assert.ok(m.host.querySelector('.composer-busy-queue-btn') === null)
      assert.ok(m.host.querySelector('.composer-split-main') !== null)
    } finally {
      conversationsApi.promote = origPromote
      conversationsApi.withdraw = origWithdraw
      m.unmount()
    }
  })

  test('per-file upload failure keeps Retry/Dismiss chip and model switch pushes Session vs Temp confirmation', async () => {
    const origUpload = conversationsApi.uploadArtifact
    const origPatch = conversationsApi.patch
    let failFirst = true
    const patchCalls: Array<Record<string, unknown>> = []
    conversationsApi.uploadArtifact = (async (id, file) => {
      if (failFirst) {
        failFirst = false
        throw new Error('network timeout')
      }
      return {
        id: 'art-retry-ok',
        conversationId: id,
        kind: 'upload',
        name: file.name,
        path: `artifacts/${id}/${file.name}`,
        mimeType: 'text/plain',
        size: file.size,
        createdAt: 1,
      } satisfies ArtifactMetadata
    }) as typeof conversationsApi.uploadArtifact
    conversationsApi.patch = (async (_id, body) => {
      patchCalls.push(body as Record<string, unknown>)
      return makeConv(40, body as Partial<ConversationSummary>)
    }) as typeof conversationsApi.patch

    const models: ModelDescriptor[] = [
      { id: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevels: ['off', 'medium', 'high'], available: true },
      { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', thinkingLevels: ['off', 'high'], available: true },
    ]
    const conv = makeConv(40, { model: 'anthropic/claude-sonnet-4-6', thinkingLevel: 'medium' })
    const store = makeTestStore({
      conversations: [conv],
      models,
      conversationDetails: { 40: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 40 },
    })

    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)
      const box = m.host.querySelector<HTMLElement>('.composer-box')!
      await act(async () => {
        box.dispatchEvent(makeDropEvent({}, [new File(['abc'], 'broken.log', { type: 'text/plain' })]))
      })
      await waitForCondition(() => m.host.querySelector('.composer-upload-task-chip.is-failed') !== null)
      const failedChip = m.host.querySelector<HTMLElement>('.composer-upload-task-chip.is-failed')!
      assert.ok(failedChip.textContent?.includes('broken.log'))
      assert.ok(failedChip.textContent?.includes('Failed'))

      // Retry succeeds and promotes into real attachment chip
      const retryBtn = failedChip.querySelector<HTMLButtonElement>('.composer-upload-retry-btn')!
      await actClick(retryBtn)
      await waitForCondition(() => m.host.querySelector('.composer-upload-task-chip') === null)
      assert.ok(m.host.querySelector('.attachment-chip-name')?.textContent?.includes('broken.log'))

      // Open ModelPicker -> switch session model -> explicit confirmation toast
      const modelBtn = m.host.querySelector<HTMLButtonElement>('button.composer-model-button')!
      await actClick(modelBtn)
      await waitForCondition(() => document.body.querySelector('.composer-model-popover') !== null)
      const gptRowBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) =>
        b.textContent?.toLowerCase().includes('gpt-5'),
      )!
      await actClick(gptRowBtn)
      await flushAct()
      assert.equal(patchCalls.length, 1)
      assert.ok(store.getNotices().some((n) => n.title.includes('Session model updated')))

      // Open ModelPicker again -> select Temp mode -> staged confirmation notice
      await actClick(modelBtn)
      await waitForCondition(() => document.body.querySelector('.composer-model-popover') !== null)
      const tempTab = [...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-popover [role="radio"], .composer-model-popover button')].find((b) =>
        b.textContent?.trim() === 'Temp',
      )!
      await actClick(tempTab)
      const sonnetBtn = [...document.body.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find((b) =>
        b.textContent?.toLowerCase().includes('sonnet'),
      )!
      await actClick(sonnetBtn)
      await flushAct()
      assert.ok(store.getNotices().some((n) => n.title.includes('Next turn only')))
    } finally {
      conversationsApi.uploadArtifact = origUpload
      conversationsApi.patch = origPatch
      m.unmount()
    }
  })

  test('mobile <= 860px keeps +, model, send on toolbar, moves @ / / / history / expand to top of + menu without shortcut hints, and syncs visualViewport keyboard', async () => {
    const origMatchMedia = window.matchMedia
    const origInnerHeight = window.innerHeight
    const origVisualViewport = window.visualViewport
    const vvListeners = new Map<string, Set<() => void>>()
    const mockVv = {
      height: 800,
      width: 390,
      offsetTop: 0,
      offsetLeft: 0,
      pageTop: 0,
      pageLeft: 0,
      scale: 1,
      addEventListener: (ev: string, fn: () => void) => {
        if (!vvListeners.has(ev)) vvListeners.set(ev, new Set())
        vvListeners.get(ev)!.add(fn)
      },
      removeEventListener: (ev: string, fn: () => void) => {
        vvListeners.get(ev)?.delete(fn)
      },
    }
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width') || query.includes('coarse'),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true })
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true })

    const conv = makeConv(50)
    const store = makeTestStore({
      conversations: [conv],
      templates: [{ id: 't1', label: 'Daily Summary', prompt: 'Summarize progress' }],
      uiContributions: [
        {
          pluginId: 'builtin:extra-cmd',
          surface: 'commandPalette',
          spec: { id: 'sync', title: 'Sync Notes', slash: 'sync', shortcut: 'Ctrl+.', actionId: 'sync' },
        },
      ],
      conversationDetails: {
        50: {
          ...conv,
          entries: [
            { id: 1, kind: 'helmx.input', createdAt: 100, data: { text: 'prior mobile prompt', origin: 'human' } },
          ] as unknown as ConversationDetail['entries'],
        },
      },
      primaryTarget: { kind: 'conversation', conversationId: 50 },
    })
    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)
      const ta = findVisibleComposerEditor(m.host)!
      const shell = m.host.querySelector<HTMLElement>('.composer-shell')!
      const plusBtn = m.host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
      assert.ok(plusBtn !== null)
      assert.ok(m.host.querySelector('.composer-model-button') !== null)
      assert.ok(m.host.querySelector('.btn-send') !== null)
      assert.equal(m.host.querySelectorAll('.composer-quick-trigger-btn').length, 0)
      assert.ok(m.host.querySelector('.composer-history-trigger') === null)
      assert.ok(m.host.querySelector('.composer-expand-btn') === null)
      assert.equal(plusBtn.title, 'Attachments and modes')
      assert.equal(plusBtn.title.includes('Ctrl'), false)
      assert.equal(plusBtn.title.includes('⌘'), false)

      // Open `+` menu: @, /, history, expand sit at the top before Upload, with no duplicate slash and no Kbd hints
      const menuRoot = await openPlusMenuByPointer(plusBtn)
      const menuItems = [...menuRoot.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      const menuLabels = menuItems.map((el) => el.textContent ?? '')
      assert.ok(menuLabels[0]?.includes('Mention (@)'))
      assert.ok(menuLabels[1]?.includes('Commands (/)'))
      assert.ok(menuLabels[2]?.includes('Input history'))
      assert.ok(menuLabels[3]?.includes('Expand editor'))
      assert.ok(menuLabels[4]?.includes('Upload attachment'))
      assert.equal(menuRoot.querySelectorAll('.composer-plus-menu-slash-item').length, 1)
      assert.equal(menuRoot.querySelectorAll('.helmx-kbd').length, 0)
      assert.equal(menuRoot.textContent?.includes('Ctrl+'), false)
      assert.ok(menuLabels.some((label) => label.includes('Daily Summary')))
      assert.ok(menuLabels.some((label) => label.includes('Sync Notes') && label.includes('/sync')))

      // Click `/` item in `+` menu -> inserts `/` and opens slash popover
      await actClick(menuRoot.querySelector<HTMLElement>('.composer-plus-menu-slash-item')!)
      await flushAct()
      assert.equal(readComposerText(ta), '/')
      assert.ok(document.body.querySelector('.composer-popover') !== null)

      // Focus textarea + shrink visualViewport -> sets keyboard attr + --composer-vvh
      await act(async () => {
        ta.focus()
      })
      mockVv.height = 430
      await act(async () => {
        for (const fn of vvListeners.get('resize') ?? []) fn()
      })
      await flushAct()
      assert.equal(document.documentElement.getAttribute('data-helmx-keyboard-open'), 'true')
      assert.equal(shell.style.getPropertyValue('--composer-vvh'), '430px')
      assert.equal(document.documentElement.style.getPropertyValue('--composer-vvh'), '430px')

      // Open ComposerHistoryPopover via `+` menu: coarse touch focuses popover container (not search input)
      await openPlusMenuByPointer(plusBtn)
      await actClick(document.body.querySelector<HTMLElement>('.composer-plus-menu-history-item')!)
      await waitForCondition(() => document.body.querySelector('.composer-history-popover') !== null)
      const historyPopover = document.body.querySelector<HTMLElement>('.composer-history-popover')!
      const historySearch = historyPopover.querySelector<HTMLInputElement>('input')!
      assert.ok(document.activeElement === historyPopover)
      assert.ok(document.activeElement !== historySearch)

      // Focusing search input manually keeps soft-keyboard state active
      await act(async () => {
        historySearch.focus()
      })
      await flushAct()
      assert.equal(document.documentElement.getAttribute('data-helmx-keyboard-open'), 'true')
      assert.equal(shell.style.getPropertyValue('--composer-vvh'), '430px')

      // Pressing Esc closes history popover and returns focus to `+` button without forcing keyboard back
      await actKey(historySearch, 'Escape')
      await waitForCondition(() => document.body.querySelector('.composer-history-popover') === null)
      await waitForCondition(() => document.activeElement === plusBtn)

      // Re-open history popover via `+` menu and select prompt to recall into textarea
      await openPlusMenuByPointer(plusBtn)
      await actClick(document.body.querySelector<HTMLElement>('.composer-plus-menu-history-item')!)
      await waitForCondition(() => document.body.querySelector('.composer-history-item') !== null)
      await actClick(document.body.querySelector<HTMLElement>('.composer-history-item')!)
      await flushAct()
      assert.equal(readComposerText(ta), 'prior mobile prompt')

      // Blurring textarea clears soft-keyboard markers
      await act(async () => {
        ta.blur()
      })
      await flushAct()
      assert.equal(document.documentElement.getAttribute('data-helmx-keyboard-open'), null)
      assert.equal(shell.style.getPropertyValue('--composer-vvh'), '')
    } finally {
      window.matchMedia = origMatchMedia
      Object.defineProperty(window, 'innerHeight', { value: origInnerHeight, configurable: true })
      Object.defineProperty(window, 'visualViewport', { value: origVisualViewport, configurable: true })
      m.unmount()
    }
  })

  test('mobile <= 860px (including 760px tablet & StandbyComposer, en/zh-CN), long-text auto-expand, and narrow split preserve desktop parity', async () => {
    const origMatchMedia = window.matchMedia
    let matches860 = true
    let matchesCoarse = false
    window.matchMedia = ((query: string) => ({
      matches:
        (matches860 && query.includes('860px')) ||
        (matchesCoarse && query.includes('coarse')),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia

    const profile: Profile = {
      id: 'coder',
      name: 'Coder',
      model: 'anthropic/claude-sonnet-4-6',
      starters: [{ label: 'Quick Review', prompt: 'Review this patch' }],
    }
    const store = makeTestStore({
      locale: 'zh-CN',
      profiles: [profile],
      assetsLoaded: true,
      models: [
        { id: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevels: ['off', 'medium'], available: true },
      ],
      primaryTarget: { kind: 'agent', profileId: 'coder' },
    })

    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'coder' })),
    )
    try {
      await waitForComposerEditor(m.host)
      const box = m.host.querySelector<HTMLElement>('.composer-box')!
      const ta = findVisibleComposerEditor(m.host)!
      const plusBtn = m.host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
      const sendBtn = m.host.querySelector<HTMLButtonElement>('.btn-send')!

      // <= 860px mobile shell: keeps +, model, send; no quick triggers/history/expand on short draft
      assert.equal(m.host.querySelectorAll('.composer-quick-trigger-btn').length, 0)
      assert.ok(m.host.querySelector('.composer-history-trigger') === null)
      assert.ok(m.host.querySelector('.composer-expand-btn') === null)
      assert.equal(plusBtn.title, '附件与模式')
      assert.equal(sendBtn.title, '发送；会话将在首次发送时创建')
      assert.equal(ta.placeholder, '输入消息开始新话题…')
      assert.equal(m.host.querySelectorAll('.agent-standby-shortcuts .helmx-kbd').length, 0)

      // Typing long text (>= 4 lines or >= 120 chars) auto-reveals expand button on mobile toolbar; collapsing returns cleanly
      await act(async () => setComposerText(ta, 'line 1\nline 2\nline 3\nline 4'))
      await flushAct()
      const autoExpandBtn = m.host.querySelector<HTMLButtonElement>('.composer-expand-btn')!
      assert.ok(autoExpandBtn !== null)
      assert.equal(autoExpandBtn.title, '展开大编辑器')

      await actClick(autoExpandBtn)
      assert.equal(box.getAttribute('data-expanded'), 'true')
      const headerCollapseBtn = box.querySelector<HTMLButtonElement>('.composer-expanded-header button')!
      assert.equal(headerCollapseBtn.textContent, '收起大编辑器')
      assert.equal(autoExpandBtn.title, '收起大编辑器')

      // Collapse via toolbar button, then clear text -> expand button disappears again
      await actClick(autoExpandBtn)
      assert.equal(box.getAttribute('data-expanded'), null)
      assert.ok(m.host.querySelector('.composer-expand-btn') !== null)
      await act(async () => setComposerText(ta, 'short'))
      await flushAct()
      assert.ok(m.host.querySelector('.composer-expand-btn') === null)

      // Expand via + menu on short draft, then collapse via header button
      const menuRoot = await openPlusMenuByPointer(plusBtn)
      const menuLabels = [...menuRoot.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) => el.textContent ?? '')
      assert.ok(menuLabels[0]?.includes('引用 (@)'))
      assert.ok(menuLabels[1]?.includes('命令 (/)'))
      assert.ok(menuLabels[2]?.includes('输入历史'))
      assert.ok(menuLabels[3]?.includes('展开大编辑器'))
      assert.ok(menuLabels[4]?.includes('上传附件'))
      assert.ok(menuLabels.some((label) => label.includes('Quick Review')))
      assert.equal(menuRoot.querySelectorAll('.composer-plus-menu-slash-item').length, 1)
      assert.equal(menuRoot.textContent?.includes('Esc'), false)

      await actClick(menuRoot.querySelector<HTMLElement>('.composer-plus-menu-expand-item')!)
      await flushAct()
      assert.equal(box.getAttribute('data-expanded'), 'true')
      await actClick(box.querySelector<HTMLButtonElement>('.composer-expanded-header button')!)
      assert.equal(box.getAttribute('data-expanded'), null)

      // Direct typing `@` or `/` still opens completion / slash popovers on mobile
      await act(async () => setComposerText(ta, '/'))
      await flushAct()
      assert.ok(document.body.querySelector('.composer-popover') !== null)
      await act(async () => setComposerText(ta, ''))
      await flushAct()

      // Switch to desktop (> 860px) wide: restores quick triggers, history button, expand button, and shortcut hints
      matches860 = false
      await m.rerender(
        e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'coder' })),
      )
      await flushAct()
      assert.equal(m.host.querySelectorAll('.composer-quick-trigger-btn').length, 2)
      assert.ok(m.host.querySelector('.composer-history-trigger') !== null)
      assert.ok(m.host.querySelector('.composer-expand-btn') !== null)
      assert.ok(m.host.querySelectorAll('.agent-standby-shortcuts .helmx-kbd').length > 0)
      assert.ok(m.host.querySelector<HTMLButtonElement>('.composer-expand-btn')!.title.includes('Shift+E'))
    } finally {
      window.matchMedia = origMatchMedia
      m.unmount()
    }
  })

  test('narrow split container (> 860px viewport, <= 500px composer box) collapses toolbar into + menu while preserving desktop shortcuts', async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia

    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    let mockBoxWidth = 440
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains('composer-box')) return mockBoxWidth
        return 0
      },
    })

    const conv = makeConv(55)
    const store = makeTestStore({
      locale: 'en',
      conversations: [conv],
      conversationDetails: { 55: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 55 },
    })

    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null, isSplit: true })),
    )
    try {
      await waitForComposerEditor(m.host)
      const toolbar = m.host.querySelector<HTMLElement>('.composer-toolbar')!
      assert.equal(toolbar.getAttribute('data-compact-toolbar'), 'true')
      assert.equal(m.host.querySelectorAll('.composer-quick-trigger-btn').length, 0)
      assert.ok(m.host.querySelector('.composer-history-trigger') === null)
      assert.ok(m.host.querySelector('.composer-expand-btn') === null)

      // Desktop narrow split still preserves shortcut hints inside + menu
      const menuRoot = await openPlusMenuByPointer(m.host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!)
      assert.ok(menuRoot.querySelector('.composer-plus-menu-mention-item') !== null)
      assert.ok(menuRoot.querySelector('.composer-plus-menu-slash-item') !== null)
      assert.ok(menuRoot.querySelector('.composer-plus-menu-history-item') !== null)
      assert.ok(menuRoot.querySelector('.composer-plus-menu-expand-item') !== null)
      assert.ok(menuRoot.querySelectorAll('.helmx-kbd').length >= 2)

      // Widening back to 640px restores desktop toolbar buttons
      mockBoxWidth = 640
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
      })
      await flushAct()
      assert.equal(toolbar.getAttribute('data-compact-toolbar'), null)
      assert.equal(m.host.querySelectorAll('.composer-quick-trigger-btn').length, 2)
      assert.ok(m.host.querySelector('.composer-history-trigger') !== null)
      assert.ok(m.host.querySelector('.composer-expand-btn') !== null)
    } finally {
      window.matchMedia = origMatchMedia
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
      m.unmount()
    }
  })

  test('model layout yields thinking level first and middle-ellipsizes model name keeping tail while protecting temp badge, plugin pills, and busy controls', async () => {
    assert.equal(formatMiddleEllipsisModelName('claude-sonnet-4-6', 20), 'claude-sonnet-4-6')
    assert.equal(formatMiddleEllipsisModelName('claude-sonnet-4-6', 10), 'claud…-4-6')
    assert.equal(formatMiddleEllipsisModelName('deepseek-v4.1-flash', 13), 'deepsee…flash')
    assert.equal(isComposerLongDraft('short'), false)
    assert.equal(isComposerLongDraft('a'.repeat(120)), true)
    assert.equal(isComposerLongDraft('1\n2\n3\n4'), true)

    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    const origScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')
    const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')

    // Simulate a constrained toolbar (e.g. busy [Stop][Steer] + Temp badge + plugin pill):
    // 1) With thinking level visible: label max width is 90px, full model name needs 140px -> hides level
    // 2) Still overflowing even after hiding level (say 80px budget): middle-ellipsizes preserving tail
    // 3) When budget expands to 240px: restores full model name and thinking level
    let labelBudgetPx = 76
    let toolbarLeftWidthPx = 220
    let toolbarLeftUsedPx = 220

    const textPixelWidth = (el: HTMLElement): number => (el.textContent ?? '').length * 8
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains('composer-model-label')) return labelBudgetPx
        if (this.classList?.contains('composer-toolbar-left')) return toolbarLeftWidthPx
        return 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains('composer-model-label')) return textPixelWidth(this)
        if (this.classList?.contains('composer-toolbar-left')) return toolbarLeftUsedPx
        return 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList?.contains('composer-model-level')) return 56
        if (this.classList?.contains('composer-plus-trigger')) return 34
        if (this.classList?.contains('composer-picker-root')) return 120
        return 0
      },
    })

    const conv = makeConv(58, {
      status: 'working',
      model: 'anthropic/claude-sonnet-4-6',
      thinkingLevel: 'medium',
      runtimeModelOverride: true,
    })
    const store = makeTestStore({
      locale: 'zh-CN',
      conversations: [conv],
      models: [
        {
          id: 'anthropic/claude-sonnet-4-6',
          provider: 'anthropic',
          modelId: 'claude-sonnet-4-6',
          thinkingLevels: ['off', 'medium', 'high'],
          available: true,
        },
      ],
      conversationDetails: { 58: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 58 },
    })

    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)
      const toolbar = m.host.querySelector<HTMLElement>('.composer-toolbar')!
      const modelBtn = m.host.querySelector<HTMLButtonElement>('.composer-model-button')!
      const modelLabel = m.host.querySelector<HTMLElement>('.composer-model-label')!
      const tempBadge = m.host.querySelector<HTMLElement>('.composer-model-temp-badge')!

      await waitForCondition(() => toolbar.getAttribute('data-hide-model-level') === 'true')
      assert.equal(modelLabel.getAttribute('data-middle-truncated'), 'true')
      assert.ok((modelLabel.textContent ?? '').includes('…'))
      assert.ok((modelLabel.textContent ?? '').endsWith('4-6'))
      assert.ok(tempBadge !== null && tempBadge.textContent === '临时')
      assert.ok(m.host.querySelector('.composer-abort-button') !== null)
      assert.ok(modelBtn.title.includes('claude-sonnet-4-6'))
      assert.ok((modelBtn.getAttribute('aria-label') ?? '').includes('claude-sonnet-4-6'))

      // Widen available space -> restores both full model name and thinking level
      labelBudgetPx = 220
      toolbarLeftWidthPx = 360
      toolbarLeftUsedPx = 220
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
      })
      await waitForCondition(() => toolbar.getAttribute('data-hide-model-level') === null)
      assert.equal(modelLabel.getAttribute('data-middle-truncated'), null)
      assert.equal(modelLabel.textContent, 'claude-sonnet-4-6')
    } finally {
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth
      if (origScrollWidth) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', origScrollWidth)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth
      if (origOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth)
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetWidth
      m.unmount()
    }
  })

  test('credential-like text is never persisted to draft/history, and conversation delete or logout evicts all draft/history state', async () => {
    assert.equal(containsSensitiveCredentialPattern('sk-proj-secret1234567890abcdef'), true)
    assert.equal(containsSensitiveCredentialPattern('password=supersecretpass'), true)
    assert.equal(containsSensitiveCredentialPattern('-----BEGIN OPENSSH PRIVATE KEY-----'), true)
    assert.equal(containsSensitiveCredentialPattern('normal engineering question about hooks'), false)

    // Credential prompt is skipped from session input history merge & push
    const histAfterSecret = pushSessionInputHistory([], 'use api_key=ghp_1234567890abcdefghijklmno')
    assert.deepEqual(histAfterSecret, [])

    const conv = makeConv(77)
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 77: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 77 },
    })

    // Seed normal standby draft + active composer draft + history
    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)
      const ta = findVisibleComposerEditor(m.host)!

      // Normal draft persists in session tier; typing a credential-like secret clears it immediately
      await act(async () => setComposerText(ta, 'normal unsent work'))
      await flushAct()
      const scope77 = conversationDraftScopeKey(77)
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope77 }, null, { tier: 'session' })?.text,
        'normal unsent work',
      )

      await act(async () => setComposerText(ta, 'token=sk-live-abcdef1234567890abcdef'))
      await flushAct()
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope77 }, null, { tier: 'session' }),
        null,
      )

      // Restore normal draft + history and verify conversation delete evicts scope
      await act(async () => setComposerText(ta, 'keep before delete'))
      store.uiState.set(
        { owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scope77 },
        pushSessionInputHistory([], 'history entry 77'),
        { tier: 'session' },
      )
      store.uiState.evictScope(scope77)
      assert.equal(
        store.uiState.get({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope77 }, null, { tier: 'session' }),
        null,
      )
      assert.deepEqual(
        store.uiState.get({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scope77 }, [], { tier: 'session' }),
        [],
      )

      // Logout clears both conversation and standby session drafts/history
      const standbyScope = standbyDraftScopeKey('primary:coder')
      store.uiState.set({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: standbyScope }, { text: 'standby secret', references: [], updatedAt: 1 }, { tier: 'session' })
      store.uiState.set({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: standbyScope }, pushSessionInputHistory([], 'standby hist'), { tier: 'session' })
      store.uiState.clearAll()
      assert.equal(
        store.uiState.get({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: standbyScope }, null, { tier: 'session' }),
        null,
      )
      assert.deepEqual(
        store.uiState.get({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: standbyScope }, [], { tier: 'session' }),
        [],
      )
    } finally {
      m.unmount()
    }

    // Shared resolveContextReferenceAction handles artifact:<id>#L..., pending catalog, and missing/disabled screen:<plugin>/<screen>
    assert.deepEqual(
      resolveContextReferenceAction({ provider: 'builtin:mentions', id: 'artifact:art-x', target: 'artifact:art-x#L10-L20' }),
      { kind: 'artifact', artifactId: 'art-x' },
    )
    assert.deepEqual(
      resolveContextReferenceAction(
        { provider: 'plugin:notes', id: 'n1', target: 'screen:builtin:notes/library' },
        undefined,
        { screens: [], sidebarItems: [], workbenchPanels: [] },
      ),
      { kind: 'target', target: 'screen:builtin:notes/library', availability: 'pending' },
    )
    assert.deepEqual(
      resolveContextReferenceAction(
        { provider: 'plugin:notes', id: 'n1', target: 'screen:builtin:notes/library' },
        [],
        { screens: [], sidebarItems: [], workbenchPanels: [] },
      ),
      { kind: 'target', target: 'screen:builtin:notes/library', availability: 'unavailable' },
    )
    assert.deepEqual(
      resolveContextReferenceAction(
        { provider: 'plugin:notes', id: 'n1', target: 'screen:builtin:notes/library' },
        [{ ...makePlugin({ id: 'builtin:notes' }) }],
        { screens: [], sidebarItems: [], workbenchPanels: [] },
      ),
      { kind: 'target', target: 'screen:builtin:notes/library', availability: 'unavailable' },
    )

    // Conversation deletion and logout evict any queued 15s composer insert payloads
    assert.equal(dispatchComposerInsert({ conversationId: 77, insertText: 'queued for 77' }), false)
    assert.equal(dispatchComposerInsert({ conversationId: 78, insertText: 'queued for 78' }), false)
    store.pruneDeletedConversation(77)
    assert.deepEqual(consumePendingComposerInserts(77), [])
    assert.equal(consumePendingComposerInserts(78).length, 1)
    assert.equal(dispatchComposerInsert({ conversationId: 78, insertText: 'queued before logout' }), false)
    store.prepareLogoutHistoryReset()
    assert.deepEqual(consumePendingComposerInserts(78), [])
  })

  test('switching conversations never overwrites or wipes destination conversation persisted draft on the switch frame', async () => {
    const convA = makeConv(81)
    const convB = makeConv(82)
    const convC = makeConv(83)
    const store = makeTestStore({
      conversations: [convA, convB, convC],
      conversationDetails: {
        81: { ...convA, entries: [] },
        82: { ...convB, entries: [] },
        83: { ...convC, entries: [] },
      },
      primaryTarget: { kind: 'conversation', conversationId: 81 },
    })
    const scopeA = conversationDraftScopeKey(81)
    const scopeB = conversationDraftScopeKey(82)
    const scopeC = conversationDraftScopeKey(83)
    store.uiState.set(
      { owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scopeB },
      { text: 'saved draft for B', references: [], updatedAt: 10 },
      { tier: 'session' },
    )

    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: convA, prefill: null })),
    )
    try {
      await waitForComposerEditor(m.host)
      const taA = findVisibleComposerEditor(m.host)!
      await act(async () => setComposerText(taA, 'unsent draft in A'))
      await flushAct()
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scopeA }, null, { tier: 'session' })?.text,
        'unsent draft in A',
      )

      // Switch SAME mounted Composer instance from convA -> convB
      await m.rerender(e(HostStoreProviders, { value: store }, e(Composer, { conversation: convB, prefill: null })))
      await flushAct()

      // convB's persisted draft must NOT be overwritten by convA's stale closure or wiped to null
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scopeB }, null, { tier: 'session' })?.text,
        'saved draft for B',
      )
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scopeA }, null, { tier: 'session' })?.text,
        'unsent draft in A',
      )
      const bannerB = m.host.querySelector<HTMLElement>('.composer-session-draft-banner')
      assert.ok(bannerB !== null && bannerB.textContent?.includes('saved draft for B'))

      // Restore convB, then switch to convC (which had no saved draft) -> convC must stay clean (null)
      const restoreBtn = [...bannerB.querySelectorAll('button')].find((b) => b.textContent?.includes('Restore draft'))!
      await actClick(restoreBtn)
      assert.equal(readComposerText(findVisibleComposerEditor(m.host)!), 'saved draft for B')

      await m.rerender(e(HostStoreProviders, { value: store }, e(Composer, { conversation: convC, prefill: null })))
      await flushAct()
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scopeC }, null, { tier: 'session' }),
        null,
      )
      assert.equal(readComposerText(findVisibleComposerEditor(m.host)!), '')
    } finally {
      m.unmount()
    }
  })

  test('standby draft clearing and input history recording occur only after real submit succeeds (covering slash non-send, failure, manual send, and starter autoSend)', async () => {
    const origCreate = conversationsApi.create
    const origSubmit = conversationsApi.submitInput
    let failSubmit = true
    let nextCreatedId = 200
    const submittedTexts: string[] = []
    conversationsApi.create = (async (init) => {
      const id = ++nextCreatedId
      return makeConv(id, { profileId: init?.profileId ?? 'coder' })
    }) as typeof conversationsApi.create
    conversationsApi.submitInput = (async (_id, body) => {
      if (failSubmit) throw new Error('submit network down')
      submittedTexts.push(body.text)
      return { submissionId: 'sub-1' }
    }) as typeof conversationsApi.submitInput

    const profile: Profile = {
      id: 'coder',
      name: 'Coder',
      model: 'anthropic/claude-sonnet-4-6',
      starters: [
        { label: 'Quick Auto', prompt: 'run quick auto check', autoSend: true },
      ],
    }
    const store = makeTestStore({
      profiles: [profile],
      assetsLoaded: true,
      models: [
        { id: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', modelId: 'claude-sonnet-4-6', thinkingLevels: ['off', 'medium'], available: true },
      ],
      primaryTarget: { kind: 'agent', profileId: 'coder' },
    })
    const key = standbyDraftKey({ panel: 'primary', profileId: 'coder' })
    const scope = standbyDraftScopeKey(key)

    const m = await mountDomRoot(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'coder' })),
    )
    try {
      await waitForComposerEditor(m.host)
      const ta = findVisibleComposerEditor(m.host)!

      // 1) Slash management command `/clear` (non-send) must NOT record history and must keep draft intact
      await act(async () => setComposerText(ta, '/clear'))
      await flushAct()
      await actKey(ta, 'Enter')
      await flushAct()
      assert.deepEqual(
        store.uiState.get<InputHistoryItem[]>({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scope }, [], { tier: 'session' }),
        [],
      )

      // 2) Failed real send must NOT clear persisted draft and must NOT record history
      await act(async () => setComposerText(ta, 'first standby prompt'))
      await flushAct()
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope }, null, { tier: 'session' })?.text,
        'first standby prompt',
      )
      await actKey(ta, 'Enter')
      await waitForCondition(() => m.host.textContent?.includes('submit network down') === true)
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope }, null, { tier: 'session' })?.text,
        'first standby prompt',
      )
      assert.deepEqual(
        store.uiState.get<InputHistoryItem[]>({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scope }, [], { tier: 'session' }),
        [],
      )

      // 3) Retry succeeds -> clears persisted standby draft AND records into standby input history
      failSubmit = false
      const retryBtn = [...m.host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Retry')!
      await actClick(retryBtn)
      await waitForCondition(() => submittedTexts.includes('first standby prompt'))
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope }, null, { tier: 'session' }),
        null,
      )
      const histAfterManual = store.uiState.get<InputHistoryItem[]>({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scope }, [], { tier: 'session' })
      assert.deepEqual(histAfterManual.map((item) => item.text), ['first standby prompt'])

      // 4) Starter autoSend path clears saved draft and records into standby input history on success
      store.uiState.set(
        { owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope },
        { text: 'stale standby draft before autoSend', references: [], updatedAt: 1 },
        { tier: 'session' },
      )
      const starterBtn = [...m.host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes('Quick Auto'),
      )!
      await actClick(starterBtn)
      await waitForCondition(() => submittedTexts.includes('run quick auto check'))
      assert.equal(
        store.uiState.get<{ text: string } | null>({ owner: 'host', key: COMPOSER_DRAFT_KEY, scopeKey: scope }, null, { tier: 'session' }),
        null,
      )
      const histAfterAuto = store.uiState.get<InputHistoryItem[]>({ owner: 'host', key: COMPOSER_INPUT_HISTORY_KEY, scopeKey: scope }, [], { tier: 'session' })
      assert.deepEqual(histAfterAuto.map((item) => item.text), ['run quick auto check', 'first standby prompt'])
    } finally {
      conversationsApi.create = origCreate
      conversationsApi.submitInput = origSubmit
      m.unmount()
    }
  })

  test('composer-insert bridge skips inert/aria-hidden Composer and delivers once visible', async () => {
    const conv = makeConv(91)
    const store = makeTestStore({
      conversations: [conv],
      conversationDetails: { 91: { ...conv, entries: [] } },
      primaryTarget: { kind: 'conversation', conversationId: 91 },
    })

    const m = await mountDomRoot(
      e(
        HostStoreProviders,
        { value: store },
        e('div', { id: 'inert-wrap', inert: true }, e(Composer, { conversation: conv, prefill: null, staged: true })),
      ),
    )
    try {
      await waitForComposerEditor(m.host)
      const ta = m.host.querySelector<HTMLTextAreaElement>('textarea')!
      const wrap = m.host.querySelector<HTMLElement>('#inert-wrap')!

      // While inside an inert container (e.g. collapsed/maximized split), dispatchComposerInsert must queue instead of consuming
      let syncHit = false
      await act(async () => {
        syncHit = dispatchComposerInsert({
          conversationId: 91,
          insertText: 'quoted from workbench',
          focus: true,
        })
      })
      assert.equal(syncHit, false)
      assert.equal(readComposerText(ta), '')
      assert.ok(document.activeElement !== ta)

      // aria-hidden="true" container must also refuse consumption
      await act(async () => {
        wrap.removeAttribute('inert')
        wrap.setAttribute('aria-hidden', 'true')
        assert.equal(flushPendingComposerInserts(91), 0)
      })
      assert.equal(readComposerText(ta), '')

      // Once container is visible and non-inert, flushing delivers to the visible Composer
      await act(async () => {
        wrap.removeAttribute('aria-hidden')
        assert.equal(flushPendingComposerInserts(91), 1)
      })
      await flushAct()
      assert.equal(readComposerText(ta), 'quoted from workbench')
    } finally {
      m.unmount()
    }
  })

  test('narrow <=860px & touch hide busy mode hint and keyboard hints while keeping node/cwd, desktop hints, and zh-CN queue terminology', async () => {
    const origMatchMedia = window.matchMedia
    const stubMedia = (matcher: (query: string) => boolean): void => {
      window.matchMedia = ((query: string) => ({
        matches: matcher(query),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      })) as typeof window.matchMedia
    }

    const queued: QueuedConversationInput[] = [
      { id: 'q1', submissionId: '601', text: '排队任务', mode: 'followUp', origin: 'human', createdAt: 10 },
      { id: 'q2', submissionId: '602', text: '插话任务', mode: 'steer', origin: 'human', createdAt: 20 },
    ]
    const conv = makeConv(95, { status: 'working', nodeId: 'gpu-1', cwd: '/srv/app' })
    const live: ConversationLive = { conversationId: 95, text: '', tools: [], updatedAt: 20, queuedInputs: queued }
    const makeScopedStore = (locale: 'en' | 'zh-CN') =>
      makeTestStore({
        locale,
        conversations: [conv],
        nodes: [{ id: 'gpu-1', kind: 'byom', hostname: 'gpu-1', online: true }],
        conversationDetails: {
          95: { ...conv, entries: [{ id: 1, kind: 'helmx.input', createdAt: 1, data: { text: 'go', origin: 'human' } }] as unknown as ConversationDetail['entries'] },
        },
        conversationLives: { 95: live },
        primaryTarget: { kind: 'conversation', conversationId: 95 },
      })

    try {
      // 1) <= 860px narrow shell (above 680px) in zh-CN: hides .composer-mode-badge & kbd hints, keeps node & cwd + unified queue terms
      stubMedia((q) => q === '(max-width: 860px)')
      const zhStore = makeScopedStore('zh-CN')
      const mNarrow = await mountDomRoot(
        e(HostStoreProviders, { value: zhStore }, e(Composer, { conversation: conv, prefill: null })),
      )
      try {
        await waitForComposerEditor(mNarrow.host)
        const ta = findVisibleComposerEditor(mNarrow.host)!
        const telemetryRow = mNarrow.host.querySelector<HTMLElement>('.composer-env-telemetry-row')!
        assert.ok(telemetryRow !== null)
        assert.ok(telemetryRow.textContent?.includes('gpu-1'))
        assert.ok(telemetryRow.textContent?.includes('/srv/app'))
        assert.ok(mNarrow.host.querySelector('.composer-mode-badge') === null)
        assert.equal(ta.placeholder, '插话或排队指令…')
        assert.doesNotMatch(ta.placeholder, /Enter|Ctrl|⌘/)

        const queueBar = mNarrow.host.querySelector<HTMLElement>('.composer-queue-bar')!
        const zhBadges = [...queueBar.querySelectorAll('.composer-queue-badge')].map((el) => el.textContent?.trim())
        assert.deepEqual(zhBadges, ['排队中', '插话'])
        assert.equal(queueBar.querySelector('.composer-queue-promote-btn')?.getAttribute('title'), '转为插话')
        assert.equal(queueBar.querySelector('.composer-queue-edit-btn svg')?.classList.contains('lucide-pen-line'), true)

        await act(async () => setComposerText(ta, '测试'))
        assert.ok(mNarrow.host.querySelector('.composer-busy-queue-btn') === null)
        const splitMain = mNarrow.host.querySelector<HTMLButtonElement>('.composer-split-main')!
        assert.equal(splitMain.getAttribute('title'), '下一个步骤边界注入')
        const trigger = mNarrow.host.querySelector<HTMLButtonElement>('.composer-split-trigger')!
        await act(async () => {
          trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
        })
        const dropdown = document.body.querySelector<HTMLElement>('.composer-busy-dropdown-content')!
        assert.equal(dropdown.querySelectorAll('.helmx-kbd').length, 0)
        assert.equal(dropdown.querySelector('.composer-queue-button')?.getAttribute('title'), '当前回合结束后处理')
      } finally {
        mNarrow.unmount()
      }

      // 2) Touch device (> 860px viewport, coarse pointer) in en: also hides .composer-mode-badge and placeholder/send/menu keyboard hints
      stubMedia((q) => q === '(pointer: coarse)')
      const enTouchStore = makeScopedStore('en')
      const mTouch = await mountDomRoot(
        e(HostStoreProviders, { value: enTouchStore }, e(Composer, { conversation: conv, prefill: null })),
      )
      try {
        await waitForComposerEditor(mTouch.host)
        const ta = findVisibleComposerEditor(mTouch.host)!
        assert.ok(mTouch.host.querySelector('.composer-mode-badge') === null)
        assert.ok(mTouch.host.querySelector('.composer-env-telemetry-node')?.textContent?.includes('gpu-1'))
        assert.ok(mTouch.host.querySelector('.composer-env-telemetry-cwd')?.textContent?.includes('/srv/app'))
        assert.equal(ta.placeholder, 'Steer or queue instructions…')
        assert.doesNotMatch(ta.placeholder, /Enter|Ctrl|⌘/)
      } finally {
        mTouch.unmount()
      }

      // 3) Desktop wide (> 860px, fine pointer) in zh-CN: preserves busy summary & desktop keyboard hints
      stubMedia(() => false)
      const zhDesktopStore = makeScopedStore('zh-CN')
      const mDesktop = await mountDomRoot(
        e(HostStoreProviders, { value: zhDesktopStore }, e(Composer, { conversation: conv, prefill: null })),
      )
      try {
        await waitForComposerEditor(mDesktop.host)
        const ta = findVisibleComposerEditor(mDesktop.host)!
        const modeBadge = mDesktop.host.querySelector<HTMLElement>('.composer-mode-badge')
        assert.ok(modeBadge !== null)
        assert.equal(modeBadge.textContent?.trim(), '运行中：Enter 插话 · Ctrl+Enter 排队')
        assert.match(ta.placeholder, /Enter 插话引导/)
        assert.match(ta.placeholder, /排队发送/)
      } finally {
        mDesktop.unmount()
      }
    } finally {
      window.matchMedia = origMatchMedia
    }
  })
})
