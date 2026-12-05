/**
 * Mobile workspace tab controls (`MobileWorkspaceTabControls`):
 * - Active only on narrow/mobile viewports (`<= 860px`) when `!homeLandingPending` and at
 *   least one workspace tab is open;
 * - Injects `@helmx/ui`'s browser-style `[N]` `<TabCountButton>` via
 *   `ScreenTopbarTrailingContext.Provider` once around the primary pane content so every
 *   primary `ScreenFrame`, `ConversationPaneActions` (`!isSplit`), and `AgentStandbyPane`
 *   (`!isSplit`) renders it automatically without prop-drilling or leaking into split panes;
 * - Mounts a single `<TabSwitcherDialog>` with MRU-first ordering (active first, then
 *   `strip.mru`), background highest-priority `StatusLight`, `>= 6` search without mobile
 *   `autoFocus`, `+ New Topic`, `Reopen last closed`, `Close others`, and `Close all`.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Button,
  HelmxIcon,
  ScreenTopbarTrailingContext,
  TabCountButton,
  TabSwitcherDialog,
  type TabStripItem,
  type TabSwitcherDialogLabels,
} from '@helmx/ui'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  useConversations,
  useGroupedUi,
  useHomeLandingPending,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { SPLIT_NARROW_MAX_WIDTH } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import {
  buildMobileTabSwitcherMruKeys,
  resolveBackgroundTabsStatusLight,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabSubtitle,
  type WorkspaceTabsCatalog,
} from './workspace-tabs-model.js'

export interface MobileWorkspaceTabControlsProps {
  children: ReactNode
  /** Optional override for inline dialog rendering in DOM unit tests. */
  inlineDialog?: boolean
}

export function MobileWorkspaceTabControls({
  children,
  inlineDialog,
}: MobileWorkspaceTabControlsProps): ReactNode {
  const isMobileViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const homeLandingPending = useHomeLandingPending()
  const { primaryTarget } = useLocationTargets()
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
    reopenLastClosedWorkspaceTab,
  } = useStoreActions()
  const { locale, t } = useWebLocale()

  const [switcherOpen, setSwitcherOpen] = useState(false)

  const tabCount = workspaceTabs.strip.tabs.length
  const showMobileTabs = isMobileViewport && !homeLandingPending && tabCount > 0

  useEffect(() => {
    if (!showMobileTabs && switcherOpen) {
      setSwitcherOpen(false)
    }
  }, [showMobileTabs, switcherOpen])

  const backgroundStatus = useMemo(
    () =>
      showMobileTabs
        ? resolveBackgroundTabsStatusLight(workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey)
        : null,
    [showMobileTabs, workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey],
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
  }, [newTopicProfileId, openTarget])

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

  const hasClosableAny = useMemo(
    () => workspaceTabs.strip.tabs.some((tab) => tab.fixed !== true),
    [workspaceTabs.strip.tabs],
  )

  const mruKeys = useMemo(
    () => buildMobileTabSwitcherMruKeys(workspaceTabs.strip),
    [workspaceTabs.strip],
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

  const mobileTabButton = useMemo<ReactNode>(() => {
    if (!showMobileTabs) return null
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
  }, [showMobileTabs, tabCount, backgroundStatus, switcherOpen, t])

  const switcherLabels = useMemo<TabSwitcherDialogLabels>(
    () => ({
      title: t('shell.tabs.switcherTitle'),
      close: t('shell.tabs.close'),
      closeTab: t('shell.tabs.close'),
      pin: t('shell.tabs.pin'),
      searchPlaceholder: t('shell.tabs.searchPlaceholder'),
      emptyText: t('shell.tabs.emptyTabs'),
      noResultsText: t('shell.tabs.noMatchingTabs'),
      openTabsCount: (count: number) =>
        count === 1 ? t('shell.tabs.openTabsOne') : t('shell.tabs.openTabsCount', { count }),
    }),
    [t],
  )

  const headerActions = useMemo<ReactNode>(
    () =>
      newTopicProfileId !== null ? (
        <Button
          variant="secondary"
          size="sm"
          icon={<HelmxIcon name="plus" size={13} />}
          className="mobile-tab-switcher-new-topic"
          onClick={handleNewTopic}
        >
          {t('shell.tabs.newTopic')}
        </Button>
      ) : undefined,
    [newTopicProfileId, handleNewTopic, t],
  )

  const footer = useMemo<ReactNode>(() => {
    if (!canReopenClosed && !hasClosableOthers && !hasClosableAny) return undefined
    return (
      <div className="mobile-tab-switcher-footer">
        {canReopenClosed && (
          <Button
            variant="ghost"
            size="sm"
            icon={<HelmxIcon name="rotate-ccw" size={13} />}
            onClick={() => {
              setSwitcherOpen(false)
              reopenLastClosedWorkspaceTab()
            }}
          >
            {t('shell.tabs.reopenClosed')}
          </Button>
        )}
        <div className="mobile-tab-switcher-footer-end">
          {hasClosableOthers && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                closeOtherWorkspaceTabs(workspaceTabs.strip.activeKey)
              }}
            >
              {t('shell.tabs.closeOthers')}
            </Button>
          )}
          {hasClosableAny && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSwitcherOpen(false)
                closeAllWorkspaceTabs()
              }}
            >
              {t('shell.tabs.closeAll')}
            </Button>
          )}
        </div>
      </div>
    )
  }, [
    canReopenClosed,
    hasClosableOthers,
    hasClosableAny,
    reopenLastClosedWorkspaceTab,
    closeOtherWorkspaceTabs,
    closeAllWorkspaceTabs,
    workspaceTabs.strip.activeKey,
    t,
  ])

  return (
    <ScreenTopbarTrailingContext.Provider value={mobileTabButton}>
      {children}
      {showMobileTabs && (
        <TabSwitcherDialog
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
          title={t('shell.tabs.switcherTitle')}
          items={workspaceTabs.strip.tabs}
          activeKey={workspaceTabs.strip.activeKey}
          mruKeys={mruKeys}
          onActivate={activateWorkspaceTab}
          onClose={closeWorkspaceTab}
          onPin={pinWorkspaceTab}
          headerActions={headerActions}
          footer={footer}
          getItemSubtitle={getItemSubtitle}
          searchThreshold={6}
          labels={switcherLabels}
          inline={inlineDialog}
          className="mobile-workspace-tab-switcher"
        />
      )}
    </ScreenTopbarTrailingContext.Provider>
  )
}
