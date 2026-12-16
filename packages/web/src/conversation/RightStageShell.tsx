/** Unified right-stage host container (`RightStageShell`). */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Badge, Button, Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle, DropdownMenuItem, DropdownMenuSeparator,
  HelmxIcon, IconButton, KeepAliveBoundary, ScreenTopbarNavigationContext, TabCountButton, TabStrip, TabSwitcherDialog, Tooltip, formatShortcutDisplay,
  useIsomorphicLayoutEffect, useScreenTopbarNavigation, type HelmxIconName, type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate, type TabStripItem,
  type TabStripLabels, type TabSwitcherDialogLabels, type TabSwitcherSection,
} from '@helmx/ui'
import { ScreenParamsContext } from '@helmx/plugin-client'
import type { ScreenParamsScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  activeRightStageFrame, canPromoteRightFrame, collectRightStageConversationFrameIds,
  computeRightStageKeptAliveKeys, DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT,
  rightStageFrameKey, type RightStageFrame, type RightStageState,
} from '../lib/right-stage-model.js'
import {
  HelmxExternalStoreContext, useConversationArtifacts, useConversationBackgroundSlice,
  useConversationDetail, useConversations, useConversationSummary, useFocusedPanel, useGroupedUi,
  useLocationTargets, usePlugins, useRememberedRightConversationIds, useRightLocked,
  useRightMaximized, useRightStage, useStoreActions, useUiPreferences, useWorkbenchState, useWorkspaceTabs,
} from '../lib/store-context.js'
import { COMPACT_MOBILE_MAX_WIDTH, isSameResolvedTarget, type ResolvedTarget } from '../lib/types.js'
import { useElementWidth } from '../lib/use-element-width.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { buildCanonicalScreenSidebarEntries, partitionSidebarViewEntries } from '../shell/rail-views-preference.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { SplitOpenMenu } from '../shell/SplitOpenMenu.js'
import { LockRightStageButton, MaximizeRightStageButton } from '../ui/SplitControls.js'
import { ArtifactPreviewSurface } from './ArtifactPreviewSurface.js'
import {
  clearRightStageTabDirty, EMPTY_COMPOSER_DIRTY_SUMMARY, EMPTY_RIGHT_STAGE_DIRTY_KEYS,
  getComposerDirtySummary, getRightStageDirtyKeys, setRightStageTabDirty,
  subscribeComposerDirty, subscribeRightStageDirty,
} from './conversation-stores.js'
import { ConversationPane } from './ConversationPane.js'
import {
  ConversationDirtySinkContext, pruneConversationWindows, touchConversationWindows, type ConversationWindowEntry,
} from './conversation-window-model.js'
import {
  buildRightStageTabStripItems, resolveEffectiveRightWorkbenchConvId, resolveRightFrameParentInfo,
  resolveRightFrameSwapEligibility, resolveRightFrameSwapTooltip, resolveRightStageAriaLabel, resolveRightWorkbenchPanelIcon,
} from './right-stage-view-model.js'
import { useActivityFrameLifecycle } from './use-activity-frame-lifecycle.js'
import { useWorkbenchTabs } from './workbench-hooks.js'
import { WorkbenchSurfaceBody } from './WorkbenchView.js'
import { WorkspaceFileSurface } from './WorkspaceFileSurface.js'

export interface RightStageTargetRenderOptions {
  visible?: boolean; tabKey?: string; onTabMetaChange?: (meta: ScreenTabMetaUpdate) => void
  setBeforeTabClose?: (handler: ScreenBeforeTabCloseHandler | null) => void
}
export interface RightStageShellProps {
  inline: boolean
  activeConversationId: number | undefined
  renderTargetPane: (target: Exclude<ResolvedTarget, { kind: 'conversation' }>, options?: RightStageTargetRenderOptions) => ReactNode
  disablePortal?: boolean
  onSwapWithPrimary?: (key: string) => void
  conversationWindowLimit?: number
}

const EMPTY_WORKBENCH_ROUTE_PARAMS: Readonly<Record<string, string>> = Object.freeze({})

const sameScreenTabMeta = (a: ScreenTabMetaUpdate | undefined, b: ScreenTabMetaUpdate): boolean =>
  a !== undefined && a.title === b.title && a.icon === b.icon && a.tooltip === b.tooltip &&
  a.dirty === b.dirty && a.statusTone === b.statusTone && a.statusLabel === b.statusLabel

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
  rightStage, tabItems, inline, visible, rightMaximized, rightLocked, closeShortcut,
  activeConversationId, workbenchScopeConvId, primaryDirty, dirtyTabKeySet, dirtyConvIds,
  onOpenWorkbenchTab, onSwapWithPrimary, onCloseTab, onCloseOthers, onCloseToRight, onCloseAll,
}: {
  rightStage: RightStageState; tabItems: ReadonlyArray<TabStripItem>; inline: boolean; visible: boolean
  rightMaximized: boolean; rightLocked: boolean; closeShortcut?: string
  activeConversationId: number | undefined; workbenchScopeConvId: number | undefined
  primaryDirty: boolean; dirtyTabKeySet: ReadonlySet<string>; dirtyConvIds: ReadonlySet<number>
  onOpenWorkbenchTab: (tab: string) => void; onSwapWithPrimary?: (key: string) => void
  onCloseTab: (key: string) => void; onCloseOthers: (keepKey: string) => void
  onCloseToRight: (pivotKey: string) => void; onCloseAll: () => void
}) {
  const { locale, t } = useWebLocale()
  const { primaryTarget } = useLocationTargets()
  const conversations = useConversations()
  const plugins = usePlugins()
  const groupedUi = useGroupedUi()
  const uiPreferences = useUiPreferences()
  const actions = useStoreActions()
  const scopedSummary = useConversationSummary(workbenchScopeConvId)
  const scopedDetail = useConversationDetail(workbenchScopeConvId)
  const availableWorkbenchTabs = useWorkbenchTabs(workbenchScopeConvId, scopedSummary ?? scopedDetail)

  const openWorkbenchTabIds = useMemo(() => {
    const ids = new Set<string>()
    if (workbenchScopeConvId !== undefined) {
      for (const frame of rightStage.tabs) {
        if (frame.kind === 'workbench' && (frame.conversationId ?? activeConversationId) === workbenchScopeConvId) ids.add(frame.tab)
      }
    }
    return ids
  }, [rightStage.tabs, workbenchScopeConvId, activeConversationId])

  const unopenedWorkbenchTabs = useMemo(() => availableWorkbenchTabs.filter((p) => !openWorkbenchTabIds.has(p.id)), [availableWorkbenchTabs, openWorkbenchTabIds])
  const unopenedBadgeTone = useMemo<'warn' | 'accent' | undefined>(
    () => (unopenedWorkbenchTabs.some((p) => p.count > 0 && p.tone === 'warn') ? 'warn' : unopenedWorkbenchTabs.some((p) => p.count > 0) ? 'accent' : undefined),
    [unopenedWorkbenchTabs],
  )
  const openRightKeys = useMemo(() => new Set(rightStage.tabs.map(rightStageFrameKey)), [rightStage.tabs])
  const unopenedViews = useMemo(() => {
    const canonical = buildCanonicalScreenSidebarEntries({ sidebarItems: groupedUi.sidebarItems, screens: groupedUi.screens, conversations, locale, plugins })
    const { pinned, unpinned } = partitionSidebarViewEntries(canonical, uiPreferences.sidebarViews)
    return [...pinned, ...unpinned].filter((e) => !isSameResolvedTarget(e.target, primaryTarget) && !openRightKeys.has(rightStageFrameKey(e.target)))
  }, [groupedUi.sidebarItems, groupedUi.screens, conversations, locale, plugins, uiPreferences.sidebarViews, primaryTarget, openRightKeys])

  const compactSections = useMemo<ReadonlyArray<TabSwitcherSection> | undefined>(() => {
    const sections: TabSwitcherSection[] = []
    if (workbenchScopeConvId !== undefined && unopenedWorkbenchTabs.length > 0) {
      sections.push({
        label: t('conv.rightStage.workbenchLabel'),
        items: unopenedWorkbenchTabs.map((p) => ({
          key: p.id, label: p.label, icon: resolveRightWorkbenchPanelIcon(p.id, groupedUi),
          trailing: p.count > 0 ? <Badge tone={p.tone}>{p.count}</Badge> : undefined,
        })),
        onSelect: onOpenWorkbenchTab,
      })
    }
    if (unopenedViews.length > 0) {
      const targetByKey = new Map(unopenedViews.map((e) => [e.screenKey, e.target] as const))
      sections.push({
        label: t('shell.split.viewsSection'),
        items: unopenedViews.map((e) => ({ key: `view:${e.screenKey}`, label: e.label, icon: e.icon as HelmxIconName })),
        onSelect: (key) => {
          const target = targetByKey.get(key.startsWith('view:') ? key.slice('view:'.length) : key)
          if (target !== undefined) actions.openTarget(target, { split: true })
        },
      })
    }
    return sections.length > 0 ? sections : undefined
  }, [workbenchScopeConvId, unopenedWorkbenchTabs, unopenedViews, t, groupedUi, onOpenWorkbenchTab, actions])

  const labels = useMemo<TabStripLabels>(() => ({
    pin: t('shell.tabs.pin'), close: t('shell.tabs.close'), closeOthers: t('shell.tabs.closeOthers'),
    closeToRight: t('shell.tabs.closeToRight'), closeAll: t('shell.tabs.closeAll'), allTabs: t('shell.tabs.allTabs'),
    tabActions: t('shell.tabs.tabActions'),
    openTabsCount: (count: number) => (count === 1 ? t('shell.tabs.openTabsOne') : t('shell.tabs.openTabsCount', { count })),
  }), [t])

  const frameByKey = useMemo(() => new Map(rightStage.tabs.map((f) => [rightStageFrameKey(f), f] as const)), [rightStage.tabs])
  const isFrameDirty = useCallback((frame: RightStageFrame | undefined, key: string): boolean =>
    dirtyTabKeySet.has(key) || dirtyTabKeySet.has(`right-stage:${key}`) || (frame?.kind === 'conversation' && dirtyConvIds.has(frame.conversationId)),
  [dirtyTabKeySet, dirtyConvIds])

  const renderMenuItems = useCallback((item: TabStripItem, closeMenu: () => void): ReactNode => {
    const frame = frameByKey.get(item.key)
    if (frame === undefined) return null
    const promotable = canPromoteRightFrame(frame)
    const parentInfo = resolveRightFrameParentInfo(frame, conversations)
    const swapElig = resolveRightFrameSwapEligibility({ frame, primaryDirty, rightDirty: isFrameDirty(frame, item.key), swapSupported: onSwapWithPrimary !== undefined })
    if (!promotable && parentInfo === undefined && !inline) return null
    return (
      <>
        {promotable ? <DropdownMenuItem icon="external-link" onSelect={() => { closeMenu(); actions.promoteRightTargetToPrimary(item.key) }}>{t('conv.rightStage.moveToPrimary')}</DropdownMenuItem> : null}
        {inline ? (
          <DropdownMenuItem
            icon="columns" disabled={!swapElig.eligible || onSwapWithPrimary === undefined} title={resolveRightFrameSwapTooltip(swapElig, t)}
            onSelect={() => { if (swapElig.eligible && onSwapWithPrimary !== undefined) { closeMenu(); onSwapWithPrimary(item.key) } }}
          >
            {t('conv.rightStage.swapWithPrimary')}
          </DropdownMenuItem>
        ) : null}
        {parentInfo !== undefined ? (
          <DropdownMenuItem icon="arrow-up-right" onSelect={() => { closeMenu(); actions.openTarget({ kind: 'conversation', conversationId: parentInfo.parentId }, { split: true }) }}>
            {t('conv.rightStage.openParentConversation', { id: parentInfo.parentId })}
          </DropdownMenuItem>
        ) : null}
      </>
    )
  }, [conversations, frameByKey, inline, isFrameDirty, onSwapWithPrimary, actions, primaryDirty, t])

  const activeFrame = frameByKey.get(rightStage.activeKey)
  const activeSwapElig = resolveRightFrameSwapEligibility({ frame: activeFrame, primaryDirty, rightDirty: isFrameDirty(activeFrame, rightStage.activeKey), swapSupported: onSwapWithPrimary !== undefined })
  const activeSwapTooltip = resolveRightFrameSwapTooltip(activeSwapElig, t)

  return (
    <TabStrip
      variant="panel" visible={visible} className="right-stage-tab-bar" items={tabItems} activeKey={rightStage.activeKey}
      compactSections={compactSections} ariaLabel={t('conv.rightStage.tabStripAria')}
      onActivate={actions.activateRightTab} onReorder={actions.reorderRightTab} onPin={actions.pinRightTab}
      onClose={onCloseTab} onCloseOthers={onCloseOthers} onCloseToRight={onCloseToRight}
      onCloseAll={onCloseAll} renderMenuItems={renderMenuItems} labels={labels} closeShortcut={closeShortcut}
      leading={inline && rightMaximized ? (
        <Tooltip content={t('conv.rightStage.exitMaximizeTitle')} side="bottom">
          <Button variant="secondary" size="sm" icon={<HelmxIcon name="arrow-left" size={13} />} className="right-stage-exit-maximize-btn" onClick={actions.toggleRightMaximized}>
            {t('conv.rightStage.exitMaximize')}
          </Button>
        </Tooltip>
      ) : undefined}
      trailing={
        <div className="right-stage-tab-trailing">
          <SplitOpenMenu
            visible={visible} workbenchScopeConvId={workbenchScopeConvId} availableWorkbenchTabs={availableWorkbenchTabs}
            openWorkbenchTabIds={openWorkbenchTabIds} onOpenWorkbenchTab={onOpenWorkbenchTab}
            triggerIcon="layers" triggerLabel={t('conv.rightStage.openSplitMenu')} triggerClassName="right-stage-wb-picker-btn" badgeTone={unopenedBadgeTone}
          />
          {inline ? (
            <Tooltip content={activeSwapTooltip} side="bottom">
              <IconButton
                variant="ghost" size="sm" className="right-stage-swap-btn" icon={<HelmxIcon name="columns" size={14} />}
                aria-label={activeSwapTooltip} disabled={!activeSwapElig.eligible || onSwapWithPrimary === undefined}
                onClick={() => { if (activeSwapElig.eligible && onSwapWithPrimary !== undefined) onSwapWithPrimary(rightStage.activeKey) }}
              />
            </Tooltip>
          ) : null}
          <LockRightStageButton locked={rightLocked} onToggle={actions.toggleRightLocked} />
          {inline ? <MaximizeRightStageButton maximized={rightMaximized} onToggle={actions.toggleRightMaximized} /> : null}
          <Tooltip content={t('conv.rightStage.collapseTitle', { shortcut: formatModShortcut('J') })} side="bottom">
            <IconButton variant="ghost" size="sm" className="right-stage-collapse-btn" icon={<HelmxIcon name="panel-right-close" size={14} />} aria-label={t('conv.rightStage.collapse')} onClick={actions.collapseRightStage} />
          </Tooltip>
        </div>
      }
    />
  )
}

function FlattenedWorkbenchFrame({
  frame, primaryConversationId, rightLocked, lockedWorkbenchConversationId, isActive, onResetInvalidTab, onDirtyChange,
}: {
  frame: Extract<RightStageFrame, { kind: 'workbench' }>; primaryConversationId: number | undefined
  rightLocked: boolean; lockedWorkbenchConversationId: number | undefined; isActive: boolean
  onResetInvalidTab: (tab: string) => void; onDirtyChange: (dirty: boolean) => void
}) {
  const convId = resolveEffectiveRightWorkbenchConvId({ frame, primaryConversationId, rightLocked, lockedWorkbenchConversationId })
  const summary = useConversationSummary(convId)
  const detail = useConversationDetail(convId)
  const conversation = summary ?? detail
  const tabs = useWorkbenchTabs(convId, conversation)
  const { workbenchParams } = useWorkbenchState()
  const { setScreenParams } = useStoreActions()
  const routeParams = frame.params ?? EMPTY_WORKBENCH_ROUTE_PARAMS
  const setWorkbenchRouteParams = useCallback(
    (patch: Record<string, string | undefined>, options?: { push?: boolean }) =>
      setScreenParams(patch, { split: true, ...(options?.push === true ? { push: true } : {}) }),
    [setScreenParams],
  )
  const scope = useMemo<ScreenParamsScope>(() => ({ params: routeParams, setParams: setWorkbenchRouteParams, isSplit: true }), [routeParams, setWorkbenchRouteParams])
  const hostNavigation = useScreenTopbarNavigation()
  const activeWorkbenchLabel = tabs.find((tab) => tab.id === frame.tab)?.label ?? frame.tab
  const hasHostNavigation = hostNavigation.leading !== undefined || hostNavigation.trailing !== undefined
  return (
    <ScreenParamsContext.Provider value={scope}>
      <div className="right-stage-wb-frame">
        {hasHostNavigation ? (
          <header className="pane-topbar workbench-host-topbar">
            <div className="pane-title-group">
              {hostNavigation.leading !== undefined && <span className="pane-topbar-nav-leading shrink-0">{hostNavigation.leading}</span>}
              <span className="pane-title">{activeWorkbenchLabel}</span>
            </div>
            {hostNavigation.trailing !== undefined ? <div className="pane-actions">{hostNavigation.trailing}</div> : null}
          </header>
        ) : null}
        <div className="helmx-workbench-view" data-workbench-panel={frame.tab}>
          <WorkbenchSurfaceBody conversationId={convId} conversation={conversation} activeTab={frame.tab} tabs={tabs} params={workbenchParams} onResetInvalidTab={onResetInvalidTab} onDirtyChange={onDirtyChange} active={isActive} />
        </div>
      </div>
    </ScreenParamsContext.Provider>
  )
}

function RightStageConversationFrameHost({ frameKey, conversationId, isActive, onPromoteToPrimary }: {
  frameKey: string; conversationId: number; isActive: boolean; onPromoteToPrimary: () => void
}): ReactNode {
  const { loadConversationDetail } = useStoreActions()
  const dirtySink = useActivityFrameLifecycle({ frameDirtyKey: `right-stage:${frameKey}`, conversationId, visible: isActive, loadConversationDetail })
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
  frameKey, frame, isActive, primaryConversationId, rightLocked, lockedWorkbenchConversationId,
  onResetInvalidTab, onScreenTabMetaChange, registerBeforeTabClose, renderTargetPane,
}: {
  frameKey: string; frame: Exclude<RightStageFrame, { kind: 'conversation' }>; isActive: boolean
  primaryConversationId: number | undefined; rightLocked: boolean; lockedWorkbenchConversationId: number | undefined
  onResetInvalidTab: (tab: string) => void; onScreenTabMetaChange: (frameKey: string, meta: ScreenTabMetaUpdate | null) => void
  registerBeforeTabClose: (frameKey: string, handler: ScreenBeforeTabCloseHandler | null) => void
  renderTargetPane: (target: Exclude<ResolvedTarget, { kind: 'conversation' }>, options?: RightStageTargetRenderOptions) => ReactNode
}): ReactNode {
  const dirtyRef = useRef(false)
  const tabMetaRef = useRef<ScreenTabMetaUpdate | null>(null)
  const mountedRef = useRef(true)

  const handleDirtyChange = useCallback((dirty: boolean) => {
    if (!mountedRef.current) return
    dirtyRef.current = dirty
    setRightStageTabDirty(frameKey, dirty)
  }, [frameKey])
  const handleTabMetaChange = useCallback((meta: ScreenTabMetaUpdate) => {
    if (!mountedRef.current) return
    dirtyRef.current = meta.dirty === true
    tabMetaRef.current = meta
    setRightStageTabDirty(frameKey, dirtyRef.current)
    onScreenTabMetaChange(frameKey, meta)
  }, [frameKey, onScreenTabMetaChange])

  useEffect(() => {
    mountedRef.current = true
    if (dirtyRef.current) setRightStageTabDirty(frameKey, true)
    if (tabMetaRef.current !== null) onScreenTabMetaChange(frameKey, tabMetaRef.current)
    return () => {
      mountedRef.current = false
      registerBeforeTabClose(frameKey, null)
      clearRightStageTabDirty(frameKey)
      onScreenTabMetaChange(frameKey, null)
    }
  }, [frameKey, onScreenTabMetaChange, registerBeforeTabClose])

  const body: ReactNode = frame.kind === 'workbench' ? (
    <FlattenedWorkbenchFrame frame={frame} primaryConversationId={primaryConversationId} rightLocked={rightLocked} lockedWorkbenchConversationId={lockedWorkbenchConversationId} isActive={isActive} onResetInvalidTab={onResetInvalidTab} onDirtyChange={handleDirtyChange} />
  ) : frame.kind === 'file' ? (
    <div className="right-stage-target-frame" data-right-frame-kind="file" data-conversation-id={frame.conversationId} data-file-path={frame.path} data-start-line={frame.startLine} data-end-line={frame.endLine}>
      <WorkspaceFileSurface conversationId={frame.conversationId} path={frame.path} startLine={frame.startLine} endLine={frame.endLine} active={isActive} />
    </div>
  ) : frame.kind === 'artifact' ? (
    <div className="right-stage-target-frame" data-right-frame-kind="artifact" data-artifact-id={frame.artifactId} data-conversation-id={frame.conversationId}>
      <ArtifactPreviewSurface artifactId={frame.artifactId} conversationId={frame.conversationId} active={isActive} />
    </div>
  ) : (
    <div className="right-stage-target-frame">
      {renderTargetPane(frame, {
        visible: isActive, tabKey: frameKey, onTabMetaChange: handleTabMetaChange,
        setBeforeTabClose: (handler) => registerBeforeTabClose(frameKey, handler),
      })}
    </div>
  )
  return <RightStageFrameWrapper active={isActive}>{body}</RightStageFrameWrapper>
}

export function RightStageShell({
  inline, activeConversationId, renderTargetPane, disablePortal = false, onSwapWithPrimary,
  conversationWindowLimit = DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT,
}: RightStageShellProps): ReactNode {
  const externalStore = useContext(HelmxExternalStoreContext)
  const rightStage = useRightStage()
  const rememberedRightConversationIds = useRememberedRightConversationIds()
  const { rightOpen, primaryTarget } = useLocationTargets()
  const plugins = usePlugins()
  const uiPreferences = useUiPreferences()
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
  if (!rightLocked) { lockedWorkbenchConvIdRef.current = undefined; lastUnlockedConvIdRef.current = activeConversationId }
  else if (lockedWorkbenchConvIdRef.current === undefined) lockedWorkbenchConvIdRef.current = lastUnlockedConvIdRef.current ?? activeConversationId
  const lockedWorkbenchConversationId = rightLocked ? lockedWorkbenchConvIdRef.current : undefined

  const activeFrame = activeRightStageFrame(rightStage)
  const hasLiveRightTabs = rightStage.tabs.length > 0 && activeFrame !== undefined
  const isVisibleStage = rightOpen && hasLiveRightTabs
  const activeInlineConvId = inline && isVisibleStage && activeFrame.kind === 'conversation' ? activeFrame.conversationId : null

  const [convWindows, setConvWindows] = useState<ReadonlyArray<ConversationWindowEntry>>(() =>
    activeInlineConvId !== null ? [{ conversationId: activeInlineConvId, lastUsedAt: 1 }] : [],
  )
  const stageTokenRef = useRef<symbol | null>(null)
  const prevActiveInlineConvIdRef = useRef<number | null>(activeInlineConvId)
  const busyIdsRef = useRef<ReadonlySet<number>>(new Set())
  busyIdsRef.current = new Set(conversations.filter((c) => c.status === 'working' || c.status === 'blocked' || c.pendingAskCount > 0).map((c) => c.id))

  const eligibleConvIds = useMemo(() => new Set<number>([...rememberedRightConversationIds, ...collectRightStageConversationFrameIds(rightStage)]), [rightStage, rememberedRightConversationIds])

  useIsomorphicLayoutEffect(() => {
    if (!inline || !externalStore) return
    const token = Symbol('right-stage-conversation-windows')
    stageTokenRef.current = token
    externalStore.attachWindowStage(token, 'right')
    return () => { if (stageTokenRef.current === token) stageTokenRef.current = null; externalStore.detachWindowStage(token) }
  }, [inline, externalStore])

  useIsomorphicLayoutEffect(() => {
    const prevActive = prevActiveInlineConvIdRef.current
    prevActiveInlineConvIdRef.current = activeInlineConvId
    if (!inline) { setConvWindows((cur) => (cur.length === 0 ? cur : [])); return }
    setConvWindows((current) => {
      const pruned = pruneConversationWindows(current, eligibleConvIds)
      const needsTouch = activeInlineConvId !== null && eligibleConvIds.has(activeInlineConvId) &&
        (prevActive !== activeInlineConvId || !pruned.some((w) => w.conversationId === activeInlineConvId) || pruned.length > conversationWindowLimit)
      return needsTouch ? touchConversationWindows(pruned, activeInlineConvId, conversationWindowLimit, busyIdsRef.current) : pruned
    })
  }, [inline, eligibleConvIds, activeInlineConvId, conversationWindowLimit])

  useIsomorphicLayoutEffect(() => {
    const token = stageTokenRef.current
    if (inline && externalStore && token !== null) externalStore.syncRetainedConversationWindows(token, convWindows.map((w) => w.conversationId))
  }, [inline, externalStore, convWindows])

  const activeConvDetail = useConversationDetail(activeFrame?.kind === 'conversation' ? activeFrame.conversationId : undefined)
  const workbenchScopeConvId = useMemo(
    () => resolveEffectiveRightWorkbenchConvId({ frame: activeFrame, primaryConversationId: activeConversationId, rightLocked, lockedWorkbenchConversationId }),
    [activeFrame, activeConversationId, rightLocked, lockedWorkbenchConversationId],
  )
  const workbenchScopedSummary = useConversationSummary(workbenchScopeConvId)
  const workbenchScopedDetail = useConversationDetail(workbenchScopeConvId)
  const workbenchScopedConv = workbenchScopedSummary ?? workbenchScopedDetail
  const availableWorkbenchTabsForNav = useWorkbenchTabs(workbenchScopeConvId, workbenchScopedConv)
  const openWorkbenchTabIdsForNav = useMemo(() => {
    const ids = new Set<string>()
    if (workbenchScopeConvId !== undefined) {
      for (const frame of rightStage.tabs) {
        if (frame.kind === 'workbench' && (frame.conversationId ?? activeConversationId) === workbenchScopeConvId) ids.add(frame.tab)
      }
    }
    return ids
  }, [rightStage.tabs, workbenchScopeConvId, activeConversationId])
  const unopenedWorkbenchTabsForNav = useMemo(
    () => availableWorkbenchTabsForNav.filter((p) => !openWorkbenchTabIdsForNav.has(p.id)),
    [availableWorkbenchTabsForNav, openWorkbenchTabIdsForNav],
  )
  const compactSections = useMemo<ReadonlyArray<TabSwitcherSection> | undefined>(() => {
    const sections: TabSwitcherSection[] = []
    if (workbenchScopeConvId !== undefined && unopenedWorkbenchTabsForNav.length > 0) {
      sections.push({
        label: t('conv.rightStage.workbenchLabel'),
        items: unopenedWorkbenchTabsForNav.map((p) => ({
          key: p.id, label: p.label, icon: resolveRightWorkbenchPanelIcon(p.id, groupedUi),
          trailing: p.count > 0 ? <Badge tone={p.tone}>{p.count}</Badge> : undefined,
        })),
        onSelect: (tab) => actions.openRightWorkbench({ tab, conversationId: workbenchScopeConvId }),
      })
    }
    const canonical = buildCanonicalScreenSidebarEntries({ sidebarItems: groupedUi.sidebarItems, screens: groupedUi.screens, conversations, locale, plugins })
    const { pinned, unpinned } = partitionSidebarViewEntries(canonical, uiPreferences.sidebarViews)
    const openRightKeysForNav = new Set(rightStage.tabs.map(rightStageFrameKey))
    const unopenedViews = [...pinned, ...unpinned].filter((e) => !isSameResolvedTarget(e.target, primaryTarget) && !openRightKeysForNav.has(rightStageFrameKey(e.target)))
    if (unopenedViews.length > 0) {
      const targetByKey = new Map(unopenedViews.map((e) => [e.screenKey, e.target] as const))
      sections.push({
        label: t('shell.split.viewsSection'),
        items: unopenedViews.map((e) => ({ key: `view:${e.screenKey}`, label: e.label, icon: e.icon as HelmxIconName })),
        onSelect: (key) => {
          const target = targetByKey.get(key.startsWith('view:') ? key.slice('view:'.length) : key)
          if (target !== undefined) actions.openTarget(target, { split: true })
        },
      })
    }
    return sections.length > 0 ? sections : undefined
  }, [workbenchScopeConvId, unopenedWorkbenchTabsForNav, groupedUi, conversations, locale, plugins, uiPreferences.sidebarViews, rightStage.tabs, primaryTarget, actions, t])
  const scopedArtifacts = useConversationArtifacts(workbenchScopeConvId)
  const primaryArtifacts = useConversationArtifacts(activeConversationId !== undefined && activeConversationId !== workbenchScopeConvId ? activeConversationId : undefined)
  const artifactNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const list of [scopedArtifacts, primaryArtifacts]) if (Array.isArray(list)) for (const item of list) names.set(item.id, item.name)
    return names
  }, [scopedArtifacts, primaryArtifacts])

  const rightDirtyKeys = useSyncExternalStore(subscribeRightStageDirty, getRightStageDirtyKeys, () => EMPTY_RIGHT_STAGE_DIRTY_KEYS)
  const dirtyTabKeySet = useMemo(() => new Set(rightDirtyKeys), [rightDirtyKeys])
  const composerDirtySummary = useSyncExternalStore(subscribeComposerDirty, getComposerDirtySummary, () => EMPTY_COMPOSER_DIRTY_SUMMARY)
  const dirtyConvIds = useMemo(() => new Set(composerDirtySummary.conversationIds), [composerDirtySummary.conversationIds])
  const primaryDirty = useMemo(() => {
    const activeTab = workspaceTabs.strip.tabs.find((tab) => tab.key === workspaceTabs.strip.activeKey)
    return activeTab?.dirty === true || (activeConversationId !== undefined && dirtyConvIds.has(activeConversationId))
  }, [workspaceTabs.strip.tabs, workspaceTabs.strip.activeKey, activeConversationId, dirtyConvIds])
  const swapHandler = useMemo(() => onSwapWithPrimary ?? ((key: string) => { actions.swapPrimaryAndRightTarget(key) }), [onSwapWithPrimary, actions])

  const [screenDynamicMetaByKey, setScreenDynamicMetaByKey] = useState<ReadonlyMap<string, ScreenTabMetaUpdate>>(() => new Map())
  const handleScreenTabMetaChange = useCallback((frameKey: string, meta: ScreenTabMetaUpdate | null) => {
    setScreenDynamicMetaByKey((prev) => {
      const existing = prev.get(frameKey)
      if (meta === null) { if (existing === undefined) return prev; const next = new Map(prev); next.delete(frameKey); return next }
      if (sameScreenTabMeta(existing, meta)) return prev
      const next = new Map(prev); next.set(frameKey, meta); return next
    })
  }, [])

  const tabItems = useMemo(() => buildRightStageTabStripItems({
    rightStage, conversations, background: backgroundSnapshot.byConversation, activeConversationDetailTitle: activeConvDetail?.title,
    primaryConversationId: activeConversationId, rightLocked, lockedWorkbenchConversationId, artifactNames,
    dirtyTabKeys: dirtyTabKeySet, dynamicMetaByKey: screenDynamicMetaByKey, groupedUi, locale, t,
  }), [rightStage, conversations, backgroundSnapshot.byConversation, activeConvDetail, activeConversationId, rightLocked, lockedWorkbenchConversationId, artifactNames, dirtyTabKeySet, screenDynamicMetaByKey, groupedUi, locale, t])

  const keptAliveKeys = useMemo(() => computeRightStageKeptAliveKeys(rightStage), [rightStage])
  const activeAriaLabel = useMemo(() => activeFrame !== undefined
    ? resolveRightStageAriaLabel({ activeFrame, conversations, activeConversationDetailTitle: activeConvDetail?.title, artifactNames, groupedUi, locale, t })
    : t('conv.rightStage.stageAria'),
  [activeFrame, conversations, activeConvDetail, artifactNames, groupedUi, locale, t])

  const narrowViewport = useMaxWidthMediaQuery(COMPACT_MOBILE_MAX_WIDTH)
  const [setStageHostEl, stageHostWidth] = useElementWidth<HTMLDivElement>()
  const mergedNavigation = stageHostWidth > 0 ? stageHostWidth <= COMPACT_MOBILE_MAX_WIDTH : narrowViewport
  const [stageSwitcherOpen, setStageSwitcherOpen] = useState(false)
  useEffect(() => { if (!mergedNavigation && stageSwitcherOpen) setStageSwitcherOpen(false) }, [mergedNavigation, stageSwitcherOpen])

  const beforeTabCloseHandlersRef = useRef<Map<string, ScreenBeforeTabCloseHandler>>(new Map())
  const registerBeforeTabClose = useCallback((frameKey: string, handler: ScreenBeforeTabCloseHandler | null): void => {
    if (handler === null) beforeTabCloseHandlersRef.current.delete(frameKey)
    else beforeTabCloseHandlersRef.current.set(frameKey, handler)
  }, [])
  const isCloseAllowed = useCallback(async (frameKey: string): Promise<boolean> => {
    const guard = beforeTabCloseHandlersRef.current.get(frameKey)
    if (guard === undefined) return true
    return await guard()
  }, [])
  const closeRightTabGuarded = useCallback((key: string): void => {
    void isCloseAllowed(key).then((allowed) => { if (allowed) actions.closeRightTab(key) })
  }, [actions, isCloseAllowed])
  const closeRightTabsGuarded = useCallback((keys: readonly string[], run: () => void): void => {
    void Promise.all(keys.map((key) => isCloseAllowed(key))).then((results) => { if (results.every(Boolean)) run() })
  }, [isCloseAllowed])
  const closeOtherRightTabsGuarded = useCallback((keepKey: string): void => {
    closeRightTabsGuarded(rightStage.tabs.map(rightStageFrameKey).filter((key) => key !== keepKey), () => actions.closeOtherRightTabs(keepKey))
  }, [actions, closeRightTabsGuarded, rightStage.tabs])
  const closeRightTabsToRightGuarded = useCallback((pivotKey: string): void => {
    const idx = rightStage.tabs.findIndex((frame) => rightStageFrameKey(frame) === pivotKey)
    const keys = idx === -1 ? [] : rightStage.tabs.slice(idx + 1).map(rightStageFrameKey)
    closeRightTabsGuarded(keys, () => actions.closeRightTabsToRight(pivotKey))
  }, [actions, closeRightTabsGuarded, rightStage.tabs])
  const closeAllRightTabsGuarded = useCallback((): void => {
    closeRightTabsGuarded(rightStage.tabs.map(rightStageFrameKey), () => actions.closeRightStage())
  }, [actions, closeRightTabsGuarded, rightStage.tabs])

  if (!inline ? (!hasLiveRightTabs || !rightOpen) : (!hasLiveRightTabs && convWindows.length === 0)) return null

  const renderAuxFrame = (frame: Exclude<RightStageFrame, { kind: 'conversation' }>, key: string) => (
    <RightStageAuxiliaryFrameHost
      key={key} frameKey={key} frame={frame} isActive={isVisibleStage && key === rightStage.activeKey}
      primaryConversationId={activeConversationId} rightLocked={rightLocked} lockedWorkbenchConversationId={lockedWorkbenchConversationId}
      onResetInvalidTab={actions.setWorkbenchTab} onScreenTabMetaChange={handleScreenTabMetaChange}
      registerBeforeTabClose={registerBeforeTabClose} renderTargetPane={renderTargetPane}
    />
  )

  const activeTabItem = tabItems.find((item) => item.key === rightStage.activeKey)
  const navigationValue = mergedNavigation
    ? {
        leading: (
          <IconButton
            variant="ghost" size="sm" icon="arrow-left" className="right-stage-back-btn"
            label={t('conv.rightStage.collapse')} aria-label={t('conv.rightStage.collapse')}
            onClick={actions.collapseRightStage}
          />
        ),
        trailing: (
          <TabCountButton
            count={rightStage.tabs.length}
            statusTone={activeTabItem?.statusTone}
            statusLabel={activeTabItem?.statusLabel}
            active={stageSwitcherOpen}
            className="right-stage-tab-count-btn"
            ariaLabel={t('shell.tabs.mobileSwitcherAria', { count: rightStage.tabs.length })}
            title={t('shell.tabs.mobileSwitcherAria', { count: rightStage.tabs.length })}
            onClick={() => setStageSwitcherOpen(true)}
          />
        ),
      }
    : undefined
  const stageInner = (
    <>
      {!mergedNavigation && hasLiveRightTabs ? (
        <RightStageTabBar
          rightStage={rightStage} tabItems={tabItems} inline={inline} visible={isVisibleStage}
          rightMaximized={rightMaximized} rightLocked={rightLocked}
          closeShortcut={!inline || focusedPanel === 'split' ? formatShortcutDisplay('Alt+W') : undefined}
          activeConversationId={activeConversationId} workbenchScopeConvId={workbenchScopeConvId}
          primaryDirty={primaryDirty} dirtyTabKeySet={dirtyTabKeySet} dirtyConvIds={dirtyConvIds}
          onOpenWorkbenchTab={(tab) => actions.openRightWorkbench({ tab, conversationId: workbenchScopeConvId })}
          onSwapWithPrimary={swapHandler}
          onCloseTab={closeRightTabGuarded} onCloseOthers={closeOtherRightTabsGuarded}
          onCloseToRight={closeRightTabsToRightGuarded} onCloseAll={closeAllRightTabsGuarded}
        />
      ) : null}
      <div className="right-stage-body">
        {inline ? (
          <>
            {convWindows.map((win) => {
              const key = `c:${win.conversationId}`
              return <RightStageConversationFrameHost key={key} frameKey={key} conversationId={win.conversationId} isActive={isVisibleStage && key === rightStage.activeKey} onPromoteToPrimary={() => actions.promoteRightTargetToPrimary(key)} />
            })}
            {hasLiveRightTabs && rightStage.tabs.map((frame) => {
              if (frame.kind === 'conversation') return null
              const key = rightStageFrameKey(frame)
              return keptAliveKeys.has(key) ? renderAuxFrame(frame, key) : null
            })}
          </>
        ) : (
          rightStage.tabs.map((frame) => {
            const key = rightStageFrameKey(frame)
            if (!keptAliveKeys.has(key)) return null
            return frame.kind === 'conversation'
              ? <RightStageConversationFrameHost key={key} frameKey={key} conversationId={frame.conversationId} isActive={isVisibleStage && key === rightStage.activeKey} onPromoteToPrimary={() => actions.promoteRightTargetToPrimary(key)} />
              : renderAuxFrame(frame, key)
          })
        )}
      </div>
    </>
  )
  const stageContent = (
    <div ref={setStageHostEl} className="right-stage-stage-content">
      {navigationValue !== undefined
        ? <ScreenTopbarNavigationContext.Provider value={navigationValue}>{stageInner}</ScreenTopbarNavigationContext.Provider>
        : stageInner}
    </div>
  )
  const switcherDialog = mergedNavigation ? (
    <TabSwitcherDialog
      open={stageSwitcherOpen} onOpenChange={setStageSwitcherOpen}
      title={t('conv.rightStage.tabStripAria')}
      items={tabItems} activeKey={rightStage.activeKey}
      onActivate={(key) => { actions.activateRightTab(key); setStageSwitcherOpen(false) }}
      onClose={(key) => { setStageSwitcherOpen(false); closeRightTabGuarded(key) }}
      onPin={(key) => actions.pinRightTab(key)}
      extraSections={compactSections}
      menuItems={(
        <>
          <DropdownMenuItem icon={rightLocked ? 'pin-off' : 'pin'} onSelect={() => { setStageSwitcherOpen(false); actions.toggleRightLocked() }}>
            {t(rightLocked ? 'conv.rightStage.unlockSplit' : 'conv.rightStage.lockSplit')}
          </DropdownMenuItem>
          {activeFrame !== undefined && canPromoteRightFrame(activeFrame) ? (
            <DropdownMenuItem icon="external-link" onSelect={() => { setStageSwitcherOpen(false); actions.promoteRightTargetToPrimary(rightStage.activeKey) }}>
              {t('conv.rightStage.moveToPrimary')}
            </DropdownMenuItem>
          ) : null}
          {inline && activeFrame !== undefined && canPromoteRightFrame(activeFrame) ? (
            <DropdownMenuItem icon="columns" onSelect={() => { setStageSwitcherOpen(false); swapHandler(rightStage.activeKey) }}>
              {t('conv.rightStage.swapWithPrimary')}
            </DropdownMenuItem>
          ) : null}
          {inline ? (
            <DropdownMenuItem icon={rightMaximized ? 'minimize-2' : 'maximize-2'} onSelect={() => { setStageSwitcherOpen(false); actions.toggleRightMaximized() }}>
              {t(rightMaximized ? 'ui.split.restoreRight' : 'ui.split.maximizeRight')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem icon="x" disabled={rightStage.tabs.length <= 1} onSelect={() => { setStageSwitcherOpen(false); closeOtherRightTabsGuarded(rightStage.activeKey) }}>
            {t('shell.tabs.closeOthers')}
          </DropdownMenuItem>
          <DropdownMenuItem icon="trash-2" onSelect={() => { setStageSwitcherOpen(false); closeAllRightTabsGuarded() }}>
            {t('shell.tabs.closeAll')}
          </DropdownMenuItem>
          <DropdownMenuItem icon="panel-right-close" onSelect={() => { setStageSwitcherOpen(false); actions.collapseRightStage() }}>
            {t('conv.rightStage.collapse')}
          </DropdownMenuItem>
        </>
      )}
      labels={{
        title: t('conv.rightStage.tabStripAria'), close: t('shell.tabs.close'),
        moreActions: t('shell.tabs.tabActions'), closeTab: t('shell.tabs.close'),
        pin: t('shell.tabs.pin'), closeGroup: t('shell.tabs.closeGroup'),
        searchPlaceholder: t('shell.tabs.searchPlaceholder'), emptyText: t('shell.tabs.emptyTabs'),
        noResultsText: t('shell.tabs.noMatchingTabs'),
      } satisfies TabSwitcherDialogLabels}
      searchThreshold={6}
    />
  ) : null

  if (inline) {
    return (
      <div className="right-stage-shell is-inline" data-right-mode="inline" data-right-collapsed={!isVisibleStage ? 'true' : undefined} data-right-tab-count={rightStage.tabs.length} data-right-conversation-windows={convWindows.length} hidden={!isVisibleStage} aria-hidden={!isVisibleStage || undefined} aria-label={activeAriaLabel}>
        {stageContent}
        {switcherDialog}
      </div>
    )
  }
  return (
    <Dialog open modal inline={disablePortal} onOpenChange={(open) => { if (!open) actions.collapseRightStage() }}>
      <DialogPortal inline={disablePortal}>
        <DialogOverlay className="right-stage-overlay-backdrop" aria-label={t('conv.rightStage.collapse')} />
        <DialogContent
          className="right-stage-overlay-dialog" data-helmx-panel="split" data-right-mode="overlay" data-right-tab-count={rightStage.tabs.length}
          aria-label={activeAriaLabel} aria-describedby={undefined}
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            if (rightStage.tabs.length > 1 && rightStage.previewKey === rightStage.activeKey) closeRightTabGuarded(rightStage.activeKey)
            else actions.collapseRightStage()
          }}
        >
          <DialogTitle className="sr-only">{activeAriaLabel}</DialogTitle>
          {stageContent}
          {switcherDialog}
        </DialogContent>
      </DialogPortal>
    </Dialog>
  )
}
