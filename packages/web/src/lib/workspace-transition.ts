import type { ScreenTabMetaUpdate } from '@helmx/ui'
import {
  detachWorkspaceTab, resolveLockedRightStageForTarget, resolveWorkspaceTabTarget,
  targetToWorkspaceTabKey, type WorkspaceTabsCatalog, type WorkspaceTabsControllerState,
} from '../shell/workspace-tabs-model.js'
import {
  annotateRightStageFrame, closeRightStageTab, EMPTY_RIGHT_STAGE, excludePrimaryTargetFrame,
  isDuplicateOfPrimaryTarget, openRightStageTab, provisionalRightStageFrame,
  restoreRememberedRightStage, rightStageFrameKey, setRememberedTabRightStage,
  type RememberedTabRightStage, type RightStageFrame, type RightStageState,
} from './right-stage-model.js'
import type { NavigationChange, NavSlice } from './store/types.js'
import { conversationEntryHighlight, isSameResolvedTarget, type ResolvedTarget } from './types.js'
import type { WorkspaceLocationState } from './url-hash-model.js'

type Screens = WorkspaceTabsCatalog['groupedUi']['screens']
type Placement = RememberedTabRightStage

export const rightStageOwnerKey = (nav: Pick<NavSlice, 'rightLockKey' | 'primaryTarget'>, screens: Screens): string =>
  nav.rightLockKey ?? targetToWorkspaceTabKey(nav.primaryTarget, screens)

/** Slot addresses alone cannot distinguish two routes of a single-document screen. */
export function locateWorkspaceContent(
  { nav, workspaceTabs, groupedUi: { screens } }: { nav: NavSlice; workspaceTabs: WorkspaceTabsControllerState; groupedUi: { screens: Screens } },
  target: ResolvedTarget,
) {
  const key = targetToWorkspaceTabKey(target, screens)
  const main = workspaceTabs.targetByKey[key]
  const right = nav.rightStage.tabs.find(frame => isDuplicateOfPrimaryTarget(frame, target, screens))
  return {
    primary: main && isDuplicateOfPrimaryTarget(main, target, screens) ? key : undefined,
    split: right && rightStageFrameKey(right),
  }
}

export interface RightLayout {
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly rightLockKey: string | null
}

export interface PrimaryOpenIntent {
  readonly onNavigate?: () => void
  readonly mode?: 'preview' | 'pinned'
  readonly replaceTarget?: ResolvedTarget
  readonly focus?: boolean
  readonly promotedRightFrameKey?: string
  readonly external?: WorkspaceLocationState
  readonly landing?: RightLayout
  readonly fallback?: boolean
  readonly reveal?: boolean
}

export function rightLayout(entry?: Placement | null, rightLockKey: string | null = null): RightLayout {
  return {
    rightStage: entry?.stage ?? EMPTY_RIGHT_STAGE,
    rightCollapsed: entry?.collapsed ?? false,
    rightMaximized: entry?.maximized ?? false,
    rightLockKey,
  }
}

export function currentPlacement(nav: NavSlice): Placement | undefined {
  if (!nav.rightStage.tabs.length) return
  return { stage: nav.rightStage, collapsed: nav.rightCollapsed, maximized: nav.rightMaximized }
}

// A URL selects one visible frame in an existing set. The absence of right= is
// a visibility change only. Before catalog hydration use provisional document keys.
export function selectLocationFrame(
  stage: RightStageState, target: ResolvedTarget, raw: RightStageFrame | null,
  maximized: boolean, screens?: Screens, protectedKeys?: readonly string[],
): Placement {
  if (!raw || isDuplicateOfPrimaryTarget(raw, target, screens)) {
    return { stage, collapsed: stage.tabs.length > 0, maximized: false }
  }
  const frame = screens ? annotateRightStageFrame(raw, screens) : provisionalRightStageFrame(raw)
  const mode = stage.previewKey === rightStageFrameKey(frame) ? 'preview' : 'pinned'
  return { stage: openRightStageTab(stage, frame, { mode, protectedKeys }), collapsed: false, maximized }
}

export interface Ownership {
  memory: Map<string, Placement>
  autoCollapsed: boolean
}

/** Plan the hand-off without touching the store, the previous map, or browser history. */
export function transitionPrimary(
  nav: NavSlice, target: ResolvedTarget, intent: PrimaryOpenIntent, previous: Ownership,
  facts: { screens: Screens; protectedKeys: readonly string[]; inline: boolean; replace?: string },
) {
  const { screens, inline, protectedKeys, replace } = facts
  const outgoing = targetToWorkspaceTabKey(nav.primaryTarget, screens)
  const incoming = targetToWorkspaceTabKey(target, screens)
  const same = outgoing === incoming
  const changed = !isSameResolvedTarget(nav.primaryTarget, target)
  const { rightStage: live, rightLocked: locked } = nav
  const { external, landing, promotedRightFrameKey } = intent
  const patch: NavigationChange = {
    primaryTarget: target,
    restoredRightStage: !!external || !!landing || (same && nav.restoredRightStage),
  }
  if (intent.focus !== false) patch.focusedPanel = 'primary'
  const highlight = conversationEntryHighlight(target) ?? conversationEntryHighlight(external?.rightFrame ?? null)
  if (highlight) patch.highlightedEntry = highlight
  if (external) patch.activeModal = external.activeModal
  else if (changed) patch.workbenchParams = null

  // Pinning the current target preserves the manually selected locked frame.
  const reveal = intent.reveal && nav.rightOpen && (!inline || nav.rightMaximized) && (locked || (same && target.kind === 'agent') || (!changed && target.kind === 'conversation'))
  if (reveal) patch.rightCollapsed = true
  if (intent.mode === 'pinned' && !intent.replaceTarget && !promotedRightFrameKey && !changed) return { patch, next: previous }

  const next = { ...previous }
  const editMemory = () => {
    if (next.memory === previous.memory) next.memory = new Map(previous.memory)
    return next.memory
  }
  const forget = (key: string) => { if (next.memory.has(key)) editMemory().delete(key) }
  // Only parked layouts belong in memory once ownership changes.
  const exchange = (leaving = currentPlacement(nav)) => {
    const arriving = next.memory.get(incoming)
    forget(incoming)
    // An empty boot placeholder can share a key with a real parked tab.
    if (leaving?.stage.tabs.length) setRememberedTabRightStage(editMemory(), outgoing, leaving.stage, leaving.collapsed, leaving.maximized)
    return arriving
  }
  function select(): RightLayout | undefined {
    if (landing) {
      forget(landing.rightLockKey ?? incoming)
      return landing
    }
    if (intent.fallback && (locked || !next.memory.has(incoming))) return
    if (locked && replace === nav.rightLockKey) patch.rightLockKey = incoming
    else if (replace && replace !== incoming && (locked || replace !== outgoing)) {
      const entry = next.memory.get(replace)
      if (entry && !next.memory.has(incoming)) editMemory().set(incoming, entry)
      forget(replace)
    }
    if (promotedRightFrameKey !== undefined) {
      next.autoCollapsed = false
      const stage = closeRightStageTab(live, promotedRightFrameKey)
      if (same || locked) {
        patch.rightStage = stage
        patch.rightCollapsed = !inline
        patch.rightMaximized = false
        return
      }
      const saved = exchange({ stage, collapsed: false, maximized: false })
      return rightLayout(restoreRememberedRightStage(saved, target, inline, facts))
    }
    if (external) {
      const base = same || locked ? live : exchange()?.stage ?? EMPTY_RIGHT_STAGE
      const stage = locked ? base : excludePrimaryTargetFrame(base, target, facts)
      if (same && !locked) forget(incoming)
      next.autoCollapsed = false
      return rightLayout(selectLocationFrame(stage, target, external.rightFrame, false, screens, protectedKeys), nav.rightLockKey)
    }
    if (locked) {
      const result = resolveLockedRightStageForTarget(live, target, screens)
      next.autoCollapsed = result.kind === 'all-duplicate' && (previous.autoCollapsed || !nav.rightCollapsed)
      if (result.kind === 'switch') patch.rightStage = result.stage
      else if (result.kind === 'all-duplicate' || previous.autoCollapsed) {
        patch.rightCollapsed = reveal || result.kind === 'all-duplicate' || !inline
        patch.rightMaximized = false
      }
      return
    }
    next.autoCollapsed = false
    if (same || replace === outgoing) {
      if (changed || !same) patch.rightStage = excludePrimaryTargetFrame(live, target, facts)
      if (!same) forget(outgoing)
      return
    }
    return rightLayout(restoreRememberedRightStage(exchange(), target, inline, facts))
  }
  const layout = select()
  if (layout) Object.assign(patch, layout)
  return { patch, next }
}

/** Moving a tab must not record a close. */
export function transferToRight(
  nav: NavSlice, state: WorkspaceTabsControllerState, owner: Ownership, key: string,
  catalog: WorkspaceTabsCatalog, dynamicMetaByKey: ReadonlyMap<string, ScreenTabMetaUpdate>, protectedKeys: readonly string[],
) {
  const { screens } = catalog.groupedUi
  const active = key === state.strip.activeKey
  const moved = active ? nav.primaryTarget : resolveWorkspaceTabTarget(state, key)
  if (!moved) return
  const frame = annotateRightStageFrame(moved, screens)
  const memory = new Map(owner.memory)
  const patch: NavigationChange = { rightCollapsed: false, rightMaximized: false, focusedPanel: 'split' }
  const tabs = detachWorkspaceTab(state, key, catalog, dynamicMetaByKey)
  if (tabs === state || !tabs.strip.activeKey) return
  const primary = active ? resolveWorkspaceTabTarget(tabs, tabs.strip.activeKey) : nav.primaryTarget
  if (!primary || isDuplicateOfPrimaryTarget(frame, primary, screens)) return
  if (active) {
    patch.primaryTarget = primary
    patch.workbenchParams = null
  }
  let stage = nav.rightStage
  if (key === rightStageOwnerKey(nav, screens)) {
    patch.rightLockKey = null
    // Take the receiving layout out of the LRU before parking the moved tab's own layout.
    const saved = memory.get(tabs.strip.activeKey)
    memory.delete(tabs.strip.activeKey)
    setRememberedTabRightStage(memory, key, nav.rightStage, nav.rightCollapsed, nav.rightMaximized)
    stage = excludePrimaryTargetFrame(saved?.stage ?? EMPTY_RIGHT_STAGE, primary, { screens, protectedKeys })
  }
  patch.rightStage = openRightStageTab(stage, frame, { mode: 'pinned', protectedKeys })
  return { tabs, patch, next: { memory, autoCollapsed: false } }
}
