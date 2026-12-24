import { useCallback, useMemo, useRef, useState } from 'react'
import { useIsomorphicLayoutEffect, useModalWindowRegistry, useModalWindowSnapshot, type ModalWindowMode, type ScreenTabMetaUpdate } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { bindPaneShortcutScope } from '../lib/pane-shortcuts.js'
import { type RightStageFrame } from '../lib/right-stage-model.js'
import { applyRouteParamsPatch, partitionScreenParamsPatch } from '../lib/space-navigation.js'
import { newPaneId, type WorkspaceGroup, type SplitPane } from '../lib/split-group-model.js'
import { useFocusMode, useGroupedUi, useHelmxExternalStore, useHelmxSelector, usePrimaryTarget, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { workspacePaneTarget, isPaneTarget, type GroupMode, type PaneActions } from './pane-actions.js'
import type { PaneHost, PanePlacement } from './pane-host.js'
import { changeMembers, PaneEditors, paneObjectKey } from './pane-operations.js'

interface FloatingPage extends SplitPane { mode: ModalWindowMode }
interface Picker { initial: readonly RightStageFrame[]; groupId?: string; replacePaneId?: string; moveTabs?: GroupMode }

export function usePaneWorkspace() {
  const store = useHelmxExternalStore()!
  const actions = useStoreActions()
  const registry = useModalWindowRegistry()
  const focusMode = useFocusMode()
  const { canDock } = useModalWindowSnapshot()
  const canFloat = canDock && !focusMode
  const { t } = useWebLocale()
  const groupedUi = useGroupedUi()
  const { screens } = groupedUi
  const primary = usePrimaryTarget()
  const groups = useHelmxSelector((s) => s.splitGroups)
  const workspace = useWorkspaceTabs()
  const group = primary.kind === 'group' ? groups[primary.groupId] : undefined
  const windows = useHelmxSelector((s) => s.floatingPages)
  const setWindows = useCallback((fn: (prev: readonly FloatingPage[]) => readonly FloatingPage[]) => {
    const previous = store.getState().floatingPages
    const next = fn(previous)
    if (next !== previous) store.commitInternal({ floatingPages: next })
  }, [store])
  const [picker, setPicker] = useState<Picker>()
  const [joining, setJoining] = useState<
    | { target: RightStageFrame; tabKey?: string }
    | { from: string; paneId: string }
  >()
  const [renameId, setRenameId] = useState<string>()
  const [slots, setSlots] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map())
  const [interacting, setInteracting] = useState<string>()
  const [editors] = useState(() => new PaneEditors())
  const [metadata, setMetadata] = useState<ReadonlyMap<string, ScreenTabMetaUpdate>>(() => new Map())
  const keyOf = useCallback((target: RightStageFrame) => paneObjectKey(target, screens), [screens])
  const openGroups = useMemo(() => workspace.strip.tabs.flatMap((tab) => {
    const value = tab.key.startsWith('group:') ? groups[tab.key.slice(6)] : undefined
    return value ? [value] : []
  }), [groups, workspace.strip.tabs])
  const destinations = useMemo(() => {
    const byKey = new Map<string, SplitPane>()
    if (group) {
      const only = group.mode === 'single' ? group.focusedId : group.maximizedId
      for (const pane of group.panes) {
        if (!only || pane.id === only) byKey.set(keyOf(pane.target), pane)
      }
    }
    if (!focusMode) for (const win of windows) {
      if (win.mode !== 'minimized') byKey.set(keyOf(win.target), win)
    }
    return byKey
  }, [group, windows, keyOf, focusMode])
  const retained = useMemo(() => new Set([...openGroups.flatMap((g) => g.panes), ...windows].map((p) => keyOf(p.target))), [openGroups, windows, keyOf])
  const setMeta = useCallback((key: string, value: ScreenTabMetaUpdate | null) => {
    const previous = editors.metadata.get(key)
    if (!value && !previous) return
    if (previous && value && previous.dirty === value.dirty && previous.title === value.title && previous.icon === value.icon && previous.statusTone === value.statusTone && previous.statusLabel === value.statusLabel) return
    if (value) editors.metadata.set(key, value)
    else editors.metadata.delete(key)
    setMetadata(new Map(editors.metadata))
  }, [editors])
  const mount = useCallback((id: string, node: HTMLElement | null) => {
    setSlots((old) => {
      if ((old.get(id) ?? null) === node) return old
      const next = new Map(old)
      if (node) next.set(id, node)
      else next.delete(id)
      return next
    })
  }, [])
  const update = useStableCallback((groupId: string, patch: Partial<WorkspaceGroup>) => {
    const current = store.getState().splitGroups[groupId]
    if (current) actions.updateSplitGroup({ ...current, ...patch })
  })
  const focus = useStableCallback((id: string) => {
    setInteracting(id)
    if (group && group.focusedId !== id && group.panes.some((pane) => pane.id === id)) update(group.id, { focusedId: id })
  })
  const releaseFocus = useCallback(() => setInteracting(undefined), [])
  useIsomorphicLayoutEffect(() => { releaseFocus() }, [primary.kind === 'group' ? primary.groupId : primary.kind, focusMode, releaseFocus])

  const float = useStableCallback((target: RightStageFrame) => {
    if (!canFloat || !isPaneTarget(target)) return
    const existing = store.getState().floatingPages.find((w) => keyOf(w.target) === keyOf(target))
    if (existing) {
      setWindows((all) => all.map((win) => win.id === existing.id ? { ...win, target } : win))
      registry?.setMode(existing.id, 'floating')
      focus(existing.id)
      return
    }
    const id = `float:${newPaneId()}`
    setWindows((list) => [...list, { id, mode: 'floating', target }])
  })
  const returnToPage = useStableCallback((key: string) => {
    const win = windows.find((w) => keyOf(w.target) === key)
    if (win) registry?.setMode(win.id, 'minimized')
  })
  const setMode = useCallback((id: string, mode: ModalWindowMode) => {
    setWindows((list) => list.some((w) => w.id === id && w.mode !== mode) ? list.map((w) => w.id === id ? { ...w, mode } : w) : list)
    if (mode === 'minimized') setInteracting((active) => active === id ? undefined : active)
  }, [setWindows])
  const shared = useStableCallback((key: string, paneId: string, groupId?: string) => {
    const state = store.getState()
    if (state.floatingPages.some((w) => w.id !== paneId && keyOf(w.target) === key)) return true
    return state.workspaceTabs.strip.tabs.some((tab) => tab.key === key || (
      tab.key.startsWith('group:') && tab.key !== `group:${groupId}` &&
      state.splitGroups[tab.key.slice(6)]?.panes.some((p) => keyOf(p.target) === key)
    ))
  })
  const prepareRelease = useStableCallback(async (pane: SplitPane, groupId?: string) => {
    const key = keyOf(pane.target)
    const hasOtherOwner = () => shared(key, pane.id, groupId)
    if (hasOtherOwner()) return hasOtherOwner
    const guard = editors.guards.get(key)
    if (!guard && editors.metadata.get(key)?.dirty) {
      store.pushNotice({ type: 'notification', level: 'warning', title: t('shell.split.swapBlockedDirtyTitle'), body: t('shell.split.swapBlockedDirtyBody') })
      return null
    }
    if (!await editors.confirm(key)) return null
    const dirty = editors.metadata.get(key)?.dirty === true
    return () => editors.guards.get(key) === guard && (dirty || !editors.metadata.get(key)?.dirty)
  })
  const closeWindow = useStableCallback(async (win: SplitPane, force = false) => {
    await editors.reserve([keyOf(win.target)], async () => {
      if (!force && !(await prepareRelease(win))?.()) { registry?.restore(win.id); return false }
      setWindows((list) => list.filter((w) => w.id !== win.id || w.target !== win.target))
      return true
    })
  })
  const change = useStableCallback(async (groupId: string, additions: readonly RightStageFrame[], removeId?: string, force = false) => {
    const current = store.getState().splitGroups[groupId]
    if (!current) return
    const removed = current.panes.find((p) => p.id === removeId)
    const targets = additions.filter(isPaneTarget)
    const next = changeMembers(current, targets, removeId, screens)
    if (!removed || next.panes.some((p) => p.id === removeId)) { actions.updateSplitGroup(next); return }
    const key = keyOf(removed.target)
    await editors.reserve([key], async () => {
      if (!force && !(await prepareRelease(removed, groupId))?.()) return false
      const after = store.getState().splitGroups[groupId]
      if (!after?.panes.some((p) => p.id === removed.id && keyOf(p.target) === key)) return false
      actions.updateSplitGroup(after === current ? next : changeMembers(after, targets, removeId, screens))
      return true
    })
  })
  const selectTabs = useCallback((initial: readonly RightStageFrame[], mode: GroupMode) => {
    setPicker({ initial, moveTabs: mode })
  }, [])
  const join = useStableCallback((target: RightStageFrame, tabKey?: string) => {
    if (openGroups.length) setJoining({ target, tabKey })
    else selectTabs([target], 'single')
  })
  const chooseDestination = useStableCallback((id?: string) => {
    if (!joining) return
    setJoining(undefined)
    if ('from' in joining) {
      if (id) actions.transferGroupPane(joining.from, joining.paneId, id)
    } else if (!id) selectTabs([joining.target], 'single')
    else if (joining.tabKey) actions.groupWorkspaceTabs([joining.tabKey], 'single', id)
    else paneActions.add(id, joining.target)
  })
  const paneActions = useMemo<PaneActions>(() => ({
    move: actions.groupWorkspaceTabs,
    rename: setRenameId, join, selectTabs,
    create: (targets) => actions.createSplitGroup(targets.filter(isPaneTarget)),
    pick: (initial, groupId, replacePaneId) => setPicker({ initial, groupId, replacePaneId }),
    groups: openGroups.map(({ id, title }) => ({ id, title })),
    add: (id, target, ...more) => { void change(id, [target, ...more]); actions.activateWorkspaceTab(`group:${id}`) },
    canFloat, float,
  }), [actions, openGroups, change, canFloat, float, join, selectTabs])
  const confirmPick = useStableCallback((targets: readonly RightStageFrame[]) => {
    if (picker?.moveTabs || (picker?.groupId && !picker.replacePaneId)) {
      const selected = new Map(targets.map((frame) => [keyOf(frame), frame]))
      const keys: string[] = []
      for (const { key, fixed } of workspace.strip.tabs) {
        if (fixed) continue
        const frame = workspacePaneTarget(workspace, key)
        if (frame && selected.delete(keyOf(frame))) keys.push(key)
      }
      actions.groupWorkspaceTabs(keys, picker.moveTabs ?? 'single', picker.groupId, [...selected.values()])
    } else if (picker?.groupId) void change(picker.groupId, targets, picker.replacePaneId)
    else paneActions.create(targets)
    setPicker(undefined)
  })
  const patchParams = useStableCallback((pane: SplitPane, patch: Record<string, string | undefined>) => {
    const { validEntries, invalidKeys } = partitionScreenParamsPatch(patch)
    if (invalidKeys.length) {
      store.pushNotice({ type: 'notification', level: 'warning', title: t('shell.nav.invalidScreenParamTitle'), body: t('shell.nav.invalidScreenParamBody', { key: invalidKeys[0]! }) })
      return
    }
    const apply = <T extends SplitPane>(p: T): T => {
      if (p.id !== pane.id || keyOf(p.target) !== keyOf(pane.target) || (p.target.kind !== 'screen' && p.target.kind !== 'workbench')) return p
      const target = applyRouteParamsPatch(p.target, validEntries)
      if (keyOf(target) !== keyOf(p.target)) {
        if (target.kind === 'screen') actions.openTarget(target)
        return p
      }
      return { ...p, target }
    }
    if (pane.id.startsWith('float:')) setWindows((all) => all.map(apply))
    else if (group) {
      const current = store.getState().splitGroups[group.id]
      if (current) update(current.id, { panes: current.panes.map(apply) })
    }
  })
  const placements = useMemo(() => {
    const map = new Map<string, PanePlacement>()
    for (const [key, pane] of destinations) {
      const { target, id } = pane
      const slot = slots.get(id)
      if (!slot?.isConnected) continue
      const groupId = id.startsWith('float:') ? undefined : group?.id
      const workbench = target.kind === 'conversation' ? () => {
        const frame: RightStageFrame = { kind: 'workbench', conversationId: target.conversationId, tab: 'artifacts' }
        if (groupId) void change(groupId, [frame])
        else actions.openRightWorkbench({ conversationId: target.conversationId })
      } : undefined
      map.set(key, {
        id, target, slot, focus: () => focus(id), workbench,
        close: (opts) => { if (groupId) void change(groupId, [], id, opts?.force); else void closeWindow(pane, opts?.force) },
        setParams: (patch) => patchParams(pane, patch),
        restore: groupId && group?.maximizedId ? () => update(groupId, { maximizedId: undefined }) : undefined,
      })
    }
    return map
  }, [destinations, slots, group, actions, focus, change, closeWindow, patchParams, update])
  const host = useMemo<PaneHost>(() => ({ placements, retained, metadata, returnToPage, setMeta, setGuard: editors.setGuard }), [placements, retained, metadata, returnToPage, setMeta, editors])
  const active = [...placements.values()].find((p) => p.id === interacting && (p.id.startsWith('float:') || group?.focusedId === p.id))
  const current = active ?? (group && [...placements.values()].find((p) => p.id === group.focusedId))
  useIsomorphicLayoutEffect(() => {
    if (!current) return
    return bindPaneShortcutScope(store, current)
  }, [store, current])
  useIsomorphicLayoutEffect(() => {
    const ids = new Set<number>()
    for (const { target } of placements.values()) {
      if ('conversationId' in target && target.conversationId !== undefined) ids.add(target.conversationId)
    }
    const state = store.getState()
    const readingPaneTarget = active?.target.kind === 'conversation' || active?.target.kind === 'screen' ? active.target : null
    const unchanged = state.visiblePaneConversationIds.length === ids.size && state.visiblePaneConversationIds.every((id) => ids.has(id))
    if (!unchanged || state.readingPaneTarget !== readingPaneTarget) store.commitInternal({
      visiblePaneConversationIds: unchanged ? state.visiblePaneConversationIds : [...ids], readingPaneTarget,
    })
  }, [store, placements, active])
  useIsomorphicLayoutEffect(() => () => {
    if (!store.isDisposed()) store.commitInternal({ visiblePaneConversationIds: [], readingPaneTarget: null })
  }, [store])

  const confirmGroup = useStableCallback(async (id: string, checks: Array<() => boolean>) => {
    checks.length = 0
    const snapshot = store.getState().splitGroups[id]
    if (!snapshot) return true
    // Reserve every editor across the entire asynchronous close, including shared windows.
    const keys = snapshot.panes.map(({ target }) => keyOf(target))
    return editors.reserve(keys, async () => {
      for (const pane of snapshot.panes) {
        const check = await prepareRelease(pane, id)
        if (!check) {
          actions.activateWorkspaceTab(`group:${id}`)
          const current = store.getState().splitGroups[id]
          if (current?.panes.some((item) => item.id === pane.id && keyOf(item.target) === keyOf(pane.target))) {
            update(id, { focusedId: pane.id, maximizedId: current.mode === 'single' ? undefined : pane.id })
          }
          return false
        }
        checks.push(check)
      }
      checks.push(() => {
        const latest = store.getState().splitGroups[id]
        return !!latest && latest.panes.length === snapshot.panes.length && latest.panes.every((p, i) => p.id === snapshot.panes[i]?.id && keyOf(p.target) === keys[i])
      })
      return true
    })
  })
  const boundGroups = useRef(new Set<string>())
  useIsomorphicLayoutEffect(() => {
    const next = new Set(openGroups.map((g) => g.id))
    for (const id of next) if (!boundGroups.current.has(id)) {
      const checks: Array<() => boolean> = []
      const guard = Object.assign(() => confirmGroup(id, checks), { canCommit: () => checks.every((check) => check()) })
      store.registerWorkspaceTabCloseGuard(`group:${id}`, guard)
    }
    for (const id of boundGroups.current) if (!next.has(id)) store.registerWorkspaceTabCloseGuard(`group:${id}`, null)
    boundGroups.current = next
  }, [store, openGroups, confirmGroup])
  useIsomorphicLayoutEffect(() => () => {
    for (const id of boundGroups.current) store.registerWorkspaceTabCloseGuard(`group:${id}`, null)
    boundGroups.current.clear()
  }, [store])

  return { paneActions, host, windows, group, joining, setJoining, chooseDestination, picker, setPicker, confirmPick, renameId, setRenameId, keyOf, destinations, metadata,
    update, change, mount, focus, releaseFocus, current, setMode, closeWindow, focusMode }
}

export type PaneWorkspace = ReturnType<typeof usePaneWorkspace>
