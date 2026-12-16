/** Unified right-stage host container (`RightStageShell`). */
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Badge, Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle, DropdownMenuItem, DropdownMenuSeparator,
  FloatingLayerRegistryContext, FloatingPortalContainerHost, HelmxIcon, IconButton, KeepAliveBoundary, ScreenTopbarNavigationContext, TabCountButton, TabStrip, TabSwitcherDialog, Tooltip, formatShortcutDisplay,
  useIsomorphicLayoutEffect, useScreenTopbarNavigation, type FloatingLayerRegistry, type HelmxIconName, type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate, type ScreenTopbarNavigationState, type TabStripItem,
  type TabStripLabels, type TabSwitcherDialogLabels, type TabSwitcherSection,
} from '@helmx/ui'
import { ScreenParamsContext } from '@helmx/plugin-client'
import type { ScreenParamsScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  activeRightStageFrame, canPromoteRightFrame, collectRightStageConversationFrameIds,
  computeRightStageKeptAliveKeys, DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES,
  rightStageFrameKey, type RightStageFrame, type RightStageState,
} from '../lib/right-stage-model.js'
import {
  HelmxExternalStoreContext, useConversationArtifacts, useConversationBackgroundSlice,
  useConversationDetail, useConversations, useConversationSummary, useFocusedPanel, useGroupedUi,
  useLocationTargets, usePlugins, useRememberedRightDrafts, useRememberedRightConversationIds, useRightLocked,
  useRightMaximized, useRightStage, useStoreActions, useUiPreferences, useWorkbenchState, useWorkspaceTabs,
} from '../lib/store-context.js'
import { isSameResolvedTarget, RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH, type ResolvedTarget } from '../lib/types.js'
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
  /** Pins this frame's tab (drops the single-slot preview state) when the screen enters a dirty session. */
  onPinTab?: () => void
  /** Closes this frame's tab (`useScreenTabHost().closeTab`); `force` skips the frame's own close guard. */
  onCloseTab?: (options?: { force?: boolean }) => void
}
export interface RightStageShellProps {
  inline: boolean
  activeConversationId: number | undefined
  renderTargetPane: (target: Exclude<ResolvedTarget, { kind: 'conversation' }>, options?: RightStageTargetRenderOptions) => ReactNode
  onSwapWithPrimary?: (key: string) => void
  conversationWindowLimit?: number
}

const EMPTY_WORKBENCH_ROUTE_PARAMS: Readonly<Record<string, string>> = Object.freeze({})
const EMPTY_TOPBAR_NAVIGATION: ScreenTopbarNavigationState = Object.freeze({})

const sameScreenTabMeta = (a: ScreenTabMetaUpdate | undefined, b: ScreenTabMetaUpdate): boolean =>
  a !== undefined && a.title === b.title && a.icon === b.icon && a.tooltip === b.tooltip &&
  a.dirty === b.dirty && a.statusTone === b.statusTone && a.statusLabel === b.statusLabel

/**
 * `active` keeps the subtree's `<Activity>` mounted; `visible` only hides the box. They differ for
 * the active document frame of a collapsed stage, which must stay mounted (effects keep running so
 * open layers can still close) while remaining invisible and unfocusable.
 */
function RightStageFrameWrapper({ active, visible, children }: { active: boolean; visible: boolean; children: ReactNode }): ReactNode {
  return (
    <KeepAliveBoundary active={active}>
      <div className="right-stage-frame" data-right-frame-visible={visible ? 'true' : 'false'} hidden={!visible} aria-hidden={!visible || undefined}>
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
  const { t } = useWebLocale()
  const actions = useStoreActions()
  const conversations = useConversations()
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
  // The strip never folds (`collapse="never"`), so unopened panels/views are reached through the
  // split opener in the trailing cluster; only its status dot depends on what is still unopened.
  const unopenedBadgeTone = useMemo<'warn' | 'accent' | undefined>(
    () => (unopenedWorkbenchTabs.some((p) => p.count > 0 && p.tone === 'warn') ? 'warn' : unopenedWorkbenchTabs.some((p) => p.count > 0) ? 'accent' : undefined),
    [unopenedWorkbenchTabs],
  )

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
      variant="panel" collapse="never" visible={visible} className="right-stage-tab-bar" items={tabItems} activeKey={rightStage.activeKey}
      ariaLabel={t('conv.rightStage.tabStripAria')}
      onActivate={actions.activateRightTab} onReorder={actions.reorderRightTab} onPin={actions.pinRightTab}
      onClose={onCloseTab} onCloseOthers={onCloseOthers} onCloseToRight={onCloseToRight}
      onCloseAll={onCloseAll} renderMenuItems={renderMenuItems} labels={labels} closeShortcut={closeShortcut}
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
  frame, primaryConversationId, rightLocked, lockedWorkbenchConversationId, isVisible, onResetInvalidTab, onDirtyChange,
}: {
  frame: Extract<RightStageFrame, { kind: 'workbench' }>; primaryConversationId: number | undefined
  rightLocked: boolean; lockedWorkbenchConversationId: number | undefined; isVisible: boolean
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
          <WorkbenchSurfaceBody conversationId={convId} conversation={conversation} activeTab={frame.tab} tabs={tabs} params={workbenchParams} onResetInvalidTab={onResetInvalidTab} onDirtyChange={onDirtyChange} active={isVisible} />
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
      <RightStageFrameWrapper active={isActive} visible={isActive}>
        <div className="right-stage-conv-frame">
          <ConversationPane conversationId={conversationId} isSplit onPromoteToPrimary={onPromoteToPrimary} staged={isActive} />
        </div>
      </RightStageFrameWrapper>
    </ConversationDirtySinkContext.Provider>
  )
}

/**
 * Document/surface frames: `isActive` keeps the frame's `<Activity>` mounted while it is the
 * active tab, even when the stage is collapsed. A hidden activity defers its updates and drops
 * Radix's listeners, so a menu left open could never close and a draft would freeze; the collapsed
 * pane itself is `display: none`, so nothing is visible or focusable. `isVisible` gates
 * interaction-only behaviour (shortcut scoping, title/sidebar claims, lifecycle flushes).
 */
function RightStageAuxiliaryFrameHost({
  frameKey, frame, isActive, isVisible, primaryConversationId, rightLocked, lockedWorkbenchConversationId,
  onResetInvalidTab, onScreenTabMetaChange, registerBeforeTabClose, renderTargetPane, onPinTab, onCloseTab,
}: {
  frameKey: string; frame: Exclude<RightStageFrame, { kind: 'conversation' }>; isActive: boolean; isVisible: boolean
  primaryConversationId: number | undefined; rightLocked: boolean; lockedWorkbenchConversationId: number | undefined
  onResetInvalidTab: (tab: string) => void; onScreenTabMetaChange: (frameKey: string, meta: ScreenTabMetaUpdate | null) => void
  registerBeforeTabClose: (frameKey: string, handler: ScreenBeforeTabCloseHandler | null) => void
  renderTargetPane: (target: Exclude<ResolvedTarget, { kind: 'conversation' }>, options?: RightStageTargetRenderOptions) => ReactNode
  onPinTab: () => void
  onCloseTab: (options?: { force?: boolean }) => void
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
    <FlattenedWorkbenchFrame frame={frame} primaryConversationId={primaryConversationId} rightLocked={rightLocked} lockedWorkbenchConversationId={lockedWorkbenchConversationId} isVisible={isVisible} onResetInvalidTab={onResetInvalidTab} onDirtyChange={handleDirtyChange} />
  ) : frame.kind === 'file' ? (
    <div className="right-stage-target-frame" data-right-frame-kind="file" data-conversation-id={frame.conversationId} data-file-path={frame.path} data-start-line={frame.startLine} data-end-line={frame.endLine}>
      <WorkspaceFileSurface conversationId={frame.conversationId} path={frame.path} startLine={frame.startLine} endLine={frame.endLine} active={isVisible} />
    </div>
  ) : frame.kind === 'artifact' ? (
    <div className="right-stage-target-frame" data-right-frame-kind="artifact" data-artifact-id={frame.artifactId} data-conversation-id={frame.conversationId}>
      <ArtifactPreviewSurface artifactId={frame.artifactId} conversationId={frame.conversationId} active={isVisible} />
    </div>
  ) : (
    <div className="right-stage-target-frame">
      {renderTargetPane(frame, {
        visible: isVisible, tabKey: frameKey, onTabMetaChange: handleTabMetaChange,
        setBeforeTabClose: (handler) => registerBeforeTabClose(frameKey, handler),
        onPinTab, onCloseTab,
      })}
    </div>
  )
  return <RightStageFrameWrapper active={isActive} visible={isVisible}>{body}</RightStageFrameWrapper>
}

const STAGE_LAYER_TRIGGER_SELECTOR = '[data-state="open"][aria-haspopup], [data-state="open"][aria-controls]'

/**
 * Floating layers opened from the stage (menus, popovers, selects, dialogs) are portaled into
 * <body> and outlive their frame. Radix only lets the top-most layer of a React context see
 * `Escape`, and the stage content is a portal sibling of the overlay dialog (its own context), so
 * each dismissal targets the layer explicitly: a trigger inside the stage host first, then the
 * dialog layer registered from the stage subtree. Returns whether anything was asked to close.
 */
const dispatchStageLayerEscape = (host: HTMLElement | null, registered: ReadonlySet<HTMLElement>): boolean => {
  if (typeof document === 'undefined') return false
  const target = host?.querySelector<HTMLElement>(STAGE_LAYER_TRIGGER_SELECTOR) ?? [...registered].at(-1)
  if (target === undefined || target === null) return false
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
  return true
}

export function RightStageShell({
  inline, activeConversationId, renderTargetPane, onSwapWithPrimary,
  conversationWindowLimit = DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT,
}: RightStageShellProps): ReactNode {
  const externalStore = useContext(HelmxExternalStoreContext)
  const rightStage = useRightStage()
  const rememberedRightConversationIds = useRememberedRightConversationIds()
  const rememberedDrafts = useRememberedRightDrafts()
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
  // Persistent DOM host for the frame subtree (see the collapse-keep-alive note at the bottom).
  const stageHostRef = useRef<HTMLDivElement | null>(null)
  if (stageHostRef.current === null && typeof document !== 'undefined') stageHostRef.current = document.createElement('div')
  if (stageHostRef.current !== null) stageHostRef.current.className = 'right-stage-stage-host'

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

  // Dirty frames are never evicted from keep-alive: their drafts only live in the mounted instance.
  const keptAliveKeys = useMemo(() => computeRightStageKeptAliveKeys(rightStage, MAX_RIGHT_STAGE_KEEPALIVE_FRAMES, dirtyTabKeySet), [rightStage, dirtyTabKeySet])
  const activeAriaLabel = useMemo(() => activeFrame !== undefined
    ? resolveRightStageAriaLabel({ activeFrame, conversations, activeConversationDetailTitle: activeConvDetail?.title, artifactNames, groupedUi, locale, t })
    : t('conv.rightStage.stageAria'),
  [activeFrame, conversations, activeConvDetail, artifactNames, groupedUi, locale, t])

  // Only the compact overlay dialog merges navigation into the frame topbar (back + `[N]`).
  // Wider tablet overlays and the desktop inline pane always keep their horizontal TabStrip,
  // however narrow the dialog or the user-dragged split gets (`collapse="never"`).
  const isCompactOverlay = useMaxWidthMediaQuery(RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH)
  const mergedNavigation = !inline && isCompactOverlay
  const [stageSwitcherOpen, setStageSwitcherOpen] = useState(false)
  useEffect(() => { if (!mergedNavigation && stageSwitcherOpen) setStageSwitcherOpen(false) }, [mergedNavigation, stageSwitcherOpen])

  // Close guards live in the store: every close path (tab `×`, strip menus, `Alt+W` / `Esc`,
  // omnibox, `ctx.closeScreen`) funnels through the same guarded navigation actions.
  const registerBeforeTabClose = useCallback(
    (frameKey: string, handler: ScreenBeforeTabCloseHandler | null): void => externalStore?.registerRightStageTabCloseGuard(frameKey, handler),
    [externalStore],
  )
  useEffect(() => {
    const previewKey = rightStage.previewKey
    if (previewKey !== undefined && dirtyTabKeySet.has(previewKey)) externalStore?.pinDirtyRightStagePreview(previewKey)
  }, [externalStore, rightStage.previewKey, dirtyTabKeySet])

  const renderAuxFrame = (frame: Exclude<RightStageFrame, { kind: 'conversation' }>, key: string) => (
    <RightStageAuxiliaryFrameHost
      key={key} frameKey={key} frame={frame} isActive={key === rightStage.activeKey} isVisible={isVisibleStage && key === rightStage.activeKey}
      primaryConversationId={activeConversationId} rightLocked={rightLocked} lockedWorkbenchConversationId={lockedWorkbenchConversationId}
      onResetInvalidTab={actions.setWorkbenchTab} onScreenTabMetaChange={handleScreenTabMetaChange}
      registerBeforeTabClose={registerBeforeTabClose} renderTargetPane={renderTargetPane}
      onPinTab={() => actions.pinRightTab(key)} onCloseTab={(options) => actions.closeRightTab(key, options)}
    />
  )

  const activeTabItem = tabItems.find((item) => item.key === rightStage.activeKey)
  const navigationValue = mergedNavigation
    ? {
        merged: true,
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
          onCloseTab={actions.closeRightTab} onCloseOthers={actions.closeOtherRightTabs}
          onCloseToRight={actions.closeRightTabsToRight} onCloseAll={actions.closeRightStage}
        />
      ) : null}
      {/* Stable child positions: live non-conversation tabs always render from the same list, so
          collapsing, reopening or crossing the inline/overlay boundary never remounts a document. */}
      <div className="right-stage-body">
        {inline
          ? convWindows.map((win) => {
              const key = `c:${win.conversationId}`
              return <RightStageConversationFrameHost key={key} frameKey={key} conversationId={win.conversationId} isActive={isVisibleStage && key === rightStage.activeKey} onPromoteToPrimary={() => actions.promoteRightTargetToPrimary(key)} />
            })
          : null}
        {[...rightStage.tabs, ...rememberedDrafts].map((frame) => {
          if (frame.kind === 'conversation') {
            if (inline || !keptAliveKeys.has(rightStageFrameKey(frame))) return null
            const key = rightStageFrameKey(frame)
            return <RightStageConversationFrameHost key={key} frameKey={key} conversationId={frame.conversationId} isActive={isVisibleStage && key === rightStage.activeKey} onPromoteToPrimary={() => actions.promoteRightTargetToPrimary(key)} />
          }
          const key = rightStageFrameKey(frame)
          return keptAliveKeys.has(key) || dirtyTabKeySet.has(key) ? renderAuxFrame(frame, key) : null
        })}
      </div>
    </>
  )
  const switcherDialog = mergedNavigation ? (
    <TabSwitcherDialog
      open={isVisibleStage && stageSwitcherOpen} onOpenChange={setStageSwitcherOpen}
      title={t('conv.rightStage.tabStripAria')}
      items={tabItems} activeKey={rightStage.activeKey}
      onActivate={(key) => { actions.activateRightTab(key); setStageSwitcherOpen(false) }}
      onClose={(key) => { setStageSwitcherOpen(false); actions.closeRightTab(key) }}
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
          <DropdownMenuSeparator />
          <DropdownMenuItem icon="x" disabled={rightStage.tabs.length <= 1} onSelect={() => { setStageSwitcherOpen(false); actions.closeOtherRightTabs(rightStage.activeKey) }}>
            {t('shell.tabs.closeOthers')}
          </DropdownMenuItem>
          <DropdownMenuItem icon="trash-2" onSelect={() => { setStageSwitcherOpen(false); actions.closeRightStage() }}>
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

  // Collapse is not close: frames (and their unsaved drafts) stay mounted in ONE persistent DOM
  // host that only moves between the inline pane and the overlay dialog, so collapsing, reopening
  // or crossing the inline/overlay breakpoint never remounts an editor.
  const overlayOpen = !inline && isVisibleStage
  const inlineSlotRef = useRef<HTMLDivElement | null>(null)
  const overlaySlotRef = useRef<HTMLDivElement | null>(null)
  const placeStageHost = useCallback((preferred: HTMLElement | null): void => {
    const hostEl = stageHostRef.current
    const slot = preferred ?? inlineSlotRef.current
    if (hostEl === null || slot === null || hostEl.parentElement === slot) return
    slot.appendChild(hostEl)
  }, [])
  const assignInlineSlot = useCallback((el: HTMLDivElement | null): void => {
    inlineSlotRef.current = el
    placeStageHost(overlaySlotRef.current)
  }, [placeStageHost])
  const assignOverlaySlot = useCallback((el: HTMLDivElement | null): void => {
    overlaySlotRef.current = el
    // `null` means the dialog content is going away: park the host back in the hidden inline slot.
    placeStageHost(el)
  }, [placeStageHost])

  // Floating layers opened from the stage are dismissed as soon as it gets hidden so a collapsed
  // stage never leaves residue or a trapped focus.
  const dismissingLayersRef = useRef(false)
  const stageDialogLayersRef = useRef(new Set<HTMLElement>())
  const floatingLayerRegistry = useMemo<FloatingLayerRegistry>(() => ({
    register: (layer) => { stageDialogLayersRef.current.add(layer); return () => { stageDialogLayersRef.current.delete(layer) } },
  }), [])
  const dismissStageLayers = useCallback((): boolean => {
    dismissingLayersRef.current = true
    try { return dispatchStageLayerEscape(stageHostRef.current, stageDialogLayersRef.current) } finally { dismissingLayersRef.current = false }
  }, [])
  // The dismissal must happen before React commits the hide: hidden frames defer their updates and
  // drop Radix's listeners, so a store subscriber reacts to `rightOpen` first, while the layers
  // are still mounted and able to close in the same batch as the collapse.
  useEffect(() => {
    if (!externalStore) return
    let prevOpen = externalStore.getRightOpen()
    return externalStore.zustand.subscribe((s) => s.nav.rightOpen, (rightOpen) => {
      const wasOpen = prevOpen
      prevOpen = rightOpen
      if (wasOpen && !rightOpen) dismissStageLayers()
    })
  }, [externalStore, dismissStageLayers])
  useIsomorphicLayoutEffect(() => {
    if (!isVisibleStage && stageSwitcherOpen) setStageSwitcherOpen(false)
  }, [isVisibleStage, stageSwitcherOpen])

  if (!hasLiveRightTabs && !rememberedDrafts.length && (!inline || !convWindows.length)) return null

  // The persistent stage portal has its own React ancestry. Put its floating layers in the
  // overlay's DOM for hit testing and focus, and use the default body portal in the inline pane.
  const stageContent = (
    <FloatingPortalContainerHost active={!inline}>
      <div className="right-stage-stage-content">
        <FloatingLayerRegistryContext.Provider value={floatingLayerRegistry}>
          <ScreenTopbarNavigationContext.Provider value={navigationValue ?? EMPTY_TOPBAR_NAVIGATION}>{stageInner}</ScreenTopbarNavigationContext.Provider>
        </FloatingLayerRegistryContext.Provider>
      </div>
    </FloatingPortalContainerHost>
  )

  if (stageHostRef.current === null) return null

  // Child positions below are fixed: the persistent portal must keep its slot when the overlay
  // dialog comes and goes, otherwise crossing the inline/overlay boundary remounts every frame.
  return (
    <>
      <div
        className="right-stage-shell is-inline" data-right-mode="inline" data-right-collapsed={!isVisibleStage ? 'true' : undefined}
        data-right-tab-count={rightStage.tabs.length} data-right-conversation-windows={convWindows.length}
        hidden={!inline || !isVisibleStage} aria-hidden={!inline || !isVisibleStage || undefined} aria-label={activeAriaLabel}
      >
        <div ref={assignInlineSlot} className="right-stage-stage-slot" />
      </div>
      {!inline ? (
        <Dialog open={overlayOpen} onOpenChange={(open) => { if (!open) actions.collapseRightStage() }}>
          <DialogPortal>
            <DialogOverlay className="right-stage-overlay-backdrop" aria-label={t('conv.rightStage.collapse')} />
            <DialogContent
              className="right-stage-overlay-dialog" data-helmx-panel="split" data-right-mode="overlay" data-right-tab-count={rightStage.tabs.length}
              aria-label={activeAriaLabel} aria-describedby={undefined}
              onEscapeKeyDown={(event) => {
                // The overlay owns Escape: a layer opened from the stage closes first, then a
                // single-slot preview tab, then the stage itself.
                if (dismissingLayersRef.current) return
                event.preventDefault()
                if (dismissStageLayers()) return
                if (rightStage.tabs.length > 1 && rightStage.previewKey === rightStage.activeKey) actions.closeRightTab(rightStage.activeKey)
                else actions.collapseRightStage()
              }}
            >
              <DialogTitle className="sr-only">{activeAriaLabel}</DialogTitle>
              <div ref={assignOverlaySlot} className="right-stage-stage-slot" />
              {switcherDialog}
            </DialogContent>
          </DialogPortal>
        </Dialog>
      ) : null}
      {createPortal(stageContent, stageHostRef.current)}
    </>
  )
}
