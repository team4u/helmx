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
import { useCallback, useMemo, useRef, type ReactNode } from 'react'
import {
  DropdownMenuItem,
  HelmxIcon,
  IconButton,
  TabStrip,
  Tooltip,
  type TabStripItem,
  type TabStripLabels,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversations,
  useHomeLandingPending,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import {
  RIGHT_STAGE_INLINE_MIN_WIDTH,
  SPLIT_NARROW_MAX_WIDTH,
} from '../lib/types.js'
import { useMaxWidthMediaQuery, useMinWidthMediaQuery } from '../lib/use-media-query.js'
import {
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabTarget,
  shouldShowWorkspaceTabBar,
} from './workspace-tabs-model.js'

export interface WorkspaceTabBarProps {
  className?: string
}

export function WorkspaceTabBar({ className }: WorkspaceTabBarProps): ReactNode {
  const { primaryTarget, rightOpen, rightMaximized } = useLocationTargets()
  const homeLandingPending = useHomeLandingPending()
  const isMobileViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isInlineRightStage = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const workspaceTabs = useWorkspaceTabs()
  const conversations = useConversations()
  const plugins = usePlugins()
  const { profiles } = useProfilesSlice()
  const {
    openTarget,
    activateWorkspaceTab,
    pinWorkspaceTab,
    closeWorkspaceTab,
    closeOtherWorkspaceTabs,
    closeWorkspaceTabsToRight,
    closeAllWorkspaceTabs,
    reopenLastClosedWorkspaceTab,
  } = useStoreActions()
  const { t } = useWebLocale()

  const workspaceTabsRef = useRef(workspaceTabs)
  workspaceTabsRef.current = workspaceTabs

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

  const trailing = useMemo(
    () =>
      newTopicProfileId !== null ? (
        <Tooltip content={t('shell.tabs.newTopic')} side="bottom">
          <IconButton
            variant="ghost"
            size="sm"
            icon={<HelmxIcon name="plus" size={13} />}
            className="workspace-tab-add-btn"
            aria-label={t('shell.tabs.newTopic')}
            onClick={handleNewTopic}
          />
        </Tooltip>
      ) : undefined,
    [handleNewTopic, newTopicProfileId, t],
  )

  const canReopenClosed = useMemo(() => {
    if (workspaceTabs.recentlyClosed.length === 0) return false
    const openKeys = new Set(workspaceTabs.strip.tabs.map((tab) => tab.key))
    return workspaceTabs.recentlyClosed.some((entry) => !openKeys.has(entry.key))
  }, [workspaceTabs.recentlyClosed, workspaceTabs.strip.tabs])

  const renderMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      const target = resolveWorkspaceTabTarget(workspaceTabsRef.current, item.key)
      const canSplit = target !== null && (target.kind === 'conversation' || target.kind === 'screen')
      if (!canSplit && !canReopenClosed) {
        return null
      }
      return (
        <>
          {canSplit && (
            <DropdownMenuItem
              icon="columns"
              onSelect={() => {
                closeMenu()
                const latestTarget =
                  resolveWorkspaceTabTarget(workspaceTabsRef.current, item.key) ?? target
                openTarget(latestTarget, { split: true })
              }}
            >
              {t('shell.tabs.splitRight')}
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
    [canReopenClosed, openTarget, reopenLastClosedWorkspaceTab, t],
  )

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
      rightMaximized: rightOpen && rightMaximized && isInlineRightStage,
    })
  ) {
    return null
  }

  return (
    <TabStrip
      variant="workspace"
      className={className ? `workspace-tab-bar ${className}` : 'workspace-tab-bar'}
      ariaLabel={t('shell.tabs.ariaLabel')}
      items={workspaceTabs.strip.tabs}
      activeKey={workspaceTabs.strip.activeKey}
      mruKeys={workspaceTabs.strip.mru}
      onActivate={activateWorkspaceTab}
      onPin={pinWorkspaceTab}
      onClose={closeWorkspaceTab}
      onCloseOthers={closeOtherWorkspaceTabs}
      onCloseToRight={closeWorkspaceTabsToRight}
      onCloseAll={closeAllWorkspaceTabs}
      renderMenuItems={renderMenuItems}
      trailing={trailing}
      labels={labels}
    />
  )
}
