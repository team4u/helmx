import { PreviewModeContext, PreviewOwnerContext } from '../lib/preview-model.js'
import { rightStageOwnerKey } from '../lib/workspace-transition.js'
/** Unified right-stage host container (`RightStageShell`). */
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import {
  Badge, Dialog, EmptyState, DialogContent, DialogOverlay, DialogPortal, DialogTitle,
  DropdownMenuItem, DropdownMenuSeparator,
  FloatingLayerRegistryContext, FloatingPortalContainerHost, HelmxIcon, IconButton, KeepAliveBoundary, ScreenHostContext, ScreenTopbarNavigationContext, TabCountButton, TabStrip, TabSwitcherDialog, Tooltip, formatShortcutDisplay,
  useHasOpenOverlay, useIsomorphicLayoutEffect, useScreenTopbarNavigation, type FloatingLayerRegistry, type HelmxIconName, type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate, type ScreenTopbarNavigationState, type TabStripItem,
  type TabStripLabels, type TabSwitcherDialogLabels, type TabSwitcherSection, useWindowHeader,
} from '@helmx/ui'
import { ScreenParamsContext } from '@helmx/plugin-client'
import type { ConversationSummary, ScreenParamsScope } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  activeRightStageFrame, bindRightWorkbenchFrames, canPromoteRightFrame, collectRightStageConversationFrameIds,
  collectOpenWorkbenchTabs, DEFAULT_RIGHT_STAGE_CONVERSATION_WINDOW_LIMIT, isRightStagePreview,
  rightFrameParamsEqual, resolveRightWorkbenchConversationId, rightStageFrameKey, type RightStageFrame, type RightStagePreviewFrame, type RightStageState,
} from '../lib/right-stage-model.js'
import {
  HelmxExternalStoreContext, useConversationArtifacts, useConversationBackgroundSlice,
  useConversationDetail, useConversationWorkingSet, useConversationSummary, useFocusedPanel, useGroupedUi, useHelmxExternalStore, useHelmxSelector,
  useLocationTargets, usePluginDocsSubset, usePlugins, useRememberedRightDrafts, useRememberedRightConversationIds, useRightLocked,
  useRightMaximized, useRightStage, useRightTabMeta, useStoreActions, useUiPreferences,
} from '../lib/store-context.js'
import { applyRouteParamsPatch, partitionScreenParamsPatch } from '../lib/space-navigation.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { useRetainedConversationSummaries } from '../lib/store/use-retained-conversation-summaries.js'
import { useRetainedConversationWindows } from '../lib/store/use-retained-conversation-windows.js'
import { isSameResolvedTarget, RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH, type ResolvedTarget } from '../lib/types.js'
import { useMaxWidthMediaQuery } from '../lib/use-media-query.js'
import { useScreenTabBinding } from '../screens/use-screen-tab-binding.js'
import { buildCanonicalScreenSidebarEntries, partitionSidebarViewEntries } from '../shell/rail-views-preference.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { SplitOpenMenu } from '../shell/SplitOpenMenu.js'
import { useStandbyTabLabels } from '../shell/use-standby-tab-labels.js'
import { LockRightStageButton, MaximizeRightStageButton } from '../ui/SplitControls.js'
import { ArtifactPreviewSurface } from './ArtifactPreviewSurface.js'
import { getComposerDirtySummary } from './composer-dirty.js'
import { ConversationEditor } from './ConversationEditor.js'
import { EditorSlot } from '../shell/WorkspaceEditors.js'
import { screenEditorKey, targetToWorkspaceTabKey } from '../shell/workspace-tabs-model.js'
import {
  busyConversationIds, pruneConversationWindows, touchConversationWindows, type ConversationWindowEntry,
} from './conversation-window-model.js'
import {
  buildRightStageTabStripItems, resolveRightFrameParentInfo,
  resolveRightStageAriaLabel, resolveRightWorkbenchPanelIcon,
} from './right-stage-view-model.js'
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
  overlayRef?: Ref<HTMLDivElement>
  conversationWindowLimit?: number
}

const EMPTY_WORKBENCH_ROUTE_PARAMS: Readonly<Record<string, string>> = Object.freeze({})
const EMPTY_TOPBAR_NAVIGATION: ScreenTopbarNavigationState = Object.freeze({})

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

function RightStageTabSwitcher({ rightStage, ...props }: ComponentProps<typeof TabSwitcherDialog> & { rightStage: RightStageState }) {
  const displayTab = useStandbyTabLabels(rightStage, props.open)
  const items = useMemo(() => props.items.map(displayTab), [props.items, displayTab])
  return <TabSwitcherDialog {...props} items={items} />
}

function RightStageTabBar({
  rightStage, tabItems, conversations, inline, visible, rightMaximized, rightLocked, closeShortcut,
  workbenchScopeConvId, availableWorkbenchTabs, openWorkbenchTabIds, unopenedWorkbenchTabs,
}: {
  rightStage: RightStageState; tabItems: ReadonlyArray<TabStripItem>; conversations: readonly ConversationSummary[]; inline: boolean; visible: boolean
  rightMaximized: boolean; rightLocked: boolean; closeShortcut?: string
  workbenchScopeConvId: number | undefined
  availableWorkbenchTabs: ReturnType<typeof useWorkbenchTabs>
  openWorkbenchTabIds: ReturnType<typeof collectOpenWorkbenchTabs>
  unopenedWorkbenchTabs: ReturnType<typeof useWorkbenchTabs>
}) {
  const { t } = useWebLocale()
  const actions = useStoreActions()
  const displayTab = useStandbyTabLabels(rightStage, visible)
  const items = useMemo(() => tabItems.map(displayTab), [tabItems, displayTab])
  // Count only unopened panels so the add button does not repeat visible tab indicators.
  const unopenedBadgeTone = useMemo<'warn' | 'accent' | undefined>(
    () => (unopenedWorkbenchTabs.some((p) => p.count > 0 && p.tone === 'warn') ? 'warn' : unopenedWorkbenchTabs.some((p) => p.count > 0) ? 'accent' : undefined),
    [unopenedWorkbenchTabs],
  )

  const labels = useMemo<TabStripLabels>(() => ({
    pin: t('shell.tabs.pin'), close: t('common.close'), closeOthers: t('shell.tabs.closeOthers'),
    closeToRight: t('shell.tabs.closeToRight'), closeAll: t('shell.tabs.closeAll'), allTabs: t('shell.tabs.allTabs'),
    tabActions: t('conv.rightStage.more'),
    openTabsCount: (count: number) => (count === 1 ? t('shell.tabs.openTabsOne') : t('shell.tabs.openTabsCount', { count })),
  }), [t])

  const frameByKey = useMemo(() => new Map(rightStage.tabs.map((f) => [rightStageFrameKey(f), f] as const)), [rightStage.tabs])
  const renderMenuItems = useCallback((item: TabStripItem, closeMenu: () => void): ReactNode => {
    const frame = frameByKey.get(item.key)
    if (frame === undefined) return null
    const promotable = canPromoteRightFrame(frame)
    const parentInfo = resolveRightFrameParentInfo(frame, conversations)
    if (!promotable && parentInfo === undefined) return null
    return (
      <>
        {promotable ? <DropdownMenuItem icon="external-link" onSelect={() => { closeMenu(); actions.promoteRightTargetToPrimary(item.key) }}>{t('conv.rightStage.moveToPrimary')}</DropdownMenuItem> : null}
        {parentInfo !== undefined ? (
          <DropdownMenuItem icon="arrow-up-right" onSelect={() => { closeMenu(); actions.openTarget({ kind: 'conversation', conversationId: parentInfo.parentId }, { split: true }) }}>
            {t('conv.rightStage.openParentConversation', { id: parentInfo.parentId })}
          </DropdownMenuItem>
        ) : null}
      </>
    )
  }, [conversations, frameByKey, actions, t])

  return (
    <TabStrip
      variant="panel" collapse="never" visible={visible} className="right-stage-tab-bar" items={items} activeKey={rightStage.activeKey}
      ariaLabel={t('conv.rightStage.tabStripAria')}
      onActivate={actions.activateRightTab} onReorder={actions.reorderRightTab} onPin={actions.pinRightTab}
      onClose={actions.closeRightTab} onCloseOthers={actions.closeOtherRightTabs} onCloseToRight={actions.closeRightTabsToRight}
      onCloseAll={actions.closeRightStage} renderMenuItems={renderMenuItems} labels={labels} closeShortcut={closeShortcut}
      afterList={
        <SplitOpenMenu
          visible={visible} workbenchScopeConvId={workbenchScopeConvId} availableWorkbenchTabs={availableWorkbenchTabs}
          openWorkbenchTabIds={openWorkbenchTabIds} onOpenWorkbenchTab={(tab) => actions.openRightWorkbench({ tab, conversationId: workbenchScopeConvId })}
          triggerIcon="plus" triggerLabel={t('conv.rightStage.openSplitMenu')} triggerClassName="right-stage-wb-picker-btn" badgeTone={unopenedBadgeTone}
        />
      }
      beforeMenu={rightLocked && <LockRightStageButton locked onToggle={actions.toggleRightLocked} />}
      containerMenuItems={
        <DropdownMenuItem icon={rightLocked ? 'pin-off' : 'pin'} onSelect={actions.toggleRightLocked}>
          {t(rightLocked ? 'conv.rightStage.unlockSplit' : 'conv.rightStage.lockSplit')}
        </DropdownMenuItem>
      }
      trailing={
        <div className="right-stage-tab-trailing">
          {inline ? <MaximizeRightStageButton maximized={rightMaximized} onToggle={actions.toggleRightMaximized} /> : null}
          <Tooltip content={t('conv.rightStage.collapseTitle', { shortcut: formatModShortcut('J') })} side="bottom">
            <IconButton variant="ghost" size="sm" className="right-stage-collapse-btn" icon={<HelmxIcon name="panel-right-close" size={14} />} aria-label={t('conv.rightStage.collapse')} onClick={actions.collapseRightStage} />
          </Tooltip>
        </div>
      }
    />
  )
}

function RightStageWorkbench({ conversationId, tab, params, visible, onDirtyChange, onParamsChange, onResetInvalidTab }: {
  conversationId: number
  tab: string
  params?: Record<string, string>
  visible: boolean
  onDirtyChange: (dirty: boolean) => void
  onParamsChange: ScreenParamsScope['setParams']
  onResetInvalidTab: (tab: string) => void
}) {
  const summary = useConversationSummary(conversationId)
  const detail = useConversationDetail(conversationId)
  const conversation = summary ?? detail
  const tabs = useWorkbenchTabs(conversationId, conversation)
  const { loadConversationDetail } = useStoreActions()
  useEffect(() => {
    if (visible && conversation === undefined) void loadConversationDetail(conversationId)
  }, [visible, conversation, conversationId, loadConversationDetail])
  // A panel's own route updates must not replay the arguments that originally opened it.
  const [snapshot, setSnapshot] = useState(() => ({ current: params, expected: params, launch: params }))
  const input = rightFrameParamsEqual(snapshot.current, params) ? snapshot : {
    current: params, expected: params, launch: rightFrameParamsEqual(snapshot.expected, params) ? snapshot.launch : params,
  }
  if (input !== snapshot) setSnapshot(input)
  const setParams = useStableCallback<Parameters<ScreenParamsScope['setParams']>, void>((patch, options) => {
    if (!visible) return
    const { validEntries } = partitionScreenParamsPatch(patch)
    setSnapshot((previous) => ({ ...previous, expected: applyRouteParamsPatch({ params: previous.expected }, validEntries).params }))
    onParamsChange(patch, options)
  })
  const scope = useMemo<ScreenParamsScope>(
    () => ({ params: params ?? EMPTY_WORKBENCH_ROUTE_PARAMS, setParams, isSplit: true }),
    [params, setParams],
  )
  const screenHost = useMemo(() => ({ hosted: false, active: visible }), [visible])
  const hostNavigation = useScreenTopbarNavigation()
  const headerRef = useWindowHeader<HTMLElement>()
  const activeWorkbenchLabel = tabs.find((item) => item.id === tab)?.label ?? tab
  const hasHostNavigation = hostNavigation.leading !== undefined || hostNavigation.trailing !== undefined
  return (
    <ScreenParamsContext.Provider value={scope}>
      <ScreenHostContext.Provider value={screenHost}>
        <PreviewModeContext value="preview">
          <div className="right-stage-wb-frame" hidden={!visible} inert={!visible} style={visible ? undefined : { display: 'none' }}>
            {hasHostNavigation ? (
              <header ref={headerRef} className="pane-topbar workbench-host-topbar">
                <div className="pane-title-group">
                  {hostNavigation.leading !== undefined && <span className="pane-topbar-nav-leading shrink-0">{hostNavigation.leading}</span>}
                  <span className="pane-title">{activeWorkbenchLabel}</span>
                </div>
                {hostNavigation.trailing !== undefined ? <div className="pane-actions">{hostNavigation.trailing}</div> : null}
              </header>
            ) : null}
            <div className="helmx-workbench-view" data-workbench-panel={tab}>
              <WorkbenchSurfaceBody conversationId={conversationId} conversation={conversation} activeTab={tab} tabs={tabs} params={input.launch} onResetInvalidTab={onResetInvalidTab} onDirtyChange={onDirtyChange} active={visible} />
            </div>
          </div>
        </PreviewModeContext>
      </ScreenHostContext.Provider>
    </ScreenParamsContext.Provider>
  )
}

function RightStageConversationFrameHost({ conversationId, isActive }: {
  conversationId: number; isActive: boolean
}): ReactNode {
  return <div className="right-stage-frame" data-right-frame-visible={isActive} hidden={!isActive} aria-hidden={!isActive || undefined}>
    <div className="right-stage-conv-frame">
      <EditorSlot name={`c:${conversationId}`} panel="split" active visible={isActive}>
        <ConversationEditor panel="split" conversationId={conversationId} visible={isActive} />
      </EditorSlot>
    </div>
  </div>
}

/**
 * Document/surface frames: `isActive` keeps the frame's `<Activity>` mounted while it is the
 * active tab, even when the stage is collapsed. A hidden activity defers its updates and drops
 * Radix's listeners, so a menu left open could never close and a draft would freeze; the collapsed
 * pane itself is `display: none`, so nothing is visible or focusable. `isVisible` gates
 * interaction-only behaviour (shortcut scoping, title/sidebar claims, lifecycle flushes).
 */
function RightStageAuxiliaryFrameHost({
  frameKey, frame, isActive, isVisible, primaryConversationId, renderTargetPane, onPinTab, onCloseTab,
}: {
  frameKey: string; frame: Exclude<RightStageFrame, RightStagePreviewFrame | { kind: 'conversation' }>; isActive: boolean; isVisible: boolean
  primaryConversationId: number | undefined
  renderTargetPane: (target: Exclude<ResolvedTarget, { kind: 'conversation' }>, options?: RightStageTargetRenderOptions) => ReactNode
  onPinTab: () => void
  onCloseTab: (options?: { force?: boolean }) => void
}): ReactNode {
  const { screens } = useGroupedUi()
  const relativePanel = frame.kind === 'workbench' && frame.conversationId === undefined
  const bindingKey = relativePanel ? rightStageFrameKey({ ...frame, conversationId: primaryConversationId }) : frameKey
  const { onTabMetaChange, setBeforeTabClose } = useScreenTabBinding('split', bindingKey)

  const { t } = useWebLocale()
  const store = useHelmxExternalStore()
  const { setScreenParams, setWorkbenchTab } = useStoreActions()
  // A short link is relative to the main conversation until its first edit. Give the
  // draft a stable owner before it can be parked or locked across conversations.
  const handleDirtyChange = useCallback((dirty: boolean) => {
    if (!dirty || !relativePanel || !store) return onTabMetaChange({ dirty })
    store.runInBatch(() => {
      store.patchNav({ rightStage: bindRightWorkbenchFrames(store.getRightStage(), primaryConversationId) })
      onTabMetaChange({ dirty })
    })
  }, [onTabMetaChange, primaryConversationId, relativePanel, store])
  const updateWorkbenchParams = useCallback<ScreenParamsScope['setParams']>((patch, options) => {
    const nav = store?.getNavSlice()
    if (nav?.rightOpen && nav.rightStage.activeKey === frameKey) setScreenParams(patch, { ...options, split: true })
  }, [frameKey, setScreenParams, store])
  const workbenchConversationId = frame.kind === 'workbench' ? (frame.conversationId ?? primaryConversationId) : undefined
  if (frame.kind === 'screen') {
    return <div className="right-stage-frame" data-right-frame-visible={isVisible} hidden={!isVisible} aria-hidden={!isVisible || undefined}>
      <div className="right-stage-target-frame">
        <EditorSlot name={screenEditorKey(frame, targetToWorkspaceTabKey(frame, screens))} panel="split" active={isActive} visible={isVisible}>
          {renderTargetPane(frame, { visible: isVisible, tabKey: frameKey, onTabMetaChange, setBeforeTabClose, onPinTab, onCloseTab })}
        </EditorSlot>
      </div>
    </div>
  }
  const body: ReactNode = frame.kind === 'workbench' ? (
    workbenchConversationId !== undefined ? <RightStageWorkbench key={`${workbenchConversationId}:${frame.tab}`}
      conversationId={workbenchConversationId} tab={frame.tab} params={frame.params} visible={isVisible}
      onDirtyChange={handleDirtyChange} onParamsChange={updateWorkbenchParams} onResetInvalidTab={setWorkbenchTab}
    /> : <EmptyState compact title={t('conv.workbench.noActiveConversation')} />
  ) : (
    <div className="right-stage-target-frame">
      {renderTargetPane(frame, {
        visible: isVisible, tabKey: frameKey, onTabMetaChange, setBeforeTabClose,
        onPinTab, onCloseTab,
      })}
    </div>
  )
  return <RightStageFrameWrapper active={isActive} visible={isVisible}><PreviewModeContext value="preview">{body}</PreviewModeContext></RightStageFrameWrapper>
}

const RightStagePreviewHost = memo(function RightStagePreviewHost({ frame, owner, visible, navigation }: {
  frame: RightStagePreviewFrame; owner: string; visible: boolean; navigation: ScreenTopbarNavigationState
}) {
  const body = useRef<HTMLDivElement>(null)
  useIsomorphicLayoutEffect(() => {
    if (visible) return
    for (const media of body.current?.querySelectorAll<HTMLMediaElement>('audio, video') ?? []) {
      if (!media.paused) media.pause()
    }
  }, [visible])
  // Hiding an Activity reconnects the decoder effect on wake. These readers already gate
  // file watching, HTML execution and selection on visibility, so park the mounted DOM instead.
  return (
    <div ref={body} className="right-stage-frame" data-right-frame-visible={visible} hidden={!visible} inert={!visible} aria-hidden={!visible || undefined}>
      <ScreenTopbarNavigationContext.Provider value={navigation}>
        <PreviewOwnerContext value={owner}>
          <PreviewModeContext value="preview">
            {frame.kind === 'file' ? (
              <div className="right-stage-target-frame" data-right-frame-kind="file" data-conversation-id={frame.conversationId} data-file-path={frame.path} data-start-line={frame.startLine} data-end-line={frame.endLine}>
                <WorkspaceFileSurface conversationId={frame.conversationId} path={frame.path} startLine={frame.startLine} endLine={frame.endLine} active={visible} />
              </div>
            ) : (
              <div className="right-stage-target-frame" data-right-frame-kind="artifact" data-artifact-id={frame.artifactId} data-conversation-id={frame.conversationId}>
                <ArtifactPreviewSurface artifactId={frame.artifactId} conversationId={frame.conversationId} active={visible} />
              </div>
            )}
          </PreviewModeContext>
        </PreviewOwnerContext>
      </ScreenTopbarNavigationContext.Provider>
    </div>
  )
})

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
  inline, activeConversationId, renderTargetPane, overlayRef,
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
  const liveConversations = useConversationWorkingSet()
  const liveById = useHelmxSelector(s => s.summaryById)
  const { snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const groupedUi = useGroupedUi()
  const rightStageWindows = useHelmxSelector(s => s.rightStageWindows)
  const ownerKey = useHelmxSelector(({ nav, groupedUi }) => rightStageOwnerKey(nav, groupedUi.screens))
  const { locale, t } = useWebLocale()
  const actions = useStoreActions()
  // Persistent DOM host for the frame subtree (see the collapse-keep-alive note at the bottom).
  const stageHostRef = useRef<HTMLDivElement | null>(null)
  if (stageHostRef.current === null && typeof document !== 'undefined') stageHostRef.current = document.createElement('div')
  if (stageHostRef.current !== null) stageHostRef.current.className = 'right-stage-stage-host'

  const activeFrame = activeRightStageFrame(rightStage)
  const hasLiveRightTabs = rightStage.tabs.length > 0 && activeFrame !== undefined
  const isVisibleStage = rightOpen && hasLiveRightTabs
  const activeConvId = isVisibleStage && activeFrame.kind === 'conversation' ? activeFrame.conversationId : null
  const workbenchScopeConvId = resolveRightWorkbenchConversationId(activeFrame, activeConversationId)
  const [convWindows, setConvWindows] = useState<ReadonlyArray<ConversationWindowEntry>>(() =>
    activeConvId !== null ? [{ conversationId: activeConvId, lastUsedAt: 1 }] : [],
  )
  const frameIds = useMemo(() => collectRightStageConversationFrameIds(rightStage), [rightStage])
  const eligibleConvIds = useMemo(() => new Set([...rememberedRightConversationIds, ...frameIds]), [rememberedRightConversationIds, frameIds])
  const retainedIds = useMemo(() => {
    const ids = new Set([...frameIds, ...convWindows.map(window => window.conversationId)])
    if (workbenchScopeConvId !== undefined) ids.add(workbenchScopeConvId)
    return ids
  }, [frameIds, convWindows, workbenchScopeConvId])
  const { summaries: retained, missing } = useRetainedConversationSummaries(retainedIds, 'parents')
  const conversations = useMemo(() => {
    const newer = retained.filter(summary => liveById.get(summary.id) !== summary)
    if (!newer.length && !missing.size) return liveConversations
    const replaced = new Set(newer.map(summary => summary.id))
    return [...liveConversations.filter(summary => !replaced.has(summary.id) && !missing.has(summary.id)), ...newer]
  }, [liveConversations, liveById, retained, missing])

  const summaryCache = externalStore?.requestActions.conversationSummaries

  useIsomorphicLayoutEffect(() => {
    setConvWindows((current) => {
      const pruned = pruneConversationWindows(current, eligibleConvIds)
      if (activeConvId === null || !eligibleConvIds.has(activeConvId)) return pruned
      const busy = busyConversationIds(pruned, id => summaryCache?.getConversationSummaryState(id)?.summary)
      return touchConversationWindows(pruned, activeConvId, conversationWindowLimit, busy, getComposerDirtySummary().conversationIds)
    })
  }, [eligibleConvIds, activeConvId, conversationWindowLimit, summaryCache])
  useRetainedConversationWindows(convWindows, 'right')

  const activeConvDetail = useConversationDetail(activeFrame?.kind === 'conversation' ? activeFrame.conversationId : undefined)
  const liveWorkbenchSummary = useConversationSummary(workbenchScopeConvId)
  const workbenchScopedSummary = retained.find(summary => summary.id === workbenchScopeConvId) ?? liveWorkbenchSummary
  const workbenchScopedDetail = useConversationDetail(workbenchScopeConvId)
  const workbenchScopedConv = workbenchScopedSummary ?? workbenchScopedDetail
  const availableWorkbenchTabs = useWorkbenchTabs(workbenchScopeConvId, workbenchScopedConv)
  const openWorkbenchTabIds = useMemo(
    () => collectOpenWorkbenchTabs(rightStage, workbenchScopeConvId, activeConversationId),
    [rightStage, workbenchScopeConvId, activeConversationId],
  )
  const unopenedWorkbenchTabs = useMemo(
    () => availableWorkbenchTabs.filter((p) => !openWorkbenchTabIds.has(p.id)),
    [availableWorkbenchTabs, openWorkbenchTabIds],
  )
  const compactSections = useMemo<ReadonlyArray<TabSwitcherSection> | undefined>(() => {
    const sections: TabSwitcherSection[] = []
    if (workbenchScopeConvId !== undefined && unopenedWorkbenchTabs.length > 0) {
      sections.push({
        label: t('common.workbench'),
        items: unopenedWorkbenchTabs.map((p) => ({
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
        label: t('common.views'),
        items: unopenedViews.map((e) => ({ key: `view:${e.screenKey}`, label: e.label, icon: e.icon as HelmxIconName })),
        onSelect: (key) => {
          const target = targetByKey.get(key.startsWith('view:') ? key.slice('view:'.length) : key)
          if (target !== undefined) actions.openTarget(target, { split: true })
        },
      })
    }
    return sections.length > 0 ? sections : undefined
  }, [workbenchScopeConvId, unopenedWorkbenchTabs, groupedUi, conversations, locale, plugins, uiPreferences.sidebarViews, rightStage.tabs, primaryTarget, actions, t])
  const scopedArtifacts = useConversationArtifacts(workbenchScopeConvId)
  const primaryArtifacts = useConversationArtifacts(activeConversationId !== undefined && activeConversationId !== workbenchScopeConvId ? activeConversationId : undefined)
  const artifactNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const list of [scopedArtifacts, primaryArtifacts]) if (Array.isArray(list)) for (const item of list) names.set(item.id, item.name)
    return names
  }, [scopedArtifacts, primaryArtifacts])

  const screenDynamicMetaByKey = useRightTabMeta()
  const dirtyTabKeySet = useMemo(() => new Set([...screenDynamicMetaByKey].filter(([, meta]) => meta.dirty === true).map(([key]) => key)), [screenDynamicMetaByKey])
  const trackedAttention = useHelmxSelector(s => s.workspaceTabs.trackedAttention)
  const directoryDocKeys = useMemo(() => rightStage.tabs.some(frame => frame.kind === 'overview' && frame.params?.fixed === '1')
    ? groupedUi.sidebarItems.flatMap(({ pluginId, spec }) => spec.conversationGroups ? [`${pluginId}/${spec.conversationGroups.doc}`] : []) : [],
  [rightStage.tabs, groupedUi.sidebarItems])
  const pluginDocs = usePluginDocsSubset(directoryDocKeys)
  const tabItems = useMemo(() => buildRightStageTabStripItems({
    rightStage, conversations, trackedAttention, background: backgroundSnapshot.byConversation, activeConversationDetailTitle: activeConvDetail?.title,
    primaryConversationId: activeConversationId, artifactNames,
    dirtyTabKeys: dirtyTabKeySet, dynamicMetaByKey: screenDynamicMetaByKey, groupedUi, pluginDocs, locale, t,
  }), [rightStage, conversations, trackedAttention, backgroundSnapshot.byConversation, activeConvDetail, activeConversationId, artifactNames, dirtyTabKeySet, screenDynamicMetaByKey, groupedUi, pluginDocs, locale, t])

  const keptAliveKeys = useMemo(() => new Set(rightStageWindows.filter(entry => entry.ownerKey === ownerKey).map(entry => entry.frameKey)), [rightStageWindows, ownerKey])
  // Keep mounted media and document nodes in place as their priority changes.
  const previewWindows = useMemo(() => rightStageWindows.filter(entry => isRightStagePreview(entry.frame)).sort((a, b) => a.id - b.id), [rightStageWindows])
  const activeAriaLabel = useMemo(() => activeFrame !== undefined
    ? resolveRightStageAriaLabel({ activeFrame, conversations, activeConversationDetailTitle: activeConvDetail?.title, artifactNames, groupedUi, locale, t })
    : t('common.workbench'),
  [activeFrame, conversations, activeConvDetail, artifactNames, groupedUi, locale, t])

  // Only the compact overlay dialog merges navigation into the frame topbar (back + `[N]`).
  // Wider tablet overlays and the desktop inline pane always keep their horizontal TabStrip,
  // however narrow the dialog or the user-dragged split gets (`collapse="never"`).
  const isCompactOverlay = useMaxWidthMediaQuery(RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH)
  const mergedNavigation = !inline && isCompactOverlay
  const [stageSwitcherOpen, setStageSwitcherOpen] = useState(false)
  useEffect(() => { if (!mergedNavigation && stageSwitcherOpen) setStageSwitcherOpen(false) }, [mergedNavigation, stageSwitcherOpen])

  // A newly narrow workbench must not cover an existing reader or take its focus.
  const hasOverlay = useHasOpenOverlay()
  const [wasInline, setWasInline] = useState(inline)
  const [deferred, setDeferred] = useState(false)
  if (wasInline !== inline) setWasInline(inline)
  const deferOverlay = !inline && isVisibleStage && hasOverlay && (wasInline || deferred)
  if (deferred !== deferOverlay) setDeferred(deferOverlay)
  const overlayOpen = !inline && isVisibleStage && !deferOverlay

  const renderAuxFrame = (frame: Exclude<RightStageFrame, RightStagePreviewFrame | { kind: 'conversation' }>, key: string) => (
    <RightStageAuxiliaryFrameHost
      key={frame.kind === 'workbench' && !frame.conversationId ? rightStageFrameKey({ ...frame, conversationId: activeConversationId }) : key}
      frameKey={key} frame={frame} isActive={key === rightStage.activeKey} isVisible={isVisibleStage && key === rightStage.activeKey}
      primaryConversationId={activeConversationId} renderTargetPane={renderTargetPane}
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
  // Chrome can drop scroll offsets as soon as the old slot is hidden, before the host moves.
  // Conversation timelines and manual viewports manage their own reading positions.
  const scrollPositions = useRef(new Map<HTMLElement, { top: number; left: number }>())
  const restoreScroll = useCallback(() => {
    const host = stageHostRef.current
    for (const [el, pos] of scrollPositions.current) {
      if (!host?.contains(el) || el.closest('[data-activity-scroll="manual"]')) scrollPositions.current.delete(el)
      else if (!el.closest('[hidden]')) {
        if (el.scrollTop !== pos.top) el.scrollTop = pos.top
        if (el.scrollLeft !== pos.left) el.scrollLeft = pos.left
      }
    }
  }, [])
  useIsomorphicLayoutEffect(restoreScroll, [restoreScroll, inline, isVisibleStage, ownerKey, rightStage.activeKey])
  useIsomorphicLayoutEffect(() => {
    for (const el of scrollPositions.current.keys()) if (!stageHostRef.current?.contains(el)) scrollPositions.current.delete(el)
  }, [rightStageWindows])

  const stageInner = (
    <>
      {!mergedNavigation && hasLiveRightTabs ? (
        <RightStageTabBar
          rightStage={rightStage} tabItems={tabItems} conversations={conversations} inline={inline} visible={isVisibleStage}
          rightMaximized={rightMaximized} rightLocked={rightLocked}
          closeShortcut={!inline || focusedPanel === 'split' ? formatShortcutDisplay('Alt+W') : undefined}
          workbenchScopeConvId={workbenchScopeConvId} availableWorkbenchTabs={availableWorkbenchTabs}
          openWorkbenchTabIds={openWorkbenchTabIds} unopenedWorkbenchTabs={unopenedWorkbenchTabs}
        />
      ) : null}
      {/* Stable child positions: live non-conversation tabs always render from the same list, so
          collapsing, reopening or crossing the inline/overlay boundary never remounts a document. */}
      <div className="right-stage-body">
        {convWindows.map(({ conversationId }) => (
          <RightStageConversationFrameHost key={conversationId} conversationId={conversationId} isActive={conversationId === activeConvId} />
        ))}
        {[...rightStage.tabs, ...rememberedDrafts].map((frame) => {
          if (frame.kind === 'conversation' || isRightStagePreview(frame)) return null
          const key = rightStageFrameKey(frame)
          return keptAliveKeys.has(key) || dirtyTabKeySet.has(key) ? renderAuxFrame(frame, key) : null
        })}
        {previewWindows.map(({ id, ownerKey: owner, frameKey, frame }) => {
          if (!isRightStagePreview(frame)) return null
          const visible = isVisibleStage && !deferOverlay && owner === ownerKey && frameKey === rightStage.activeKey
          return <RightStagePreviewHost key={id} frame={frame} owner={owner} visible={visible} navigation={visible ? navigationValue ?? EMPTY_TOPBAR_NAVIGATION : EMPTY_TOPBAR_NAVIGATION} />
        })}
      </div>
    </>
  )
  const switcherDialog = mergedNavigation ? (
    <RightStageTabSwitcher rightStage={rightStage}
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
        title: t('conv.rightStage.tabStripAria'), close: t('common.close'),
        moreActions: t('shell.tabs.tabActions'), closeTab: t('common.close'),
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
  const stagePointerDowns = useRef(new WeakSet<Event>())
  // Editors are portals. Native capture follows the stage DOM even when React ancestry changes.
  useIsomorphicLayoutEffect(() => {
    const host = stageHostRef.current
    if (!host) return
    const trackPointer = (event: Event) => { stagePointerDowns.current.add(event) }
    const remember = ({ target }: Event) => {
      if (!(target instanceof HTMLElement) || !target.closest('.right-stage-body') ||
          target.closest('[hidden], .right-stage-conv-frame, [data-activity-scroll="manual"]')) return
      const positions = scrollPositions.current
      for (const el of positions.keys()) if (!host.contains(el)) positions.delete(el)
      const { scrollTop: top, scrollLeft: left } = target
      if (top === 0 && left === 0) positions.delete(target)
      else positions.set(target, { top, left })
    }
    host.addEventListener('scroll', remember, true)
    host.addEventListener('pointerdown', trackPointer, true)
    return () => {
      host.removeEventListener('scroll', remember, true)
      host.removeEventListener('pointerdown', trackPointer, true)
    }
  }, [])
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
    // Radix can mount the portal after the shell's layout effect.
    if (el) restoreScroll()
  }, [placeStageHost, restoreScroll])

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
    return externalStore.zustand.subscribe((s) => s.nav, (nav, previous) => {
      if (!previous.rightOpen) return
      if (!nav.rightOpen) { dismissStageLayers(); return }
      const frame = activeRightStageFrame(previous.rightStage)
      if (!frame || !isRightStagePreview(frame)) return
      const screens = externalStore.getState().groupedUi.screens
      const owner = nav.rightLockKey ?? targetToWorkspaceTabKey(nav.primaryTarget, screens)
      const previousOwner = previous.rightLockKey ?? targetToWorkspaceTabKey(previous.primaryTarget, screens)
      if (owner !== previousOwner || nav.rightStage.activeKey !== previous.rightStage.activeKey) dismissStageLayers()
    })
  }, [externalStore, dismissStageLayers])
  useIsomorphicLayoutEffect(() => {
    if (!isVisibleStage && stageSwitcherOpen) setStageSwitcherOpen(false)
  }, [isVisibleStage, stageSwitcherOpen])

  if (!hasLiveRightTabs && !rememberedDrafts.length && !convWindows.length && !rightStageWindows.length) return null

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
        <Dialog open={overlayOpen} closeWatcher={false} onOpenChange={(open) => { if (!open) actions.collapseRightStage() }}>
          <DialogPortal>
            <DialogOverlay className="right-stage-overlay-backdrop" aria-label={t('conv.rightStage.collapse')} />
            <DialogContent
              ref={overlayRef}
              className="right-stage-overlay-dialog" data-helmx-panel="split" data-right-mode="overlay" data-right-tab-count={rightStage.tabs.length}
              aria-label={activeAriaLabel} aria-describedby={undefined} aria-modal="true"
              onPointerDownOutside={(event) => {
                // The stage is a React portal sibling of the overlay. Its floating layers
                // can disappear on click before Radix settles the original pointerdown.
                if (stagePointerDowns.current.has(event.detail.originalEvent)) event.preventDefault()
              }}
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
