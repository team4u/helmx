import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useIsomorphicLayoutEffect, useModalWindowRegistry, type ModalWindowMode, type ScreenTabMetaUpdate } from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { bindPaneShortcutScope } from '../lib/pane-shortcuts.js'
import { type RightStageFrame } from '../lib/right-stage-model.js'
import { applyRouteParamsPatch, partitionScreenParamsPatch } from '../lib/space-navigation.js'
import { newPaneId, type SplitGroup, type SplitPane } from '../lib/split-group-model.js'
import { useFocusMode, useGroupedUi, useHelmxExternalStore, useHelmxSelector, usePrimaryTarget, useStoreActions, useWorkspaceTabs } from '../lib/store-context.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { supportsMiniTask } from './mini-task-model.js'
import { isPaneTarget, type PaneActions } from './pane-actions.js'
import type { PaneHost, PanePlacement } from './pane-host.js'
import { changeMembers, PaneEditors, paneObjectKey } from './pane-operations.js'
import { isRightStageFramePruned } from './workspace-tabs-model.js'

interface FloatingPage extends SplitPane { mode: ModalWindowMode }
interface Picker { initial: readonly RightStageFrame[]; groupId?: string; replacePaneId?: string }

export function usePaneWorkspace() {
  const store = useHelmxExternalStore()!
  const actions = useStoreActions()
  const registry = useModalWindowRegistry()
  const { locale, t } = useWebLocale()
  const groupedUi = useGroupedUi()
  const { screens } = groupedUi
  const primary = usePrimaryTarget()
  const focusMode = useFocusMode()
  const groups = useHelmxSelector((s) => s.splitGroups)
  const workspace = useWorkspaceTabs()
  const group = primary.kind === 'group' ? groups[primary.groupId] : undefined
  const [windows, setWindows] = useState<readonly FloatingPage[]>([])
  const [picker, setPicker] = useState<Picker>()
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
    if (group) for (const pane of group.panes) byKey.set(keyOf(pane.target), pane)
    if (!focusMode) for (const win of windows) {
      if (win.mode !== 'minimized' && win.mode !== 'mini') byKey.set(keyOf(win.target), win)
    }
    return byKey
  }, [group, windows, keyOf, focusMode])
  const retained = useMemo(() => new Set([...openGroups.flatMap((g) => g.panes), ...windows].map((p) => keyOf(p.target))), [openGroups, windows, keyOf])
  const setMeta = useCallback((key: string, value: ScreenTabMetaUpdate | null) => {
    const previous = editors.metadata.get(key)
    if (!value && !previous) return
    if (previous && value && previous.dirty === value.dirty && previous.title === value.title && previous.icon === value.icon && previous.statusTone === value.statusTone) return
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
  const update = useStableCallback((groupId: string, patch: Partial<SplitGroup>) => {
    const current = store.getState().splitGroups[groupId]
    if (current) actions.updateSplitGroup({ ...current, ...patch })
  })
  const focus = useStableCallback((id: string) => {
    setInteracting(id)
    if (group && group.focusedId !== id && group.panes.some((pane) => pane.id === id)) update(group.id, { focusedId: id })
  })
  const releaseFocus = useCallback(() => setInteracting(undefined), [])
  useIsomorphicLayoutEffect(() => { releaseFocus() }, [primary.kind === 'group' ? primary.groupId : primary.kind, focusMode, releaseFocus])

  const canMini = useCallback((target: RightStageFrame) => supportsMiniTask(target, screens), [screens])
  const float = useStableCallback((target: RightStageFrame, mini = false) => {
    if (!isPaneTarget(target)) return
    const existing = windows.find((w) => keyOf(w.target) === keyOf(target))
    const mode = mini && canMini(target) ? 'mini' : 'floating'
    if (existing) { registry?.setMode(existing.id, mode); return }
    const id = `float:${newPaneId()}`
    setWindows((list) => [...list, { id, mode, target }])
  })
  const returnToPage = useStableCallback((key: string) => {
    const win = windows.find((w) => keyOf(w.target) === key)
    if (win) registry?.setMode(win.id, 'minimized')
  })
  const setMode = useCallback((id: string, mode: ModalWindowMode) => {
    setWindows((list) => list.some((w) => w.id === id && w.mode !== mode) ? list.map((w) => w.id === id ? { ...w, mode } : w) : list)
    if (mode === 'mini' || mode === 'minimized') setInteracting((active) => active === id ? undefined : active)
  }, [])
  const canRelease = useStableCallback(async (pane: SplitPane, groupId?: string) => {
    const key = keyOf(pane.target)
    const state = store.getState()
    if (windows.some((w) => w.id !== pane.id && keyOf(w.target) === key)) return true
    for (const tab of state.workspaceTabs.strip.tabs) {
      if (tab.key === key) return true
      if (!tab.key.startsWith('group:') || tab.key === `group:${groupId}`) continue
      if (state.splitGroups[tab.key.slice(6)]?.panes.some((p) => keyOf(p.target) === key)) return true
    }
    if (editors.metadata.get(key)?.dirty && !editors.guards.has(key)) {
      store.pushNotice({ type: 'notification', level: 'warning', title: t('shell.split.swapBlockedDirtyTitle'), body: t('shell.split.swapBlockedDirtyBody') })
      return false
    }
    return editors.confirm(key)
  })
  const closeWindow = useStableCallback(async (win: SplitPane, force = false) => {
    if (!force && !await canRelease(win)) { registry?.restore(win.id); return }
    setWindows((list) => list.filter((w) => w.id !== win.id || w.target !== win.target))
  })
  const change = useStableCallback(async (groupId: string, additions: readonly RightStageFrame[], removeId?: string, force = false) => {
    const current = store.getState().splitGroups[groupId]
    if (!current) return
    const removed = current.panes.find((p) => p.id === removeId)
    const next = changeMembers(current, additions.filter(isPaneTarget), removeId, screens)
    if (!force && removed && !next.panes.some((p) => p.id === removeId)) {
      if (!await canRelease(removed, groupId)) return
      const after = store.getState().splitGroups[groupId]
      if (!after || !after.panes.some((p) => p.id === removed.id && p.target === removed.target)) return
      if (after !== current) { actions.updateSplitGroup(changeMembers(after, additions, removeId, screens)); return }
    }
    actions.updateSplitGroup(next)
  })
  const paneActions = useMemo<PaneActions>(() => ({
    create: (targets) => actions.createSplitGroup(targets.filter(isPaneTarget)),
    pick: (initial, groupId, replacePaneId) => setPicker({ initial, groupId, replacePaneId }),
    groups: openGroups.map(({ id, title }) => ({ id, title })),
    add: (id, target) => { void change(id, [target]); actions.activateWorkspaceTab(`group:${id}`) },
    float, canMini,
  }), [actions, openGroups, change, float, canMini])
  const confirmPick = useStableCallback((targets: readonly RightStageFrame[]) => {
    if (picker?.groupId) void change(picker.groupId, targets, picker.replacePaneId)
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
      if (!slot) continue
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
  const host = useMemo<PaneHost>(() => ({ placements, retained, returnToPage, setMeta, setGuard: editors.setGuard }), [placements, retained, returnToPage, setMeta, editors])
  const active = [...placements.values()].find((p) => p.id === interacting)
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

  const confirmGroup = useStableCallback(async (id: string) => {
    const snapshot = store.getState().splitGroups[id]
    if (!snapshot) return true
    for (const pane of snapshot.panes) {
      if (!await canRelease(pane, id)) {
        actions.activateWorkspaceTab(`group:${id}`)
        update(id, { focusedId: pane.id, maximizedId: pane.id })
        return false
      }
    }
    const latest = store.getState().splitGroups[id]
    return !!latest && latest.panes.length === snapshot.panes.length && latest.panes.every((p, i) => p.id === snapshot.panes[i]?.id && keyOf(p.target) === keyOf(snapshot.panes[i]!.target))
  })
  const boundGroups = useRef(new Set<string>())
  useIsomorphicLayoutEffect(() => {
    const next = new Set(openGroups.map((g) => g.id))
    for (const id of next) if (!boundGroups.current.has(id)) store.registerWorkspaceTabCloseGuard(`group:${id}`, () => confirmGroup(id))
    for (const id of boundGroups.current) if (!next.has(id)) store.registerWorkspaceTabCloseGuard(`group:${id}`, null)
    boundGroups.current = next
  }, [store, openGroups, confirmGroup])
  useIsomorphicLayoutEffect(() => () => {
    for (const id of boundGroups.current) store.registerWorkspaceTabCloseGuard(`group:${id}`, null)
    boundGroups.current.clear()
  }, [store])

  const live = useHelmxSelector((s) => s.live.conversations)
  const plugins = useHelmxSelector((s) => s.live.plugins)
  useEffect(() => {
    if (!windows.length) return
    const catalog = { conversations: live, conversationsLoaded: true, plugins, pluginsLoaded: true, groupedUi, profiles: [], locale, t }
    const keep = windows.filter((w) => !isRightStageFramePruned(w.target, catalog))
    if (keep.length !== windows.length) setWindows(keep)
  }, [live, plugins, groupedUi, windows, locale, t])

  return { paneActions, host, windows, group, picker, setPicker, confirmPick, renameId, setRenameId, keyOf, destinations, metadata,
    update, change, mount, focus, releaseFocus, current, setMode, closeWindow, focusMode }
}

export type PaneWorkspace = ReturnType<typeof usePaneWorkspace>
