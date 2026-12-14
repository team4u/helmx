/**
 * Unified right-stage host container (`RightStageShell`).
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DropdownMenuItem,
  HelmxIcon,
  IconButton,
  KeepAliveBoundary,
  TabStrip,
  Tooltip,
  formatShortcutDisplay,
  useIsomorphicLayoutEffect,
  type HelmxIconName,
  type ScreenTabMetaUpdate,
  type TabStripItem,
  type TabStripLabels,
  type TabSwitcherSection,
} from '@helmx/ui'
import { ScreenParamsContext } from '@helmx/plugin-client'
import type { ScreenParamsScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import {
  buildCanonicalScreenSidebarEntries,
  partitionSidebarViewEntries,
} from '../shell/rail-views-preference.js'
import { SplitOpenMenu } from '../shell/SplitOpenMenu.js'
import {
  activeRightStageFrame,
  canPromoteRightFrame,
  collectRightStageConversationFrameIds,
  computeRightStageKeptAliveKeys,
  DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT,
  rightStageFrameKey,
  type RightStageFrame,
  type RightStageState,
} from '../lib/right-stage-model.js'
import {
  HelmxExternalStoreContext,
  useConversationArtifacts,
  useConversationBackgroundSlice,
  useConversationDetail,
  useConversations,
  useConversationSummary,
  useFocusedPanel,
  useGroupedUi,
  useLocationTargets,
  usePlugins,
  useRememberedRightConversationIds,
  useRightLocked,
  useRightMaximized,
  useRightStage,
  useStoreActions,
  useUiPreferences,
  useWorkbenchState,
  useWorkspaceTabs,
} from '../lib/store-context.js'
import { isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'
import { LockRightStageButton, MaximizeRightStageButton } from '../ui/SplitControls.js'
import { ArtifactPreviewSurface } from './ArtifactPreviewSurface.js'
import {
  EMPTY_COMPOSER_DIRTY_SUMMARY,
  getComposerDirtySummary,
  subscribeComposerDirty,
} from './composer-dirty.js'
import { ConversationPane } from './ConversationPane.js'
import {
  ConversationDirtySinkContext,
  pruneConversationWindows,
  touchConversationWindows,
  type ConversationWindowEntry,
} from './conversation-window-model.js'
import {
  clearRightStageTabDirty,
  EMPTY_RIGHT_STAGE_DIRTY_KEYS,
  getRightStageDirtyKeys,
  setRightStageTabDirty,
  subscribeRightStageDirty,
} from './right-stage-dirty.js'
import { useActivityFrameLifecycle } from './use-activity-frame-lifecycle.js'
import { WorkspaceFileSurface } from './WorkspaceFileSurface.js'
import { WorkbenchSurfaceBody } from './WorkbenchView.js'
import { useWorkbenchTabs } from './workbench-hooks.js'
import {
  buildRightStageTabStripItems,
  resolveEffectiveRightWorkbenchConvId,
  resolveRightFrameParentInfo,
  resolveRightFrameSwapEligibility,
  resolveRightFrameSwapTooltip,
  resolveRightStageAriaLabel,
  resolveRightWorkbenchPanelIcon,
} from './right-stage-view-model.js'

export interface RightStageTargetRenderOptions {
  visible?: boolean
  tabKey?: string
  onTabMetaChange?: (meta: ScreenTabMetaUpdate) => void
}

export interface RightStageShellProps {
  inline: boolean
  activeConversationId: number | undefined
  renderTargetPane: (
    target: Exclude<ResolvedTarget, { kind: 'conversation' }>,
    options?: RightStageTargetRenderOptions,
  ) => ReactNode
  disablePortal?: boolean
  onSwapWithPrimary?: (key: string) => void
  /** Bounded cross-tab keep-alive capacity for inline right-stage conversation frames. */
  conversationWindowLimit?: number
}

function sameScreenTabMeta(a: ScreenTabMetaUpdate | undefined, b: ScreenTabMetaUpdate): boolean {
  return (
    a !== undefined &&
    a.title === b.title &&
    a.icon === b.icon &&
    a.tooltip === b.tooltip &&
    a.dirty === b.dirty &&
    a.statusTone === b.statusTone &&
    a.statusLabel === b.statusLabel
  )
}

function RightStageFrameWrapper({ active, children }: { active: boolean; children: ReactNode }): ReactNode {
  return (
    <KeepAliveBoundary active={active}>
      <div className="right-stage-frame" data-right-frame-visible={active ? 'true' : 'false'} hidden={!active} aria-hidden={!active || undefined}>
        {children}
      </div>
    </KeepAliveBoundary>
  )
}

function RightStageTabBar({
  rightStage,
  tabItems,
  inline,
  visible,
  rightMaximized,
  rightLocked,
  closeShortcut,
  activeConversationId,
  workbenchScopeConvId,
  primaryDirty,
  dirtyTabKeySet,
  dirtyConvIds,
  onActivate,
  onReorder,
  onPin,
  onClose,
  onCloseOthers,
  onCloseToRight,
  onCloseAll,
  onCollapse,
  onOpenWorkbenchTab,
  onPromoteToPrimary,
  onSwapWithPrimary,
  onToggleMaximize,
  onToggleLock,
}: {
  rightStage: RightStageState
  tabItems: ReadonlyArray<TabStripItem>
  inline: boolean
  visible: boolean
  rightMaximized: boolean
  rightLocked: boolean
  closeShortcut?: string
  activeConversationId: number | undefined
  workbenchScopeConvId: number | undefined
  primaryDirty: boolean
  dirtyTabKeySet: ReadonlySet<string>
  dirtyConvIds: ReadonlySet<number>
  onActivate: (key: string) => void
  onReorder: (fromKey: string, toIndex: number) => void
  onPin: (key: string) => void
  onClose: (key: string) => void
  onCloseOthers: (keepKey: string) => void
  onCloseToRight: (pivotKey: string) => void
  onCloseAll: () => void
  onCollapse: () => void
  onOpenWorkbenchTab: (tab: string) => void
  onPromoteToPrimary: (key: string) => void
  onSwapWithPrimary?: (key: string) => void
  onToggleMaximize: () => void
  onToggleLock: () => void
}) {
  const { locale, t } = useWebLocale()
  const { primaryTarget } = useLocationTargets()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const uiPreferences = useUiPreferences()
  const { openTarget } = useStoreActions()
  const scopedSummary = useConversationSummary(workbenchScopeConvId)
  const scopedDetail = useConversationDetail(workbenchScopeConvId)
  const availableWorkbenchTabs = useWorkbenchTabs(workbenchScopeConvId, scopedSummary ?? scopedDetail)

  const openWorkbenchTabIds = useMemo(() => {
    const ids = new Set<string>()
    if (workbenchScopeConvId === undefined) return ids
    for (const frame of rightStage.tabs) {
      if (frame.kind === 'workbench' && (frame.conversationId ?? activeConversationId) === workbenchScopeConvId) {
        ids.add(frame.tab)
      }
    }
    return ids
  }, [rightStage.tabs, workbenchScopeConvId, activeConversationId])

  const unopenedWorkbenchTabs = useMemo(
    () => availableWorkbenchTabs.filter((panel) => !openWorkbenchTabIds.has(panel.id)),
    [availableWorkbenchTabs, openWorkbenchTabIds],
  )

  const unopenedBadgeTone = useMemo<'warn' | 'accent' | undefined>(() => {
    if (unopenedWorkbenchTabs.some((p) => p.count > 0 && p.tone === 'warn')) return 'warn'
    return unopenedWorkbenchTabs.some((p) => p.count > 0) ? 'accent' : undefined
  }, [unopenedWorkbenchTabs])

  const openRightKeys = useMemo(
    () => new Set(rightStage.tabs.map(rightStageFrameKey)),
    [rightStage.tabs],
  )

  const unopenedViews = useMemo(() => {
    const canonical = buildCanonicalScreenSidebarEntries({
      sidebarItems: groupedUi.sidebarItems,
      screens: groupedUi.screens,
      conversations,
      locale,
      plugins,
    })
    const { pinned, unpinned } = partitionSidebarViewEntries(canonical, uiPreferences.sidebarViews)
    return [...pinned, ...unpinned].filter(
      (entry) =>
        !isSameResolvedTarget(entry.target, primaryTarget) &&
        !openRightKeys.has(rightStageFrameKey(entry.target)),
    )
  }, [
    groupedUi.sidebarItems,
    groupedUi.screens,
    conversations,
    locale,
    plugins,
    uiPreferences.sidebarViews,
    primaryTarget,
    openRightKeys,
  ])

  const compactSections = useMemo<ReadonlyArray<TabSwitcherSection> | undefined>(() => {
    const sections: TabSwitcherSection[] = []
    if (workbenchScopeConvId !== undefined && unopenedWorkbenchTabs.length > 0) {
      sections.push({
        label: t('conv.rightStage.workbenchLabel'),
        items: unopenedWorkbenchTabs.map((panel) => ({
          key: panel.id,
          label: panel.label,
          icon: resolveRightWorkbenchPanelIcon(panel.id, groupedUi),
          trailing: panel.count > 0 ? <Badge tone={panel.tone}>{panel.count}</Badge> : undefined,
        })),
        onSelect: onOpenWorkbenchTab,
      })
    }
    if (unopenedViews.length > 0) {
      const targetByScreenKey = new Map(unopenedViews.map((entry) => [entry.screenKey, entry.target] as const))
      sections.push({
        label: t('shell.split.viewsSection'),
        items: unopenedViews.map((entry) => ({
          key: `view:${entry.screenKey}`,
          label: entry.label,
          icon: entry.icon as HelmxIconName,
        })),
        onSelect: (key) => {
          const screenKey = key.startsWith('view:') ? key.slice('view:'.length) : key
          const target = targetByScreenKey.get(screenKey)
          if (target !== undefined) openTarget(target, { split: true })
        },
      })
    }
    return sections.length > 0 ? sections : undefined
  }, [workbenchScopeConvId, unopenedWorkbenchTabs, unopenedViews, t, groupedUi, onOpenWorkbenchTab, openTarget])

  const labels = useMemo<TabStripLabels>(
    () => ({
      pin: t('shell.tabs.pin'),
      close: t('shell.tabs.close'),
      closeOthers: t('shell.tabs.closeOthers'),
      closeToRight: t('shell.tabs.closeToRight'),
      closeAll: t('shell.tabs.closeAll'),
      allTabs: t('shell.tabs.allTabs'),
      tabActions: t('shell.tabs.tabActions'),
      openTabsCount: (count: number) => (count === 1 ? t('shell.tabs.openTabsOne') : t('shell.tabs.openTabsCount', { count })),
    }),
    [t],
  )

  const frameByKey = useMemo(
    () => new Map(rightStage.tabs.map((frame) => [rightStageFrameKey(frame), frame] as const)),
    [rightStage.tabs],
  )

  const isFrameDirty = useCallback(
    (frame: RightStageFrame | undefined, key: string): boolean => {
      if (dirtyTabKeySet.has(key) || dirtyTabKeySet.has(`right-stage:${key}`)) return true
      if (frame?.kind === 'conversation') return dirtyConvIds.has(frame.conversationId)
      return false
    },
    [dirtyTabKeySet, dirtyConvIds],
  )

  const renderMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      const frame = frameByKey.get(item.key)
      if (frame === undefined) return null
      const promotable = canPromoteRightFrame(frame)
      const parentInfo = resolveRightFrameParentInfo(frame, conversations)
      const swapEligibility = resolveRightFrameSwapEligibility({
        frame,
        primaryDirty,
        rightDirty: isFrameDirty(frame, item.key),
        swapSupported: onSwapWithPrimary !== undefined,
      })
      if (!promotable && parentInfo === undefined && !inline) return null
      return (
        <>
          {promotable ? (
            <DropdownMenuItem
              icon="external-link"
              onSelect={() => {
                closeMenu()
                onPromoteToPrimary(item.key)
              }}
            >
              {t('conv.rightStage.moveToPrimary')}
            </DropdownMenuItem>
          ) : null}
          {inline ? (
            <DropdownMenuItem
              icon="columns"
              disabled={!swapEligibility.eligible || onSwapWithPrimary === undefined}
              title={resolveRightFrameSwapTooltip(swapEligibility, t)}
              onSelect={() => {
                if (!swapEligibility.eligible || onSwapWithPrimary === undefined) return
                closeMenu()
                onSwapWithPrimary(item.key)
              }}
            >
              {t('conv.rightStage.swapWithPrimary')}
            </DropdownMenuItem>
          ) : null}
          {parentInfo !== undefined ? (
            <DropdownMenuItem
              icon="arrow-up-right"
              onSelect={() => {
                closeMenu()
                openTarget({ kind: 'conversation', conversationId: parentInfo.parentId }, { split: true })
              }}
            >
              {t('conv.rightStage.openParentConversation', { id: parentInfo.parentId })}
            </DropdownMenuItem>
          ) : null}
        </>
      )
    },
    [conversations, frameByKey, inline, isFrameDirty, onPromoteToPrimary, onSwapWithPrimary, openTarget, primaryDirty, t],
  )

  const activeFrame = frameByKey.get(rightStage.activeKey)
  const activeSwapEligibility = resolveRightFrameSwapEligibility({
    frame: activeFrame,
    primaryDirty,
    rightDirty: isFrameDirty(activeFrame, rightStage.activeKey),
    swapSupported: onSwapWithPrimary !== undefined,
  })
  const activeSwapTooltip = resolveRightFrameSwapTooltip(activeSwapEligibility, t)

  const leading =
    inline && rightMaximized ? (
      <Tooltip content={t('conv.rightStage.exitMaximizeTitle')} side="bottom">
        <Button variant="secondary" size="sm" icon={<HelmxIcon name="arrow-left" size={13} />} className="right-stage-exit-maximize-btn" onClick={onToggleMaximize}>
          {t('conv.rightStage.exitMaximize')}
        </Button>
      </Tooltip>
    ) : undefined

  const trailing = (
    <div className="right-stage-tab-trailing">
      <SplitOpenMenu
        visible={visible}
        workbenchScopeConvId={workbenchScopeConvId}
        availableWorkbenchTabs={availableWorkbenchTabs}
        openWorkbenchTabIds={openWorkbenchTabIds}
        onOpenWorkbenchTab={onOpenWorkbenchTab}
        triggerIcon="layers"
        triggerLabel={t('conv.rightStage.openSplitMenu')}
        triggerClassName="right-stage-wb-picker-btn"
        badgeTone={unopenedBadgeTone}
      />
      {inline ? (
        <Tooltip content={activeSwapTooltip} side="bottom">
          <IconButton
            variant="ghost"
            size="sm"
            className="right-stage-swap-btn"
            icon={<HelmxIcon name="columns" size={14} />}
            aria-label={activeSwapTooltip}
            disabled={!activeSwapEligibility.eligible || onSwapWithPrimary === undefined}
            onClick={() => {
              if (activeSwapEligibility.eligible && onSwapWithPrimary !== undefined) {
                onSwapWithPrimary(rightStage.activeKey)
              }
            }}
          />
        </Tooltip>
      ) : null}
      <LockRightStageButton locked={rightLocked} onToggle={onToggleLock} />
      {inline ? <MaximizeRightStageButton maximized={rightMaximized} onToggle={onToggleMaximize} /> : null}
      <Tooltip content={t('conv.rightStage.collapseTitle', { shortcut: formatModShortcut('J') })} side="bottom">
        <IconButton
          variant="ghost"
          size="sm"
          className="right-stage-collapse-btn"
          icon={<HelmxIcon name="panel-right-close" size={14} />}
          aria-label={t('conv.rightStage.collapse')}
          onClick={onCollapse}
        />
      </Tooltip>
    </div>
  )

  return (
    <TabStrip
      variant="panel"
      visible={visible}
      className="right-stage-tab-bar"
      items={tabItems}
      activeKey={rightStage.activeKey}
      compactSections={compactSections}
      ariaLabel={t('conv.rightStage.tabStripAria')}
      onActivate={onActivate}
      onReorder={onReorder}
      onPin={onPin}
      onClose={onClose}
      onCloseOthers={onCloseOthers}
      onCloseToRight={onCloseToRight}
      onCloseAll={onCloseAll}
      renderMenuItems={renderMenuItems}
      leading={leading}
      trailing={trailing}
      labels={labels}
      closeShortcut={closeShortcut}
    />
  )
}

const EMPTY_WORKBENCH_ROUTE_PARAMS: Readonly<Record<string, string>> = Object.freeze({})

function FlattenedWorkbenchFrame({
  frame,
  primaryConversationId,
  rightLocked,
  lockedWorkbenchConversationId,
  isActive,
  onResetInvalidTab,
  onDirtyChange,
}: {
  frame: Extract<RightStageFrame, { kind: 'workbench' }>
  primaryConversationId: number | undefined
  rightLocked: boolean
  lockedWorkbenchConversationId: number | undefined
  isActive: boolean
  onResetInvalidTab: (tab: string) => void
  onDirtyChange: (dirty: boolean) => void
}) {
  const convId = resolveEffectiveRightWorkbenchConvId({
    frame,
    primaryConversationId,
    rightLocked,
    lockedWorkbenchConversationId,
  })
  const summary = useConversationSummary(convId)
  const detail = useConversationDetail(convId)
  const conversation = summary ?? detail
  const tabs = useWorkbenchTabs(convId, conversation)
  const { workbenchParams } = useWorkbenchState()
  const { setScreenParams } = useStoreActions()
  const routeParams = frame.params ?? EMPTY_WORKBENCH_ROUTE_PARAMS
  const setWorkbenchRouteParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }) => {
      setScreenParams(patch, { split: true, ...(options?.push === true ? { push: true } : {}) })
    },
    [setScreenParams],
  )
  const workbenchParamScope = useMemo<ScreenParamsScope>(
    () => ({
      params: routeParams,
      setParams: setWorkbenchRouteParams,
      isSplit: true,
    }),
    [routeParams, setWorkbenchRouteParams],
  )
  return (
    <ScreenParamsContext.Provider value={workbenchParamScope}>
      <div className="right-stage-wb-frame">
        <div className="helmx-workbench-view" data-workbench-panel={frame.tab}>
          <WorkbenchSurfaceBody
            conversationId={convId}
            conversation={conversation}
            activeTab={frame.tab}
            tabs={tabs}
            params={workbenchParams}
            onResetInvalidTab={onResetInvalidTab}
            onDirtyChange={onDirtyChange}
            active={isActive}
          />
        </div>
      </div>
    </ScreenParamsContext.Provider>
  )
}

function RightStageConversationFrameHost({
  frameKey,
  conversationId,
  isActive,
  onPromoteToPrimary,
}: {
  frameKey: string
  conversationId: number
  isActive: boolean
  onPromoteToPrimary: () => void
}): ReactNode {
  const { loadConversationDetail } = useStoreActions()
  const dirtySink = useActivityFrameLifecycle({
    frameDirtyKey: `right-stage:${frameKey}`,
    conversationId,
    visible: isActive,
    loadConversationDetail,
  })
  return (
    <ConversationDirtySinkContext.Provider value={dirtySink}>
      <RightStageFrameWrapper active={isActive}>
        <div className="right-stage-conv-frame">
          <ConversationPane conversationId={conversationId} isSplit onPromoteToPrimary={onPromoteToPrimary} staged={isActive} />
        </div>
      </RightStageFrameWrapper>
    </ConversationDirtySinkContext.Provider>
  )
}

function RightStageAuxiliaryFrameHost({
  frameKey,
  frame,
  isActive,
  primaryConversationId,
  rightLocked,
  lockedWorkbenchConversationId,
  onResetInvalidTab,
  onScreenTabMetaChange,
  renderTargetPane,
}: {
  frameKey: string
  frame: Exclude<RightStageFrame, { kind: 'conversation' }>
  isActive: boolean
  primaryConversationId: number | undefined
  rightLocked: boolean
  lockedWorkbenchConversationId: number | undefined
  onResetInvalidTab: (tab: string) => void
  onScreenTabMetaChange: (frameKey: string, meta: ScreenTabMetaUpdate | null) => void
  renderTargetPane: (target: Exclude<ResolvedTarget, { kind: 'conversation' }>, options?: RightStageTargetRenderOptions) => ReactNode
}): ReactNode {
  const dirtyRef = useRef(false)
  const tabMetaRef = useRef<ScreenTabMetaUpdate | null>(null)
  const mountedRef = useRef(true)

  const handleDirtyChange = useCallback(
    (dirty: boolean) => {
      if (!mountedRef.current) return
      dirtyRef.current = dirty
      setRightStageTabDirty(frameKey, dirty)
    },
    [frameKey],
  )
  const handleTabMetaChange = useCallback(
    (meta: ScreenTabMetaUpdate) => {
      if (!mountedRef.current) return
      dirtyRef.current = meta.dirty === true
      tabMetaRef.current = meta
      setRightStageTabDirty(frameKey, dirtyRef.current)
      onScreenTabMetaChange(frameKey, meta)
    },
    [frameKey, onScreenTabMetaChange],
  )

  useEffect(() => {
    mountedRef.current = true
    if (dirtyRef.current) setRightStageTabDirty(frameKey, true)
    if (tabMetaRef.current !== null) onScreenTabMetaChange(frameKey, tabMetaRef.current)
    return () => {
      mountedRef.current = false
      clearRightStageTabDirty(frameKey)
      onScreenTabMetaChange(frameKey, null)
    }
  }, [frameKey, onScreenTabMetaChange])

  let body: ReactNode
  if (frame.kind === 'workbench') {
    body = (
      <FlattenedWorkbenchFrame
        frame={frame}
        primaryConversationId={primaryConversationId}
        rightLocked={rightLocked}
        lockedWorkbenchConversationId={lockedWorkbenchConversationId}
        isActive={isActive}
        onResetInvalidTab={onResetInvalidTab}
        onDirtyChange={handleDirtyChange}
      />
    )
  } else if (frame.kind === 'file') {
    body = (
      <div
        className="right-stage-target-frame"
        data-right-frame-kind="file"
        data-conversation-id={frame.conversationId}
        data-file-path={frame.path}
        data-start-line={frame.startLine}
        data-end-line={frame.endLine}
      >
        <WorkspaceFileSurface conversationId={frame.conversationId} path={frame.path} startLine={frame.startLine} endLine={frame.endLine} active={isActive} />
      </div>
    )
  } else if (frame.kind === 'artifact') {
    body = (
      <div className="right-stage-target-frame" data-right-frame-kind="artifact" data-artifact-id={frame.artifactId} data-conversation-id={frame.conversationId}>
        <ArtifactPreviewSurface artifactId={frame.artifactId} conversationId={frame.conversationId} active={isActive} />
      </div>
    )
  } else {
    body = (
      <div className="right-stage-target-frame">
        {renderTargetPane(frame, { visible: isActive, tabKey: frameKey, onTabMetaChange: handleTabMetaChange })}
      </div>
    )
  }

  return <RightStageFrameWrapper active={isActive}>{body}</RightStageFrameWrapper>
}

export function RightStageShell({
  inline,
  activeConversationId,
  renderTargetPane,
  disablePortal = false,
  onSwapWithPrimary,
  conversationWindowLimit = DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT,
}: RightStageShellProps): ReactNode {
  const externalStore = useContext(HelmxExternalStoreContext)
  const rightStage = useRightStage()
  const rememberedRightConversationIds = useRememberedRightConversationIds()
  const { rightOpen } = useLocationTargets()
  const focusedPanel = useFocusedPanel()
  const rightMaximized = useRightMaximized()
  const rightLocked = useRightLocked()
  const workspaceTabs = useWorkspaceTabs()
  const conversations = useConversations()
  const { snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const groupedUi = useGroupedUi()
  const { locale, t } = useWebLocale()
  const actions = useStoreActions()

  const lastUnlockedConvIdRef = useRef<number | undefined>(activeConversationId)
  const lockedWorkbenchConvIdRef = useRef<number | undefined>(undefined)
  if (!rightLocked) {
    lockedWorkbenchConvIdRef.current = undefined
    lastUnlockedConvIdRef.current = activeConversationId
  } else if (lockedWorkbenchConvIdRef.current === undefined) {
    lockedWorkbenchConvIdRef.current = lastUnlockedConvIdRef.current ?? activeConversationId
  }
  const lockedWorkbenchConversationId = rightLocked ? lockedWorkbenchConvIdRef.current : undefined

  const activeFrame = activeRightStageFrame(rightStage)
  const hasLiveRightTabs = rightStage.tabs.length > 0 && activeFrame !== undefined
  const isVisibleStage = rightOpen && hasLiveRightTabs
  const activeInlineConvId =
    inline && isVisibleStage && activeFrame.kind === 'conversation'
      ? activeFrame.conversationId
      : null

  const [convWindows, setConvWindows] = useState<ReadonlyArray<ConversationWindowEntry>>(() =>
    activeInlineConvId !== null ? [{ conversationId: activeInlineConvId, lastUsedAt: 1 }] : [],
  )
  const stageTokenRef = useRef<symbol | null>(null)
  const prevActiveInlineConvIdRef = useRef<number | null>(activeInlineConvId)
  const busyIdsRef = useRef<ReadonlySet<number>>(new Set())
  const busyIds = new Set<number>()
  for (const conv of conversations) {
    if (conv.status === 'working' || conv.status === 'blocked' || conv.pendingAskCount > 0) {
      busyIds.add(conv.id)
    }
  }
  busyIdsRef.current = busyIds

  const eligibleConvIds = useMemo(() => {
    const ids = new Set<number>(rememberedRightConversationIds)
    for (const id of collectRightStageConversationFrameIds(rightStage)) {
      ids.add(id)
    }
    return ids
  }, [rightStage, rememberedRightConversationIds])

  useIsomorphicLayoutEffect(() => {
    if (!inline || !externalStore) return
    const token = Symbol('right-stage-conversation-windows')
    stageTokenRef.current = token
    externalStore.attachWindowStage(token, 'right')
    return () => {
      if (stageTokenRef.current === token) stageTokenRef.current = null
      externalStore.detachWindowStage(token)
    }
  }, [inline, externalStore])

  useIsomorphicLayoutEffect(() => {
    const prevActive = prevActiveInlineConvIdRef.current
    prevActiveInlineConvIdRef.current = activeInlineConvId
    if (!inline) {
      setConvWindows((current) => (current.length === 0 ? current : []))
      return
    }
    setConvWindows((current) => {
      const pruned = pruneConversationWindows(current, eligibleConvIds)
      const needsTouch =
        activeInlineConvId !== null &&
        eligibleConvIds.has(activeInlineConvId) &&
        (prevActive !== activeInlineConvId ||
          !pruned.some((w) => w.conversationId === activeInlineConvId) ||
          pruned.length > conversationWindowLimit)
      return needsTouch
        ? touchConversationWindows(pruned, activeInlineConvId, conversationWindowLimit, busyIdsRef.current)
        : pruned
    })
  }, [inline, eligibleConvIds, activeInlineConvId, conversationWindowLimit])

  useIsomorphicLayoutEffect(() => {
    const token = stageTokenRef.current
    if (!inline || !externalStore || token === null) return
    externalStore.syncRetainedConversationWindows(
      token,
      convWindows.map((window) => window.conversationId),
    )
  }, [inline, externalStore, convWindows])
  const activeConvDetail = useConversationDetail(activeFrame?.kind === 'conversation' ? activeFrame.conversationId : undefined)
  const workbenchScopeConvId = useMemo(
    () =>
      resolveEffectiveRightWorkbenchConvId({
        frame: activeFrame,
        primaryConversationId: activeConversationId,
        rightLocked,
        lockedWorkbenchConversationId,
      }),
    [activeFrame, activeConversationId, rightLocked, lockedWorkbenchConversationId],
  )
  const scopedArtifacts = useConversationArtifacts(workbenchScopeConvId)
  const primaryArtifacts = useConversationArtifacts(
    activeConversationId !== undefined && activeConversationId !== workbenchScopeConvId ? activeConversationId : undefined,
  )
  const artifactNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const list of [scopedArtifacts, primaryArtifacts]) {
      if (Array.isArray(list)) for (const item of list) names.set(item.id, item.name)
    }
    return names
  }, [scopedArtifacts, primaryArtifacts])

  const rightDirtyKeys = useSyncExternalStore(subscribeRightStageDirty, getRightStageDirtyKeys, () => EMPTY_RIGHT_STAGE_DIRTY_KEYS)
  const dirtyTabKeySet = useMemo(() => new Set(rightDirtyKeys), [rightDirtyKeys])
  const composerDirtySummary = useSyncExternalStore(subscribeComposerDirty, getComposerDirtySummary, () => EMPTY_COMPOSER_DIRTY_SUMMARY)
  const dirtyConvIds = useMemo(() => new Set(composerDirtySummary.conversationIds), [composerDirtySummary.conversationIds])
  const primaryDirty = useMemo(() => {
    const activeTab = workspaceTabs.strip.tabs.find((tab) => tab.key === workspaceTabs.strip.activeKey)
    if (activeTab?.dirty === true) return true
    return activeConversationId !== undefined && dirtyConvIds.has(activeConversationId)
  }, [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, activeConversationId, dirtyConvIds])
  const swapHandler = useMemo(
    () => onSwapWithPrimary ?? ((key: string) => { actions.swapPrimaryAndRightTarget(key) }),
    [onSwapWithPrimary, actions],
  )

  const [screenDynamicMetaByKey, setScreenDynamicMetaByKey] = useState<ReadonlyMap<string, ScreenTabMetaUpdate>>(() => new Map())

  const handleScreenTabMetaChange = useCallback((frameKey: string, meta: ScreenTabMetaUpdate | null) => {
    setScreenDynamicMetaByKey((prev) => {
      const existing = prev.get(frameKey)
      if (meta === null) {
        if (existing === undefined) return prev
        const next = new Map(prev)
        next.delete(frameKey)
        return next
      }
      if (sameScreenTabMeta(existing, meta)) return prev
      const next = new Map(prev)
      next.set(frameKey, meta)
      return next
    })
  }, [])

  const tabItems = useMemo(
    () =>
      buildRightStageTabStripItems({
        rightStage,
        conversations,
        background: backgroundSnapshot.byConversation,
        activeConversationDetailTitle: activeConvDetail?.title,
        primaryConversationId: activeConversationId,
        rightLocked,
        lockedWorkbenchConversationId,
        artifactNames,
        dirtyTabKeys: dirtyTabKeySet,
        dynamicMetaByKey: screenDynamicMetaByKey,
        groupedUi,
        locale,
        t,
      }),
    [rightStage, conversations, backgroundSnapshot.byConversation, activeConvDetail, activeConversationId, rightLocked, lockedWorkbenchConversationId, artifactNames, dirtyTabKeySet, screenDynamicMetaByKey, groupedUi, locale, t],
  )

  const keptAliveKeys = useMemo(() => computeRightStageKeptAliveKeys(rightStage), [rightStage])
  const activeAriaLabel = useMemo(
    () =>
      activeFrame !== undefined
        ? resolveRightStageAriaLabel({
            activeFrame,
            conversations,
            activeConversationDetailTitle: activeConvDetail?.title,
            artifactNames,
            groupedUi,
            locale,
            t,
          })
        : t('conv.rightStage.stageAria'),
    [activeFrame, conversations, activeConvDetail, artifactNames, groupedUi, locale, t],
  )

  if (!inline) {
    if (!hasLiveRightTabs || !rightOpen) return null
  } else if (!hasLiveRightTabs && convWindows.length === 0) {
    return null
  }

  const closeShortcut = !inline || focusedPanel === 'split' ? formatShortcutDisplay('Alt+W') : undefined

  const stageContent = (
    <>
      {hasLiveRightTabs ? (
        <RightStageTabBar
          rightStage={rightStage}
          tabItems={tabItems}
          inline={inline}
          visible={isVisibleStage}
          rightMaximized={rightMaximized}
          rightLocked={rightLocked}
          closeShortcut={closeShortcut}
          activeConversationId={activeConversationId}
          workbenchScopeConvId={workbenchScopeConvId}
          primaryDirty={primaryDirty}
          dirtyTabKeySet={dirtyTabKeySet}
          dirtyConvIds={dirtyConvIds}
          onActivate={actions.activateRightTab}
          onReorder={actions.reorderRightTab}
          onPin={actions.pinRightTab}
          onClose={actions.closeRightTab}
          onCloseOthers={actions.closeOtherRightTabs}
          onCloseToRight={actions.closeRightTabsToRight}
          onCloseAll={actions.closeRightStage}
          onCollapse={actions.collapseRightStage}
          onOpenWorkbenchTab={(tab) => actions.openRightWorkbench({ tab, conversationId: workbenchScopeConvId })}
          onPromoteToPrimary={actions.promoteRightTargetToPrimary}
          onSwapWithPrimary={swapHandler}
          onToggleMaximize={actions.toggleRightMaximized}
          onToggleLock={actions.toggleRightLocked}
        />
      ) : null}
      <div className="right-stage-body">
        {inline ? (
          <>
            {convWindows.map((win) => {
              const key = `c:${win.conversationId}`
              const isActive = isVisibleStage && key === rightStage.activeKey
              return (
                <RightStageConversationFrameHost
                  key={key}
                  frameKey={key}
                  conversationId={win.conversationId}
                  isActive={isActive}
                  onPromoteToPrimary={() => actions.promoteRightTargetToPrimary(key)}
                />
              )
            })}
            {hasLiveRightTabs &&
              rightStage.tabs.map((frame) => {
                if (frame.kind === 'conversation') return null
                const key = rightStageFrameKey(frame)
                if (!keptAliveKeys.has(key)) return null
                const isActive = isVisibleStage && key === rightStage.activeKey
                return (
                  <RightStageAuxiliaryFrameHost
                    key={key}
                    frameKey={key}
                    frame={frame}
                    isActive={isActive}
                    primaryConversationId={activeConversationId}
                    rightLocked={rightLocked}
                    lockedWorkbenchConversationId={lockedWorkbenchConversationId}
                    onResetInvalidTab={actions.setWorkbenchTab}
                    onScreenTabMetaChange={handleScreenTabMetaChange}
                    renderTargetPane={renderTargetPane}
                  />
                )
              })}
          </>
        ) : (
          rightStage.tabs.map((frame) => {
            const key = rightStageFrameKey(frame)
            if (!keptAliveKeys.has(key)) return null
            const isActive = isVisibleStage && key === rightStage.activeKey
            return frame.kind === 'conversation' ? (
              <RightStageConversationFrameHost
                key={key}
                frameKey={key}
                conversationId={frame.conversationId}
                isActive={isActive}
                onPromoteToPrimary={() => actions.promoteRightTargetToPrimary(key)}
              />
            ) : (
              <RightStageAuxiliaryFrameHost
                key={key}
                frameKey={key}
                frame={frame}
                isActive={isActive}
                primaryConversationId={activeConversationId}
                rightLocked={rightLocked}
                lockedWorkbenchConversationId={lockedWorkbenchConversationId}
                onResetInvalidTab={actions.setWorkbenchTab}
                onScreenTabMetaChange={handleScreenTabMetaChange}
                renderTargetPane={renderTargetPane}
              />
            )
          })
        )}
      </div>
    </>
  )

  if (inline) {
    return (
      <div
        className="right-stage-shell is-inline"
        data-right-mode="inline"
        data-right-collapsed={!isVisibleStage ? 'true' : undefined}
        data-right-tab-count={rightStage.tabs.length}
        data-right-conversation-windows={convWindows.length}
        hidden={!isVisibleStage}
        aria-hidden={!isVisibleStage || undefined}
        aria-label={activeAriaLabel}
      >
        {stageContent}
      </div>
    )
  }

  return (
    <Dialog open modal inline={disablePortal} onOpenChange={(open) => { if (!open) actions.collapseRightStage() }}>
      <DialogPortal inline={disablePortal}>
        <DialogOverlay className="right-stage-overlay-backdrop" aria-label={t('conv.rightStage.collapse')} />
        <DialogContent
          className="right-stage-overlay-dialog"
          data-helmx-panel="split"
          data-right-mode="overlay"
          data-right-tab-count={rightStage.tabs.length}
          aria-label={activeAriaLabel}
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            if (rightStage.tabs.length > 1 && rightStage.previewKey === rightStage.activeKey) {
              actions.closeRightTab(rightStage.activeKey)
            } else {
              actions.collapseRightStage()
            }
          }}
        >
          <DialogTitle className="sr-only">{activeAriaLabel}</DialogTitle>
          {stageContent}
        </DialogContent>
      </DialogPortal>
    </Dialog>
  )
}
