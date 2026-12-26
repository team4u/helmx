import type { ScreenTabMetaUpdate } from '@helmx/ui'
import {
  detachWorkspaceTab, syncWorkspacePrimaryTarget, resolveLockedRightStageForTarget, resolveWorkspaceTabTarget,
  targetToWorkspaceTabKey, type WorkspaceTabsCatalog, type WorkspaceTabsControllerState,
} from '../shell/workspace-tabs-model.js'
import {
  annotateRightStageFrame, closeRightStageTab, EMPTY_RIGHT_STAGE, excludePrimaryTargetFrame,
  isDuplicateOfPrimaryTarget, openRightStageTab, provisionalRightStageFrame, replaceRightStageTab,
  restoreRememberedRightStage, rightStageFrameAsResolvedTarget, rightStageFrameKey, setRememberedTabRightStage,
  type RememberedTabRightStage, type RightStageFrame, type RightStageState,
} from './right-stage-model.js'
import type { NavigationChange, NavSlice } from './store/types.js'
import { conversationEntryHighlight, isSameResolvedTarget, type ResolvedTarget } from './types.js'
import type { WorkspaceLocationState } from './url-hash-model.js'

type Screens = WorkspaceTabsCatalog['groupedUi']['screens']
type Placement = RememberedTabRightStage
export interface RightLayout {
  readonly rightStage: RightStageState
  readonly rightCollapsed: boolean
  readonly rightMaximized: boolean
  readonly rightLocked: boolean
  readonly suspendedLockedRight?: Placement
}

export interface PrimaryOpenIntent {
  readonly mode?: 'preview' | 'pinned'
  readonly replaceTarget?: ResolvedTarget
  readonly focus?: boolean
  readonly promotedRightFrameKey?: string
  readonly external?: WorkspaceLocationState
  readonly landing?: RightLayout
  readonly keepRightStage?: boolean
  readonly reveal?: boolean
}

export function rightLayout(entry?: Placement | null, locked = false, suspendedLockedRight?: Placement): RightLayout {
  return {
    rightStage: entry?.stage ?? EMPTY_RIGHT_STAGE,
    rightCollapsed: entry?.collapsed ?? false,
    rightMaximized: entry?.maximized ?? false,
    rightLocked: locked && !!entry?.stage.tabs.length,
    ...(suspendedLockedRight && { suspendedLockedRight }),
  }
}

export function currentPlacement(nav: NavSlice, beforeFocus = false): Placement | undefined {
  if (!nav.rightStage.tabs.length) return
  const layout = beforeFocus && nav.focusMode && nav.focusModeSnapshot ? nav.focusModeSnapshot : nav
  return { stage: nav.rightStage, collapsed: layout.rightCollapsed, maximized: layout.rightMaximized }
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
  suspended?: Placement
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
  const resume = nav.primaryTarget.kind === 'group' && previous.suspended
  const group = target.kind === 'group'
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
  const reveal = intent.reveal && nav.rightOpen && (!inline || nav.rightMaximized) && (locked || (!changed && target.kind === 'conversation'))
  if (reveal) patch.rightCollapsed = true
  if (intent.mode === 'pinned' && !intent.replaceTarget && !changed) return { patch, next: previous }

  const next = { ...previous }
  const editMemory = () => {
    if (next.memory === previous.memory) next.memory = new Map(previous.memory)
    return next.memory
  }
  const forget = (key: string) => { if (next.memory.has(key)) editMemory().delete(key) }
  const park = (entry = currentPlacement(nav, true)) => {
    if (entry?.stage.tabs.length) setRememberedTabRightStage(editMemory(), outgoing, entry.stage, entry.collapsed, entry.maximized, undefined, protectedKeys)
    else forget(outgoing)
  }
  const take = () => {
    const entry = next.memory.get(incoming)
    forget(incoming)
    return rightLayout(restoreRememberedRightStage(entry, target, inline, facts))
  }
  function select(): RightLayout | undefined {
    if (group) {
      if (nav.primaryTarget.kind !== 'group') {
        const entry = currentPlacement(nav, true)
        if (locked && entry) {
          next.suspended = previous.autoCollapsed ? { ...entry, collapsed: false } : entry
          next.autoCollapsed = false
        } else park(entry)
      }
      if (landing?.suspendedLockedRight) next.suspended = landing.suspendedLockedRight
      return rightLayout()
    }
    if (resume) {
      next.suspended = undefined
      const result = resolveLockedRightStageForTarget(resume.stage, target, screens)
      const stage = result.kind === 'switch' ? result.stage : resume.stage
      const frame = external?.rightFrame
      const placement = frame && !isDuplicateOfPrimaryTarget(frame, target, screens)
        ? selectLocationFrame(stage, target, frame, inline && resume.maximized, screens, protectedKeys)
        : { stage, collapsed: result.kind === 'all-duplicate' || resume.collapsed, maximized: inline && resume.maximized }
      next.autoCollapsed = placement.collapsed && !resume.collapsed
      return rightLayout(placement, true)
    }
    if (intent.keepRightStage || landing) return landing
    if (promotedRightFrameKey !== undefined) {
      next.autoCollapsed = false
      const stage = closeRightStageTab(live, promotedRightFrameKey)
      if (same || locked) { patch.rightStage = stage; return }
      park({ stage, collapsed: false, maximized: false })
      return take()
    }
    if (external) {
      if (!same && !locked) park()
      const base = same || locked ? live : next.memory.get(incoming)?.stage ?? EMPTY_RIGHT_STAGE
      const stage = locked ? base : excludePrimaryTargetFrame(base, target, facts)
      if (!locked) forget(incoming)
      next.autoCollapsed = false
      return rightLayout(selectLocationFrame(stage, target, external.rightFrame, false, screens, protectedKeys), locked)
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
    park()
    if (replace && replace !== incoming) {
      const entry = next.memory.get(replace)
      if (entry && !next.memory.has(incoming)) editMemory().set(incoming, entry)
      forget(replace)
    }
    return take()
  }
  const layout = select()
  if (layout) {
    const { rightStage, rightCollapsed, rightMaximized, rightLocked } = layout
    Object.assign(patch, { rightStage, rightCollapsed, rightMaximized, rightLocked })
    if (nav.focusMode && changed && !same && (!locked || group || resume)) {
      patch.focusModeSnapshot = {
        sidebarCollapsed: nav.focusModeSnapshot?.sidebarCollapsed ?? nav.sidebarCollapsed,
        rightCollapsed, rightMaximized, focusedPanel: rightMaximized ? 'split' : 'primary',
      }
      patch.rightCollapsed = true
      patch.rightMaximized = false
    }
  }
  return { patch, next }
}

/** Moves and swaps transfer a view. Neither operation adds a recently-closed entry. */
export function transferToRight(
  nav: NavSlice, state: WorkspaceTabsControllerState, owner: Ownership, key: string, swap: RightStageFrame | undefined,
  catalog: WorkspaceTabsCatalog, dynamicMetaByKey: ReadonlyMap<string, ScreenTabMetaUpdate>, protectedKeys: readonly string[],
) {
  const { screens } = catalog.groupedUi
  const active = key === state.strip.activeKey
  const moved = active ? nav.primaryTarget : resolveWorkspaceTabTarget(state, key)
  if (!moved || moved.kind === 'group' || nav.primaryTarget.kind === 'group') return
  if (!active && isDuplicateOfPrimaryTarget(moved, nav.primaryTarget, screens)) return
  const frame = annotateRightStageFrame(moved, screens)
  const memory = new Map(owner.memory)
  memory.delete(key)
  const patch: NavigationChange = { rightCollapsed: false, rightMaximized: false, focusedPanel: swap ? 'primary' : 'split' }
  if (active) patch.workbenchParams = null
  if (swap) {
    const incoming = rightStageFrameAsResolvedTarget(swap)
    if (!incoming || !active || !nav.rightOpen || !nav.rightStage.tabs.includes(swap)) return
    const tabs = syncWorkspacePrimaryTarget(state, incoming, catalog, { replaceTabKey: key, mode: 'pinned', dynamicMetaByKey })
    memory.delete(targetToWorkspaceTabKey(incoming, screens))
    patch.primaryTarget = incoming
    patch.rightStage = replaceRightStageTab(nav.rightStage, rightStageFrameKey(swap), frame, { mode: 'pinned' })
    if (nav.focusMode) Object.assign(patch, { focusMode: false, focusModeSnapshot: null })
    return { tabs, patch, next: { ...owner, memory, autoCollapsed: false } }
  }
  const tabs = detachWorkspaceTab(state, key, catalog, dynamicMetaByKey)
  if (tabs === state || !tabs.strip.activeKey) return
  let stage = nav.rightStage
  if (active) {
    const fallback = resolveWorkspaceTabTarget(tabs, tabs.strip.activeKey)
    if (!fallback || fallback.kind === 'group' || isSameResolvedTarget(fallback, moved)) return
    patch.primaryTarget = fallback
    if (!nav.rightLocked) {
      const saved = memory.get(tabs.strip.activeKey)
      memory.delete(tabs.strip.activeKey)
      stage = excludePrimaryTargetFrame(saved?.stage ?? EMPTY_RIGHT_STAGE, fallback, { screens, protectedKeys })
    }
  }
  patch.rightStage = openRightStageTab(stage, frame, { mode: 'pinned', protectedKeys })
  return { tabs, patch, next: { ...owner, memory, autoCollapsed: !active && owner.autoCollapsed } }
}
