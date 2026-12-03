/**
 * Host workspace multi-tab bar (`@helmx/web`).
 *
 * Mounted inside `.helmx-primary-pane` directly above the primary pane content
 * (always visible on desktop for zero layout shift & 100% discoverability;
 * shown on mobile `<= 860px` once 2+ tabs are open).
 *
 * URL hash (`location.hash`) remains the single source of truth for the active
 * `primaryTarget`; background tabs are never serialized into the hash, and closing
 * a tab never deletes the underlying conversation.
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  DropdownMenuItem,
  HelmxIcon,
  IconButton,
  TabStrip,
  Tooltip,
  type TabStripItem,
  type TabStripLabels,
} from '@helmx/ui'
import type { ConversationSummary, Profile } from '@helmx/protocol/browser'
import { useIsomorphicLayoutEffect } from '../conversation/agent-standby/use-isomorphic-layout-effect.js'
import { openStandbyWithFocus } from '../conversation/standby-focus.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { defaultSpaceTarget } from '../lib/space-navigation.js'
import {
  useAuthConnection,
  useConversations,
  useGroupedUi,
  useHomeLandingPending,
  useLocationTargets,
  usePlugins,
  useProfilesSlice,
  useStoreActions,
} from '../lib/store-context.js'
import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import {
  activateWorkspaceTab,
  closeAllWorkspaceTabs,
  closeOtherWorkspaceTabs,
  closeWorkspaceTab,
  closeWorkspaceTabsToRight,
  consumeStandbyTabCommit,
  isWorkspaceTargetPruned,
  loadWorkspaceTabs,
  pinWorkspaceTab,
  reconcileWorkspaceTabsCatalog,
  resolvePrimaryNewTopicProfileId,
  resolveWorkspaceTabTarget,
  saveWorkspaceTabs,
  seedSinglePreviewWorkspaceTab,
  shouldShowWorkspaceTabBar,
  syncWorkspacePrimaryTarget,
  type WorkspaceTabsCatalog,
  type WorkspaceTabsControllerState,
} from './workspace-tabs-model.js'

export interface WorkspaceTabBarProps {
  className?: string
}

export function WorkspaceTabBar({ className }: WorkspaceTabBarProps): ReactNode {
  const { kernelBootId } = useAuthConnection()
  const { primaryTarget } = useLocationTargets()
  const homeLandingPending = useHomeLandingPending()
  const isMobileViewport = useMaxWidthMediaQuery(860)
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const { profiles, profilesLoaded, assetsLoaded } = useProfilesSlice()
  const { openTarget } = useStoreActions()
  const { locale, t } = useWebLocale()

  const conversationsLoadedRef = useRef(false)
  if (conversations.length > 0 || kernelBootId !== null) {
    conversationsLoadedRef.current = true
  }
  const conversationsLoaded = conversationsLoadedRef.current

  const pluginsLoadedRef = useRef(false)
  if (plugins.length > 0 || kernelBootId !== null) {
    pluginsLoadedRef.current = true
  }
  const pluginsLoaded = pluginsLoadedRef.current

  const catalog = useMemo<WorkspaceTabsCatalog>(
    () => ({
      conversations,
      conversationsLoaded,
      plugins,
      pluginsLoaded,
      groupedUi,
      profiles,
      locale,
      t,
    }),
    [conversations, conversationsLoaded, plugins, pluginsLoaded, groupedUi, profiles, locale, t],
  )

  const [state, setState] = useState<WorkspaceTabsControllerState>(() => {
    const loaded = loadWorkspaceTabs(catalog)
    if (homeLandingPending) return loaded
    const synced = syncWorkspacePrimaryTarget(loaded, primaryTarget, catalog)
    return reconcileWorkspaceTabsCatalog(synced, catalog)
  })

  const stateRef = useRef(state)
  stateRef.current = state
  const catalogRef = useRef(catalog)
  catalogRef.current = catalog
  const primaryTargetRef = useRef(primaryTarget)
  primaryTargetRef.current = primaryTarget

  const lastSyncedPrimaryRef = useRef<ResolvedTarget | null>(
    homeLandingPending ? null : primaryTarget,
  )
  const knownConvIdsBeforeStandbyRef = useRef<Set<number>>(
    new Set(conversations.map((c) => c.id)),
  )

  useIsomorphicLayoutEffect(() => {
    if (homeLandingPending) {
      lastSyncedPrimaryRef.current = null
      const reconciled = reconcileWorkspaceTabsCatalog(stateRef.current, catalog)
      if (reconciled !== stateRef.current) {
        stateRef.current = reconciled
        setState(reconciled)
        saveWorkspaceTabs(reconciled)
      }
      return
    }

    const prevPrimary = lastSyncedPrimaryRef.current
    const primaryChanged =
      prevPrimary === null || !isSameResolvedTarget(prevPrimary, primaryTarget)

    let committedFromStandbyProfileId: string | undefined
    if (
      primaryChanged &&
      prevPrimary !== null &&
      prevPrimary.kind === 'agent' &&
      primaryTarget.kind === 'conversation'
    ) {
      const explicitCommit = consumeStandbyTabCommit(
        prevPrimary.profileId,
        primaryTarget.conversationId,
      )
      const matchedConv = conversations.find((c) => c.id === primaryTarget.conversationId)
      const isNewProfileConversation =
        !knownConvIdsBeforeStandbyRef.current.has(primaryTarget.conversationId) &&
        (matchedConv === undefined || matchedConv.profileId === prevPrimary.profileId)
      if (explicitCommit || isNewProfileConversation) {
        committedFromStandbyProfileId = prevPrimary.profileId
      }
    }

    if (primaryTarget.kind !== 'agent') {
      knownConvIdsBeforeStandbyRef.current = new Set(conversations.map((c) => c.id))
    } else if (primaryChanged) {
      knownConvIdsBeforeStandbyRef.current = new Set(conversations.map((c) => c.id))
    }

    let next = stateRef.current
    const primaryPruned = isWorkspaceTargetPruned(primaryTarget, catalog)

    if (!primaryPruned && (primaryChanged || next.strip.activeKey === '')) {
      next = syncWorkspacePrimaryTarget(
        next,
        primaryTarget,
        catalog,
        committedFromStandbyProfileId !== undefined
          ? { committedFromStandbyProfileId }
          : undefined,
      )
    }

    lastSyncedPrimaryRef.current = primaryTarget
    next = reconcileWorkspaceTabsCatalog(next, catalog)

    if (next !== stateRef.current) {
      stateRef.current = next
      setState(next)
      saveWorkspaceTabs(next)
    }

    if (primaryPruned && next.strip.activeKey !== '') {
      const neighbor = resolveWorkspaceTabTarget(next, next.strip.activeKey)
      if (neighbor !== null && !isSameResolvedTarget(neighbor, primaryTarget)) {
        openTarget(neighbor, { history: 'replace' })
      }
    }
  }, [homeLandingPending, primaryTarget, catalog, conversations, openTarget])

  const commitAfterClose = useCallback(
    (prevActiveKey: string, next: WorkspaceTabsControllerState) => {
      if (next.strip.tabs.length > 0) {
        stateRef.current = next
        setState(next)
        saveWorkspaceTabs(next)
        if (next.strip.activeKey !== '' && next.strip.activeKey !== prevActiveKey) {
          const neighborTarget = resolveWorkspaceTabTarget(next, next.strip.activeKey)
          if (neighborTarget !== null && !isSameResolvedTarget(neighborTarget, primaryTargetRef.current)) {
            openTarget(neighborTarget, { history: 'replace' })
          }
        }
        return
      }

      saveWorkspaceTabs(next)
      const standbyProfileId = resolvePrimaryNewTopicProfileId({
        primaryTarget: primaryTargetRef.current,
        conversations: catalogRef.current.conversations,
        profiles: catalogRef.current.profiles,
        plugins: catalogRef.current.plugins,
      })
      if (standbyProfileId !== null) {
        const standbyFallback: ResolvedTarget = { kind: 'agent', profileId: standbyProfileId }
        if (isSameResolvedTarget(standbyFallback, primaryTargetRef.current)) {
          const seeded = seedSinglePreviewWorkspaceTab(primaryTargetRef.current, catalogRef.current)
          stateRef.current = seeded
          setState(seeded)
          return
        }
        stateRef.current = next
        setState(next)
        openTarget(standbyFallback, { history: 'replace' })
        return
      }

      const fallback = defaultSpaceTarget('conversations', {
        conversations: catalogRef.current.conversations as ConversationSummary[],
        profiles: catalogRef.current.profiles as Profile[],
        plugins: catalogRef.current.plugins,
        assetsLoaded: profilesLoaded || assetsLoaded,
        grouped: groupedUi,
      })
      if (fallback !== null && !isSameResolvedTarget(fallback, primaryTargetRef.current)) {
        stateRef.current = next
        setState(next)
        openTarget(fallback, { history: 'replace' })
        return
      }

      const seeded = seedSinglePreviewWorkspaceTab(primaryTargetRef.current, catalogRef.current)
      stateRef.current = seeded
      setState(seeded)
    },
    [assetsLoaded, groupedUi, openTarget, profilesLoaded],
  )

  const handleActivate = useCallback(
    (key: string) => {
      const next = activateWorkspaceTab(stateRef.current, key, catalogRef.current)
      if (next !== stateRef.current) {
        stateRef.current = next
        setState(next)
        saveWorkspaceTabs(next)
      }
      const target = resolveWorkspaceTabTarget(next, key)
      if (target !== null && !isSameResolvedTarget(target, primaryTargetRef.current)) {
        openTarget(target, { history: 'push' })
      }
    },
    [openTarget],
  )

  const handlePin = useCallback((key: string) => {
    const next = pinWorkspaceTab(stateRef.current, key)
    if (next !== stateRef.current) {
      stateRef.current = next
      setState(next)
      saveWorkspaceTabs(next)
    }
  }, [])

  const handleClose = useCallback(
    (key: string) => {
      const prevActiveKey = stateRef.current.strip.activeKey
      const next = closeWorkspaceTab(stateRef.current, key, catalogRef.current)
      if (next === stateRef.current) return
      commitAfterClose(prevActiveKey, next)
    },
    [commitAfterClose],
  )

  const handleCloseOthers = useCallback(
    (keepKey: string) => {
      const prevActiveKey = stateRef.current.strip.activeKey
      const next = closeOtherWorkspaceTabs(stateRef.current, keepKey, catalogRef.current)
      if (next === stateRef.current) return
      commitAfterClose(prevActiveKey, next)
    },
    [commitAfterClose],
  )

  const handleCloseToRight = useCallback(
    (pivotKey: string) => {
      const prevActiveKey = stateRef.current.strip.activeKey
      const next = closeWorkspaceTabsToRight(stateRef.current, pivotKey, catalogRef.current)
      if (next === stateRef.current) return
      commitAfterClose(prevActiveKey, next)
    },
    [commitAfterClose],
  )

  const handleCloseAll = useCallback(() => {
    const prevActiveKey = stateRef.current.strip.activeKey
    const next = closeAllWorkspaceTabs(stateRef.current, catalogRef.current)
    if (next === stateRef.current) return
    commitAfterClose(prevActiveKey, next)
  }, [commitAfterClose])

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

  const renderContextMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      const target = resolveWorkspaceTabTarget(stateRef.current, item.key)
      if (target === null || (target.kind !== 'conversation' && target.kind !== 'screen')) {
        return null
      }
      return (
        <DropdownMenuItem
          icon="columns"
          onSelect={() => {
            closeMenu()
            const latestTarget = resolveWorkspaceTabTarget(stateRef.current, item.key) ?? target
            openTarget(latestTarget, { split: true })
          }}
        >
          {t('shell.tabs.splitRight')}
        </DropdownMenuItem>
      )
    },
    [openTarget, t],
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

  if (!shouldShowWorkspaceTabBar(state, { isMobileViewport, homeLandingPending })) {
    return null
  }

  return (
    <TabStrip
      variant="workspace"
      className={className ? `workspace-tab-bar ${className}` : 'workspace-tab-bar'}
      ariaLabel={t('shell.tabs.ariaLabel')}
      items={state.strip.tabs}
      activeKey={state.strip.activeKey}
      onActivate={handleActivate}
      onPin={handlePin}
      onClose={handleClose}
      onCloseOthers={handleCloseOthers}
      onCloseToRight={handleCloseToRight}
      onCloseAll={handleCloseAll}
      renderContextMenuItems={renderContextMenuItems}
      trailing={trailing}
      labels={labels}
    />
  )
}
