import { useCallback, useContext, useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  Button,
  DropdownMenuItem,
  HelmxIcon,
  IconButton,
  Stack,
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
import { useLastCreatedProfileId } from '../profiles/last-created-profile.js'
import { formatAltShiftShortcut, formatModShiftShortcut, formatModShortcut, isModModifier, resolveNewTopicTarget } from './shortcuts-model.js'
import { PaneTargetMenuItems } from './PanePicker.js'
import { isPaneGroupTab, paneLabel, PaneActionsContext, splitPaneTargets, uniquePaneTargets, workspacePaneTarget } from './pane-actions.js'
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
  const paneActions = useContext(PaneActionsContext)
  const groupActive = isPaneGroupTab(activeKey)
  const activeGroup = groupActive ? paneActions?.groups.find((group) => `group:${group.id}` === activeKey) : undefined
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set())
  const paneTargets = useMemo(() => {
    const targets = tabs.flatMap((tab) => {
      const target = workspacePaneTarget(workspaceTabs, tab.key)
      return target ? [[tab.key, target] as const] : []
    })
    return new Map(targets)
  }, [tabs, workspaceTabs])
  const selectedKeys = useMemo(() => new Set([...selection].filter((key) => paneTargets.has(key))), [paneTargets, selection])
  useEffect(() => {
    if (!paneActions) setSelection((prev) => prev.size === 0 ? prev : new Set())
    else if (selectedKeys.size !== selection.size) setSelection(selectedKeys)
  }, [paneActions, selectedKeys, selection.size])
  const selectedTargets = uniquePaneTargets([...paneTargets].flatMap(([key, target]) => selectedKeys.has(key) ? [target] : []), groupedUi.screens)
  const toggleSelection = (key: string, event: MouseEvent | KeyboardEvent): boolean => {
    if (!paneActions || event.altKey || event.shiftKey || !isModModifier({ key: '', ctrlKey: event.ctrlKey, metaKey: event.metaKey })) return false
    if (paneTargets.has(key)) {
      setSelection((prev) => {
        const next = new Set(prev)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        return next
      })
    }
    return true
  }

  const lastCreatedProfileId = useLastCreatedProfileId()
  const newTopicTarget = useMemo(
    () => resolveNewTopicTarget({ conversations, profiles, plugins, sidebarItems: groupedUi.sidebarItems, locale }, lastCreatedProfileId),
    [conversations, profiles, plugins, groupedUi.sidebarItems, locale, lastCreatedProfileId],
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
  const hasOtherRightContent = rightStage.tabs.some((frame) => frame.kind !== 'workbench'
    || (frame.conversationId !== undefined && frame.conversationId !== primaryConversationId))
  const conversationOwnsRestore = primarySummaryLoaded && !primaryDetailFailed && (!paneActions || !hasOtherRightContent)
  const convertTargets = useMemo(
    () => paneActions && rightOpen ? splitPaneTargets(workspaceTabs, rightStage, groupedUi.screens, primaryConversationId) : [],
    [paneActions, rightOpen, workspaceTabs, rightStage, groupedUi.screens, primaryConversationId],
  )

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
      const canMoveToRight = !groupActive && !isPaneGroupTab(item.key) && item.fixed !== true && (item.key !== activeKey || tabs.length > 1)
      const target = paneTargets.get(item.key)
      const showPanePicker = paneActions && (target !== undefined || item.key === activeKey)
      const canConvert = paneActions && item.key === activeKey && convertTargets.length >= 2
      if (!canMoveToRight && !showOpenDirectory && !canReopenClosed && !showPanePicker && !canConvert) return null
      return (
        <>
          {paneActions && target && <PaneTargetMenuItems actions={paneActions} target={target} onAction={(run) => { closeMenu(); run() }} />}
          {showPanePicker && !target && (
            <DropdownMenuItem icon={activeGroup ? 'plus' : 'layout-grid'} onSelect={() => { closeMenu(); paneActions.pick([], activeGroup?.id) }}>
              {paneLabel(locale, activeGroup ? 'add' : 'chooseTabs')}
            </DropdownMenuItem>
          )}
          {canConvert && (
            <DropdownMenuItem icon="columns" onSelect={() => { closeMenu(); paneActions.create(convertTargets) }}>
              {paneLabel(locale, 'convert')}
            </DropdownMenuItem>
          )}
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
    [canReopenClosed, groupedUi, locale, actions, t, activeKey, tabs.length, paneActions, activeGroup, groupActive, paneTargets, convertTargets],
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
    const restoreControl = groupActive || rightOpen || conversationOwnsRestore || rightStage.tabs.length === 0 ? null : (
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
    const splitControl = groupActive || rightOpen || rightStage.tabs.length > 0 ? null : (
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
  }, [actions, conversationOwnsRestore, groupActive, rightOpen, rightStage.tabs.length, t])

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
      batchSelected: paneLabel(locale, 'selected'),
    }),
    [locale, t],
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
      selectedKeys={paneActions ? selectedKeys : undefined}
      onToggleSelection={paneActions ? toggleSelection : undefined}
      onReorder={actions.reorderWorkspaceTab}
      onPin={actions.pinWorkspaceTab}
      onClose={actions.closeWorkspaceTab}
      onCloseOthers={actions.closeOtherWorkspaceTabs}
      onCloseToRight={actions.closeWorkspaceTabsToRight}
      onCloseAll={actions.closeAllWorkspaceTabs}
      renderMenuItems={renderMenuItems}
      afterList={paneActions && selectedKeys.size > 0 ? (
        <Stack direction="horizontal" gap="xs" align="center">
          <IconButton icon="x" size="sm" label={t('common.cancel')} onClick={() => setSelection(new Set())} />
          <Button
            variant="primary" size="sm" icon="layout-grid" disabled={selectedTargets.length < 2}
            onClick={() => { if (selectedTargets.length >= 2) { setSelection(new Set()); paneActions.create(selectedTargets) } }}
          >
            {`${paneLabel(locale, 'tile')} (${selectedTargets.length})`}
          </Button>
        </Stack>
      ) : afterList}
      trailing={trailing}
      labels={labels}
      closeShortcut={closeShortcut}
    />
  )
}
