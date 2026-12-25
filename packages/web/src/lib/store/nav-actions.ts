/**
 * Navigation, unified right-stage stack, search-highlight, and double-Esc
 * abort state machine for HelmxExternalStore.
 */
import { clearStandbyFocusRequest } from '../../conversation/conversation-stores.js'
import { enterFocusModePatch, exitFocusModePatch } from '../../shell/focus-mode-model.js'
import { isConversationAbortable, persistSidebarCollapsed } from '../../shell/shortcuts-model.js'
import { changeMembers } from '../../shell/pane-operations.js'
import { targetToWorkspaceTabKey } from '../../shell/workspace-tabs-model.js'
import { conversationsApi } from '../api.js'
import { errorText } from '../error-text.js'
import type { HelmxExternalStore } from '../helmx-store.js'
import { isDocumentModal, previewKey, type ArtifactPreviewRequest, type DocumentModal, type FilePreviewRequest, type PreviewOpenIntent } from '../preview-model.js'
import { focusedPaneShortcutScope } from '../pane-shortcuts.js'
import { activeTargetForPanel, resolveFocusedPanel } from '../panel-focus.js'
import {
  activateRightStageTab,
  annotateRightStageFrame,
  activeRightStageFrame,
  activeRightWorkbenchTab,
  bindRightWorkbenchFrames,
  closeRightStageTab,
  EMPTY_RIGHT_STAGE,
  findRightWorkbenchFrame,
  isDuplicateOfPrimaryTarget,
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
  rightStagePlacementAfterDroppingFrames,
  type RightStageFrame,
  type RightStageState,
} from '../right-stage-model.js'
import { applyRouteParamsPatch, applyScreenParamsPatch, defaultSpaceTarget, partitionScreenParamsPatch, resolveSpaceSwitch, type SpaceTargetInput } from '../space-navigation.js'
import { conversationEntryHighlight, isInlineRightStageViewport, isSameResolvedTarget, resolveTargetString, type ActiveModal, type FocusedPanel, type ResolvedTarget, type SidebarSpace } from '../types.js'
import { isSameLocationState, type WorkspaceLocationState } from '../url-hash-model.js'
import { availableWorkbenchTabIds } from '../workbench-navigation.js'
import type { NavSlice, StoreUpdater } from './types.js'
import { rightStageNavPatch, type StoreWorkspaceTabsController } from './workspace-tabs-controller.js'
import { applyUpdater, ESC_ABORT_NOTICE_ID } from './zustand-state.js'

/** `force` skips `Screen.onBeforeTabClose` guards (used after the user confirmed discarding a draft). */
export interface RightStageCloseOptions { force?: boolean }

export interface PublicStoreNavActions {
  setFocusedPanel: (panel: FocusedPanel) => void
  setSidebarCollapsed: (collapsed: boolean) => void
  toggleSidebarCollapsed: () => void
  setFocusMode: (enabled: boolean) => void
  toggleFocusMode: () => void
  openRightConversation: (conversationId: number) => void
  openRightWorkbench: (options?: { focus?: boolean; tab?: string; conversationId?: number; params?: Record<string, unknown> }) => void
  collapseRightStage: () => void
  expandRightStage: () => void
  activateRightTab: (key: string) => void
  pinRightTab: (key: string) => void
  reorderRightTab: (fromKey: string, toIndex: number) => void
  closeRightTab: (key: string, opts?: RightStageCloseOptions) => void
  closeOtherRightTabs: (keepKey: string, opts?: RightStageCloseOptions) => void
  closeRightTabsToRight: (pivotKey: string, opts?: RightStageCloseOptions) => void
  promoteRightTargetToPrimary: (key?: string) => void
  openFilePreview: (options: FilePreviewRequest) => void
  openArtifactPreview: (options: ArtifactPreviewRequest) => void
  closeRightStage: (opts?: RightStageCloseOptions) => void
  setRightMaximized: (maximized: boolean) => void
  toggleRightMaximized: () => void
  setRightLocked: (locked: boolean) => void
  toggleRightLocked: () => void
  setWorkbenchOpen: (update: StoreUpdater<boolean>) => void
  setWorkbenchTab: (update: StoreUpdater<string>) => void
  setActiveModal: (update: StoreUpdater<ActiveModal>) => void
  focusSearchAnchor: (anchorId: string) => void
  clearSearchFocusAnchor: () => void
  /** `highlightEntryId` is sugar for a conversation `entryId` anchor: the highlight jump also lands in the shareable `?entry=` hash. */
  openTarget: (
    target: string | ResolvedTarget,
    opts?: { split?: boolean; focus?: boolean; highlightEntryId?: number; history?: 'push' | 'replace'; tabMode?: 'preview' | 'pinned'; replaceTarget?: string | ResolvedTarget },
  ) => void
  openSpace: (space: SidebarSpace) => void
  setScreenParams: (patch: Record<string, string | undefined>, options?: { split?: boolean; push?: boolean }) => void
}

export interface StoreNavActions extends PublicStoreNavActions {
  clearEscTimer: () => void
  reconcileEscAbort: () => void
  applyPrimaryTarget: (target: ResolvedTarget) => void
  pruneConversationFromRightStage: (conversationId: number) => void
  applyExternalLocation: (parsed: WorkspaceLocationState) => void
  performHomeLanding: (initialLocation: WorkspaceLocationState) => void
  stepHighlightedEntry: () => void
  clearEscAbortPrompt: () => void
  confirmOrArmEscAbort: (conversationId: number) => void
}

export function createStoreNavActions(
  store: HelmxExternalStore,
  tabs: StoreWorkspaceTabsController,
  options: { escAbortWindowMs: number },
): { navActions: StoreNavActions; publicNavActions: PublicStoreNavActions } {
  let escAbortTimer: ReturnType<typeof setTimeout> | null = null
  let searchFocusSeq = 0
  let entryLookup: NavSlice['highlightedEntry'] = null

  const patchNav = (patch: Partial<NavSlice>): void => store.patchNav(patch)

  /** `anchor` carries a conversation entry deep link that resolved to the already-primary conversation: the live target adopts it so the hash stays shareable. */
  const primaryRevealPatch = (nav: NavSlice, shouldFocus: boolean, anchor?: { target: ResolvedTarget; highlightedEntry: NavSlice['highlightedEntry'] }): Partial<NavSlice> => {
    const patch: Partial<NavSlice> = {}
    if (nav.rightStage.tabs.length > 0 && !nav.rightCollapsed && (!isInlineRightStageViewport() || nav.rightMaximized)) {
      patch.rightCollapsed = true
      patch.rightMaximized = false
      patch.workbenchParams = null
    }
    if (shouldFocus || patch.rightCollapsed === true) patch.focusedPanel = 'primary'
    if (anchor) { patch.primaryTarget = anchor.target; patch.highlightedEntry = anchor.highlightedEntry }
    return patch
  }

  const revealPrimaryTargetFromSplit = (nav: NavSlice, shouldFocus = true, anchor?: { target: ResolvedTarget; highlightedEntry: NavSlice['highlightedEntry'] }): void => {
    const patch = primaryRevealPatch(nav, shouldFocus, anchor)
    if (Object.keys(patch).length > 0) patchNav(patch)
  }

  const commitRightStageInPlace = (fn: (s: RightStageState) => RightStageState): void => {
    const nav = store.getNavSlice()
    const next = fn(nav.rightStage)
    if (next !== nav.rightStage) patchNav({ rightStage: next })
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

  const addGroupPane = (frame: RightStageFrame): boolean => {
    const { primaryTarget } = store.getNavSlice()
    if (primaryTarget.kind !== 'group') return false
    const group = store.getState().splitGroups[primaryTarget.groupId]
    if (group) tabs.updateSplitGroup(changeMembers(group, [frame], undefined, store.getGroupedUi().screens))
    return true
  }

  const openPreview = (modal: DocumentModal, frame: RightStageFrame, { mode, source, onPromote }: PreviewOpenIntent): void => {
    const nav = store.getNavSlice()
    if (mode === undefined) {
      if (!isDocumentModal(nav.activeModal) && typeof document !== 'undefined') {
        const active = source?.isConnected ? source : document.activeElement
        store.previews.origin = active instanceof HTMLElement && active !== document.body ? active : null
        store.previews.handingOff = false
        store.previews.onPromote = onPromote
      }
      publicNavActions.setActiveModal(modal)
      return
    }
    if (isDocumentModal(nav.activeModal)) handOffDocument()
    else if (onPromote) onPromote()
    else if (typeof document !== 'undefined') closeSourceDetail(source ?? document.activeElement)
    if (addGroupPane(frame)) {
      if (isDocumentModal(nav.activeModal)) patchNav({ activeModal: null })
      return
    }
    patchNav({
      rightStage: tabs.openRightFrame(nav.rightStage, frame, mode),
      ...(isDocumentModal(nav.activeModal) ? { activeModal: null } : {}),
      focusedPanel: 'split',
      rightCollapsed: false,
      ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
    })
  }

  const buildSpaceTargetInput = (): SpaceTargetInput => {
    const live = store.getLiveState()
    const catalog = store.getCatalogSlice()
    return {
      conversations: live.conversations,
      profiles: catalog.profiles,
      plugins: live.plugins,
      assetsLoaded: catalog.profilesLoaded || catalog.assetsLoaded,
      grouped: store.getGroupedUi(),
      sidebarViews: store.getPrefsSlice().uiPreferences.sidebarViews,
    }
  }

  const publicNavActions: PublicStoreNavActions = {
    setFocusedPanel: (panel) => {
      const nav = store.getNavSlice()
      patchNav({ focusedPanel: nav.rightMaximized && nav.rightOpen ? 'split' : resolveFocusedPanel(panel, nav.rightOpen) })
    },
    setSidebarCollapsed: (collapsed) => {
      const nav = store.getNavSlice()
      persistSidebarCollapsed(collapsed)
      if (nav.focusMode && !collapsed) {
        const patch = exitFocusModePatch(nav, { sidebarCollapsed: false })
        if (patch) { patchNav(patch); return }
      }
      patchNav({ sidebarCollapsed: collapsed })
    },
    toggleSidebarCollapsed: () => {
      const nav = store.getNavSlice()
      if (nav.focusMode) {
        persistSidebarCollapsed(false)
        const patch = exitFocusModePatch(nav, { sidebarCollapsed: false })
        if (patch) patchNav(patch)
        return
      }
      publicNavActions.setSidebarCollapsed(!nav.sidebarCollapsed)
    },
    setFocusMode: (enabled) => {
      const nav = store.getNavSlice()
      const patch = enabled ? enterFocusModePatch(nav) : exitFocusModePatch(nav)
      if (patch) patchNav(patch)
    },
    toggleFocusMode: () => publicNavActions.setFocusMode(!store.getNavSlice().focusMode),

    openRightConversation: (conversationId) => {
      if (addGroupPane({ kind: 'conversation', conversationId })) return
      const nav = store.getNavSlice()
      if (isDuplicateOfPrimaryTarget({ kind: 'conversation', conversationId }, nav.primaryTarget)) {
        revealPrimaryTargetFromSplit(nav, true)
        return
      }
      const frame: RightStageFrame = nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === `c:${conversationId}`) ?? { kind: 'conversation', conversationId }
      patchNav({
        rightStage: tabs.openRightFrame(nav.rightStage, frame, 'pinned'),
        rightCollapsed: false,
        focusedPanel: 'split',
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
    },

    openRightWorkbench: (opts) => {
      const nav = store.getNavSlice()
      const primaryId = nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
      const active = nav.rightOpen ? activeRightStageFrame(nav.rightStage) : undefined
      const conversationId = opts?.conversationId ?? resolveRightWorkbenchConversationId(active, primaryId)
      if (conversationId === undefined || !Number.isSafeInteger(conversationId) || conversationId <= 0) return
      // Restoring a short link must keep its original key and mounted editor.
      const stage = opts?.tab === undefined ? nav.rightStage : bindRightWorkbenchFrames(nav.rightStage, primaryId)
      const tab = normalizeWorkbenchTab(opts?.tab)
      const candidates = opts?.tab === undefined ? availableWorkbenchTabIds(store, conversationId) : [tab]
      const frame = findRightWorkbenchFrame(stage, conversationId, primaryId, candidates) ?? { kind: 'workbench', conversationId, tab }
      const params = normalizeRightFrameParams(opts?.params)
      const nextFrame = opts?.params === undefined ? frame : { ...frame, params }
      const nextParams = params ? { tab: frame.tab, conversationId, params: Object.freeze(params) } : null
      const dismissPreview = isDocumentModal(nav.activeModal)
      if (dismissPreview) handOffDocument()
      if (addGroupPane(nextFrame)) {
        if (dismissPreview) patchNav({ activeModal: null })
        return
      }
      patchNav({
        rightStage: tabs.openRightFrame(stage, nextFrame, 'pinned'),
        rightCollapsed: false,
        ...(opts?.focus !== false ? { focusedPanel: 'split' as const } : {}),
        workbenchTab: frame.tab,
        workbenchParams: nextParams,
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
        ...(dismissPreview ? { activeModal: null } : {}),
      })
    },

    activateRightTab: (key) => patchNav({ rightStage: activateRightStageTab(store.getRightStage(), key), rightCollapsed: false }),
    pinRightTab: (key) => commitRightStageInPlace((s) => pinRightStageTab(s, key)),
    reorderRightTab: (fromKey, toIndex) => commitRightStageInPlace((s) => reorderRightStageTab(s, fromKey, toIndex)),
    // Guarded in the tabs controller: the one close path shared by `×`, menus, shortcuts, omnibox and ctx.closeScreen.
    closeRightTab: (key, opts) => tabs.guardedCloseRightTabs([key], opts),
    closeOtherRightTabs: (keepKey, opts) => {
      const live = store.getRightStage().tabs.map(rightStageFrameKey)
      if (!live.includes(keepKey)) return
      const keys = live.filter((k) => k !== keepKey)
      tabs.guardedCloseRightTabs(keys, { ...opts, fallbackActiveKey: keepKey })
    },
    closeRightTabsToRight: (pivotKey, opts) => {
      const tabsNow = store.getNavSlice().rightStage.tabs
      const idx = tabsNow.findIndex((f) => rightStageFrameKey(f) === pivotKey)
      const keys = idx === -1 ? [] : tabsNow.slice(idx + 1).map(rightStageFrameKey)
      tabs.guardedCloseRightTabs(keys, { ...opts, fallbackActiveKey: pivotKey })
    },

    promoteRightTargetToPrimary: (key) => {
      const nav = store.getNavSlice()
      const frame = key !== undefined ? nav.rightStage.tabs.find((t) => rightStageFrameKey(t) === key) : activeRightStageFrame(nav.rightStage)
      const nextPrimary = frame ? rightStageFrameAsResolvedTarget(frame) : null
      if (!(frame && nextPrimary)) return
      // Promoting removes the right frame; like swapping, never move a frame with unsaved edits away.
      if (tabs.isRightTabDirty(rightStageFrameKey(frame))) { tabs.notifyDirtyRightFrameBlocked(); return }
      tabs.openPrimary(nextPrimary, { promotedRightFrameKey: rightStageFrameKey(frame) })
    },

    collapseRightStage: () => {
      const nav = store.getNavSlice()
      if (nav.rightStage.tabs.length > 0 && !nav.rightCollapsed) {
        patchNav({ rightCollapsed: true, rightMaximized: false, focusedPanel: 'primary', workbenchParams: null })
      }
    },

    expandRightStage: () => {
      const nav = store.getNavSlice()
      if (nav.rightStage.tabs.length === 0) { publicNavActions.openRightWorkbench(); return }
      if (nav.rightCollapsed || nav.focusMode) {
        patchNav({ rightCollapsed: false, focusedPanel: 'split', ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}) })
      }
    },

    closeRightStage: (opts) => {
      const nav = store.getNavSlice()
      if (nav.rightStage.tabs.length === 0) {
        if (!nav.rightCollapsed && !nav.rightMaximized && nav.workbenchParams === null) return
        patchNav({ rightStage: EMPTY_RIGHT_STAGE, rightCollapsed: false, rightMaximized: false, rightLocked: false, focusedPanel: 'primary', workbenchParams: null })
        return
      }
      tabs.guardedCloseRightTabs(nav.rightStage.tabs.map(rightStageFrameKey), opts)
    },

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
      store.previews.setGroup(`${opts.mode ? 'surface' : 'modal'}:${previewKey(modal)}`, opts.siblings)
      openPreview(modal, { kind: 'artifact', artifactId: opts.artifactId, ...conv }, opts)
    },

    setRightMaximized: (maximized) => {
      const nav = store.getNavSlice()
      const next = maximized && nav.rightOpen
      if (next !== nav.rightMaximized) patchNav({ rightMaximized: next, ...(next ? { focusedPanel: 'split' as const } : {}) })
    },
    toggleRightMaximized: () => publicNavActions.setRightMaximized(!store.getNavSlice().rightMaximized),
    setRightLocked: (locked) => {
      const nav = store.getNavSlice()
      const next = locked && nav.rightStage.tabs.length > 0
      if (next === nav.rightLocked) return
      const primaryId = nav.primaryTarget.kind === 'conversation' ? nav.primaryTarget.conversationId : undefined
      patchNav({ rightLocked: next, ...(next ? { rightStage: bindRightWorkbenchFrames(nav.rightStage, primaryId) } : {}) })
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
      const keepParams = nav.workbenchParams !== null && nextTab === nav.workbenchParams.tab
      patchNav({ rightStage: nextStage, workbenchTab: nextTab, ...(!keepParams && nav.workbenchParams !== null ? { workbenchParams: null } : {}) })
    },

    setActiveModal: (update) => patchNav({ activeModal: applyUpdater(store.getNavSlice().activeModal, update) }),
    focusSearchAnchor: (anchorId) => { const trimmed = anchorId.trim(); if (trimmed) patchNav({ searchFocusAnchor: { anchorId: trimmed, seq: ++searchFocusSeq } }) },
    clearSearchFocusAnchor: () => { if (store.getNavSlice().searchFocusAnchor !== null) patchNav({ searchFocusAnchor: null }) },

    openTarget: (target, opts) => {
      const convs = store.getLiveState().conversations
      const resolved = typeof target === 'string' ? resolveTargetString(target, convs) : target
      if (!resolved) {
        store.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('shell.nav.targetNotReady'), body: typeof target === 'string' ? target : store.ttInternal('shell.nav.invalidTarget') })
        return
      }
      if (opts?.split && store.getPrimaryTarget().kind === 'group') {
        if (resolved.kind === 'conversation' || resolved.kind === 'screen') addGroupPane(resolved)
        else store.pushNotice({ type: 'notification', level: 'warning', title: store.ttInternal('shell.nav.targetNotReady') })
        return
      }
      if (opts?.history !== undefined) store.pendingHistoryMode = opts.history
      // `highlightEntryId` is sugar for the conversation entry anchor so every highlight jump also lands in the shareable hash.
      const anchored: ResolvedTarget = resolved.kind === 'conversation' && opts?.highlightEntryId !== undefined ? { ...resolved, entryId: opts.highlightEntryId } : resolved
      if (anchored.kind !== 'agent') clearStandbyFocusRequest()
      const nav = store.getNavSlice()
      const resolvedReplace = opts?.replaceTarget === undefined ? undefined : typeof opts.replaceTarget === 'string' ? (resolveTargetString(opts.replaceTarget, convs) ?? undefined) : opts.replaceTarget
      const highlightedEntry = conversationEntryHighlight(anchored)

      if (!opts?.split) {
        if (!resolvedReplace && tabs.revealRightDraft(anchored)) return
        const samePrimary = isSameResolvedTarget(nav.primaryTarget, anchored)
        if (!resolvedReplace && opts?.tabMode === 'pinned' && samePrimary) {
          tabs.pinTab(targetToWorkspaceTabKey(anchored, store.getGroupedUi().screens))
          patchNav({ primaryTarget: anchored, ...(opts.focus !== false ? { focusedPanel: 'primary' as const } : {}), ...(highlightedEntry ? { highlightedEntry } : {}) })
        } else {
          tabs.openPrimary(anchored, {
            ...(opts?.tabMode ? { mode: opts.tabMode } : {}),
            ...(resolvedReplace ? { replaceTarget: resolvedReplace } : {}),
            ...(opts?.focus === false ? { focus: false } : {}),
          })
        }
        // A locked panel or the same conversation's workbench can still cover the requested source entry.
        const retainsRight = nav.rightLocked || (samePrimary && anchored.kind === 'conversation')
        if (retainsRight && nav.rightOpen && opts?.focus !== false && (!isInlineRightStageViewport() || nav.rightMaximized)) {
          const current = store.getNavSlice()
          if (isSameResolvedTarget(current.primaryTarget, anchored)) revealPrimaryTargetFromSplit(current, true)
        }
        return
      }

      const screens = store.getGroupedUi().screens
      if (anchored.kind === 'group') {
        store.pendingHistoryMode = null
        return
      }
      if (isDuplicateOfPrimaryTarget(anchored, nav.primaryTarget, screens)) {
        const anchor = highlightedEntry ? { target: anchored, highlightedEntry } : undefined
        if (anchored.kind === 'screen' && !isSameResolvedTarget(anchored, nav.primaryTarget)) {
          tabs.openPrimary(anchored, { ...(opts.focus === false ? { focus: false } : {}) })
        }
        const current = store.getNavSlice()
        if (resolvedReplace && resolvedReplace.kind !== 'group') {
          const replaceKey = rightStageFrameKey(annotateRightStageFrame(resolvedReplace, screens))
          const withoutFrom = tabs.isRightTabDirty(replaceKey) ? current.rightStage : closeRightStageTab(current.rightStage, replaceKey)
          if (withoutFrom !== current.rightStage) {
            const p = rightStageNavPatch(rightStagePlacementAfterDroppingFrames(current, withoutFrom))
            patchNav({ ...p, ...primaryRevealPatch({ ...current, ...p }, true, anchor) })
            return
          }
        }
        revealPrimaryTargetFromSplit(current, opts.focus !== false, anchor)
        return
      }

      const frame = annotateRightStageFrame<RightStageFrame>(anchored, screens)
      const replaceKey = resolvedReplace === undefined || resolvedReplace.kind === 'group'
        ? undefined
        : (() => {
            const annotated = annotateRightStageFrame(resolvedReplace, screens)
            const annotatedKey = rightStageFrameKey(annotated)
            if (nav.rightStage.tabs.some((t) => rightStageFrameKey(t) === annotatedKey)) return annotatedKey
            const matched = nav.rightStage.tabs.find((t) => {
              const rt = rightStageFrameAsResolvedTarget(t)
              return rt !== null && isSameResolvedTarget(rt, resolvedReplace)
            })
            return matched !== undefined ? rightStageFrameKey(matched) : annotatedKey
          })()
      const nextStage = replaceKey !== undefined
        ? replaceRightStageTab(nav.rightStage, replaceKey, frame, opts.tabMode ? { mode: opts.tabMode } : undefined)
        : tabs.openRightFrame(nav.rightStage, frame, opts.tabMode ?? 'pinned')
      patchNav({
        rightStage: nextStage,
        rightCollapsed: false,
        ...(opts.focus !== false ? { focusedPanel: 'split' as const } : {}),
        ...(highlightedEntry ? { highlightedEntry } : {}),
        ...(nav.focusMode ? { focusMode: false, focusModeSnapshot: null } : {}),
      })
    },

    openSpace: (space) => {
      const res = resolveSpaceSwitch(space, store.getNavSlice().primaryTarget, tabs.getOpenTargetsByMru(), buildSpaceTargetInput())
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
      const nav = store.getNavSlice()
      const activeRight = activeRightStageFrame(nav.rightStage)
      if (opts?.split && activeRight?.kind === 'workbench') {
        const rightStage = replaceRightFrameParams(nav.rightStage, applyRouteParamsPatch(activeRight, validEntries))
        if (rightStage === nav.rightStage) return
        if (opts.push) store.pendingHistoryMode = 'push'
        patchNav({ rightStage })
        return
      }
      const currentTarget = opts?.split
        ? (activeRight && (activeRight.kind === 'screen' || activeRight.kind === 'overview') ? activeRight : null)
        : nav.primaryTarget
      if (currentTarget?.kind !== 'screen' && currentTarget?.kind !== 'overview') return
      if (opts?.push) store.pendingHistoryMode = 'push'
      const patched = applyScreenParamsPatch(currentTarget, validEntries)
      if (opts?.split) patchNav({ rightStage: replaceRightFrameParams(nav.rightStage, patched, store.getGroupedUi().screens) })
      else tabs.openPrimary(patched, {})
    },
  }

  const navActions: StoreNavActions = {
    ...publicNavActions,
    clearEscTimer: () => { if (escAbortTimer !== null) { clearTimeout(escAbortTimer); escAbortTimer = null } },

    reconcileEscAbort: () => {
      const nav = store.getNavSlice()
      const pendingId = nav.pendingEscAbortConversationId
      if (pendingId === null) return
      const active = focusedPaneShortcutScope(store)?.target ?? activeTargetForPanel(nav.primaryTarget, nav.rightTarget, nav.focusedPanel, nav.rightOpen)
      const conv = store.getConversationSummary(pendingId) ?? store.getLiveState().conversationDetails[pendingId]
      if (active.kind === 'conversation' && active.conversationId === pendingId && isConversationAbortable(conv)) return
      navActions.clearEscAbortPrompt()
    },

    applyPrimaryTarget: (target) => tabs.openPrimary(target, { focus: false, keepRightStage: true }),
    pruneConversationFromRightStage: (conversationId) => tabs.pruneConversationFromRightStages(conversationId),

    applyExternalLocation: (parsed) => {
      clearStandbyFocusRequest()
      store.pendingHistoryMode = null
      if (tabs.revealRightDraft(parsed.primaryTarget)) { store.pendingHistoryMode = 'replace'; return }
      store.lastSyncedLocation = parsed
      tabs.openPrimary(parsed.primaryTarget, { focus: false, external: { rightFrame: parsed.rightFrame, activeModal: parsed.activeModal } })
    },

    performHomeLanding: (initialLocation) => {
      if (!isSameLocationState(store.getLocationState(), initialLocation)) return
      const input = buildSpaceTargetInput()
      const restored = tabs.resolveHomeLandingCandidate(input, isInlineRightStageViewport())
      if (!restored) {
        const home = defaultSpaceTarget('conversations', input)
        if (home) publicNavActions.openTarget(home, { history: 'replace' })
        return
      }
      store.pendingHistoryMode = 'replace'
      clearStandbyFocusRequest()
      tabs.openPrimary(restored.target, {
        placement: { stage: restored.rightStage, collapsed: restored.rightCollapsed, maximized: restored.rightMaximized },
        rightLocked: restored.rightLocked,
        suspendedLockedRight: restored.suspendedLockedRight,
      })
    },

    stepHighlightedEntry: () => {
      const cur = store.getNavSlice().highlightedEntry
      if (!cur) return
      const detail = store.getLiveState().conversationDetails[cur.conversationId]
      if (!detail) return
      const matched = detail.entries.some((e) => e.id === cur.entryId)
      if (matched) {
        store.requests.delay(() => { if (store.getNavSlice().highlightedEntry === cur) patchNav({ highlightedEntry: null }) }, 5000)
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
