/**
 * Unified right-stage host container (`RightStageShell`):
 * - Always mounts a peer `<RightStageTabBar>` (`TabStrip variant="panel"`) at `y = 0`
 *   in both inline desktop (`>= 1024px`) and narrow modal overlay (`< 1024px`) modes.
 * - Keeps up to `MAX_RIGHT_STAGE_KEEPALIVE_FRAMES` MRU frames mounted under React 19 `<Activity>`.
 * - Hosts conversation frames (`c:<id>`), flattened per-panel workbenches (`wb:<conv|primary>:<tab>`),
 *   file/artifact preview frames (`file:` / `artifact:`), and secondary center/screen targets.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  KeepAliveBoundary,
  TabStrip,
  Tooltip,
  formatShortcutDisplay,
  type ScreenTabMetaUpdate,
  type TabStripItem,
  type TabStripLabels,
  type TabSwitcherSection,
} from '@helmx/ui'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import {
  activeRightStageFrame,
  canPromoteRightFrame,
  computeRightStageKeptAliveKeys,
  resolveRightWorkbenchConversationId,
  rightStageFrameKey,
  type RightStageFrame,
  type RightStageState,
} from '../lib/right-stage-model.js'
import {
  useConversationArtifacts,
  useConversationBackgroundSlice,
  useConversationDetail,
  useConversations,
  useConversationSummary,
  useFocusedPanel,
  useGroupedUi,
  useLocationTargets,
  useRightMaximized,
  useRightStage,
  useStoreActions,
  useWorkbenchState,
} from '../lib/store-context.js'
import type { ResolvedTarget } from '../lib/types.js'
import { MaximizeRightStageButton } from '../ui/SplitControls.js'
import { ArtifactPreviewSurface } from './ArtifactPreviewSurface.js'
import { ConversationPane } from './ConversationPane.js'
import { ConversationDirtySinkContext } from './conversation-window-model.js'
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
  resolveRightStageAriaLabel,
  resolveRightWorkbenchPanelIcon,
} from './right-stage-view-model.js'

export interface RightStageTargetRenderOptions {
  visible?: boolean
  tabKey?: string
  onTabMetaChange?: (meta: ScreenTabMetaUpdate) => void
}

export interface RightStageShellProps {
  /** True when mounted inline inside `.helmx-right-pane` (>= 1024px); false renders a modal overlay dialog. */
  inline: boolean
  activeConversationId: number | undefined
  renderTargetPane: (
    target: Exclude<ResolvedTarget, { kind: 'conversation' }>,
    options?: RightStageTargetRenderOptions,
  ) => ReactNode
  /** Skip Radix portal in happy-dom / inline DOM tests when overlay mode is active. */
  disablePortal?: boolean
}

function RightStageTabBar({
  rightStage,
  tabItems,
  inline,
  visible,
  rightMaximized,
  closeShortcut,
  activeConversationId,
  workbenchScopeConvId,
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
  onToggleMaximize,
}: {
  rightStage: RightStageState
  tabItems: ReadonlyArray<TabStripItem>
  inline: boolean
  visible: boolean
  rightMaximized: boolean
  closeShortcut?: string
  activeConversationId: number | undefined
  workbenchScopeConvId: number | undefined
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
  onToggleMaximize: () => void
}) {
  const { t } = useWebLocale()
  const groupedUi = useGroupedUi()
  const scopedSummary = useConversationSummary(workbenchScopeConvId)
  const scopedDetail = useConversationDetail(workbenchScopeConvId)
  const scopedConversation = scopedSummary ?? scopedDetail
  const availableWorkbenchTabs = useWorkbenchTabs(workbenchScopeConvId, scopedConversation)
  const hasWorkbenchPicker = workbenchScopeConvId !== undefined && availableWorkbenchTabs.length > 0
  const [pickerOpen, setPickerOpen] = useState(false)

  useEffect(() => {
    if (!visible || !hasWorkbenchPicker) {
      setPickerOpen(false)
    }
  }, [visible, hasWorkbenchPicker])

  // Dismiss the portalled workbench panel menu on browser back/forward or hash navigation.
  useEffect(() => {
    if (!pickerOpen || typeof window === 'undefined') return
    const handleNavigate = (): void => {
      setPickerOpen(false)
    }
    window.addEventListener('popstate', handleNavigate)
    window.addEventListener('hashchange', handleNavigate)
    return () => {
      window.removeEventListener('popstate', handleNavigate)
      window.removeEventListener('hashchange', handleNavigate)
    }
  }, [pickerOpen])

  const openWorkbenchTabIds = useMemo(() => {
    const ids = new Set<string>()
    if (workbenchScopeConvId === undefined) return ids
    for (const frame of rightStage.tabs) {
      if (frame.kind !== 'workbench') continue
      const frameConvId = frame.conversationId ?? activeConversationId
      if (frameConvId === workbenchScopeConvId) {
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
    let hasAccent = false
    for (const panel of unopenedWorkbenchTabs) {
      if (panel.count <= 0) continue
      if (panel.tone === 'warn') return 'warn'
      hasAccent = true
    }
    return hasAccent ? 'accent' : undefined
  }, [unopenedWorkbenchTabs])

  const compactSections = useMemo<ReadonlyArray<TabSwitcherSection> | undefined>(() => {
    if (workbenchScopeConvId === undefined || unopenedWorkbenchTabs.length === 0) {
      return undefined
    }
    return [
      {
        label: t('conv.rightStage.workbenchLabel'),
        items: unopenedWorkbenchTabs.map((panel) => ({
          key: panel.id,
          label: panel.label,
          icon: resolveRightWorkbenchPanelIcon(panel.id, groupedUi),
          trailing: panel.count > 0 ? <Badge tone={panel.tone}>{panel.count}</Badge> : undefined,
        })),
        onSelect: onOpenWorkbenchTab,
      },
    ]
  }, [workbenchScopeConvId, unopenedWorkbenchTabs, t, groupedUi, onOpenWorkbenchTab])

  const labels = useMemo<TabStripLabels>(
    () => ({
      pin: t('shell.tabs.pin'),
      close: t('shell.tabs.close'),
      closeOthers: t('shell.tabs.closeOthers'),
      closeToRight: t('shell.tabs.closeToRight'),
      closeAll: t('shell.tabs.closeAll'),
      allTabs: t('shell.tabs.allTabs'),
      tabActions: t('shell.tabs.tabActions'),
      openTabsCount: (count: number) =>
        count === 1 ? t('shell.tabs.openTabsOne') : t('shell.tabs.openTabsCount', { count }),
    }),
    [t],
  )

  const trailing = (
    <div className="right-stage-tab-trailing">
      {hasWorkbenchPicker ? (
        <DropdownMenu open={visible && pickerOpen} onOpenChange={setPickerOpen}>
          <Tooltip content={t('conv.rightStage.openWorkbenchPanel')} side="bottom">
            <DropdownMenuTrigger asChild>
              <IconButton
                variant="ghost"
                size="sm"
                icon="layers"
                aria-label={t('conv.rightStage.openWorkbenchPanel')}
                className="right-stage-wb-picker-btn"
                data-badge-tone={unopenedBadgeTone}
              />
            </DropdownMenuTrigger>
          </Tooltip>
          <DropdownMenuPortal>
            <DropdownMenuContent className="pane-more-popover" align="end" sideOffset={4}>
              <DropdownMenuLabel>{t('conv.rightStage.workbenchLabel')}</DropdownMenuLabel>
              {availableWorkbenchTabs.map((panel) => (
                <DropdownMenuItem
                  key={panel.id}
                  icon={resolveRightWorkbenchPanelIcon(panel.id, groupedUi)}
                  checked={openWorkbenchTabIds.has(panel.id)}
                  trailing={panel.count > 0 ? <Badge tone={panel.tone}>{panel.count}</Badge> : undefined}
                  onSelect={() => onOpenWorkbenchTab(panel.id)}
                >
                  {panel.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenuPortal>
        </DropdownMenu>
      ) : null}
      {inline ? (
        <MaximizeRightStageButton maximized={rightMaximized} onToggle={onToggleMaximize} />
      ) : null}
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

  const frameByKey = useMemo(() => {
    const map = new Map<string, RightStageFrame>()
    for (const frame of rightStage.tabs) {
      map.set(rightStageFrameKey(frame), frame)
    }
    return map
  }, [rightStage.tabs])

  const renderMenuItems = useCallback(
    (item: TabStripItem, closeMenu: () => void): ReactNode => {
      const frame = frameByKey.get(item.key)
      if (frame === undefined || !canPromoteRightFrame(frame)) return null
      return (
        <DropdownMenuItem
          icon="external-link"
          onSelect={() => {
            closeMenu()
            onPromoteToPrimary(item.key)
          }}
        >
          {t('conv.rightStage.moveToPrimary')}
        </DropdownMenuItem>
      )
    },
    [frameByKey, onPromoteToPrimary, t],
  )

  const leading =
    inline && rightMaximized ? (
      <Tooltip content={t('conv.rightStage.exitMaximizeTitle')} side="bottom">
        <Button
          variant="secondary"
          size="sm"
          icon={<HelmxIcon name="arrow-left" size={13} />}
          className="right-stage-exit-maximize-btn"
          onClick={onToggleMaximize}
        >
          {t('conv.rightStage.exitMaximize')}
        </Button>
      </Tooltip>
    ) : undefined

  return (
    <TabStrip
      variant="panel"
      visible={visible}
      className="right-stage-tab-bar"
      items={tabItems}
      activeKey={rightStage.activeKey}
      mruKeys={rightStage.mru}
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

function FlattenedWorkbenchFrame({
  frame,
  primaryConversationId,
  isActive,
  onResetInvalidTab,
  onDirtyChange,
}: {
  frame: Extract<RightStageFrame, { kind: 'workbench' }>
  primaryConversationId: number | undefined
  isActive: boolean
  onResetInvalidTab: (tab: string) => void
  onDirtyChange: (dirty: boolean) => void
}) {
  const convId = resolveRightWorkbenchConversationId(frame, primaryConversationId)
  const summary = useConversationSummary(convId)
  const detail = useConversationDetail(convId)
  const conversation = summary ?? detail
  const tabs = useWorkbenchTabs(convId, conversation)
  const { workbenchParams } = useWorkbenchState()

  return (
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
      <KeepAliveBoundary active={isActive}>
        <div
          className="right-stage-frame"
          data-right-frame-visible={isActive ? 'true' : 'false'}
          hidden={!isActive}
          aria-hidden={!isActive || undefined}
        >
          <div className="right-stage-conv-frame">
            <ConversationPane
              conversationId={conversationId}
              isSplit
              onPromoteToPrimary={onPromoteToPrimary}
              staged={isActive}
            />
          </div>
        </div>
      </KeepAliveBoundary>
    </ConversationDirtySinkContext.Provider>
  )
}

function RightStageAuxiliaryFrameHost({
  frameKey,
  frame,
  isActive,
  primaryConversationId,
  onResetInvalidTab,
  onScreenTabMetaChange,
  renderTargetPane,
}: {
  frameKey: string
  frame: Exclude<RightStageFrame, { kind: 'conversation' }>
  isActive: boolean
  primaryConversationId: number | undefined
  onResetInvalidTab: (tab: string) => void
  onScreenTabMetaChange: (frameKey: string, meta: ScreenTabMetaUpdate | null) => void
  renderTargetPane: (
    target: Exclude<ResolvedTarget, { kind: 'conversation' }>,
    options?: RightStageTargetRenderOptions,
  ) => ReactNode
}): ReactNode {
  // Lives outside `<Activity>` so tab dirty state and dynamic screen metadata (title, icon,
  // tooltip, status light) survive `<Activity mode="hidden">` effect cleanups and clear only
  // on real frame unmount.
  const dirtyRef = useRef(false)
  const tabMetaRef = useRef<ScreenTabMetaUpdate | null>(null)
  const frameMountedRef = useRef(true)
  const handleDirtyChange = useCallback(
    (dirty: boolean) => {
      if (!frameMountedRef.current) return
      dirtyRef.current = dirty
      setRightStageTabDirty(frameKey, dirty)
    },
    [frameKey],
  )
  const handleTabMetaChange = useCallback(
    (meta: ScreenTabMetaUpdate) => {
      if (!frameMountedRef.current) return
      const dirty = meta.dirty === true
      dirtyRef.current = dirty
      tabMetaRef.current = meta
      setRightStageTabDirty(frameKey, dirty)
      onScreenTabMetaChange(frameKey, meta)
    },
    [frameKey, onScreenTabMetaChange],
  )
  useEffect(() => {
    frameMountedRef.current = true
    if (dirtyRef.current) setRightStageTabDirty(frameKey, true)
    if (tabMetaRef.current !== null) onScreenTabMetaChange(frameKey, tabMetaRef.current)
    return () => {
      frameMountedRef.current = false
      clearRightStageTabDirty(frameKey)
      onScreenTabMetaChange(frameKey, null)
    }
  }, [frameKey, onScreenTabMetaChange])

  return (
    <KeepAliveBoundary active={isActive}>
      <div
        className="right-stage-frame"
        data-right-frame-visible={isActive ? 'true' : 'false'}
        hidden={!isActive}
        aria-hidden={!isActive || undefined}
      >
        {frame.kind === 'workbench' ? (
          <FlattenedWorkbenchFrame
            frame={frame}
            primaryConversationId={primaryConversationId}
            isActive={isActive}
            onResetInvalidTab={onResetInvalidTab}
            onDirtyChange={handleDirtyChange}
          />
        ) : frame.kind === 'file' ? (
          <div
            className="right-stage-target-frame"
            data-right-frame-kind="file"
            data-conversation-id={frame.conversationId}
            data-file-path={frame.path}
            data-start-line={frame.startLine}
            data-end-line={frame.endLine}
          >
            <WorkspaceFileSurface
              conversationId={frame.conversationId}
              path={frame.path}
              startLine={frame.startLine}
              endLine={frame.endLine}
              active={isActive}
            />
          </div>
        ) : frame.kind === 'artifact' ? (
          <div
            className="right-stage-target-frame"
            data-right-frame-kind="artifact"
            data-artifact-id={frame.artifactId}
            data-conversation-id={frame.conversationId}
          >
            <ArtifactPreviewSurface
              artifactId={frame.artifactId}
              conversationId={frame.conversationId}
            />
          </div>
        ) : (
          <div className="right-stage-target-frame">
            {renderTargetPane(frame, {
              visible: isActive,
              tabKey: frameKey,
              onTabMetaChange: handleTabMetaChange,
            })}
          </div>
        )}
      </div>
    </KeepAliveBoundary>
  )
}

export function RightStageShell({
  inline,
  activeConversationId,
  renderTargetPane,
  disablePortal = false,
}: RightStageShellProps): ReactNode {
  const rightStage = useRightStage()
  const { rightOpen } = useLocationTargets()
  const focusedPanel = useFocusedPanel()
  const rightMaximized = useRightMaximized()
  const conversations = useConversations()
  const { snapshot: backgroundSnapshot } = useConversationBackgroundSlice()
  const groupedUi = useGroupedUi()
  const { locale, t } = useWebLocale()
  const {
    activateRightTab,
    pinRightTab,
    reorderRightTab,
    closeRightTab,
    closeOtherRightTabs,
    closeRightTabsToRight,
    closeRightStage,
    collapseRightStage,
    openRightWorkbench,
    setWorkbenchTab,
    promoteRightTargetToPrimary,
    toggleRightMaximized,
  } = useStoreActions()

  const activeFrame = activeRightStageFrame(rightStage)
  const activeConvId = activeFrame?.kind === 'conversation' ? activeFrame.conversationId : undefined
  const activeConvDetail = useConversationDetail(activeConvId)
  const workbenchScopeConvId = useMemo(
    () =>
      activeFrame !== undefined
        ? resolveRightWorkbenchConversationId(activeFrame, activeConversationId)
        : activeConversationId,
    [activeFrame, activeConversationId],
  )
  const scopedArtifacts = useConversationArtifacts(workbenchScopeConvId)
  const primaryArtifacts = useConversationArtifacts(
    activeConversationId !== undefined && activeConversationId !== workbenchScopeConvId
      ? activeConversationId
      : undefined,
  )
  const artifactNames = useMemo(() => {
    const names = new Map<string, string>()
    for (const list of [scopedArtifacts, primaryArtifacts]) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        names.set(item.id, item.name)
      }
    }
    return names
  }, [scopedArtifacts, primaryArtifacts])

  const rightDirtyKeys = useSyncExternalStore(
    subscribeRightStageDirty,
    getRightStageDirtyKeys,
    () => EMPTY_RIGHT_STAGE_DIRTY_KEYS,
  )
  const dirtyTabKeySet = useMemo(() => new Set(rightDirtyKeys), [rightDirtyKeys])
  const [screenDynamicMetaByKey, setScreenDynamicMetaByKey] = useState<
    ReadonlyMap<string, ScreenTabMetaUpdate>
  >(() => new Map())

  const handleScreenTabMetaChange = useCallback(
    (frameKey: string, meta: ScreenTabMetaUpdate | null) => {
      setScreenDynamicMetaByKey((prev) => {
        const existing = prev.get(frameKey)
        if (meta === null) {
          if (existing === undefined) return prev
          const next = new Map(prev)
          next.delete(frameKey)
          return next
        }
        if (
          existing !== undefined &&
          existing.title === meta.title &&
          existing.icon === meta.icon &&
          existing.tooltip === meta.tooltip &&
          existing.dirty === meta.dirty &&
          existing.statusTone === meta.statusTone &&
          existing.statusLabel === meta.statusLabel
        ) {
          return prev
        }
        const next = new Map(prev)
        next.set(frameKey, meta)
        return next
      })
    },
    [],
  )

  const tabItems = useMemo(
    () =>
      buildRightStageTabStripItems({
        rightStage,
        conversations,
        background: backgroundSnapshot.byConversation,
        activeConversationDetailTitle: activeConvDetail?.title,
        primaryConversationId: activeConversationId,
        artifactNames,
        dirtyTabKeys: dirtyTabKeySet,
        dynamicMetaByKey: screenDynamicMetaByKey,
        groupedUi,
        locale,
        t,
      }),
    [rightStage, conversations, backgroundSnapshot.byConversation, activeConvDetail, activeConversationId, artifactNames, dirtyTabKeySet, screenDynamicMetaByKey, groupedUi, locale, t],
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

  if (rightStage.tabs.length === 0 || activeFrame === undefined) return null
  if (!inline && !rightOpen) return null

  const isVisibleStage = rightOpen
  const closeShortcut = !inline || focusedPanel === 'split' ? formatShortcutDisplay('Alt+W') : undefined

  const framesBody = (
    <div className="right-stage-body">
      {rightStage.tabs.map((frame) => {
        const key = rightStageFrameKey(frame)
        if (!keptAliveKeys.has(key)) return null
        const isActive = isVisibleStage && key === rightStage.activeKey
        if (frame.kind === 'conversation') {
          return (
            <RightStageConversationFrameHost
              key={key}
              frameKey={key}
              conversationId={frame.conversationId}
              isActive={isActive}
              onPromoteToPrimary={() => promoteRightTargetToPrimary(key)}
            />
          )
        }
        return (
          <RightStageAuxiliaryFrameHost
            key={key}
            frameKey={key}
            frame={frame}
            isActive={isActive}
            primaryConversationId={activeConversationId}
            onResetInvalidTab={setWorkbenchTab}
            onScreenTabMetaChange={handleScreenTabMetaChange}
            renderTargetPane={renderTargetPane}
          />
        )
      })}
    </div>
  )

  const stageContent = (
    <>
      <RightStageTabBar
        rightStage={rightStage}
        tabItems={tabItems}
        inline={inline}
        visible={isVisibleStage}
        rightMaximized={rightMaximized}
        closeShortcut={closeShortcut}
        activeConversationId={activeConversationId}
        workbenchScopeConvId={workbenchScopeConvId}
        onActivate={activateRightTab}
        onReorder={reorderRightTab}
        onPin={pinRightTab}
        onClose={closeRightTab}
        onCloseOthers={closeOtherRightTabs}
        onCloseToRight={closeRightTabsToRight}
        onCloseAll={closeRightStage}
        onCollapse={collapseRightStage}
        onOpenWorkbenchTab={(tab) =>
          openRightWorkbench({ tab, conversationId: workbenchScopeConvId })
        }
        onPromoteToPrimary={promoteRightTargetToPrimary}
        onToggleMaximize={toggleRightMaximized}
      />
      {framesBody}
    </>
  )

  if (inline) {
    return (
      <div
        className="right-stage-shell is-inline"
        data-right-mode="inline"
        data-right-collapsed={!isVisibleStage ? 'true' : undefined}
        data-right-tab-count={rightStage.tabs.length}
        hidden={!isVisibleStage}
        aria-hidden={!isVisibleStage || undefined}
        aria-label={activeAriaLabel}
      >
        {stageContent}
      </div>
    )
  }

  return (
    <Dialog
      open
      modal
      inline={disablePortal}
      onOpenChange={(open) => {
        if (!open) collapseRightStage()
      }}
    >
      <DialogPortal inline={disablePortal}>
        <DialogOverlay className="right-stage-overlay-backdrop" aria-label={t('conv.rightStage.collapse')} />
        <DialogContent
          className="right-stage-overlay-dialog"
          data-helmx-panel="split"
          data-right-mode="overlay"
          data-right-tab-count={rightStage.tabs.length}
          aria-label={activeAriaLabel}
          aria-describedby={undefined}
          /* Relies on DialogContent's container auto-focus so opening never focuses the top-right collapse button or triggers its Tooltip. */
          onEscapeKeyDown={(event) => {
            event.preventDefault()
            if (
              rightStage.tabs.length > 1 &&
              rightStage.previewKey === rightStage.activeKey
            ) {
              closeRightTab(rightStage.activeKey)
              return
            }
            collapseRightStage()
          }}
        >
          <DialogTitle className="sr-only">{activeAriaLabel}</DialogTitle>
          {stageContent}
        </DialogContent>
      </DialogPortal>
    </Dialog>
  )
}
