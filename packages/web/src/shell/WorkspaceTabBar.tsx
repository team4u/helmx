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
  useConversationSummary,
  useConversations,
  useFocusMode,
  useFocusedPanel,
  useGroupedUi,
  useHelmxExternalStore,
  useHomeLandingPending,
  useLoadError,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useRightStage,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery, useMinWidthMediaQuery } from '../lib/use-media-query.js'
import { openNewTopic } from './new-topic-navigation.js'
import { formatAltShiftShortcut, formatModShiftShortcut, formatModShortcut, resolveNewTopicTarget } from './shortcuts-model.js'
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
  const actions = useStoreActions()
  const externalStore = useHelmxExternalStore()
  const { locale, t } = useWebLocale()
  const { tabs, activeKey } = workspaceTabs.strip

  // Same resolver as `Mod+Shift+O` / mobile "new": a human conversation lends its agent, node and
  // working directory; anything else (automation-owned conversation, settings, overview) opens the
  // default agent's standby. Role picking stays in the sidebar's NewTopicButton.
  const newTopicTarget = useMemo(
    () => resolveNewTopicTarget({ activeTarget: primaryTarget, conversations, profiles, plugins, sidebarItems: groupedUi.sidebarItems, locale }),
    [primaryTarget, conversations, profiles, plugins, groupedUi.sidebarItems, locale],
  )
  const hasNewTopic = newTopicTarget.kind === 'agent'

  const handleNewTopic = useCallback(() => {
    if (!hasNewTopic) return
    openNewTopic({
      target: newTopicTarget, panel: 'primary', openTarget: actions.openTarget, t, pushNotice: actions.pushNotice,
      getWorkspaceTabs: () => externalStore?.getWorkspaceTabs(), getRightStage: () => externalStore?.getRightStage(),
    })
  }, [hasNewTopic, newTopicTarget, actions.openTarget, actions.pushNotice, t, externalStore])

  // The conversation's own top bar (hence its Workbench toggle) exists only once the conversation
  // is loaded and its detail did not fail; the loading / error pages have no top bar, so a
  // collapsed right stage is restored from here for them.
  const primaryConversationId = primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined
  const primarySummaryLoaded = useConversationSummary(primaryConversationId) !== undefined
  const primaryDetailFailed = useLoadError(primaryConversationId !== undefined ? `conversation:${primaryConversationId}` : undefined) !== undefined
  const conversationOwnsRestore = primarySummaryLoaded && !primaryDetailFailed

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

  const canReopenClosed = useMemo(() => {
    if (workspaceTabs.recentlyClosed.length === 0) return false
    const openKeys = new Set(tabs.map((tab) => tab.key))
    return workspaceTabs.recentlyClosed.some((e) => !openKeys.has(e.key))
  }, [workspaceTabs.recentlyClosed, tabs])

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
    // One restore entry per state: a loaded conversation restores its collapsed right stage from
    // the `Workbench` toggle in its own top bar; every other primary target (and a conversation
    // still loading or showing its load-error page) uses this button. With no right tab at all the
    // split opener remains next to that toggle (pick anything vs. go straight to the workbench).
    const restoreControl = rightOpen || conversationOwnsRestore || rightStage.tabs.length === 0 ? null : (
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
        {restoreControl ?? splitControl}
        {focusButton}
      </div>
    )
  }, [actions, conversationOwnsRestore, rightOpen, rightStage.tabs.length, t])

  const labels = useMemo<TabStripLabels>(
    () => ({
      close: t('shell.tabs.close'),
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
