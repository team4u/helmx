/**
 * Mobile workspace tab controls (`MobileWorkspaceTabControls`):
 * - Active only on narrow/mobile viewports (`<= 860px`) when `!homeLandingPending` and at
 *   least one workspace tab is open;
 * - Injects `@helmx/ui`'s browser-style `[N]` `<TabCountButton>` via
 *   `ScreenTopbarTrailingContext.Provider` once around the primary pane content so every
 *   primary `ScreenFrame`, `ConversationPaneActions` (`!isSplit`), and `AgentStandbyPane`
 *   (`!isSplit`) renders it automatically without prop-drilling or leaking into split panes;
 * - Mounts a single `<TabSwitcherDialog>` with stable `strip.tabs` ordering (and
 *   canonical category grouping when `>= 4` tabs span `>= 2` groups), background
 *   highest-priority `StatusLight`, `>= 6` search without mobile `autoFocus`,
 *   `+ New Topic`, `Reopen last closed`, `Close others`, and `Close all`.
 */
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
import {
  resolveTabsButtonStatusLight,
  type GlobalActivityItem,
} from './activity-model.js'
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
  /** Optional controlled open state for host-level gesture coordination. */
  open?: boolean
  /** Controlled open state change callback. */
  onOpenChange?: (open: boolean) => void
  /** Hide the injected topbar `[N]` button when the mobile bottom bar surfaces tab count. */
  hideTopbarTabCount?: boolean
  /** Optional portal mount container (e.g. host shell so swipe-to-close bubbles cleanly). */
  portalContainer?: HTMLElement | null
  /** Optional Radix close-focus hook forwarded to `<TabSwitcherDialog>`. */
  onCloseAutoFocus?: (event: Event) => void
  /** Optional override for inline dialog rendering in DOM unit tests. */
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
  const {
    openTarget,
    activateWorkspaceTab,
    pinWorkspaceTab,
    closeWorkspaceTab,
    closeOtherWorkspaceTabs,
    closeAllWorkspaceTabs,
    closeWorkspaceTabGroup,
    reopenLastClosedWorkspaceTab,
    moveWorkspaceTabToRightStage,
    expandRightStage,
    setFocusMode,
    toggleFocusMode,
  } = useStoreActions()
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
  const prevSwitcherOpenRef = useRef(switcherOpen)
  const explicitModeOnOpenRef = useRef<'tabs' | 'activity' | null>(null)
  const pendingCloseKeysRef = useRef<Set<string> | null>(null)
  const prevSwitcherSnapRef = useRef<{ activeKey: string; count: number }>({
    activeKey: workspaceTabs.strip.activeKey,
    count: workspaceTabs.strip.tabs.length,
  })

  const tabCount = workspaceTabs.strip.tabs.length
  const activityCount = activitySummary.counts.total
  const canShowSwitcher = isMobileViewport && !homeLandingPending
  const showTopbarTabButton = canShowSwitcher && !hideTopbarTabCount && tabCount > 0

  useEffect(() => {
    const wasOpen = prevSwitcherOpenRef.current
    prevSwitcherOpenRef.current = switcherOpen
    if (!wasOpen && switcherOpen) {
      const explicit = explicitModeOnOpenRef.current
      explicitModeOnOpenRef.current = null
      if (explicit !== null) {
        setActiveMode(explicit)
      } else {
        setActiveMode(tabCount === 0 && activityCount > 0 ? 'activity' : 'tabs')
      }
    } else if (wasOpen && !switcherOpen) {
      explicitModeOnOpenRef.current = null
      setActiveMode('tabs')
    }
  }, [switcherOpen, tabCount, activityCount])

  useEffect(() => {
    if (!canShowSwitcher || typeof window === 'undefined') return
    const onShortcut = (event: Event): void => {
      const detail = (event as CustomEvent<HelmxShortcutDetail>).detail
      if (detail?.action !== 'toggle-activity') return
      event.preventDefault()
      if (switcherOpen && activeMode === 'activity') {
        setSwitcherOpen(false)
      } else {
        explicitModeOnOpenRef.current = 'activity'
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

  // Dismiss the tab switcher unobstructed when a close-guard veto activates a dirty tab
  // (single close or Close others) so its <ConfirmDialog> renders cleanly without overlay clash.
  useEffect(() => {
    const activeKey = workspaceTabs.strip.activeKey
    const prev = prevSwitcherSnapRef.current
    prevSwitcherSnapRef.current = { activeKey, count: tabCount }
    if (!switcherOpen) {
      pendingCloseKeysRef.current = null
      return
    }
    const pending = pendingCloseKeysRef.current
    if (pending !== null && pending.has(activeKey)) {
      pendingCloseKeysRef.current = null
      setSwitcherOpen(false)
      return
    }
    const activeTab = workspaceTabs.strip.tabs.find((tab) => tab.key === activeKey)
    if (prev.activeKey !== activeKey && prev.count === tabCount && activeTab?.dirty === true) {
      pendingCloseKeysRef.current = null
      setSwitcherOpen(false)
    }
  }, [switcherOpen, workspaceTabs.strip.activeKey, workspaceTabs.strip.tabs, tabCount, setSwitcherOpen])

  const handleSwitcherCloseTab = useCallback(
    (key: string) => {
      const targetTab = workspaceTabs.strip.tabs.find((tab) => tab.key === key)
      if (targetTab?.dirty === true && key === workspaceTabs.strip.activeKey) {
        pendingCloseKeysRef.current = null
        setSwitcherOpen(false)
      } else {
        pendingCloseKeysRef.current = new Set([key])
      }
      closeWorkspaceTab(key)
    },
    [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, closeWorkspaceTab, setSwitcherOpen],
  )

  const handleSwitcherCloseOthers = useCallback(() => {
    const keepKey = workspaceTabs.strip.activeKey
    pendingCloseKeysRef.current = new Set(
      workspaceTabs.strip.tabs
        .filter((tab) => tab.fixed !== true && tab.key !== keepKey)
        .map((tab) => tab.key),
    )
    closeOtherWorkspaceTabs(keepKey)
  }, [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, closeOtherWorkspaceTabs])

  const handleSwitcherCloseGroup = useCallback(
    (groupId: string, itemKeys: ReadonlyArray<string>) => {
      const keySet = new Set(itemKeys)
      pendingCloseKeysRef.current = new Set(
        workspaceTabs.strip.tabs
          .filter((tab) => tab.fixed !== true && keySet.has(tab.key))
          .map((tab) => tab.key),
      )
      closeWorkspaceTabGroup(groupId)
    },
    [workspaceTabs.strip.tabs, closeWorkspaceTabGroup],
  )

  const backgroundStatus = useMemo(
    () =>
      showTopbarTabButton
        ? resolveTabsButtonStatusLight(
            resolveBackgroundTabsStatusLight(workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey),
            activitySummary,
          )
        : null,
    [showTopbarTabButton, workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, activitySummary],
  )

  const handleSelectActivityItem = useCallback(
    (item: GlobalActivityItem) => {
      setSwitcherOpen(false)
      openActivityItem(item)
    },
    [setSwitcherOpen, openActivityItem],
  )

  const newTopicProfileId = useMemo(
    () =>
      resolvePrimaryNewTopicProfileId({
        primaryTarget,
        conversations,
        profiles,
        plugins,
      }),
    [primaryTarget, conversations, profiles, plugins],
  )

  const handleNewTopic = useCallback(() => {
    if (newTopicProfileId === null) return
    setSwitcherOpen(false)
    openStandbyWithFocus({ panel: 'primary', profileId: newTopicProfileId }, () => {
      openTarget({ kind: 'agent', profileId: newTopicProfileId }, { history: 'push' })
    })
  }, [newTopicProfileId, openTarget, setSwitcherOpen])

  const canReopenClosed = useMemo(() => {
    if (workspaceTabs.recentlyClosed.length === 0) return false
    const openKeys = new Set(workspaceTabs.strip.tabs.map((tab) => tab.key))
    return workspaceTabs.recentlyClosed.some((entry) => !openKeys.has(entry.key))
  }, [workspaceTabs.recentlyClosed, workspaceTabs.strip.tabs])

  const hasClosableOthers = useMemo(
    () =>
      workspaceTabs.strip.tabs.some(
        (tab) => tab.fixed !== true && tab.key !== workspaceTabs.strip.activeKey,
      ),
    [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey],
  )

  const hasClosableAll = useMemo(
    () =>
      workspaceTabs.strip.tabs.reduce((acc, tab) => acc + (tab.fixed !== true ? 1 : 0), 0) >= 2,
    [workspaceTabs.strip.tabs],
  )

  const subtitleCatalog = useMemo<WorkspaceTabsCatalog>(
    () => ({
      conversations,
      conversationsLoaded: true,
      plugins,
      pluginsLoaded: true,
      groupedUi,
      profiles,
      locale,
      t,
    }),
    [conversations, plugins, groupedUi, profiles, locale, t],
  )

  const getItemSubtitle = useCallback(
    (item: TabStripItem): ReactNode =>
      item.subtitle ?? resolveWorkspaceTabSubtitle(item.key, subtitleCatalog),
    [subtitleCatalog],
  )

  const getGroupedItemSubtitle = useCallback(
    (item: TabStripItem): ReactNode =>
      item.subtitle ?? resolveWorkspaceTabGroupedSubtitle(item.key, subtitleCatalog),
    [subtitleCatalog],
  )

  const tabGroups = useMemo<TabSwitcherGroup[]>(() => {
    const buckets = buildWorkspaceTabGroups(workspaceTabs.strip.tabs, subtitleCatalog)
    return buckets.map((bucket) => {
      const canOpenDirectory =
        bucket.directoryTarget !== undefined &&
        !isSameResolvedTarget(primaryTarget, bucket.directoryTarget)
      return {
        id: bucket.id,
        label: bucket.label,
        icon: bucket.icon,
        itemKeys: bucket.itemKeys,
        ...(canOpenDirectory && bucket.directoryTarget !== undefined
          ? {
              directoryLabel: t('shell.tabs.directory'),
              onOpenDirectory: () => openTarget(bucket.directoryTarget!, { history: 'push' }),
            }
          : {}),
        onCloseGroup: () => handleSwitcherCloseGroup(bucket.id, bucket.itemKeys),
      }
    })
  }, [
    workspaceTabs.strip.tabs,
    subtitleCatalog,
    primaryTarget,
    openTarget,
    handleSwitcherCloseGroup,
    t,
  ])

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
    const exitTooltip = t('shell.focusMode.exitWithShortcut', {
      shortcut: formatAltShiftShortcut('F'),
    })
    const exitButton = (
      <Button
        variant="secondary"
        size="sm"
        className="focus-mode-exit-btn"
        icon={<HelmxIcon name="minimize-2" size={13} />}
        aria-label={exitLabel}
        title={exitTooltip}
        data-testid="focus-mode-exit-btn"
        onClick={() => setFocusMode(false)}
      >
        <span className="pane-action-label">{exitLabel}</span>
      </Button>
    )
    if (mobileTabButton === null) return exitButton
    return (
      <>
        {exitButton}
        {mobileTabButton}
      </>
    )
  }, [focusMode, mobileTabButton, setFocusMode, t])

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
      {
        id: 'tabs',
        label: t('shell.tabs.modeTabs'),
        count: tabCount,
      },
      {
        id: 'activity',
        label: t('shell.tabs.modeActivity'),
        count: activityCount,
        ...(activitySummary.highestTone !== null
          ? {
              statusTone: activitySummary.highestTone,
              statusLabel: activitySummary.summaryText,
            }
          : {}),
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

  const activeTabItem = useMemo(
    () => workspaceTabs.strip.tabs.find((tab) => tab.key === workspaceTabs.strip.activeKey),
    [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey],
  )
  const canMoveActiveToRight =
    activeTabItem !== undefined && activeTabItem.fixed !== true && workspaceTabs.strip.tabs.length > 1
  const canExpandCollapsedRight = !rightOpen && rightStage.tabs.length > 0

  const menuItems = useMemo<ReactNode>(() => {
    const hasBatchClose = hasClosableOthers || hasClosableAll
    const hasLeadingActions = canExpandCollapsedRight || canMoveActiveToRight || canReopenClosed
    if (!focusMode && !hasLeadingActions && !hasBatchClose) return undefined
    return (
      <>
        {focusMode && (
          <DropdownMenuItem
            icon="minimize-2"
            onSelect={() => {
              setSwitcherOpen(false)
              toggleFocusMode()
            }}
          >
            {t('shell.focusMode.exit')}
          </DropdownMenuItem>
        )}
        {canExpandCollapsedRight && (
          <DropdownMenuItem
            icon="panel-right-open"
            onSelect={() => {
              setSwitcherOpen(false)
              expandRightStage()
            }}
          >
            {t('shell.split.expandRight', { count: rightStage.tabs.length })}
          </DropdownMenuItem>
        )}
        {canMoveActiveToRight && (
          <DropdownMenuItem
            icon="panel-right"
            onSelect={() => {
              setSwitcherOpen(false)
              moveWorkspaceTabToRightStage()
            }}
          >
            {t('shell.tabs.moveToRightSplit')}
          </DropdownMenuItem>
        )}
        {canReopenClosed && (
          <DropdownMenuItem
            icon="rotate-ccw"
            onSelect={() => {
              setSwitcherOpen(false)
              reopenLastClosedWorkspaceTab()
            }}
          >
            {t('shell.tabs.reopenClosed')}
          </DropdownMenuItem>
        )}
        {hasBatchClose && <DropdownMenuSeparator />}
        {hasClosableOthers && (
          <DropdownMenuItem onSelect={handleSwitcherCloseOthers}>
            {t('shell.tabs.closeOthers')}
          </DropdownMenuItem>
        )}
        {hasClosableAll && (
          <DropdownMenuItem
            onSelect={() => {
              setSwitcherOpen(false)
              closeAllWorkspaceTabs()
            }}
          >
            {t('shell.tabs.closeAll')}
          </DropdownMenuItem>
        )}
      </>
    )
  }, [
    focusMode,
    canExpandCollapsedRight,
    canMoveActiveToRight,
    canReopenClosed,
    hasClosableOthers,
    hasClosableAll,
    toggleFocusMode,
    expandRightStage,
    moveWorkspaceTabToRightStage,
    reopenLastClosedWorkspaceTab,
    handleSwitcherCloseOthers,
    closeAllWorkspaceTabs,
    rightStage.tabs.length,
    setSwitcherOpen,
    t,
  ])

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
              <GlobalActivityList
                summary={activitySummary}
                onSelectItem={handleSelectActivityItem}
                allowSplit={false}
                autoFocusSearch={false}
              />
            ) : undefined
          }
          items={workspaceTabs.strip.tabs}
          activeKey={workspaceTabs.strip.activeKey}
          onActivate={activateWorkspaceTab}
          onClose={handleSwitcherCloseTab}
          onPin={pinWorkspaceTab}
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
