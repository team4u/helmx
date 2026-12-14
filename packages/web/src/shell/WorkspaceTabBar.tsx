/**
 * Host workspace multi-tab bar (`@helmx/web`).
 *
 * Mounted directly inside `main.helmx-main-stage` above `.helmx-panes` on desktop
 * viewports (`> 860px`) for zero layout shift across primary/split panes and hidden
 * when the desktop inline right stage is maximized or on mobile (`<= 860px`).
 *
 * Tab working-set state lives in `HelmxExternalStore` (`useWorkspaceTabs()`), with
 * composer-dirty auto-pinning keeping `ConversationWindowStage` keep-alive and
 * `TabStripItem.dirty` decoupled. URL hash (`location.hash`) remains the single
 * source of truth for the active `primaryTarget`; background tabs are never
 * serialized into the hash, and closing a tab never deletes the underlying
 * conversation.
 */
import { useCallback, useMemo, type ReactNode } from 'react'
import {
  DropdownMenuItem,
  HelmxIcon,
  IconButton,
  TabStrip,
  Tooltip,
  formatShortcutDisplay,
  type TabStripItem,
  type TabStripLabels,
  type TabStripOverflowGroup,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversations,
  useFocusMode,
  useFocusedPanel,
  useGroupedUi,
  useHomeLandingPending,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import {
  RIGHT_STAGE_INLINE_MIN_WIDTH,
  SPLIT_NARROW_MAX_WIDTH,
} from '../lib/types.js'
import { useMaxWidthMediaQuery, useMinWidthMediaQuery } from '../lib/use-media-query.js'
import { GlobalActivityPopover } from './GlobalActivityPopover.js'
import { formatAltShiftShortcut, formatModShiftShortcut, formatModShortcut } from './shortcuts-model.js'
import { SplitOpenMenu } from './SplitOpenMenu.js'
import {
  buildWorkspaceTabGroups,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabGroup,
  shouldShowWorkspaceTabBar,
} from './workspace-tabs-model.js'

export interface WorkspaceTabBarProps {
  className?: string
}

export function WorkspaceTabBar({ className }: WorkspaceTabBarProps): ReactNode {
  const { primaryTarget, rightOpen, rightMaximized } = useLocationTargets()
  const focusMode = useFocusMode()
  const focusedPanel = useFocusedPanel()
  const homeLandingPending = useHomeLandingPending()
  const isMobileViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isInlineRightStage = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const workspaceTabs = useWorkspaceTabs()
  const rightStage = useRightStage()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles } = useProfilesSlice()
  const {
    openTarget,
    activateWorkspaceTab,
    pinWorkspaceTab,
    reorderWorkspaceTab,
    closeWorkspaceTab,
    closeOtherWorkspaceTabs,
    closeWorkspaceTabsToRight,
    closeAllWorkspaceTabs,
    reopenLastClosedWorkspaceTab,
    moveWorkspaceTabToRightStage,
    expandRightStage,
    toggleFocusMode,
  } = useStoreActions()
  const { locale, t } = useWebLocale()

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
    openStandbyWithFocus({ panel: 'primary', profileId: newTopicProfileId }, () => {
      openTarget({ kind: 'agent', profileId: newTopicProfileId }, { history: 'push' })
    })
  }, [newTopicProfileId, openTarget])

  const newTopicTooltip = t('conv.pane.newTopicWithShortcut', { shortcut: formatModShiftShortcut('O') })
  const closeShortcut = !rightOpen || focusedPanel === 'primary' ? formatShortcutDisplay('Alt+W') : undefined

  const afterList = useMemo(
    () =>
      newTopicProfileId !== null ? (
        <Tooltip content={newTopicTooltip} side="bottom">
          <IconButton
            variant="ghost"
            size="sm"
            icon={<HelmxIcon name="plus" size={14} />}
            className="workspace-tab-add-btn"
            aria-label={t('shell.tabs.newTopic')}
            onClick={handleNewTopic}
          />
        </Tooltip>
      ) : undefined,
    [handleNewTopic, newTopicProfileId, newTopicTooltip, t],
  )

  const canReopenClosed = useMemo(() => {
    if (workspaceTabs.recentlyClosed.length === 0) return false
    const openKeys = new Set(workspaceTabs.strip.tabs.map((tab) => tab.key))
    return workspaceTabs.recentlyClosed.some((entry) => !openKeys.has(entry.key))
  }, [workspaceTabs.recentlyClosed, workspaceTabs.strip.tabs])

  const overflowGroups = useMemo<TabStripOverflowGroup[]>(() => {
    return buildWorkspaceTabGroups(workspaceTabs.strip.tabs, {
      groupedUi,
      locale,
      t,
    }).map((bucket) => ({
      id: bucket.id,
      label: bucket.label,
      itemKeys: bucket.itemKeys,
    }))
  }, [workspaceTabs.strip.tabs, groupedUi, locale, t])

  const renderMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      const group = resolveWorkspaceTabGroup(item.key, { groupedUi, locale, t })
      const showOpenDirectory =
        group.directoryTarget !== undefined && item.key !== group.id
      const isActiveItem = item.key === workspaceTabs.strip.activeKey
      const canMoveToRight =
        item.fixed !== true && (!isActiveItem || workspaceTabs.strip.tabs.length > 1)
      if (!canMoveToRight && !showOpenDirectory && !canReopenClosed) {
        return null
      }
      return (
        <>
          {canMoveToRight && (
            <DropdownMenuItem
              icon="panel-right"
              onSelect={() => {
                closeMenu()
                moveWorkspaceTabToRightStage(item.key)
              }}
            >
              {t('shell.tabs.moveToRightSplit')}
            </DropdownMenuItem>
          )}
          {showOpenDirectory && group.directoryTarget !== undefined && (
            <DropdownMenuItem
              icon="folder-open"
              onSelect={() => {
                closeMenu()
                openTarget(group.directoryTarget!, { history: 'push' })
              }}
            >
              {t('shell.tabs.openGroupDirectory', { group: group.label })}
            </DropdownMenuItem>
          )}
          {canReopenClosed && (
            <DropdownMenuItem
              icon="rotate-ccw"
              onSelect={() => {
                closeMenu()
                reopenLastClosedWorkspaceTab()
              }}
            >
              {t('shell.tabs.reopenClosed')}
            </DropdownMenuItem>
          )}
        </>
      )
    },
    [
      canReopenClosed,
      groupedUi,
      locale,
      moveWorkspaceTabToRightStage,
      openTarget,
      reopenLastClosedWorkspaceTab,
      t,
      workspaceTabs.strip.activeKey,
      workspaceTabs.strip.tabs.length,
    ],
  )

  const trailing = useMemo<ReactNode>(() => {
    const modJ = formatModShortcut('J')
    const focusShortcut = formatAltShiftShortcut('F')
    const focusLabel = t('shell.focusMode.enter')
    const focusTooltip = t('shell.focusMode.enterWithShortcut', { shortcut: focusShortcut })
    const focusButton = (
      <Tooltip content={focusTooltip} side="bottom">
        <IconButton
          variant="ghost"
          size="sm"
          className="workspace-tab-focus-btn"
          icon={<HelmxIcon name="maximize-2" size={14} />}
          aria-label={focusLabel}
          data-testid="workspace-tab-focus-btn"
          onClick={toggleFocusMode}
        />
      </Tooltip>
    )
    if (rightOpen) {
      return (
        <div className="workspace-tab-split-controls">
          <GlobalActivityPopover />
          {focusButton}
        </div>
      )
    }
    if (rightStage.tabs.length > 0) {
      const label = t('shell.split.expandRight', { count: rightStage.tabs.length })
      const tooltip = t('shell.split.expandRightWithShortcut', { shortcut: modJ })
      return (
        <div className="workspace-tab-split-controls">
          <GlobalActivityPopover />
          <Tooltip content={tooltip} side="bottom">
            <IconButton
              variant="ghost"
              size="sm"
              className="workspace-tab-split-expand-btn"
              icon={<HelmxIcon name="panel-right-open" size={14} />}
              aria-label={label}
              data-badge-tone="accent"
              data-testid="workspace-tab-split-expand-btn"
              onClick={expandRightStage}
            />
          </Tooltip>
          {focusButton}
        </div>
      )
    }
    return (
      <div className="workspace-tab-split-controls">
        <GlobalActivityPopover />
        <SplitOpenMenu
          triggerIcon="panel-right"
          triggerLabel={t('shell.split.openPicker')}
          triggerTooltip={t('shell.split.openPickerWithShortcut', { shortcut: modJ })}
          triggerClassName="workspace-tab-split-picker-btn"
          testId="workspace-tab-split-picker-btn"
        />
        {focusButton}
      </div>
    )
  }, [expandRightStage, rightOpen, rightStage.tabs.length, t, toggleFocusMode])

  const labels = useMemo<TabStripLabels>(
    () => ({
      close: t('shell.tabs.close'),
      closeOthers: t('shell.tabs.closeOthers'),
      closeToRight: t('shell.tabs.closeToRight'),
      closeAll: t('shell.tabs.closeAll'),
      pin: t('shell.tabs.pin'),
      allTabs: t('shell.tabs.allTabs'),
      openTabsCount: (count: number) =>
        count === 1 ? t('shell.tabs.openTabsOne') : t('shell.tabs.openTabsCount', { count }),
      tabActions: t('shell.tabs.tabActions'),
    }),
    [t],
  )

  if (
    !shouldShowWorkspaceTabBar(workspaceTabs, {
      isMobileViewport,
      homeLandingPending,
      focusMode,
      rightMaximized: rightOpen && rightMaximized && isInlineRightStage,
    })
  ) {
    if (!isMobileViewport && !homeLandingPending) {
      return <GlobalActivityPopover floatingAnchorOnly />
    }
    return null
  }

  return (
    <TabStrip
      variant="workspace"
      className={className ? `workspace-tab-bar ${className}` : 'workspace-tab-bar'}
      ariaLabel={t('shell.tabs.ariaLabel')}
      items={workspaceTabs.strip.tabs}
      activeKey={workspaceTabs.strip.activeKey}
      overflowGroups={overflowGroups}
      onActivate={activateWorkspaceTab}
      onReorder={reorderWorkspaceTab}
      onPin={pinWorkspaceTab}
      onClose={closeWorkspaceTab}
      onCloseOthers={closeOtherWorkspaceTabs}
      onCloseToRight={closeWorkspaceTabsToRight}
      onCloseAll={closeAllWorkspaceTabs}
      renderMenuItems={renderMenuItems}
      afterList={afterList}
      trailing={trailing}
      labels={labels}
      closeShortcut={closeShortcut}
    />
  )
}
