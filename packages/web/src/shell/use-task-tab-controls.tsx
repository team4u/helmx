import { useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { DropdownMenuItem, DropdownMenuSeparator, type TabStripItem, type TabSwitcherGroup } from '@helmx/ui'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversations,
  useFocusMode,
  useGroupedUi,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { isSameResolvedTarget } from '../lib/types.js'
import { PaneTargetMenuItems } from './PanePicker.js'
import { type PaneActions, isPaneGroupTab, paneLabel, PaneActionsContext, splitPaneTargets, workspacePaneTarget } from './pane-actions.js'
import {
  buildWorkspaceTabGroups,
  resolveWorkspaceTabGroupedSubtitle,
  resolveWorkspaceTabSubtitle,
  type WorkspaceTabsCatalog,
} from './workspace-tabs-model.js'

export function useTaskTabControls({ onClose, afterClose, onPick }: {
  onPick?: PaneActions['pick']
  onClose: () => void
  afterClose: (run: () => void) => void
}): {
  groups: TabSwitcherGroup[]
  menuItems: ReactNode
  closeTab: (key: string) => void
  subtitle: (item: TabStripItem, grouped: boolean) => ReactNode
} {
  const focusMode = useFocusMode()
  const { primaryTarget, rightOpen } = useLocationTargets()
  const rightStage = useRightStage()
  const workspaceTabs = useWorkspaceTabs()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles } = useProfilesSlice()
  const actions = useStoreActions()
  const { locale, t } = useWebLocale()
  const narrow = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const available = useContext(PaneActionsContext)
  const paneActions = narrow ? null : available
  const pendingCloseKeysRef = useRef<Set<string> | null>(null)
  const { tabs, activeKey } = workspaceTabs.strip
  const tabCount = tabs.length
  const prevSnapRef = useRef({ activeKey, count: tabCount })

  // Dismiss switcher unobstructed when a close-guard veto activates a dirty tab.
  useEffect(() => {
    const prev = prevSnapRef.current
    prevSnapRef.current = { activeKey, count: tabCount }
    if (pendingCloseKeysRef.current?.has(activeKey)) {
      pendingCloseKeysRef.current = null
      onClose()
      return
    }
    if (prev.activeKey !== activeKey && prev.count === tabCount && tabs.find((tab) => tab.key === activeKey)?.dirty === true) {
      pendingCloseKeysRef.current = null
      onClose()
    }
  }, [activeKey, tabs, tabCount, onClose])

  const prepareClose = useCallback((keys: readonly string[]) => {
    const pending = new Set(keys)
    if (pending.has(activeKey) && tabs.some((tab) => tab.key === activeKey && tab.dirty)) {
      pendingCloseKeysRef.current = null
      onClose()
      return
    }
    pendingCloseKeysRef.current = pending
  }, [tabs, activeKey, onClose])

  const closeTab = useCallback((key: string) => {
    prepareClose([key])
    actions.closeWorkspaceTab(key)
  }, [prepareClose, actions])

  const closableKeys = useMemo(() => tabs.filter((tab) => !tab.fixed).map((tab) => tab.key), [tabs])
  const otherKeys = useMemo(() => closableKeys.filter((key) => key !== activeKey), [closableKeys, activeKey])
  const handleCloseOthers = useCallback(() => {
    prepareClose(otherKeys)
    actions.closeOtherWorkspaceTabs(activeKey)
  }, [prepareClose, otherKeys, activeKey, actions])

  const canReopenClosed = useMemo(() => {
    if (workspaceTabs.recentlyClosed.length === 0) return false
    const openKeys = new Set(tabs.map((tab) => tab.key))
    return workspaceTabs.recentlyClosed.some((e) => !openKeys.has(e.key))
  }, [workspaceTabs.recentlyClosed, tabs])

  const hasClosableOthers = otherKeys.length > 0
  const hasClosableAll = closableKeys.length >= 2

  const subtitleCatalog = useMemo<WorkspaceTabsCatalog>(
    () => ({ conversations, conversationsLoaded: true, plugins, pluginsLoaded: true, groupedUi, profiles, locale, t }),
    [conversations, plugins, groupedUi, profiles, locale, t],
  )

  const subtitle = useCallback((item: TabStripItem, grouped: boolean) => {
    const resolve = grouped ? resolveWorkspaceTabGroupedSubtitle : resolveWorkspaceTabSubtitle
    return item.subtitle ?? resolve(item.key, subtitleCatalog)
  }, [subtitleCatalog])

  const groups = useMemo<TabSwitcherGroup[]>(() => {
    const closable = new Set(closableKeys)
    return buildWorkspaceTabGroups(tabs, subtitleCatalog).map(({ id, label, icon, itemKeys, directoryTarget }) => ({
      id,
      label,
      icon,
      itemKeys,
      ...(directoryTarget && !isSameResolvedTarget(primaryTarget, directoryTarget)
        ? {
            directoryLabel: t('shell.tabs.directory'),
            onOpenDirectory: () => {
              actions.openTarget(directoryTarget, { history: 'push' })
              onClose()
            },
          }
        : {}),
      onCloseGroup: () => {
        prepareClose(itemKeys.filter((key) => closable.has(key)))
        actions.closeWorkspaceTabGroup(id)
      },
    }))
  }, [tabs, subtitleCatalog, primaryTarget, actions, prepareClose, closableKeys, onClose, t])

  const activeTabItem = useMemo(() => tabs.find((tab) => tab.key === activeKey), [tabs, activeKey])
  const groupActive = isPaneGroupTab(activeKey)
  const activeGroup = groupActive ? paneActions?.groups.find((group) => `group:${group.id}` === activeKey) : undefined
  const paneTarget = workspacePaneTarget(workspaceTabs, activeKey)
  const primaryConversationId = primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined
  const convertTargets = useMemo(
    () => paneActions && rightOpen ? splitPaneTargets(workspaceTabs, rightStage, groupedUi.screens, primaryConversationId) : [],
    [paneActions, rightOpen, workspaceTabs, rightStage, groupedUi.screens, primaryConversationId],
  )
  const canMoveActiveToRight = !narrow && !groupActive && activeTabItem !== undefined && activeTabItem.fixed !== true && tabCount > 1
  const canExpandCollapsedRight = !narrow && !groupActive && !rightOpen && rightStage.tabs.length > 0

  const menuItems = useMemo<ReactNode>(() => {
    const hasBatchClose = hasClosableOthers || hasClosableAll
    if (!focusMode && !canExpandCollapsedRight && !canMoveActiveToRight && !canReopenClosed && !hasBatchClose && !paneActions) return undefined
    const closeAnd = (fn: () => void) => () => {
      onClose()
      fn()
    }
    return (
      <>
        {paneActions && paneTarget && <PaneTargetMenuItems actions={paneActions} target={paneTarget} onAction={afterClose} onPick={onPick} />}
        {paneActions && !paneTarget && (
          <DropdownMenuItem icon={activeGroup ? 'plus' : 'layout-grid'} onSelect={() => (onPick ?? paneActions.pick)([], activeGroup?.id)}>
            {paneLabel(locale, activeGroup ? 'add' : 'chooseTabs')}
          </DropdownMenuItem>
        )}
        {paneActions && convertTargets.length >= 2 && (
          <DropdownMenuItem icon="columns" onSelect={() => afterClose(() => paneActions.create(convertTargets))}>
            {paneLabel(locale, 'convert')}
          </DropdownMenuItem>
        )}
        {focusMode && <DropdownMenuItem icon="minimize-2" onSelect={closeAnd(actions.toggleFocusMode)}>{t('shell.focusMode.exit')}</DropdownMenuItem>}
        {canExpandCollapsedRight && (
          <DropdownMenuItem icon="panel-right-open" onSelect={closeAnd(actions.expandRightStage)}>
            {t('shell.split.expandRight', { count: rightStage.tabs.length })}
          </DropdownMenuItem>
        )}
        {canMoveActiveToRight && (
          <DropdownMenuItem icon="panel-right" onSelect={closeAnd(() => actions.moveWorkspaceTabToRightStage())}>
            {t('shell.tabs.moveToRightSplit')}
          </DropdownMenuItem>
        )}
        {canReopenClosed && (
          <DropdownMenuItem icon="rotate-ccw" onSelect={closeAnd(actions.reopenLastClosedWorkspaceTab)}>
            {t('shell.tabs.reopenClosed')}
          </DropdownMenuItem>
        )}
        {hasBatchClose && <DropdownMenuSeparator />}
        {hasClosableOthers && <DropdownMenuItem onSelect={handleCloseOthers}>{t('shell.tabs.closeOthers')}</DropdownMenuItem>}
        {hasClosableAll && <DropdownMenuItem onSelect={closeAnd(actions.closeAllWorkspaceTabs)}>{t('shell.tabs.closeAll')}</DropdownMenuItem>}
      </>
    )
  }, [focusMode, canExpandCollapsedRight, canMoveActiveToRight, canReopenClosed, hasClosableOthers, hasClosableAll, actions, handleCloseOthers, rightStage.tabs.length, afterClose, onPick, onClose, t, locale, paneActions, paneTarget, convertTargets, activeGroup])

  return { groups, menuItems, closeTab, subtitle }
}
