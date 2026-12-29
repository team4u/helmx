/**
 * Navigation, unified right-stage stack, search-highlight, and double-Esc
 * abort state machine for HelmxExternalStore.
 */
import type { ConversationSummary, SnapshotConversationCoverage } from '@helmx/protocol/browser'
import { hasDialogueEntry } from '../../conversation/entry-window-model.js'
import { assistantTarget } from '../../assistant/personal.js'
import { resolveTopicDraft } from '../../conversation/agent-standby/standby-drafts.js'
import { clearStandbyFocusRequest } from '../../conversation/standby-focus.js'
import { isConversationAbortable, persistSidebarCollapsed } from '../../shell/shortcuts-model.js'
import { conversationsApi } from '../api.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import { isDocumentModal, previewKey, type ArtifactPreviewRequest, type DocumentModal, type FilePreviewRequest } from '../preview-model.js'
import { activeTargetForPanel } from '../panel-focus.js'
import {
  activateRightStageTab,
  annotateRightStageFrame,
  activeRightStageFrame,
  activeRightWorkbenchTab,
  collectRightStageConversationIds,
  closeRightStageTab,
  findRightWorkbenchFrame,
  isDuplicateOfPrimaryTarget,
  isSameRightStageFrame,
  normalizeRightFrameParams,
  normalizeWorkbenchTab,
  pinRightStageTab,
  reorderRightStageTab,
  replaceActiveRightWorkbenchTab,
  replaceRightFrameParams,
  replaceRightStageTab,
  resolveRightWorkbenchConversationId,
  rightStageFrameAsResolvedTarget,
  rightStageFrameKey,
  type RightStageFrame,
  type RightStageState,
} from '../right-stage-model.js'
import { applyRouteParamsPatch, defaultSpaceTarget, partitionScreenParamsPatch, resolveSpaceSwitch, standbyFallbackTarget } from '../space-navigation.js'
import { conversationEntryHighlight, isInlineRightStageViewport, isNarrowViewportForSplit, isSameResolvedTarget, modalConversationId, resolveTargetString, type ActiveModal, type SidebarSpace, type FocusedPanel, type ResolvedTarget } from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import { availableWorkbenchTabIds } from '../workbench-navigation.js'
import type { NavigationChange, NavSlice, StoreUpdater } from './types.js'
import type { StoreWorkspaceTabsController } from './workspace-tabs-controller.js'
import { applyUpdater, ESC_ABORT_NOTICE_ID } from './zustand-state.js'

/** `force` skips `Screen.onBeforeTabClose` guards (used after the user confirmed discarding a draft). */
export interface RightStageCloseOptions { force?: boolean }

interface NavigationCommands {
  /** `highlightEntryId` is sugar for a conversation `entryId` anchor: the highlight jump also lands in the shareable `?entry=` hash. */
  openTarget(target: string | ResolvedTarget, opts?: { split?: boolean; focus?: boolean; highlightEntryId?: number; history?: 'push' | 'replace'; tabMode?: 'preview' | 'pinned'; replaceTarget?: string | ResolvedTarget }): void
  setFocusedPanel(panel: FocusedPanel): void
  setSidebarCollapsed(collapsed: boolean): void
  toggleSidebarCollapsed(): void
  setScreenParams(patch: Record<string, string | undefined>, options?: { split?: boolean; push?: boolean }): void
  setWorkbenchOpen(open: boolean): void
  setWorkbenchTab(tab: string): void
  openRightConversation(conversationId: number): void
  openRightWorkbench(options?: { focus?: boolean; tab?: string; conversationId?: number; params?: Record<string, unknown> }): void
  collapseRightStage(): void
  expandRightStage(): void
  activateRightTab(key: string): void
  pinRightTab(key: string): void
  reorderRightTab(fromKey: string, toIndex: number): void
  closeRightTab(key: string, opts?: { force?: boolean }): void
  closeRightTabs(keys: readonly string[]): void
  closeOtherRightTabs(keepKey: string, opts?: { force?: boolean }): void
  closeRightTabsToRight(pivotKey: string, opts?: { force?: boolean }): void
  promoteRightTargetToPrimary(key?: string): void
  openFilePreview(options: FilePreviewRequest): void
  openArtifactPreview(options: ArtifactPreviewRequest): void
  closeRightStage(opts?: { force?: boolean }): void
  setRightMaximized(maximized: boolean): void
  toggleRightMaximized(): void
  setRightLocked(locked: boolean): void
  toggleRightLocked(): void
  openSpace(space: SidebarSpace): void
  setActiveModal(modal: ActiveModal): void
  focusSearchAnchor(anchorId: string): void
  clearSearchFocusAnchor(): void
}

export interface PublicStoreNavActions extends NavigationCommands {
  setWorkbenchOpen: (update: StoreUpdater<boolean>) => void
  setWorkbenchTab: (update: StoreUpdater<string>) => void
  setActiveModal: (update: StoreUpdater<ActiveModal>) => void
}

export interface StoreNavActions extends PublicStoreNavActions {
  editorChanged: (panel: FocusedPanel, key: string) => void
  clearEscTimer: () => void
  reconcileEscAbort: () => void
  acceptConversationSnapshot: (ids: Set<number>, coverage?: SnapshotConversationCoverage) => ReadonlySet<number>
  observeConversationUpsert: (id: number) => void
  applyConversationDeletion: (id: number, summary: ConversationSummary | undefined) => void
  applyPrimaryTarget: (target: ResolvedTarget) => void
  pruneConversationFromRightStage: (conversationId: number) => void
  applyExternalLocation: (parsed: WorkspaceLocationState) => void
  performHomeLanding: (initialLocation: WorkspaceLocationState, bareRoot: boolean) => void
  cancelHighlightedEntry: (request: NonNullable<NavSlice['highlightedEntry']>) => void
  stepHighlightedEntry: () => void
  clearEscAbortPrompt: () => void
  confirmOrArmEscAbort: (conversationId: number) => void
}

export function createStoreNavActions(
  store: HelmxExternalStore,
  tabs: StoreWorkspaceTabsController,
  options: { escAbortWindowMs: number },
): { navActions: StoreNavActions; publicNavActions: NavigationCommands } {
  let escAbortTimer: ReturnType<typeof setTimeout> | null = null
  let searchFocusSeq = 0
  let entryLookup: NavSlice['highlightedEntry'] = null

  const patchNav: (change: NavigationChange) => void = store.patchNav

  const revealPrimary = (nav: NavSlice, focus: boolean, target?: ResolvedTarget, rightStage = nav.rightStage) => {
    const highlightedEntry = conversationEntryHighlight(target ?? null)
    const collapse = nav.rightOpen && (!isInlineRightStageViewport() || nav.rightMaximized)
    patchNav({
      rightStage,
      ...(collapse && { rightCollapsed: true }),
      ...(focus && { focusedPanel: 'primary' }),
      ...(highlightedEntry && { primaryTarget: target, highlightedEntry }),
    })
  }

  const closeSourceDetail = (source: Element | null): void => {
    source?.dispatchEvent(new Event('helmx:hand-off-preview', { bubbles: true }))
  }
  const handOffDocument = (): void => {
    store.previews.handingOff = true
    const onPromote = store.previews.onPromote
    store.previews.onPromote = undefined
    if (onPromote) onPromote()
    else closeSourceDetail(store.previews.origin)
  }

  const showRightStage = (rightStage: RightStageState, focus = true, patch?: NavigationChange) => {
    patchNav({
      rightStage, rightCollapsed: false,
      ...(focus !== false ? { focusedPanel: 'split' } : {}),
      ...patch,
    })
  }

  // The preview source may close its own detail during hand-off. Use the resulting
  // layout in the same publication instead of reopening a stale right stage.
  function presentFrame(frame: RightStageFrame, mode: 'pinned' | 'preview', focus = true, patch?: NavigationChange, promote?: () => void) {
    store.runInBatch(() => {
      const dismiss = isDocumentModal(store.getActiveModal())
      if (dismiss) handOffDocument()
      else promote?.()
      const nav = store.getNavSlice()
      showRightStage(tabs.openRightFrame(nav.rightStage, frame, mode), focus, {
        ...patch, ...(dismiss && { activeModal: null }),
      })
    })
  }

  const openPreview = (modal: DocumentModal, frame: RightStageFrame, request: FilePreviewRequest | ArtifactPreviewRequest): void => {
    const { mode, source, onPromote } = request
    const nav = store.getNavSlice()
    if (mode === undefined) {
      store.previews.prepare(modal, request)
      if (!isDocumentModal(nav.activeModal) && typeof document !== 'undefined') {
        const active = source?.isConnected ? source : document.activeElement
        store.previews.origin = active instanceof HTMLElement && active !== document.body ? active : null
        store.previews.handingOff = false
        store.previews.onPromote = onPromote
      }
      publicNavActions.setActiveModal(modal)
      return
    }
    store.runInBatch(() => {
      presentFrame(frame, mode, true, undefined, onPromote ?? (() => {
        if (typeof document !== 'undefined') closeSourceDetail(source ?? document.activeElement)
      }))
      store.previews.prepare(modal, request, store.getRightStageOwnerKey())
    })
  }

  const publicNavActions: PublicStoreNavActions = {
    setFocusedPanel: (panel) => patchNav({ focusedPanel: panel }),
    setSidebarCollapsed: (collapsed) => {
      persistSidebarCollapsed(collapsed)
      patchNav({ sidebarCollapsed: collapsed })
    },
    toggleSidebarCollapsed: () => publicNavActions.setSidebarCollapsed(!store.getNavSlice().sidebarCollapsed),

    openRightConversation: (conversationId) => {
      const nav = store.getNavSlice()
      if (isDuplicateOfPrimaryTarget({ kind: 'conversation', conversationId }, nav.primaryTarget)) {
        revealPrimary(nav, true)
        return
      }
      const frame: RightStageFrame = nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === `c:${conversationId}`) ?? { kind: 'conversation', conversationId }
      showRightStage(tabs.openRightFrame(nav.rightStage, frame, 'pinned'))
    },

    openRightWorkbench: (opts) => {
      const nav = store.getNavSlice()
      const primaryId = nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
      const active = nav.rightOpen ? activeRightStageFrame(nav.rightStage) : undefined
      const conversationId = opts?.conversationId ?? resolveRightWorkbenchConversationId(active, primaryId)
      if (conversationId === undefined || !Number.isSafeInteger(conversationId) || conversationId <= 0) return
      // Restoring a short link must keep its original key and mounted editor.
      const stage = nav.rightStage
      const tab = normalizeWorkbenchTab(opts?.tab)
      const candidates = opts?.tab === undefined ? availableWorkbenchTabIds(store, conversationId) : [tab]
      const frame = findRightWorkbenchFrame(stage, conversationId, primaryId, candidates) ?? { kind: 'workbench', conversationId, tab }
      const params = normalizeRightFrameParams(opts?.params)
      const nextFrame = opts?.params === undefined ? frame : { ...frame, params }
      const nextParams = params ? { tab: frame.tab, conversationId, params: Object.freeze(params) } : null
      presentFrame(nextFrame, 'pinned', opts?.focus, { workbenchParams: nextParams })
    },

    activateRightTab: (key) => {
      const nav = store.getNavSlice()
      const stage = activateRightStageTab(nav.rightStage, key)
      const frame = activeRightStageFrame(stage)
      if ((frame?.kind === 'conversation' || frame?.kind === 'screen' || frame?.kind === 'agent') && isDuplicateOfPrimaryTarget(frame, nav.primaryTarget, store.getGroupedUi().screens)) return revealPrimary(nav, true)
      patchNav({ rightStage: stage, rightCollapsed: false })
    },
    pinRightTab: (key) => patchNav({ rightStage: pinRightStageTab(store.getRightStage(), key) }),
    reorderRightTab: (fromKey, toIndex) => patchNav({ rightStage: reorderRightStageTab(store.getRightStage(), fromKey, toIndex) }),
    // Guarded in the tabs controller: the one close path shared by `×`, menus, shortcuts, omnibox and ctx.closeScreen.
    closeRightTab: (key, opts) => tabs.close('split', [key], opts),
    closeRightTabs: (keys) => tabs.close('split', keys),
    closeOtherRightTabs: (key, opts) => tabs.closeRelative('split', key, 'others', opts),
    closeRightTabsToRight: (key, opts) => tabs.closeRelative('split', key, 'right', opts),

    promoteRightTargetToPrimary: (key) => {
      const nav = store.getNavSlice()
      const frame = key !== undefined ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === key) : activeRightStageFrame(nav.rightStage)
      const nextPrimary = frame ? rightStageFrameAsResolvedTarget(frame) : null
      if (!(frame && nextPrimary)) return
      tabs.promoteRightTab(nextPrimary, rightStageFrameKey(frame))
    },

    collapseRightStage: () => patchNav({ rightCollapsed: true }),
    expandRightStage: () => {
      const nav = store.getNavSlice()
      if (nav.rightStage.tabs.length === 0) { publicNavActions.openRightWorkbench(); return }
      if (nav.rightCollapsed) {
        showRightStage(nav.rightStage)
      }
    },

    closeRightStage: opts => tabs.close('split', store.getRightStage().tabs.map(rightStageFrameKey), opts),

    openFilePreview: (opts) => {
      const range = { ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}), ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}) }
      openPreview(
        { kind: 'workspace-file', conversationId: opts.conversationId, path: opts.path, ...range },
        { kind: 'file', conversationId: opts.conversationId, path: opts.path, ...range },
        opts,
      )
    },

    openArtifactPreview: (opts) => {
      const conv = opts.conversationId !== undefined ? { conversationId: opts.conversationId } : {}
      const modal = { kind: 'artifact-preview' as const, artifactId: opts.artifactId, ...conv }
      openPreview(modal, { kind: 'artifact', artifactId: opts.artifactId, ...conv }, opts)
    },

    setRightMaximized: (maximized) => {
      const nav = store.getNavSlice()
      if (nav.rightOpen && maximized !== nav.rightMaximized) patchNav({ rightMaximized: maximized })
    },
    toggleRightMaximized: () => publicNavActions.setRightMaximized(!store.getNavSlice().rightMaximized),
    setRightLocked: (locked) => {
      const nav = store.getNavSlice()
      if (nav.rightLocked !== locked) tabs.setWorkbenchLock(locked)
    },
    toggleRightLocked: () => publicNavActions.setRightLocked(!store.getNavSlice().rightLocked),

    setWorkbenchOpen: (update) => {
      const nav = store.getNavSlice()
      const cur = nav.workbenchOpen
      const next = applyUpdater(cur, update)
      if (next === cur) return
      if (!next) publicNavActions.collapseRightStage()
      else if (nav.rightStage.tabs.length > 0 && nav.rightCollapsed) publicNavActions.expandRightStage()
      else publicNavActions.openRightWorkbench()
    },

    setWorkbenchTab: (update) => {
      const nav = store.getNavSlice()
      const nextTab = normalizeWorkbenchTab(applyUpdater(activeRightWorkbenchTab(nav.rightStage) ?? nav.workbenchTab, update))
      const active = activeRightStageFrame(nav.rightStage)
      const nextStage = active?.kind === 'workbench' ? replaceActiveRightWorkbenchTab(nav.rightStage, nextTab) : nav.rightStage
      patchNav({ rightStage: nextStage, workbenchTab: nextTab })
    },

    setActiveModal: (update) => patchNav({ activeModal: applyUpdater(store.getNavSlice().activeModal, update) }),
    focusSearchAnchor: (anchorId) => { const trimmed = anchorId.trim(); if (trimmed) patchNav({ searchFocusAnchor: { anchorId: trimmed, seq: ++searchFocusSeq } }) },
    clearSearchFocusAnchor: () => { if (store.getNavSlice().searchFocusAnchor !== null) patchNav({ searchFocusAnchor: null }) },

    openTarget: (target, opts) => {
      const convs = store.getLiveState().conversations
      const raw = typeof target === 'string' ? resolveTargetString(target, convs) : target
      const destination = raw?.kind === 'assistant' ? assistantTarget(store.getState()) : raw
      const resolved = destination?.kind === 'agent' ? resolveTopicDraft(destination) : destination
      if (!resolved) {
        store.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('shell.nav.targetNotReady'), body: typeof target === 'string' ? target : store.ttInternal('shell.nav.invalidTarget') })
        return
      }
      if (opts?.history !== undefined) store.pendingHistoryMode = opts.history
      // `highlightEntryId` is sugar for the conversation entry anchor so every highlight jump also lands in the shareable hash.
      const anchored: ResolvedTarget = resolved.kind === 'conversation' && opts?.highlightEntryId !== undefined ? { ...resolved, entryId: opts.highlightEntryId } : resolved
      if (anchored.kind !== 'agent') clearStandbyFocusRequest()
      const nav = store.getNavSlice()
      const resolvedReplace = opts?.replaceTarget === undefined ? undefined : typeof opts.replaceTarget === 'string' ? (resolveTargetString(opts.replaceTarget, convs) ?? undefined) : opts.replaceTarget
      if (resolvedReplace?.kind === 'agent' && anchored.kind === 'conversation') {
        // First-send HTTP success can reach navigation before the corresponding SSE upsert.
        store.requestActions.conversationSummaries.cancelSnapshotVerification(anchored.conversationId)
      }
      const highlightedEntry = conversationEntryHighlight(anchored)

      if (!opts?.split) {
        if (!resolvedReplace && tabs.revealRightDraft(anchored)) return
        tabs.openPrimary(anchored, {
          mode: opts?.tabMode, replaceTarget: resolvedReplace, focus: opts?.focus, reveal: opts?.focus !== false,
        })
        return
      }

      if (!resolvedReplace && tabs.revealPrimaryDraft(anchored)) return
      const screens = store.getGroupedUi().screens
      if (isDuplicateOfPrimaryTarget(anchored, nav.primaryTarget, screens)) {
        store.runInBatch(() => {
          if (anchored.kind === 'screen' && !isSameResolvedTarget(anchored, nav.primaryTarget)) {
            tabs.openPrimary(anchored, { focus: opts.focus })
          }
          const current = store.getNavSlice()
          const key = resolvedReplace && rightStageFrameKey(annotateRightStageFrame(resolvedReplace, screens))
          const stage = key && !tabs.isRightTabDirty(key) ? closeRightStageTab(current.rightStage, key) : current.rightStage
          revealPrimary(current, opts.focus !== false || stage !== current.rightStage, anchored, stage)
        })
        return
      }

      const frame = annotateRightStageFrame<RightStageFrame>(anchored, screens)
      let replaceKey: string | undefined
      if (resolvedReplace) {
        const key = rightStageFrameKey(annotateRightStageFrame(resolvedReplace, screens))
        const frames = nav.rightStage.tabs
        // Pre-catalog frames may still carry a provisional key.
        const source = frames.find(item => rightStageFrameKey(item) === key) ??
          frames.find(item => isSameResolvedTarget(rightStageFrameAsResolvedTarget(item), resolvedReplace))
        replaceKey = source ? rightStageFrameKey(source) : key
      }
      const nextStage = replaceKey !== undefined
        ? replaceRightStageTab(nav.rightStage, replaceKey, frame, opts.tabMode ? { mode: opts.tabMode } : undefined)
        : tabs.openRightFrame(nav.rightStage, frame, opts.tabMode ?? 'pinned')
      showRightStage(nextStage, opts.focus, highlightedEntry ? { highlightedEntry } : undefined)
    },

    openSpace: (space) => {
      const res = resolveSpaceSwitch(space, store.getNavSlice().primaryTarget, tabs.getOpenTargetsByMru(), tabs.buildSpaceTargetInput())
      if (res.kind === 'already-in-space') return
      if (res.kind === 'unavailable') {
        store.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('shell.nav.noOpenableEntry'), body: space === 'views' ? store.ttInternal('shell.nav.noViewsBody') : store.ttInternal('shell.nav.noConversationsBody') })
        return
      }
      publicNavActions.openTarget(res.target, { history: 'push' })
    },

    setScreenParams: (patch, opts) => {
      const { validEntries, invalidKeys } = partitionScreenParamsPatch(patch)
      for (const key of invalidKeys) {
        store.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('shell.nav.invalidScreenParamTitle'), body: store.ttInternal('shell.nav.invalidScreenParamBody', { key }) })
      }
      if (validEntries.length === 0) return
      const { primaryTarget, rightStage } = store.getNavSlice()
      const target = opts?.split ? activeRightStageFrame(rightStage) : primaryTarget
      if (target?.kind !== 'workbench' && target?.kind !== 'screen' && target?.kind !== 'overview') return
      const patched = applyRouteParamsPatch(target, validEntries)
      if (opts?.split) {
        const stage = replaceRightFrameParams(rightStage, patched, store.getGroupedUi().screens)
        if (target.kind === 'workbench' && stage === rightStage) return
        if (opts.push) store.pendingHistoryMode = 'push'
        patchNav({ rightStage: stage })
      } else if (patched.kind !== 'workbench') {
        if (opts?.push) store.pendingHistoryMode = 'push'
        tabs.openPrimary(patched, {})
      }
    },
  }

  const navActions: StoreNavActions = {
    ...publicNavActions,
    editorChanged: (panel, key) => tabs.editorChanged(panel, key),
    clearEscTimer: () => { if (escAbortTimer !== null) { clearTimeout(escAbortTimer); escAbortTimer = null } },

    reconcileEscAbort: () => {
      const nav = store.getNavSlice()
      const pendingId = nav.pendingEscAbortConversationId
      if (pendingId === null) return
      const active = activeTargetForPanel(nav.primaryTarget, nav.rightTarget, nav.focusedPanel, nav.rightOpen)
      const conv = store.getConversationSummary(pendingId) ?? store.getLiveState().conversationDetails[pendingId]
      if (active.kind === 'conversation' && active.conversationId === pendingId && isConversationAbortable(conv)) return
      navActions.clearEscAbortPrompt()
    },

    acceptConversationSnapshot: tabs.acceptConversationSnapshot,
    observeConversationUpsert: tabs.observeConversationUpsert,
    applyConversationDeletion: (id, summary) => {
      const { primaryTarget, rightStage, activeModal } = store.getNavSlice()
      const primaryHit = primaryTarget.kind === 'conversation' && primaryTarget.conversationId === id
      const modalHit = modalConversationId(activeModal) === id
      if (primaryHit || modalHit || collectRightStageConversationIds(rightStage).includes(id)) store.pendingHistoryMode = 'replace'
      if (primaryHit) navActions.applyPrimaryTarget(standbyFallbackTarget(summary))
      tabs.pruneDeletedConversation(id)
      if (modalHit) publicNavActions.setActiveModal(null)
    },
    applyPrimaryTarget: (target) => tabs.openPrimary(target, { focus: false, fallback: true }),
    pruneConversationFromRightStage: (conversationId) => tabs.pruneConversationFromRightStages(conversationId),

    applyExternalLocation: (parsed) => {
      clearStandbyFocusRequest()
      const { primaryTarget, rightFrame } = parsed
      const alias = primaryTarget.kind === 'assistant' || rightFrame?.kind === 'assistant' ? assistantTarget(store.getState()) : undefined
      store.pendingHistoryMode = null
      if (alias && alias.kind !== 'assistant') {
        store.pendingHistoryMode = 'replace'
        parsed = { ...parsed, primaryTarget: primaryTarget.kind === 'assistant' ? alias : primaryTarget,
          rightFrame: rightFrame?.kind === 'assistant' ? alias : rightFrame }
      }
      if (parsed.primaryTarget.kind === 'agent') parsed = { ...parsed, primaryTarget: resolveTopicDraft(parsed.primaryTarget) }
      if (parsed.rightFrame?.kind === 'agent') parsed = { ...parsed, rightFrame: resolveTopicDraft(parsed.rightFrame) }
      if (tabs.revealRightDraft(parsed.primaryTarget)) { store.pendingHistoryMode = 'replace'; return }
      store.runInBatch(() => {
        const oldModal = store.getActiveModal()
        const oldRight = activeRightStageFrame(store.getRightStage())
        const oldOwner = store.getRightStageOwnerKey()
        store.lastSyncedLocation = parsed
        tabs.openPrimary(parsed.primaryTarget, { focus: false, external: parsed })
        const modal = parsed.activeModal
        if (modal?.kind === 'workspace-file' && (oldModal?.kind !== 'workspace-file' || previewKey(oldModal) !== previewKey(modal))) {
          store.previews.locate(modal)
        }
        const frame = parsed.rightFrame
        const owner = store.getRightStageOwnerKey()
        if (frame?.kind === 'file' && (!oldRight || owner !== oldOwner || !isSameRightStageFrame(oldRight, frame))) {
          store.previews.locate({ ...frame, kind: 'workspace-file' }, owner)
        }
      })
    },

    performHomeLanding: (initialLocation, bareRoot) => {
      if (!isSameLocationState(store.getLocationState(), initialLocation)) return
      const input = tabs.buildSpaceTargetInput()
      const restored = tabs.resolveHomeLandingCandidate(input, isInlineRightStageViewport())
      if (!restored) {
        if (bareRoot && isNarrowViewportForSplit()) publicNavActions.openTarget({ kind: 'overview' }, { history: 'replace' })
        else if (defaultSpaceTarget('conversations', input)) publicNavActions.openTarget({ kind: 'assistant' }, { history: 'replace' })
        return
      }
      store.pendingHistoryMode = 'replace'
      clearStandbyFocusRequest()
      tabs.openPrimary(restored.target, { landing: restored })
    },

    cancelHighlightedEntry: (request) => {
      // The same object guards the in-flight aroundEntryId request before it replaces the window.
      if (store.getNavSlice().highlightedEntry === request) patchNav({ highlightedEntry: null })
    },

    stepHighlightedEntry: () => {
      const cur = store.getNavSlice().highlightedEntry
      if (!cur) return
      const detail = store.getLiveState().conversationDetails[cur.conversationId]
      if (!detail) return
      const matched = hasDialogueEntry(detail.entries, cur.entryId)
      if (matched) {
        store.requests.delay(() => navActions.cancelHighlightedEntry(cur), 5000)
      } else if (entryLookup !== cur) {
        entryLookup = cur
        const isCurrent = () => store.getNavSlice().highlightedEntry === cur
        void store.requestActions.loadConversationAroundEntry(cur.conversationId, cur.entryId, { isCurrent }).then((result) => {
          if (entryLookup === cur) entryLookup = null
          if (!isCurrent() || result === 'ready') return
          const title = result === 'missing' ? 'shell.nav.searchEntryGone' : 'shell.history.entryLoadFailed'
          store.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal(title), target: { kind: 'conversation', conversationId: cur.conversationId } })
          patchNav({ highlightedEntry: null })
        })
      }
    },

    clearEscAbortPrompt: () => {
      navActions.clearEscTimer()
      store.runInBatch(() => {
        if (store.getNavSlice().pendingEscAbortConversationId !== null) patchNav({ pendingEscAbortConversationId: null })
        if (store.getNotices().some((item) => item.id === ESC_ABORT_NOTICE_ID)) {
          store.setNotices((prev) => prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID))
        }
      })
    },

    confirmOrArmEscAbort: (conversationId) => {
      if (store.getNavSlice().pendingEscAbortConversationId === conversationId) {
        navActions.clearEscAbortPrompt()
        void conversationsApi.abort(conversationId).catch((err: unknown) => {
          store.pushNotice({ type: 'notification', level: 'error', title: store.ttInternal('shell.esc.abortFailedTitle'), body: errorText(err), target: { kind: 'conversation', conversationId } })
        })
        return
      }
      navActions.clearEscTimer()
      store.runInBatch(() => {
        patchNav({ pendingEscAbortConversationId: conversationId })
        store.setNotices((prev) => [
          ...prev.filter((item) => item.id !== ESC_ABORT_NOTICE_ID),
          {
            id: ESC_ABORT_NOTICE_ID, type: 'notification', level: 'warning',
            title: store.ttInternal('shell.esc.confirmTitle'), body: store.ttInternal('shell.esc.confirmBody'),
            target: { kind: 'conversation', conversationId }, createdAt: Date.now(),
          },
        ])
      })
      escAbortTimer = setTimeout(() => { escAbortTimer = null; navActions.clearEscAbortPrompt() }, options.escAbortWindowMs)
      ;(escAbortTimer as unknown as { unref?: () => void }).unref?.()
    },
  }

  return { navActions, publicNavActions }
}
