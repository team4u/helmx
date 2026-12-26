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
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useFocusMode,
  useFocusedPanel,
  useGroupedUi,
  useHelmxExternalStore,
  useHomeLandingPending,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery, useMinWidthMediaQuery } from '../lib/use-media-query.js'
import { startNewTopic } from './contextual-new-topic.js'
import { collectEnabledPluginIds, isHumanSelectableProfile } from './conversation-status-model.js'
import { formatAltShiftShortcut, formatModShiftShortcut, formatModShortcut } from './shortcuts-model.js'
import { useWorkspaceTabHistory } from './use-group-tab-items.js'
import { SplitOpenMenu } from './SplitOpenMenu.js'
import { WorkspaceActivityButton } from './WorkspaceActivityButton.js'
import {
  buildWorkspaceTabGroups,
  resolveWorkspaceTabGroup,
  shouldShowWorkspaceTabBar,
} from './workspace-tabs-model.js'

export interface WorkspaceTabBarProps {
  className?: string
}

export function WorkspaceTabBar({ className }: WorkspaceTabBarProps): ReactNode {
  const { rightOpen, rightMaximized } = useLocationTargets()
  const focusMode = useFocusMode()
  const focusedPanel = useFocusedPanel()
  const homeLandingPending = useHomeLandingPending()
  const isMobileViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isInlineRightStage = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const workspaceTabs = useWorkspaceTabs()
  const rightStage = useRightStage()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles } = useProfilesSlice()
  const actions = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { locale, t } = useWebLocale()
  const { tabs, activeKey } = workspaceTabs.strip

  const hasNewTopic = useMemo(() => {
    const enabled = collectEnabledPluginIds(plugins)
    return profiles.some(p => isHumanSelectableProfile(p, enabled))
  }, [profiles, plugins])

  const handleNewTopic = useCallback(() => {
    if (!hasNewTopic) return
    void startNewTopic(externalStore)
  }, [hasNewTopic, externalStore])

  const closeShortcut = !rightOpen || focusedPanel === 'primary' ? formatShortcutDisplay('Alt+W') : undefined

  const afterList = useMemo(
    () =>
      hasNewTopic ? (
        <Tooltip content={t('conv.pane.newTopicWithShortcut', { shortcut: formatModShiftShortcut('O') })} side="bottom">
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
    [handleNewTopic, hasNewTopic, t],
  )

  const canReopenClosed = useWorkspaceTabHistory(workspaceTabs).reopenableWorkspaceTab !== null

  const overflowGroups = useMemo<TabStripOverflowGroup[]>(
    () => buildWorkspaceTabGroups(tabs, { groupedUi, locale, t }).map(({ id, label, itemKeys }) => ({ id, label, itemKeys })),
    [tabs, groupedUi, locale, t],
  )

  const renderMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      const group = resolveWorkspaceTabGroup(item.key, { groupedUi, locale, t })
      const showOpenDirectory = group.directoryTarget !== undefined && item.key !== group.id
      const canMoveToRight = item.fixed !== true && (item.key !== activeKey || tabs.length > 1)
      if (!canMoveToRight && !showOpenDirectory && !canReopenClosed) return null
      return (
        <>
          {canMoveToRight && (
            <DropdownMenuItem icon="panel-right" onSelect={() => { closeMenu(); actions.moveWorkspaceTabToRightStage(item.key) }}>
              {t('shell.tabs.moveToRightSplit')}
            </DropdownMenuItem>
          )}
          {showOpenDirectory && group.directoryTarget && (
            <DropdownMenuItem icon="folder-open" onSelect={() => { closeMenu(); actions.openTarget(group.directoryTarget!, { history: 'push' }) }}>
              {t('shell.tabs.openGroupDirectory', { group: group.label })}
            </DropdownMenuItem>
          )}
          {canReopenClosed && (
            <DropdownMenuItem icon="rotate-ccw" onSelect={() => { closeMenu(); actions.reopenLastClosedWorkspaceTab() }}>
              {t('shell.tabs.reopenClosed')}
            </DropdownMenuItem>
          )}
        </>
      )
    },
    [canReopenClosed, groupedUi, locale, actions, t, activeKey, tabs.length],
  )

  const trailing = useMemo<ReactNode>(() => {
    const modJ = formatModShortcut('J')
    const focusButton = (
      <Tooltip content={t('shell.focusMode.enterWithShortcut', { shortcut: formatAltShiftShortcut('F') })} side="bottom">
        <IconButton
          variant="ghost"
          size="sm"
          className="workspace-tab-focus-btn"
          icon={<HelmxIcon name="maximize-2" size={14} />}
          aria-label={t('shell.focusMode.enter')}
          data-testid="workspace-tab-focus-btn"
          onClick={actions.toggleFocusMode}
        />
      </Tooltip>
    )
    const restoreControl = rightOpen || rightStage.tabs.length === 0 ? null : (
      <Tooltip content={t('shell.split.expandRightWithShortcut', { shortcut: modJ })} side="bottom">
        <IconButton
          variant="ghost"
          size="sm"
          className="workspace-tab-split-expand-btn"
          icon={<HelmxIcon name="panel-right-open" size={14} />}
          aria-label={t('shell.split.expandRight', { count: rightStage.tabs.length })}
          data-badge-tone="accent"
          data-testid="workspace-tab-split-expand-btn"
          onClick={actions.expandRightStage}
        />
      </Tooltip>
    )
    const splitControl = rightOpen || rightStage.tabs.length > 0 ? null : (
      <SplitOpenMenu
        triggerIcon="panel-right"
        triggerLabel={t('shell.split.openPicker')}
        triggerTooltip={t('shell.split.openPickerWithShortcut', { shortcut: modJ })}
        triggerClassName="workspace-tab-split-picker-btn"
        testId="workspace-tab-split-picker-btn"
      />
    )
    return (
      <div className="workspace-tab-split-controls">
        <WorkspaceActivityButton />
        {rightOpen ? (
          <Tooltip content={t('conv.rightStage.collapseTitle', { shortcut: modJ })} side="bottom">
            <IconButton variant="ghost" size="sm" icon="panel-right-close" label={t('conv.rightStage.collapse')} onClick={actions.collapseRightStage} />
          </Tooltip>
        ) : restoreControl ?? splitControl}
        {focusButton}
      </div>
    )
  }, [actions, rightOpen, rightStage.tabs.length, t])

  const labels = useMemo<TabStripLabels>(
    () => ({
      close: t('common.close'),
      closeOthers: t('shell.tabs.closeOthers'),
      closeToRight: t('shell.tabs.closeToRight'),
      closeAll: t('shell.tabs.closeAll'),
      pin: t('shell.tabs.pin'),
      allTabs: t('shell.tabs.allTabs'),
      openTabsCount: (count: number) => (count === 1 ? t('shell.tabs.openTabsOne') : t('shell.tabs.openTabsCount', { count })),
      tabActions: t('shell.tabs.tabActions'),
    }),
    [t],
  )

  if (!shouldShowWorkspaceTabBar(workspaceTabs, { isMobileViewport, homeLandingPending, focusMode, rightMaximized: rightOpen && rightMaximized && isInlineRightStage })) {
    return null
  }

  return (
    <TabStrip
      variant="workspace"
      className={className ? `workspace-tab-bar ${className}` : 'workspace-tab-bar'}
      ariaLabel={t('shell.tabs.ariaLabel')}
      items={tabs}
      activeKey={activeKey}
      overflowGroups={overflowGroups}
      onActivate={actions.activateWorkspaceTab}
      onReorder={actions.reorderWorkspaceTab}
      onPin={actions.pinWorkspaceTab}
      onClose={actions.closeWorkspaceTab}
      onCloseOthers={actions.closeOtherWorkspaceTabs}
      onCloseToRight={actions.closeWorkspaceTabsToRight}
      onCloseAll={actions.closeAllWorkspaceTabs}
      renderMenuItems={renderMenuItems}
      afterList={afterList}
      trailing={trailing}
      labels={labels}
      closeShortcut={closeShortcut}
    />
  )
}
