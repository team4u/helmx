import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
  type TabSwitcherModeTab,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversations,
  useFocusMode,
  useGroupedUi,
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
import { resolveTabsButtonStatusLight, type GlobalActivityItem } from './activity-model.js'
import { GlobalActivityList } from './GlobalActivityList.js'
import { formatAltShiftShortcut, type HelmxShortcutDetail } from './shortcuts-model.js'
import { useGlobalActivity } from './use-global-activity.js'
import {
  buildWorkspaceTabGroups,
  resolveBackgroundTabsStatusLight,
  resolvePrimaryNewTopicProfileId,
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
  onCloseAutoFocus?: (event: Event) => void
  inlineDialog?: boolean
}

export function MobileWorkspaceTabControls({
  children,
  open: controlledOpen,
  onOpenChange: onOpenChangeProp,
  hideTopbarTabCount = false,
  portalContainer,
  onCloseAutoFocus,
  inlineDialog,
}: MobileWorkspaceTabControlsProps): ReactNode {
  const isMobileViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const homeLandingPending = useHomeLandingPending()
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
  const { summary: activitySummary, openActivityItem } = useGlobalActivity()

  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const [activeMode, setActiveMode] = useState<'tabs' | 'activity'>('tabs')
  const isControlled = controlledOpen !== undefined
  const switcherOpen = isControlled ? controlledOpen : uncontrolledOpen
  const setSwitcherOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) setUncontrolledOpen(next)
      onOpenChangeProp?.(next)
    },
    [isControlled, onOpenChangeProp],
  )
  const prevOpenRef = useRef(switcherOpen)
  const explicitModeRef = useRef<'tabs' | 'activity' | null>(null)
  const pendingCloseKeysRef = useRef<Set<string> | null>(null)
  const { tabs, activeKey } = workspaceTabs.strip
  const tabCount = tabs.length
  const activityCount = activitySummary.counts.total
  const prevSnapRef = useRef({ activeKey, count: tabCount })
  const canShowSwitcher = isMobileViewport && !homeLandingPending
  const showTopbarTabButton = canShowSwitcher && !hideTopbarTabCount && tabCount > 0

  useEffect(() => {
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = switcherOpen
    if (!wasOpen && switcherOpen) {
      const explicit = explicitModeRef.current
      explicitModeRef.current = null
      setActiveMode(explicit ?? (tabCount === 0 && activityCount > 0 ? 'activity' : 'tabs'))
    } else if (wasOpen && !switcherOpen) {
      explicitModeRef.current = null
      setActiveMode('tabs')
    }
  }, [switcherOpen, tabCount, activityCount])

  useEffect(() => {
    if (!canShowSwitcher || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      if ((event as CustomEvent<HelmxShortcutDetail>).detail?.action !== 'toggle-activity') return
      event.preventDefault()
      if (switcherOpen && activeMode === 'activity') {
        setSwitcherOpen(false)
      } else {
        explicitModeRef.current = 'activity'
        setActiveMode('activity')
        setSwitcherOpen(true)
      }
    }
    window.addEventListener('helmx:shortcut', onShortcut)
    return () => window.removeEventListener('helmx:shortcut', onShortcut)
  }, [canShowSwitcher, switcherOpen, activeMode, setSwitcherOpen])

  useEffect(() => {
    if (!canShowSwitcher && switcherOpen) {
      pendingCloseKeysRef.current = null
      setSwitcherOpen(false)
    }
  }, [canShowSwitcher, switcherOpen, setSwitcherOpen])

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

  const backgroundStatus = useMemo(
    () => (showTopbarTabButton ? resolveTabsButtonStatusLight(resolveBackgroundTabsStatusLight(tabs, activeKey), activitySummary) : null),
    [showTopbarTabButton, tabs, activeKey, activitySummary],
  )

  const handleSelectActivityItem = useCallback(
    (item: GlobalActivityItem) => {
      setSwitcherOpen(false)
      openActivityItem(item)
    },
    [setSwitcherOpen, openActivityItem],
  )

  const newTopicProfileId = useMemo(
    () => resolvePrimaryNewTopicProfileId({ primaryTarget, conversations, profiles, plugins }),
    [primaryTarget, conversations, profiles, plugins],
  )

  const handleNewTopic = useCallback(() => {
    if (newTopicProfileId === null) return
    setSwitcherOpen(false)
    openStandbyWithFocus({ panel: 'primary', profileId: newTopicProfileId }, () => {
      actions.openTarget({ kind: 'agent', profileId: newTopicProfileId }, { history: 'push' })
    })
  }, [newTopicProfileId, actions, setSwitcherOpen])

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

  const mobileTabButton = useMemo<ReactNode>(() => {
    if (!showTopbarTabButton) return null
    const ariaLabel = t('shell.tabs.mobileSwitcherAria', { count: tabCount })
    return (
      <TabCountButton
        count={tabCount}
        statusTone={backgroundStatus?.statusTone}
        statusLabel={backgroundStatus?.statusLabel}
        active={switcherOpen}
        ariaLabel={ariaLabel}
        title={ariaLabel}
        className="mobile-workspace-tab-btn"
        onClick={() => setSwitcherOpen(true)}
      />
    )
  }, [showTopbarTabButton, tabCount, backgroundStatus, switcherOpen, setSwitcherOpen, t])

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

  const switcherLabels = useMemo<TabSwitcherDialogLabels>(
    () => ({
      title: t('shell.tabs.switcherTitle'),
      close: t('shell.tabs.close'),
      moreActions: t('shell.tabs.tabActions'),
      closeTab: t('shell.tabs.close'),
      closeGroup: t('shell.tabs.closeGroup'),
      pin: t('shell.tabs.pin'),
      searchPlaceholder: t('shell.tabs.searchPlaceholder'),
      emptyText: t('shell.tabs.emptyTabs'),
      noResultsText: t('shell.tabs.noMatchingTabs'),
      modesAriaLabel: t('shell.tabs.modesAria'),
    }),
    [t],
  )

  const switcherModes = useMemo<ReadonlyArray<TabSwitcherModeTab>>(
    () => [
      { id: 'tabs', label: t('shell.tabs.modeTabs'), count: tabCount },
      {
        id: 'activity',
        label: t('shell.tabs.modeActivity'),
        count: activityCount,
        ...(activitySummary.highestTone !== null ? { statusTone: activitySummary.highestTone, statusLabel: activitySummary.summaryText } : {}),
      },
    ],
    [t, tabCount, activityCount, activitySummary.highestTone, activitySummary.summaryText],
  )

  const headerActions = useMemo<ReactNode>(
    () =>
      newTopicProfileId !== null ? (
        <Button
          variant="secondary"
          size="sm"
          icon={<HelmxIcon name="plus" size={13} />}
          className="mobile-tab-switcher-new-topic"
          aria-label={t('shell.tabs.newTopic')}
          title={t('shell.tabs.newTopic')}
          onClick={handleNewTopic}
        >
          <span className="pane-action-label">{t('shell.tabs.newTopic')}</span>
        </Button>
      ) : undefined,
    [newTopicProfileId, handleNewTopic, t],
  )

  const activeTabItem = useMemo(() => tabs.find((tab) => tab.key === activeKey), [tabs, activeKey])
  const canMoveActiveToRight = activeTabItem !== undefined && activeTabItem.fixed !== true && tabCount > 1
  const canExpandCollapsedRight = !rightOpen && rightStage.tabs.length > 0

  const menuItems = useMemo<ReactNode>(() => {
    const hasBatchClose = hasClosableOthers || hasClosableAll
    if (!focusMode && !canExpandCollapsedRight && !canMoveActiveToRight && !canReopenClosed && !hasBatchClose) return undefined
    const closeAnd = (fn: () => void) => () => {
      setSwitcherOpen(false)
      fn()
    }
    return (
      <>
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
  }, [focusMode, canExpandCollapsedRight, canMoveActiveToRight, canReopenClosed, hasClosableOthers, hasClosableAll, actions, handleCloseOthers, rightStage.tabs.length, setSwitcherOpen, t])

  return (
    <ScreenTopbarTrailingContext.Provider value={topbarTrailing}>
      {children}
      {canShowSwitcher && (
        <TabSwitcherDialog
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
          title={t('shell.tabs.switcherTitle')}
          modes={switcherModes}
          activeMode={activeMode}
          onModeChange={(modeId) => setActiveMode(modeId === 'activity' ? 'activity' : 'tabs')}
          customBody={
            activeMode === 'activity' ? (
              <GlobalActivityList summary={activitySummary} onSelectItem={handleSelectActivityItem} allowSplit={false} autoFocusSearch={false} />
            ) : undefined
          }
          items={tabs}
          activeKey={activeKey}
          onActivate={actions.activateWorkspaceTab}
          onClose={handleCloseTab}
          onPin={actions.pinWorkspaceTab}
          headerActions={activeMode === 'activity' ? undefined : headerActions}
          menuItems={activeMode === 'activity' ? undefined : menuItems}
          groups={tabGroups}
          groupThreshold={4}
          getItemSubtitle={getItemSubtitle}
          getGroupedItemSubtitle={getGroupedItemSubtitle}
          searchThreshold={6}
          labels={switcherLabels}
          inline={inlineDialog}
          portalContainer={portalContainer}
          onCloseAutoFocus={onCloseAutoFocus}
          className="mobile-workspace-tab-switcher"
        />
      )}
    </ScreenTopbarTrailingContext.Provider>
  )
}
