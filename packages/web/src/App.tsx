import {
  Component,
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type CSSProperties,
  type ExoticComponent,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  HelmxIcon,
  LoadingState,
  ModalDockStageSlot,
  ModalMinimizedBar,
  ModalWindowProvider,
  ModalWindowRegistry,
  Stack,
  StatusLight,
  TooltipProvider,
  useIsomorphicLayoutEffect,
} from '@helmx/ui'
import { AgentStandbyPane } from './conversation/AgentStandbyPane.js'
import { ConversationPane } from './conversation/ConversationPane.js'
import { ConversationWindowStage } from './conversation/ConversationWindowStage.js'
import { RightStageShell, type RightStageTargetRenderOptions } from './conversation/RightStageShell.js'
import { resolveInitialRightStageRatio, shouldAutoWidenRightStage } from './conversation/right-stage-view-model.js'
import { standbyDraftKey } from './conversation/standby-model.js'
import { useWebLocale } from './i18n/use-web-locale.js'
import { isElementVisibleInDocument } from './lib/dom-visibility.js'
import { HelmxStoreProvider } from './lib/HelmxStoreProvider.js'
import { activeRightStageFrame } from './lib/right-stage-model.js'
import {
  useActiveModal,
  useAuthConnection,
  useFocusMode,
  useGroupedUi,
  useHasRememberedRightConversations,
  useHasWorkspaceTabs,
  useHomeLandingPending,
  useLocationTargets,
  useRightStage,
  useRememberedRightDrafts,
  useSidebarCollapsed,
  useStoreActions,
} from './lib/store-context.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, SPLIT_NARROW_MAX_WIDTH, type FocusedPanel, type ResolvedTarget } from './lib/types.js'
import { useMaxWidthMediaQuery, useMediaQuery, useMinWidthMediaQuery } from './lib/use-media-query.js'
import { useSearchFocusAnchor } from './lib/use-search-focus-anchor.js'
import { ScreenHost } from './screens/ScreenHost.js'
import { ScreenWindowStage } from './screens/ScreenWindowStage.js'
import { AuthGate } from './shell/AuthGate.js'
import { ConnectionBanner, DEFAULT_CONNECTION_BANNER_DELAY_MS } from './shell/ConnectionBanner.js'
import { HubUpdateCard } from './shell/HubUpdateCard.js'
import { HubUpgradedNotice } from './shell/HubUpgradedNotice.js'
import { MobileBottomNav } from './shell/MobileBottomNav.js'
import { MobileWorkspaceTabControls } from './shell/MobileWorkspaceTabControls.js'
import { ScreenSidebarSlotProvider } from './shell/ScreenSidebarSlotProvider.js'
import { focusVisibleElementInContainer, hasDialogOpen } from './shell/shortcuts-model.js'
import { Sidebar } from './shell/Sidebar.js'
import { DEFAULT_SPLIT_RATIO, hasStoredSplitRatio, loadSplitRatio, saveSplitRatio } from './shell/split-ratio-model.js'
import { ToastOverlay } from './shell/ToastOverlay.js'
import { useMobileNavAttention } from './shell/use-attention-indicator.js'
import { useMobileDrawerSwipe } from './shell/use-mobile-drawer-swipe.js'
import { useMobileKeyboardOpen } from './shell/use-mobile-keyboard-open.js'
import { useQuietNotifier } from './shell/use-quiet-notifier.js'
import { useVersionWatcher } from './shell/use-version-watcher.js'
import { createVersionBannerBus, useVersionBanner, VersionBannerContext, type VersionBannerBus } from './shell/version-banner-bus.js'
import { versionDeferHint } from './shell/version-watch-model.js'
import { loadModalDockRatio, saveModalDockRatio } from './shell/viewer-window-pool-model.js'
import { ViewerWindowStage } from './shell/ViewerWindowStage.js'
import { WorkspaceTabBar } from './shell/WorkspaceTabBar.js'
import { AppearancePreferencesSync } from './ui/AppearancePreferencesSync.js'
import { SplitResizeHandle } from './ui/SplitResizeHandle.js'

const MOBILE_SIDEBAR_ID = 'helmx-mobile-sidebar'
const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const COMPOSER_PREFER_SELECTOR = '[data-composer-draft-managed="true"]:not([disabled])'

const listFocusableElements = (container: HTMLElement): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true' && isElementVisibleInDocument(el, { stopAt: container, checkInert: true, checkVisibilityStyle: true }),
  )

const LazyRetryContext = createContext<(() => void) | undefined>(undefined)

interface LazyLoadBoundaryProps {
  children: ReactNode
  onRetry: () => void
  onDismiss?: () => void
  overlay?: boolean
  labels: { title: string; retry: string; close: string }
}

class LazyLoadBoundary extends Component<LazyLoadBoundaryProps, { error: string | null }> {
  state = { error: null as string | null }
  static getDerivedStateFromError(err: unknown) { return { error: err instanceof Error ? err.message : String(err) } }
  render(): ReactNode {
    if (this.state.error === null) return this.props.children
    const { labels, overlay, onRetry, onDismiss } = this.props
    return (
      <div className={overlay ? 'lazy-load-error lazy-load-error-overlay' : 'lazy-load-error'} role="alert">
        <div className="callout callout-warn">
          <HelmxIcon name="alert-triangle" size={14} />
          <div className="lazy-load-error-body">
            <strong>{labels.title}</strong>
            <p>{this.state.error}</p>
            <Stack direction="horizontal" gap="sm" align="center" className="lazy-load-error-actions">
              <Button variant="primary" size="sm" onClick={() => { this.setState({ error: null }); onRetry() }}>{labels.retry}</Button>
              {onDismiss && <Button size="sm" onClick={onDismiss}>{labels.close}</Button>}
            </Stack>
          </div>
        </div>
      </div>
    )
  }
}

function lazyWithRetry<P extends object>(createLazy: () => ExoticComponent<P>, overlay = false): ComponentType<P> {
  let LazyComp = createLazy()
  return function RetryableLazyView(props: P): ReactNode {
    const { t } = useWebLocale()
    const [attempt, setAttempt] = useState(0)
    const clearPreloadError = useContext(LazyRetryContext)
    const p = props as { onClose?: () => void; onCloseSplit?: () => void }
    const onDismiss = p.onClose ?? p.onCloseSplit
    return (
      <LazyLoadBoundary
        overlay={overlay}
        labels={{ title: t('conv.shell.loadViewFailed'), retry: t('common.retry'), close: t('common.close') }}
        onRetry={() => { LazyComp = createLazy(); clearPreloadError?.(); setAttempt((v) => v + 1) }}
        {...(onDismiss ? { onDismiss } : {})}
      >
        <LazyComp key={attempt} {...props} />
      </LazyLoadBoundary>
    )
  }
}

const ConversationOverview = lazyWithRetry(() => lazy(() => import('./overview/ConversationOverview.js').then((m) => ({ default: m.ConversationOverview }))))
const ModelCenter = lazyWithRetry(() => lazy(() => import('./models/ModelCenter.js').then((m) => ({ default: m.ModelCenter }))))
const NodeCenter = lazyWithRetry(() => lazy(() => import('./nodes/NodeCenter.js').then((m) => ({ default: m.NodeCenter }))))
const PluginCenter = lazyWithRetry(() => lazy(() => import('./plugins/PluginCenter.js').then((m) => ({ default: m.PluginCenter }))))
const ProfileCenter = lazyWithRetry(() => lazy(() => import('./profiles/ProfileCenter.js').then((m) => ({ default: m.ProfileCenter }))))
const SkillCenter = lazyWithRetry(() => lazy(() => import('./skills/SkillCenter.js').then((m) => ({ default: m.SkillCenter }))))
const OmniboxModal = lazyWithRetry(() => lazy(() => import('./omnibox/OmniboxModal.js').then((m) => ({ default: m.OmniboxModal }))), true)
const ShortcutsModal = lazyWithRetry(() => lazy(() => import('./modals/ShortcutsModal.js').then((m) => ({ default: m.ShortcutsModal }))), true)
const HubChangelogModal = lazyWithRetry(() => lazy(() => import('./modals/HubChangelogModal.js').then((m) => ({ default: m.HubChangelogModal }))), true)
const ArtifactPreviewModal = lazyWithRetry(() => lazy(() => import('./conversation/ArtifactPreviewModal.js').then((m) => ({ default: m.ArtifactPreviewModal }))), true)
const WorkspaceFilePreviewModal = lazyWithRetry(() => lazy(() => import('./conversation/WorkspaceFilePreviewModal.js').then((m) => ({ default: m.WorkspaceFilePreviewModal }))), true)
const SkillPreviewModal = lazyWithRetry(() => lazy(() => import('./skills/SkillPreviewModal.js').then((m) => ({ default: m.SkillPreviewModal }))), true)

function renderPaneTarget(target: ResolvedTarget, options: { panel: 'primary' | 'split' } & RightStageTargetRenderOptions): ReactNode {
  const { panel, visible, tabKey, onTabMetaChange, setBeforeTabClose, onPinTab, onCloseTab } = options
  const splitProps = panel === 'split' ? { isSplit: true as const } : {}
  switch (target.kind) {
    case 'conversation': return panel === 'primary' ? null : <ConversationPane key={`split-conv-${target.conversationId}`} conversationId={target.conversationId} {...splitProps} />
    case 'agent': return <AgentStandbyPane key={standbyDraftKey({ panel, ...target })} profileId={target.profileId} nodeId={target.nodeId} cwd={target.cwd} {...splitProps} />
    case 'screen': return panel === 'primary' ? null : (
      <ScreenHost
        key={`${panel}-screen-${target.pluginId}-${target.screenId}`} pluginId={target.pluginId} screenId={target.screenId}
        visible={visible} tabKey={tabKey} onTabMetaChange={onTabMetaChange}
        targetOverride={target}
        {...(onPinTab !== undefined ? { onPinTab } : {})}
        {...(onCloseTab !== undefined ? { onCloseTab } : {})}
        {...(setBeforeTabClose !== undefined ? { setBeforeTabClose } : {})} {...splitProps}
      />
    )
    case 'overview': return <ConversationOverview key={`${panel}-overview`} {...splitProps} />
    case 'plugins': return <PluginCenter key={`${panel}-plugins`} {...splitProps} />
    case 'profiles': return <ProfileCenter key={`${panel}-profiles`} {...splitProps} />
    case 'skills': return <SkillCenter key={`${panel}-skills`} {...splitProps} />
    case 'nodes': return <NodeCenter key={`${panel}-nodes`} {...splitProps} />
    case 'models': return <ModelCenter key={`${panel}-models`} {...splitProps} />
  }
}

function QuietNotifierMount() { useQuietNotifier(); return null }

function VersionWatcherMount({ bus, initialEntry }: { bus: VersionBannerBus; initialEntry?: string | null }) {
  const w = useVersionWatcher(initialEntry !== undefined ? { initialEntry } : {})
  bus.probeNowRef.current = w.probeNow
  bus.clearPreloadErrorRef.current = w.clearPreloadError
  useEffect(() => { bus.publish({ updateAvailable: w.updateAvailable, deferReason: w.deferReason, reloadNow: w.reloadNow }) }, [bus, w.updateAvailable, w.deferReason, w.reloadNow])
  return null
}

function VersionBannerSlot() {
  const { t } = useWebLocale()
  const snap = useVersionBanner()
  if (!snap.updateAvailable) return null
  return (
    <div className="version-banner" role="status">
      <HelmxIcon name="refresh-cw" size={13} />
      <span className="version-banner-text">
        {snap.deferReason !== null ? t('shell.version.bannerWithHint', { hint: versionDeferHint(snap.deferReason, t) }) : t('shell.version.banner')}
      </span>
      <Button size="sm" onClick={snap.reloadNow}>{t('shell.version.refreshNow')}</Button>
    </div>
  )
}

function MobileNavToggleButton({ toggleRef, sidebarOpen, isDrawerViewport, mobileSidebarId, onToggle }: {
  toggleRef: RefObject<HTMLButtonElement | null>; sidebarOpen: boolean; isDrawerViewport: boolean; mobileSidebarId: string; onToggle: () => void
}) {
  const { t } = useWebLocale()
  const attn = useMobileNavAttention()
  const label = attn.summary ? `${t('shell.nav.toggleNav')} · ${attn.summary}` : t('shell.nav.toggleNav')
  return (
    <Button
      ref={toggleRef}
      variant="ghost"
      className="mobile-nav-toggle"
      icon={<HelmxIcon name="menu" />}
      title={label}
      aria-label={label}
      aria-expanded={isDrawerViewport ? sidebarOpen : undefined}
      aria-controls={isDrawerViewport ? mobileSidebarId : undefined}
      onClick={onToggle}
    >
      {attn.tone !== null && <StatusLight tone={attn.tone} size="sm" decorative className="mobile-nav-dot" />}
    </Button>
  )
}

function HelmxShellInner({ connectionBannerDelayMs = DEFAULT_CONNECTION_BANNER_DELAY_MS }: { connectionBannerDelayMs?: number }) {
  const { authReady, authError, authenticated } = useAuthConnection()
  const { primaryTarget, rightOpen, rightMaximized, focusedPanel } = useLocationTargets()
  const focusMode = useFocusMode()
  const homeLandingPending = useHomeLandingPending()
  const sidebarCollapsed = useSidebarCollapsed()
  const rightStage = useRightStage()
  const hasRememberedRight = useHasRememberedRightConversations()
  const groupedUi = useGroupedUi()
  const activeModal = useActiveModal()
  const { setActiveModal, setFocusedPanel, checkAuth, collapseRightStage } = useStoreActions()
  const { t } = useWebLocale()

  const [modalWindowRegistry] = useState(() => new ModalWindowRegistry({ initialDockRatio: loadModalDockRatio() }))
  const modalWindowSnap = useSyncExternalStore(modalWindowRegistry.subscribe, modalWindowRegistry.getSnapshot, modalWindowRegistry.getSnapshot)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [mobileTabSwitcherOpen, setMobileTabSwitcherOpen] = useState(false)
  const [mobileBottomNavMenuOpen, setMobileBottomNavMenuOpen] = useState(false)
  const mobileTabSwitcherOpenRef = useRef(false)
  mobileTabSwitcherOpenRef.current = mobileTabSwitcherOpen
  const mobileTabSwitcherOpenedBySwipeRef = useRef(false)
  const hasWorkspaceTabs = useHasWorkspaceTabs()

  const shellRef = useRef<HTMLDivElement | null>(null)
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null)
  const assignShellRef = useCallback((node: HTMLDivElement | null) => { shellRef.current = node; setShellEl(node) }, [])

  const toastPortalHostRef = useRef<HTMLDivElement | null>(null)
  if (toastPortalHostRef.current === null && typeof document !== 'undefined') {
    const host = document.createElement('div')
    host.className = 'helmx-toast-portal-host'
    toastPortalHostRef.current = host
  }
  const toastPortalHost = toastPortalHostRef.current

  const panesRef = useRef<HTMLDivElement | null>(null)
  const primaryPaneRef = useRef<HTMLDivElement | null>(null)
  const rightPaneRef = useRef<HTMLDivElement | null>(null)
  const mainStageRef = useRef<HTMLElement | null>(null)
  const mobileNavToggleRef = useRef<HTMLButtonElement | null>(null)
  const sidebarRef = useRef<HTMLElement | null>(null)
  const isMobileDrawerOpenRef = useRef(false)
  const skipDrawerFocusRestoreRef = useRef(false)

  const isDrawerViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isInlineRightStage = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const showInlineRightStage = rightOpen && isInlineRightStage
  // One persistent right-stage instance serves both the inline pane and the narrow overlay: the
  // shell keeps frames mounted while collapsed and only moves their DOM host between the two.
  const rememberedDrafts = useRememberedRightDrafts()
  const mountRightStage = rightStage.tabs.length > 0 || rememberedDrafts.length > 0 || (isInlineRightStage && hasRememberedRight)
  const showOverlayRightStage = rightOpen && !isInlineRightStage
  const hasDockedModal = !isDrawerViewport && !focusMode && modalWindowSnap.dockedEntry !== null
  const mobileKeyboardOpen = useMobileKeyboardOpen(isDrawerViewport && authenticated && !homeLandingPending && !focusMode)
  const shortViewport = useMediaQuery('(max-height: 450px)')
  const showMobileBottomNav = isDrawerViewport && !shortViewport && authenticated && !homeLandingPending && !focusMode && !mobileKeyboardOpen

  const preFocusElRef = useRef<HTMLElement | null>(null)
  const preFocusTestIdRef = useRef<string | null>(null)
  const lastPreFocusElRef = useRef<HTMLElement | null>(null)
  const lastPreFocusTestIdRef = useRef<string | null>(null)
  const preFocusDockedIdRef = useRef<string | null>(null)
  const autoFocusedOnEnterRef = useRef(false)
  const justRestoredFocusRef = useRef(false)
  const prevFocusModeRef = useRef(focusMode)
  const rightOpenRef = useRef(rightOpen)
  rightOpenRef.current = rightOpen

  useEffect(() => {
    const wasFocus = prevFocusModeRef.current
    prevFocusModeRef.current = focusMode
    if (!wasFocus && focusMode) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const hasLive = active !== null && active !== document.body && active !== document.documentElement
      preFocusElRef.current = hasLive ? active : lastPreFocusElRef.current
      preFocusTestIdRef.current = (hasLive ? active.getAttribute('data-testid') : null) ?? lastPreFocusTestIdRef.current
      autoFocusedOnEnterRef.current = false
      setSidebarOpen(false)
      setMobileTabSwitcherOpen(false)
      const docked = modalWindowRegistry.getSnapshot().dockedEntry
      preFocusDockedIdRef.current = docked?.id ?? null
      if (docked) modalWindowRegistry.setMode(docked.id, 'minimized')
      if ((!hasLive || active.closest('.helmx-sidebar, .workspace-tab-bar, .helmx-right-pane, .helmx-modal-dock-slot, .mobile-bottom-nav, .mobile-nav-toggle')) && primaryPaneRef.current) {
        autoFocusedOnEnterRef.current = true
        focusVisibleElementInContainer(primaryPaneRef.current, { preferSelector: COMPOSER_PREFER_SELECTOR })
      }
      return
    }
    if (wasFocus && !focusMode) {
      const dockedId = preFocusDockedIdRef.current
      preFocusDockedIdRef.current = null
      if (dockedId && !isDrawerViewport && !rightOpenRef.current && modalWindowRegistry.getSnapshot().entries.some((e) => e.id === dockedId && e.mode === 'minimized')) {
        modalWindowRegistry.setMode(dockedId, 'docked')
      }
      const active = document.activeElement
      const prevEl = preFocusElRef.current
      const prevTestId = preFocusTestIdRef.current
      const autoFocused = autoFocusedOnEnterRef.current
      autoFocusedOnEnterRef.current = false
      preFocusElRef.current = null
      preFocusTestIdRef.current = null
      const shouldRestore = !active || active === document.body || active === document.documentElement || (active instanceof Element && (active.closest('.focus-mode-exit-btn') !== null || !isElementVisibleInDocument(active)))
      if (shouldRestore || autoFocused) {
        const target = prevEl?.isConnected ? prevEl : prevTestId ? (shellRef.current?.querySelector<HTMLElement>(`[data-testid="${prevTestId}"]`) ?? null) : null
        if (target?.isConnected && isElementVisibleInDocument(target, { checkInert: true, checkVisibilityStyle: true })) {
          justRestoredFocusRef.current = true
          target.focus({ preventScroll: true })
        } else if (shouldRestore && primaryPaneRef.current) {
          focusVisibleElementInContainer(primaryPaneRef.current, { preferSelector: COMPOSER_PREFER_SELECTOR })
        }
      }
    }
  }, [focusMode, isDrawerViewport, modalWindowRegistry])

  const handleModalDockActivate = useCallback(() => { if (rightOpenRef.current) collapseRightStage() }, [collapseRightStage])
  const prevShowInlineRef = useRef(showInlineRightStage)
  const prevRightFocusRef = useRef<{ showInlineRightStage: boolean; focusedPanel: FocusedPanel; activeKey: string }>({ showInlineRightStage, focusedPanel, activeKey: rightStage.activeKey })

  useEffect(() => {
    const wasInline = prevShowInlineRef.current
    prevShowInlineRef.current = showInlineRightStage
    if (!wasInline && showInlineRightStage && modalWindowSnap.dockedEntry) modalWindowRegistry.setMode(modalWindowSnap.dockedEntry.id, 'minimized')
  }, [showInlineRightStage, modalWindowSnap.dockedEntry, modalWindowRegistry])

  useEffect(() => {
    const prev = prevRightFocusRef.current
    prevRightFocusRef.current = { showInlineRightStage, focusedPanel, activeKey: rightStage.activeKey }
    if (justRestoredFocusRef.current) { justRestoredFocusRef.current = false; return }
    if (!authenticated || activeModal !== null || hasDialogOpen()) return
    const active = document.activeElement
    const rightPane = rightPaneRef.current
    if (showInlineRightStage && focusedPanel === 'split') {
      const changed = !prev.showInlineRightStage || prev.focusedPanel !== 'split' || prev.activeKey !== rightStage.activeKey
      if (changed && rightPane && !(active instanceof Node && rightPane.contains(active))) rightPane.focus({ preventScroll: true })
    } else if (prev.showInlineRightStage && !showInlineRightStage) {
      const lostOrInRight = !active || active === document.body || active === document.documentElement || (rightPane !== null && active instanceof Node && rightPane.contains(active))
      if (lostOrInRight && primaryPaneRef.current) focusVisibleElementInContainer(primaryPaneRef.current, { preferSelector: COMPOSER_PREFER_SELECTOR })
    }
  }, [authenticated, activeModal, showInlineRightStage, focusedPanel, rightStage.activeKey])

  const isMobileDrawerOpen = isDrawerViewport && sidebarOpen
  const openMobileSidebar = useCallback(() => { setMobileTabSwitcherOpen(false); setSidebarOpen(true) }, [])
  const closeMobileSidebar = useCallback(() => setSidebarOpen(false), [])
  // 抽屉内打开全局浮层（命令面板 / 快捷键 / 版本与更新）：触发器会随抽屉卸载，所以先关抽屉让焦点回到
  // 仍挂载的汉堡按钮，再挂载浮层，使它把汉堡按钮记为关闭后的回焦锚点。
  const pendingDrawerOverlayRef = useRef<(() => void) | null>(null)
  const openOverlayFromSidebar = useCallback((open: () => void) => {
    if (!isDrawerViewport || !sidebarOpen) { open(); return }
    pendingDrawerOverlayRef.current = open
    setSidebarOpen(false)
  }, [isDrawerViewport, sidebarOpen])
  const closeMobileSidebarFromNavigation = useCallback(() => { skipDrawerFocusRestoreRef.current = true; setSidebarOpen(false) }, [])
  const toggleMobileSidebar = useCallback(() => setSidebarOpen((o) => { if (!o) setMobileTabSwitcherOpen(false); return !o }), [])
  const handleMobileTabSwitcherOpenChange = useCallback((open: boolean) => {
    if (!open) { setMobileTabSwitcherOpen(false); return }
    mobileTabSwitcherOpenedBySwipeRef.current = false
    setSidebarOpen(false)
    setMobileTabSwitcherOpen(true)
  }, [])
  const openMobileTabSwitcherBySwipe = useCallback(() => { mobileTabSwitcherOpenedBySwipeRef.current = true; setSidebarOpen(false); setMobileTabSwitcherOpen(true) }, [])
  const handleMobileTabSwitcherCloseAutoFocus = useCallback((e: Event) => {
    if (!mobileTabSwitcherOpenedBySwipeRef.current) return
    mobileTabSwitcherOpenedBySwipeRef.current = false
    e.preventDefault()
    if (mobileTabSwitcherOpenRef.current) return
    const active = document.activeElement
    if (!active || active === document.body || (active instanceof Element && active.closest('.mobile-workspace-tab-switcher'))) {
      mainStageRef.current?.focus({ preventScroll: true })
    }
  }, [])

  useMobileDrawerSwipe({
    containerRef: shellRef,
    enabled: authReady && !authError && authenticated && isDrawerViewport && !focusMode && activeModal === null && !showOverlayRightStage && !mobileBottomNavMenuOpen,
    sidebarOpen,
    canOpenTabSwitcher: isDrawerViewport && !homeLandingPending && hasWorkspaceTabs,
    onOpenSidebar: openMobileSidebar,
    onCloseSidebar: closeMobileSidebar,
    onOpenTabSwitcher: openMobileTabSwitcherBySwipe,
  })

  const [splitRatio, setSplitRatio] = useState<number>(() => (hasStoredSplitRatio() ? loadSplitRatio() : resolveInitialRightStageRatio(rightStage, groupedUi)))
  const prevRightOpenForRatioRef = useRef(rightOpen)
  const activeRightFrame = activeRightStageFrame(rightStage)
  useEffect(() => {
    const wasOpen = prevRightOpenForRatioRef.current
    prevRightOpenForRatioRef.current = rightOpen
    if (!rightOpen) return
    if (hasStoredSplitRatio()) { setSplitRatio(loadSplitRatio()); return }
    if (!wasOpen) setSplitRatio(resolveInitialRightStageRatio(rightStage, groupedUi))
    else if (shouldAutoWidenRightStage(activeRightFrame, groupedUi)) setSplitRatio((p) => Math.min(p, DEFAULT_SPLIT_RATIO))
  }, [rightOpen, activeRightFrame, rightStage, groupedUi])

  const [resizingSplit, setResizingSplit] = useState(false)
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const handleCommitSplitRatio = useCallback((next: number) => setSplitRatio(saveSplitRatio(next)), [])
  const closeModal = useCallback(() => setActiveModal(null), [setActiveModal])
  const focusPrimary = useCallback(() => setFocusedPanel?.('primary'), [setFocusedPanel])
  const focusSplit = useCallback(() => setFocusedPanel?.('split'), [setFocusedPanel])
  const renderRightTargetPane = useCallback(
    (target: Exclude<ResolvedTarget, { kind: 'conversation' }>, options?: RightStageTargetRenderOptions) => (
      <Suspense fallback={<div className="screen-loading"><LoadingState label={t('conv.shell.loadingView')} iconSize={13} /></div>}>
        {renderPaneTarget(target, { panel: 'split', ...options })}
      </Suspense>
    ),
    [t],
  )
  useSearchFocusAnchor()

  useEffect(() => { if (activeModal !== null || showOverlayRightStage) { setSidebarOpen(false); setMobileTabSwitcherOpen(false) } }, [activeModal, showOverlayRightStage])
  useEffect(() => { if (!isDrawerViewport && sidebarOpen) setSidebarOpen(false) }, [isDrawerViewport, sidebarOpen])
  useEffect(() => { if (!(isDrawerViewport && !homeLandingPending) && mobileTabSwitcherOpen) setMobileTabSwitcherOpen(false) }, [isDrawerViewport, homeLandingPending, mobileTabSwitcherOpen])

  const restoreMobileToggleFocusIfEligible = useCallback(() => {
    if (skipDrawerFocusRestoreRef.current || isMobileDrawerOpenRef.current || !isDrawerViewport || activeModal !== null || showOverlayRightStage) return
    const active = document.activeElement
    const sidebar = sidebarRef.current
    if (!active || active === document.body || (sidebar !== null && active instanceof Node && sidebar.contains(active))) {
      mobileNavToggleRef.current?.focus({ preventScroll: true })
    }
  }, [isDrawerViewport, activeModal, showOverlayRightStage])

  const handleMobileDrawerCloseAutoFocus = useCallback((e: Event) => { e.preventDefault(); restoreMobileToggleFocusIfEligible() }, [restoreMobileToggleFocusIfEligible])
  const handleMobileDrawerContainerTab = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    const sidebar = sidebarRef.current
    if (e.key !== 'Tab' || !sidebar || document.activeElement !== sidebar) return
    const focusables = listFocusableElements(sidebar)
    e.preventDefault()
    if (focusables.length === 0) sidebar.focus()
    else (e.shiftKey ? focusables[focusables.length - 1]! : focusables[0]!).focus()
  }, [])

  useEffect(() => {
    const wasOpen = isMobileDrawerOpenRef.current
    isMobileDrawerOpenRef.current = isMobileDrawerOpen
    if (isMobileDrawerOpen) { if (!wasOpen) skipDrawerFocusRestoreRef.current = false; return }
    if (!wasOpen) return
    restoreMobileToggleFocusIfEligible()
    const pendingOverlay = pendingDrawerOverlayRef.current
    if (pendingOverlay === null) return
    pendingDrawerOverlayRef.current = null
    pendingOverlay()
  }, [isMobileDrawerOpen, restoreMobileToggleFocusIfEligible])

  useIsomorphicLayoutEffect(() => {
    if (shellEl && toastPortalHost && !isMobileDrawerOpen && toastPortalHost.parentElement !== shellEl) shellEl.appendChild(toastPortalHost)
  }, [shellEl, toastPortalHost, isMobileDrawerOpen])
  useEffect(() => () => { toastPortalHost?.remove() }, [toastPortalHost])

  if (!authReady) return <div className="app-loading-screen"><LoadingState label={t('shell.loading.connecting')} iconSize={14} /></div>
  if (authError) {
    return (
      <div className="connection-screen" role="alert">
        <strong>{t('shell.connection.cannotConnect')}</strong>
        <p>{authError}</p>
        <Button variant="primary" onClick={() => void checkAuth()}>{t('shell.connection.reconnect')}</Button>
      </div>
    )
  }
  if (!authenticated) return <AuthGate />

  const primaryConversationId = primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined

  return (
    <ModalWindowProvider registry={modalWindowRegistry} canDock={!isDrawerViewport} onDockActivate={handleModalDockActivate} onDockRatioCommit={saveModalDockRatio}>
      <div
        ref={assignShellRef}
        className={`helmx-shell${sidebarOpen ? ' sidebar-open' : ''}${sidebarCollapsed ? ' sidebar-collapsed' : ''}${focusMode ? ' is-focus-mode' : ''}${showMobileBottomNav ? ' has-mobile-bottom-nav' : ''}${hasDockedModal ? ' has-modal-dock' : ''}${resizingSidebar && !isDrawerViewport && !sidebarCollapsed && !focusMode ? ' is-resizing-sidebar' : ''}`}
        onFocusCapture={(e) => {
          if (focusMode || !(e.target instanceof HTMLElement) || e.target === shellRef.current) return
          lastPreFocusElRef.current = e.target
          lastPreFocusTestIdRef.current = e.target.getAttribute('data-testid')
        }}
        onPointerDownCapture={(e) => {
          const target = !focusMode && e.target instanceof Element ? e.target.closest<HTMLElement>(FOCUSABLE_SELECTOR) : null
          if (!target) return
          lastPreFocusElRef.current = target
          lastPreFocusTestIdRef.current = target.getAttribute('data-testid')
        }}
        onClick={(e) => {
          if (e.target instanceof Element && !e.target.closest('.sidebar-plugin-slot') && e.target.closest('.nav-item')) closeMobileSidebarFromNavigation()
        }}
      >
        {!focusMode && (
          <MobileNavToggleButton toggleRef={mobileNavToggleRef} sidebarOpen={sidebarOpen} isDrawerViewport={isDrawerViewport} mobileSidebarId={MOBILE_SIDEBAR_ID} onToggle={toggleMobileSidebar} />
        )}
        <a className="helmx-skip-link" href="#helmx-main" onClick={(e) => { e.preventDefault(); mainStageRef.current?.focus({ preventScroll: true }) }}>
          {t('shell.nav.skipToMain')}
        </a>
        <Sidebar
          id={MOBILE_SIDEBAR_ID}
          drawerMode={isDrawerViewport}
          drawerOpen={sidebarOpen}
          sidebarRef={sidebarRef}
          portalContainer={shellEl}
          toastPortalHost={toastPortalHost}
          onClose={closeMobileSidebar}
          onNavigateClose={closeMobileSidebarFromNavigation}
          onCloseAutoFocus={handleMobileDrawerCloseAutoFocus}
          onContainerTabKeyDown={handleMobileDrawerContainerTab}
          onResizingChange={setResizingSidebar}
          mobileBottomNavVisible={showMobileBottomNav}
          onOpenOverlay={openOverlayFromSidebar}
        />
        <main ref={mainStageRef} id="helmx-main" tabIndex={-1} className="helmx-main-stage" aria-hidden={isMobileDrawerOpen || undefined} inert={isMobileDrawerOpen || undefined}>
          <ConnectionBanner connectionBannerDelayMs={connectionBannerDelayMs} />
          <VersionBannerSlot />
          <HubUpgradedNotice />
          <HubUpdateCard />
          <WorkspaceTabBar />
          <div
            ref={panesRef}
            className={`helmx-panes${showInlineRightStage ? ' has-right' : ''}${showInlineRightStage && rightMaximized ? ' is-right-maximized' : ''}${showInlineRightStage && !rightMaximized && resizingSplit ? ' is-resizing' : ''}`}
            style={showInlineRightStage && !rightMaximized ? ({ '--helmx-split-ratio': String(splitRatio) } as CSSProperties) : undefined}
          >
            <div
              ref={primaryPaneRef}
              tabIndex={-1}
              className="helmx-primary-pane"
              data-helmx-region="primary"
              data-helmx-panel="primary"
              data-helmx-panel-focused={showInlineRightStage && !rightMaximized && focusedPanel === 'primary' ? 'true' : undefined}
              aria-hidden={(showInlineRightStage && rightMaximized) || undefined}
              inert={(showInlineRightStage && rightMaximized) || undefined}
              onPointerDownCapture={focusPrimary}
              onFocusCapture={focusPrimary}
            >
              <MobileWorkspaceTabControls
                open={mobileTabSwitcherOpen}
                onOpenChange={handleMobileTabSwitcherOpenChange}
                hideTopbarTabCount={showMobileBottomNav}
                portalContainer={shellEl}
                onCloseAutoFocus={handleMobileTabSwitcherCloseAutoFocus}
              >
                <Suspense fallback={<div className="screen-loading"><LoadingState label={t('conv.shell.loadingView')} iconSize={13} /></div>}>
                  {homeLandingPending ? (
                    <div className="home-landing-skeleton" role="status" aria-label={t('conv.shell.loadingWorkspace')}>
                      <div className="home-landing-skeleton-bar" />
                      <div className="home-landing-skeleton-body">
                        <div className="home-landing-skeleton-line home-landing-skeleton-line-title" />
                        <div className="home-landing-skeleton-line home-landing-skeleton-line-wide" />
                        <div className="home-landing-skeleton-line home-landing-skeleton-line-short" />
                      </div>
                    </div>
                  ) : (
                    <>
                      <ConversationWindowStage activeConversationId={primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : null} />
                      <ScreenWindowStage activeScreenTarget={primaryTarget.kind === 'screen' ? primaryTarget : null} />
                      {renderPaneTarget(primaryTarget, { panel: 'primary' })}
                    </>
                  )}
                </Suspense>
              </MobileWorkspaceTabControls>
            </div>
            {showInlineRightStage && !rightMaximized && (
              <SplitResizeHandle ratio={splitRatio} containerRef={panesRef} onChange={setSplitRatio} onCommit={handleCommitSplitRatio} onDraggingChange={setResizingSplit} />
            )}
            {mountRightStage && (
              <div
                ref={rightPaneRef}
                tabIndex={-1}
                className={`helmx-right-pane${showInlineRightStage ? '' : ' is-collapsed'}`}
                hidden={!showInlineRightStage}
                aria-hidden={!showInlineRightStage || undefined}
                inert={!showInlineRightStage || undefined}
                data-helmx-region="split"
                data-helmx-panel="split"
                data-helmx-panel-focused={showInlineRightStage && !rightMaximized && focusedPanel === 'split' ? 'true' : undefined}
                onPointerDownCapture={showInlineRightStage ? focusSplit : undefined}
                onFocusCapture={showInlineRightStage ? focusSplit : undefined}
              >
                <RightStageShell inline={isInlineRightStage} activeConversationId={primaryConversationId} renderTargetPane={renderRightTargetPane} />
              </div>
            )}
          </div>
          <ModalMinimizedBar />
          {showMobileBottomNav && (
            <MobileBottomNav
              tabSwitcherOpen={mobileTabSwitcherOpen}
              onOpenTabSwitcher={() => handleMobileTabSwitcherOpenChange(true)}
              onOpenConversationsDrawer={openMobileSidebar}
              onMenuOpenChange={setMobileBottomNavMenuOpen}
              portalContainer={shellEl}
            />
          )}
        </main>
        <ModalDockStageSlot />
        <ViewerWindowStage ArtifactPreviewModal={ArtifactPreviewModal} WorkspaceFilePreviewModal={WorkspaceFilePreviewModal} HubChangelogModal={HubChangelogModal} SkillPreviewModal={SkillPreviewModal} />
        {activeModal?.kind === 'command-palette' && (
          <Suspense fallback={<div className="screen-loading screen-loading-overlay"><LoadingState label={t('conv.shell.loadingCommandPalette')} iconSize={13} /></div>}>
            <OmniboxModal onClose={closeModal} splitMode={activeModal.splitMode === true} {...(activeModal.initialScope !== undefined ? { initialScope: activeModal.initialScope } : {})} />
          </Suspense>
        )}
        {activeModal?.kind === 'shortcuts' && (
          <Suspense fallback={<div className="screen-loading screen-loading-overlay"><LoadingState label={t('modals.shortcuts.loading')} iconSize={13} /></div>}>
            <ShortcutsModal onClose={closeModal} />
          </Suspense>
        )}
        {toastPortalHost ? createPortal(<ToastOverlay />, toastPortalHost) : <ToastOverlay />}
      </div>
    </ModalWindowProvider>
  )
}

export interface AppProps {
  connectionBannerDelayMs?: number
  escAbortWindowMs?: number
  initialProductionEntry?: string | null
}

export function App({ connectionBannerDelayMs, escAbortWindowMs, initialProductionEntry }: AppProps) {
  const versionBusRef = useRef<VersionBannerBus | null>(null)
  versionBusRef.current ??= createVersionBannerBus()
  const versionBus = versionBusRef.current
  const clearPreloadError = useCallback(() => { versionBus.clearPreloadErrorRef.current?.() }, [versionBus])

  return (
    <HelmxStoreProvider {...(escAbortWindowMs !== undefined ? { escAbortWindowMs } : {})}>
      <TooltipProvider delayDuration={300}>
        <VersionBannerContext.Provider value={versionBus}>
          <LazyRetryContext.Provider value={clearPreloadError}>
            <ScreenSidebarSlotProvider>
              <AppearancePreferencesSync />
              <QuietNotifierMount />
              <VersionWatcherMount bus={versionBus} initialEntry={initialProductionEntry} />
              <HelmxShellInner {...(connectionBannerDelayMs !== undefined ? { connectionBannerDelayMs } : {})} />
            </ScreenSidebarSlotProvider>
          </LazyRetryContext.Provider>
        </VersionBannerContext.Provider>
      </TooltipProvider>
    </HelmxStoreProvider>
  )
}
