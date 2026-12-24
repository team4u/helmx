import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Button,
  DropdownMenuItem,
  DropdownMenuSeparator,
  HelmxIcon,
  ScreenTopbarTrailingContext,
  TabCountButton,
  TabSwitcherDialog,
  type TabStripItem,
  type TabSwitcherDialogLabels,
  type TabSwitcherGroup,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversations,
  useFocusMode,
  useGroupedUi,
  useHelmxSelector,
  useHomeLandingPending,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { isSameResolvedTarget, SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { resolveTabsButtonStatusLight } from './activity-model.js'
import { PaneTargetMenuItems } from './PanePicker.js'
import { isPaneGroupTab, paneLabel, PaneActionsContext, splitPaneTargets, workspacePaneTarget } from './pane-actions.js'
import { formatAltShiftShortcut } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'
import { WorkspaceActivityButton } from './WorkspaceActivityButton.js'
import {
  buildWorkspaceTabGroups,
  resolveBackgroundTabsStatusLight,
  resolveWorkspaceTabGroupedSubtitle,
  resolveWorkspaceTabSubtitle,
  type WorkspaceTabsCatalog,
} from './workspace-tabs-model.js'

export interface MobileWorkspaceTabControlsProps {
  children: ReactNode
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hideTopbarTabCount?: boolean
  portalContainer?: HTMLElement | null
  inlineDialog?: boolean
}

export function MobileWorkspaceTabControls({
  children,
  open: controlledOpen,
  onOpenChange: onOpenChangeProp,
  hideTopbarTabCount = false,
  portalContainer,
  inlineDialog,
}: MobileWorkspaceTabControlsProps): ReactNode {
  const isMobileViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const homeLandingPending = useHomeLandingPending()
  const focusMode = useFocusMode()
  const canShowSwitcher = isMobileViewport && !homeLandingPending
  const showTopbarTabButton = useHelmxSelector((s) => canShowSwitcher && !hideTopbarTabCount && s.workspaceTabs.strip.tabs.length > 0)
  const actions = useStoreActions()
  const { t } = useWebLocale()

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isControlled = controlledOpen !== undefined
  const switcherOpen = isControlled ? controlledOpen : uncontrolledOpen
  const pendingActivityOpenRef = useRef(false)
  const setSwitcherOpen = useCallback(
    (next: boolean) => {
      if (next) pendingActivityOpenRef.current = false
      if (!isControlled) setUncontrolledOpen(next)
      onOpenChangeProp?.(next)
    },
    [isControlled, onOpenChangeProp],
  )
  useEffect(() => {
    if (!canShowSwitcher && switcherOpen) setSwitcherOpen(false)
  }, [canShowSwitcher, switcherOpen, setSwitcherOpen])

  const mobileTabButton = useMemo(
    () => showTopbarTabButton ? <MobileWorkspaceTabCount open={switcherOpen} onOpenChange={setSwitcherOpen} /> : null,
    [showTopbarTabButton, switcherOpen, setSwitcherOpen],
  )
  const topbarTrailing = useMemo<ReactNode>(() => {
    if (!focusMode) return mobileTabButton
    const exitLabel = t('shell.focusMode.exit')
    const exitButton = (
      <Button
        variant="secondary"
        size="sm"
        className="focus-mode-exit-btn"
        icon={<HelmxIcon name="minimize-2" size={13} />}
        aria-label={exitLabel}
        title={t('shell.focusMode.exitWithShortcut', { shortcut: formatAltShiftShortcut('F') })}
        data-testid="focus-mode-exit-btn"
        onClick={() => actions.setFocusMode(false)}
      >
        <span className="pane-action-label">{exitLabel}</span>
      </Button>
    )
    return mobileTabButton === null ? exitButton : <>{exitButton}{mobileTabButton}</>
  }, [focusMode, mobileTabButton, actions, t])

  return (
    <ScreenTopbarTrailingContext.Provider value={topbarTrailing}>
      {children}
      {canShowSwitcher && (
        <MobileWorkspaceTabSwitcher
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
          pendingActivityOpenRef={pendingActivityOpenRef}
          portalContainer={portalContainer}
          inlineDialog={inlineDialog}
        />
      )}
    </ScreenTopbarTrailingContext.Provider>
  )
}

function MobileWorkspaceTabCount({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }): ReactNode {
  const { tabs, activeKey } = useWorkspaceTabs().strip
  const activitySummary = useGlobalActivity()
  const { t } = useWebLocale()
  const status = resolveTabsButtonStatusLight(resolveBackgroundTabsStatusLight(tabs, activeKey), activitySummary)
  const label = t('shell.tabs.mobileSwitcherAria', { count: tabs.length })
  return (
    <TabCountButton
      count={tabs.length}
      statusTone={status?.statusTone}
      statusLabel={status?.statusLabel}
      active={open}
      ariaLabel={label}
      title={label}
      className="mobile-workspace-tab-btn"
      onClick={() => onOpenChange(true)}
    />
  )
}

function MobileWorkspaceTabSwitcher({ open: switcherOpen, onOpenChange: setSwitcherOpen, pendingActivityOpenRef, portalContainer, inlineDialog }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  pendingActivityOpenRef: RefObject<boolean>
  portalContainer?: HTMLElement | null
  inlineDialog?: boolean
}): ReactNode {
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
  const paneActions = useContext(PaneActionsContext)
  const pendingPaneActionRef = useRef<(() => void) | null>(null)
  const pendingCloseKeysRef = useRef<Set<string> | null>(null)
  const { tabs, activeKey } = workspaceTabs.strip
  const tabCount = tabs.length
  const prevSnapRef = useRef({ activeKey, count: tabCount })

  // Dismiss switcher unobstructed when a close-guard veto activates a dirty tab.
  useEffect(() => {
    const prev = prevSnapRef.current
    prevSnapRef.current = { activeKey, count: tabCount }
    if (!switcherOpen) {
      pendingCloseKeysRef.current = null
      return
    }
    if (pendingCloseKeysRef.current?.has(activeKey)) {
      pendingCloseKeysRef.current = null
      setSwitcherOpen(false)
      return
    }
    if (prev.activeKey !== activeKey && prev.count === tabCount && tabs.find((tab) => tab.key === activeKey)?.dirty === true) {
      pendingCloseKeysRef.current = null
      setSwitcherOpen(false)
    }
  }, [switcherOpen, activeKey, tabs, tabCount, setSwitcherOpen])

  const handleCloseTab = useCallback(
    (key: string) => {
      if (tabs.find((tab) => tab.key === key)?.dirty === true && key === activeKey) {
        pendingCloseKeysRef.current = null
        setSwitcherOpen(false)
      } else {
        pendingCloseKeysRef.current = new Set([key])
      }
      actions.closeWorkspaceTab(key)
    },
    [tabs, activeKey, actions, setSwitcherOpen],
  )

  const handleCloseOthers = useCallback(() => {
    pendingCloseKeysRef.current = new Set(tabs.filter((tab) => tab.fixed !== true && tab.key !== activeKey).map((tab) => tab.key))
    actions.closeOtherWorkspaceTabs(activeKey)
  }, [tabs, activeKey, actions])

  const handleCloseGroup = useCallback(
    (groupId: string, itemKeys: ReadonlyArray<string>) => {
      const keySet = new Set(itemKeys)
      pendingCloseKeysRef.current = new Set(tabs.filter((tab) => tab.fixed !== true && keySet.has(tab.key)).map((tab) => tab.key))
      actions.closeWorkspaceTabGroup(groupId)
    },
    [tabs, actions],
  )

  // 「活动」入口与 PC 端同款：先让抽屉完整收起（跳过焦点还原），再打开命令面板「活动」Scope，避免两层弹层叠放或抢输入框焦点。
  const handleOpenActivity = useCallback(() => {
    pendingActivityOpenRef.current = true
    setSwitcherOpen(false)
  }, [pendingActivityOpenRef, setSwitcherOpen])

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      const openActivity = pendingActivityOpenRef.current
      pendingActivityOpenRef.current = false
      const paneAction = pendingPaneActionRef.current
      pendingPaneActionRef.current = null
      if (paneAction !== null) {
        event.preventDefault()
        paneAction()
        return
      }
      if (!openActivity) return
      event.preventDefault()
      actions.setActiveModal({ kind: 'command-palette', initialScope: 'activity' })
    },
    [actions, pendingActivityOpenRef],
  )

  const canReopenClosed = useMemo(() => {
    if (workspaceTabs.recentlyClosed.length === 0) return false
    const openKeys = new Set(tabs.map((tab) => tab.key))
    return workspaceTabs.recentlyClosed.some((e) => !openKeys.has(e.key))
  }, [workspaceTabs.recentlyClosed, tabs])

  const hasClosableOthers = useMemo(() => tabs.some((tab) => tab.fixed !== true && tab.key !== activeKey), [tabs, activeKey])
  const hasClosableAll = useMemo(() => tabs.filter((tab) => tab.fixed !== true).length >= 2, [tabs])

  const subtitleCatalog = useMemo<WorkspaceTabsCatalog>(
    () => ({ conversations, conversationsLoaded: true, plugins, pluginsLoaded: true, groupedUi, profiles, locale, t }),
    [conversations, plugins, groupedUi, profiles, locale, t],
  )

  const getItemSubtitle = useCallback((item: TabStripItem): ReactNode => item.subtitle ?? resolveWorkspaceTabSubtitle(item.key, subtitleCatalog), [subtitleCatalog])
  const getGroupedItemSubtitle = useCallback(
    (item: TabStripItem): ReactNode => item.subtitle ?? resolveWorkspaceTabGroupedSubtitle(item.key, subtitleCatalog),
    [subtitleCatalog],
  )

  const tabGroups = useMemo<TabSwitcherGroup[]>(
    () =>
      buildWorkspaceTabGroups(tabs, subtitleCatalog).map((bucket) => ({
        id: bucket.id,
        label: bucket.label,
        icon: bucket.icon,
        itemKeys: bucket.itemKeys,
        ...(bucket.directoryTarget && !isSameResolvedTarget(primaryTarget, bucket.directoryTarget)
          ? { directoryLabel: t('shell.tabs.directory'), onOpenDirectory: () => actions.openTarget(bucket.directoryTarget!, { history: 'push' }) }
          : {}),
        onCloseGroup: () => handleCloseGroup(bucket.id, bucket.itemKeys),
      })),
    [tabs, subtitleCatalog, primaryTarget, actions, handleCloseGroup, t],
  )

  const switcherLabels = useMemo<TabSwitcherDialogLabels>(
    () => ({
      title: t('shell.tabs.openTabs'),
      close: t('common.close'),
      moreActions: t('shell.tabs.tabActions'),
      closeTab: t('common.close'),
      closeGroup: t('shell.tabs.closeGroup'),
      pin: t('shell.tabs.pin'),
      searchPlaceholder: t('shell.tabs.searchPlaceholder'),
      emptyText: t('shell.tabs.emptyTabs'),
      noResultsText: t('shell.tabs.noMatchingTabs'),
    }),
    [t],
  )

  // 顶栏视觉极简：左侧仅活动入口（标题对读屏保留），右侧只剩动作菜单与关闭；新建话题走底栏「新建」。
  const leadingActions = useMemo<ReactNode>(() => <WorkspaceActivityButton onOpen={handleOpenActivity} />, [handleOpenActivity])

  const activeTabItem = useMemo(() => tabs.find((tab) => tab.key === activeKey), [tabs, activeKey])
  const groupActive = isPaneGroupTab(activeKey)
  const activeGroup = groupActive ? paneActions?.groups.find((group) => `group:${group.id}` === activeKey) : undefined
  const paneTarget = workspacePaneTarget(workspaceTabs, activeKey)
  const primaryConversationId = primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined
  const convertTargets = useMemo(
    () => paneActions && rightOpen ? splitPaneTargets(workspaceTabs, rightStage, groupedUi.screens, primaryConversationId) : [],
    [paneActions, rightOpen, workspaceTabs, rightStage, groupedUi.screens, primaryConversationId],
  )
  const canMoveActiveToRight = !groupActive && activeTabItem !== undefined && activeTabItem.fixed !== true && tabCount > 1
  const canExpandCollapsedRight = !groupActive && !rightOpen && rightStage.tabs.length > 0

  const menuItems = useMemo<ReactNode>(() => {
    const hasBatchClose = hasClosableOthers || hasClosableAll
    if (!focusMode && !canExpandCollapsedRight && !canMoveActiveToRight && !canReopenClosed && !hasBatchClose && !paneActions) return undefined
    const closeAnd = (fn: () => void) => () => {
      setSwitcherOpen(false)
      fn()
    }
    const afterSwitcher = (fn: () => void) => {
      pendingPaneActionRef.current = fn
      setSwitcherOpen(false)
    }
    return (
      <>
        {paneActions && paneTarget && <PaneTargetMenuItems actions={paneActions} target={paneTarget} onAction={afterSwitcher} />}
        {paneActions && !paneTarget && (
          <DropdownMenuItem icon={activeGroup ? 'plus' : 'layout-grid'} onSelect={() => afterSwitcher(() => paneActions.pick([], activeGroup?.id))}>
            {paneLabel(locale, activeGroup ? 'add' : 'chooseTabs')}
          </DropdownMenuItem>
        )}
        {paneActions && convertTargets.length >= 2 && (
          <DropdownMenuItem icon="columns" onSelect={() => afterSwitcher(() => paneActions.create(convertTargets))}>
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
  }, [focusMode, canExpandCollapsedRight, canMoveActiveToRight, canReopenClosed, hasClosableOthers, hasClosableAll, actions, handleCloseOthers, rightStage.tabs.length, setSwitcherOpen, t, locale, paneActions, paneTarget, convertTargets, activeGroup])

  return (
    <TabSwitcherDialog
      open={switcherOpen}
      onOpenChange={setSwitcherOpen}
      title={t('shell.tabs.openTabs')}
      items={tabs}
      activeKey={activeKey}
      onActivate={actions.activateWorkspaceTab}
      onClose={handleCloseTab}
      onPin={actions.pinWorkspaceTab}
      leadingActions={leadingActions}
      hideTitle
      menuItems={menuItems}
      groups={tabGroups}
      groupThreshold={4}
      getItemSubtitle={getItemSubtitle}
      getGroupedItemSubtitle={getGroupedItemSubtitle}
      searchThreshold={6}
      labels={switcherLabels}
      inline={inlineDialog}
      portalContainer={portalContainer}
      onCloseAutoFocus={handleCloseAutoFocus}
      className="mobile-workspace-tab-switcher"
    />
  )
}
