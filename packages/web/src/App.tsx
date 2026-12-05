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
import {
  Button,
  HelmxIcon,
  LoadingState,
  ModalDockStageSlot,
  ModalMinimizedBar,
  ModalWindowProvider,
  ModalWindowRegistry,
  Stack,
  TooltipProvider,
} from '@helmx/ui'
import { AgentStandbyPane } from './conversation/AgentStandbyPane.js'
import { ConversationPane } from './conversation/ConversationPane.js'
import { ConversationWindowStage } from './conversation/ConversationWindowStage.js'
import { standbyDraftKey } from './conversation/standby-model.js'
import { RightStageShell } from './conversation/RightStageShell.js'
import { resolveInitialRightStageRatio, shouldAutoWidenRightStage } from './conversation/right-stage-view-model.js'
import { useWebLocale } from './i18n/use-web-locale.js'
import { isElementVisibleInDocument } from './lib/dom-visibility.js'
import { activeRightStageFrame } from './lib/right-stage-model.js'
import { useSearchFocusAnchor } from './lib/use-search-focus-anchor.js'
import { HelmxStoreProvider } from './lib/HelmxStoreProvider.js'
import {
  useActiveModal,
  useAuthConnection,
  useGroupedUi,
  useHomeLandingPending,
  useLocationTargets,
  useRightStage,
  useSidebarCollapsed,
  useStoreActions,
} from './lib/store-context.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, SPLIT_NARROW_MAX_WIDTH, type ResolvedTarget } from './lib/types.js'
import { ScreenHost } from './screens/ScreenHost.js'
import { ScreenWindowStage } from './screens/ScreenWindowStage.js'
import { AuthGate } from './shell/AuthGate.js'
import { MobileWorkspaceTabControls } from './shell/MobileWorkspaceTabControls.js'
import { ScreenSidebarSlotProvider } from './shell/ScreenSidebarSlotProvider.js'
import { Sidebar } from './shell/Sidebar.js'
import { ToastOverlay } from './shell/ToastOverlay.js'
import { useQuietNotifier } from './shell/use-quiet-notifier.js'
import { useVersionWatcher, type VersionDeferReason } from './shell/use-version-watcher.js'
import { versionDeferHint } from './shell/version-watch-model.js'
import { useGlobalAttention } from './shell/use-attention-indicator.js'
import { composeAttentionSummary } from './shell/attention-model.js'
import { HubUpdateCard } from './shell/HubUpdateCard.js'
import { HubUpgradedNotice } from './shell/HubUpgradedNotice.js'
import { useMobileDrawerSwipe } from './shell/use-mobile-drawer-swipe.js'
import { useMaxWidthMediaQuery, useMinWidthMediaQuery } from './lib/use-media-query.js'
import {
  DEFAULT_SPLIT_RATIO,
  hasStoredSplitRatio,
  loadSplitRatio,
  saveSplitRatio,
} from './shell/split-ratio-model.js'
import { loadModalDockRatio, saveModalDockRatio } from './shell/viewer-window-pool-model.js'
import { ViewerWindowStage } from './shell/ViewerWindowStage.js'
import { WorkspaceTabBar } from './shell/WorkspaceTabBar.js'
import { SplitResizeHandle } from './ui/SplitResizeHandle.js'

/** SSE 断线横幅展示防抖：短于 1500ms 的瞬断或页面初始握手不闪现重连提示。 */
const CONNECTION_BANNER_DELAY_MS = 1500

const MOBILE_SIDEBAR_ID = 'helmx-mobile-sidebar'
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

function listFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.hasAttribute('disabled') &&
      el.getAttribute('aria-hidden') !== 'true' &&
      isElementVisibleInDocument(el, {
        stopAt: container,
        checkInert: true,
        checkVisibilityStyle: true,
      }),
  )
}

const LazyRetryContext = createContext<(() => void) | undefined>(undefined)

interface LazyLoadBoundaryProps {
  children: ReactNode
  onRetry: () => void
  onDismiss?: () => void
  overlay?: boolean
  labels: {
    title: string
    retry: string
    close: string
  }
}

interface LazyLoadBoundaryState {
  error: string | null
}

class LazyLoadBoundary extends Component<LazyLoadBoundaryProps, LazyLoadBoundaryState> {
  state: LazyLoadBoundaryState = { error: null }

  static getDerivedStateFromError(err: unknown): LazyLoadBoundaryState {
    return { error: err instanceof Error ? err.message : String(err) }
  }

  render(): ReactNode {
    if (this.state.error === null) return this.props.children
    const { labels } = this.props
    return (
      <div className={this.props.overlay ? 'lazy-load-error lazy-load-error-overlay' : 'lazy-load-error'} role="alert">
        <div className="callout callout-warn">
          <HelmxIcon name="alert-triangle" size={14} />
          <div className="lazy-load-error-body">
            <strong>{labels.title}</strong>
            <p>{this.state.error}</p>
            <Stack direction="horizontal" gap="sm" align="center" className="lazy-load-error-actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  this.setState({ error: null })
                  this.props.onRetry()
                }}
              >
                {labels.retry}
              </Button>
              {this.props.onDismiss !== undefined && (
                <Button size="sm" onClick={this.props.onDismiss}>
                  {labels.close}
                </Button>
              )}
            </Stack>
          </div>
        </div>
      </div>
    )
  }
}

function lazyWithRetry<P extends object>(
  createLazy: () => ExoticComponent<P>,
  options?: { overlay?: boolean },
): ComponentType<P> {
  let LazyComp = createLazy()
  return function RetryableLazyView(props: P): ReactNode {
    const { t } = useWebLocale()
    const [attempt, setAttempt] = useState(0)
    const clearPreloadError = useContext(LazyRetryContext)
    const propRecord = props as { onClose?: () => void; onCloseSplit?: () => void }
    const onDismiss = propRecord.onClose ?? propRecord.onCloseSplit
    return (
      <LazyLoadBoundary
        overlay={options?.overlay === true}
        labels={{
          title: t('conv.shell.loadViewFailed'),
          retry: t('common.retry'),
          close: t('common.close'),
        }}
        onRetry={() => {
          LazyComp = createLazy()
          clearPreloadError?.()
          setAttempt((value) => value + 1)
        }}
        {...(onDismiss !== undefined ? { onDismiss } : {})}
      >
        <LazyComp key={attempt} {...props} />
      </LazyLoadBoundary>
    )
  }
}

const ConversationOverview = lazyWithRetry(() =>
  lazy(() => import('./overview/ConversationOverview.js').then((m) => ({ default: m.ConversationOverview }))),
)
const ModelCenter = lazyWithRetry(() =>
  lazy(() => import('./models/ModelCenter.js').then((m) => ({ default: m.ModelCenter }))),
)
const NodeCenter = lazyWithRetry(() =>
  lazy(() => import('./nodes/NodeCenter.js').then((m) => ({ default: m.NodeCenter }))),
)
const PluginCenter = lazyWithRetry(() =>
  lazy(() => import('./plugins/PluginCenter.js').then((m) => ({ default: m.PluginCenter }))),
)
const ProfileCenter = lazyWithRetry(() =>
  lazy(() => import('./profiles/ProfileCenter.js').then((m) => ({ default: m.ProfileCenter }))),
)
const SkillCenter = lazyWithRetry(() =>
  lazy(() => import('./skills/SkillCenter.js').then((m) => ({ default: m.SkillCenter }))),
)
const OmniboxModal = lazyWithRetry(
  () => lazy(() => import('./omnibox/OmniboxModal.js').then((m) => ({ default: m.OmniboxModal }))),
  { overlay: true },
)
const ShortcutsModal = lazyWithRetry(
  () => lazy(() => import('./modals/ShortcutsModal.js').then((m) => ({ default: m.ShortcutsModal }))),
  { overlay: true },
)
const HubChangelogModal = lazyWithRetry(
  () => lazy(() => import('./modals/HubChangelogModal.js').then((m) => ({ default: m.HubChangelogModal }))),
  { overlay: true },
)
const ArtifactPreviewModal = lazyWithRetry(
  () => lazy(() => import('./conversation/ArtifactPreviewModal.js').then((m) => ({ default: m.ArtifactPreviewModal }))),
  { overlay: true },
)
const WorkspaceFilePreviewModal = lazyWithRetry(
  () => lazy(() => import('./conversation/WorkspaceFilePreviewModal.js').then((m) => ({ default: m.WorkspaceFilePreviewModal }))),
  { overlay: true },
)
const SkillPreviewModal = lazyWithRetry(
  () => lazy(() => import('./skills/SkillPreviewModal.js').then((m) => ({ default: m.SkillPreviewModal }))),
  { overlay: true },
)

function renderPaneTarget(
  target: ResolvedTarget,
  options: { panel: 'primary' | 'split' },
): ReactNode {
  const { panel } = options
  const splitProps = panel === 'split' ? { isSplit: true as const } : {}

  switch (target.kind) {
    case 'conversation':
      // Primary conversations render through the keep-alive ConversationWindowStage.
      if (panel === 'primary') return null
      return (
        <ConversationPane
          key={`split-conv-${target.conversationId}`}
          conversationId={target.conversationId}
          {...splitProps}
        />
      )
    case 'agent':
      return (
        <AgentStandbyPane
          key={standbyDraftKey({ panel, ...target })}
          profileId={target.profileId}
          nodeId={target.nodeId}
          cwd={target.cwd}
          {...splitProps}
        />
      )
    case 'screen':
      // Primary plugin screens render through the keep-alive ScreenWindowStage.
      if (panel === 'primary') return null
      return (
        <ScreenHost
          key={`${panel}-screen-${target.pluginId}-${target.screenId}`}
          pluginId={target.pluginId}
          screenId={target.screenId}
          {...splitProps}
        />
      )
    case 'overview':
      return <ConversationOverview key={`${panel}-overview`} {...splitProps} />
    case 'plugins':
      return <PluginCenter key={`${panel}-plugins`} {...splitProps} />
    case 'profiles':
      return <ProfileCenter key={`${panel}-profiles`} {...splitProps} />
    case 'skills':
      return <SkillCenter key={`${panel}-skills`} {...splitProps} />
    case 'nodes':
      return <NodeCenter key={`${panel}-nodes`} {...splitProps} />
    case 'models':
      return <ModelCenter key={`${panel}-models`} {...splitProps} />
  }
}

function QuietNotifierMount() {
  useQuietNotifier()
  return null
}

interface VersionBannerSnapshot {
  updateAvailable: boolean
  deferReason: VersionDeferReason
  reloadNow: () => void
}

interface VersionBannerBus {
  getSnapshot: () => VersionBannerSnapshot
  subscribe: (listener: () => void) => () => void
  publish: (next: VersionBannerSnapshot) => void
  clearPreloadErrorRef: { current: (() => void) | null }
}

const DEFAULT_VERSION_BANNER_SNAPSHOT: VersionBannerSnapshot = {
  updateAvailable: false,
  deferReason: null,
  reloadNow: () => {},
}

const VersionBannerContext = createContext<VersionBannerBus | null>(null)

function createVersionBannerBus(): VersionBannerBus {
  let snapshot = DEFAULT_VERSION_BANNER_SNAPSHOT
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    publish: (next) => {
      if (
        snapshot.updateAvailable === next.updateAvailable &&
        snapshot.deferReason === next.deferReason &&
        snapshot.reloadNow === next.reloadNow
      ) {
        return
      }
      snapshot = next
      for (const listener of listeners) listener()
    },
    clearPreloadErrorRef: { current: null },
  }
}

/** Leaf watcher mount: isolates draft/focus/version state subscriptions from `HelmxShellInner`. */
function VersionWatcherMount({ bus }: { bus: VersionBannerBus }) {
  const versionWatch = useVersionWatcher()
  bus.clearPreloadErrorRef.current = versionWatch.clearPreloadError
  useEffect(() => {
    bus.publish({
      updateAvailable: versionWatch.updateAvailable,
      deferReason: versionWatch.deferReason,
      reloadNow: versionWatch.reloadNow,
    })
  }, [bus, versionWatch.updateAvailable, versionWatch.deferReason, versionWatch.reloadNow])
  return null
}

function VersionBannerSlot() {
  const bus = useContext(VersionBannerContext)
  const { t } = useWebLocale()
  const subscribe = useCallback(
    (listener: () => void) => (bus !== null ? bus.subscribe(listener) : () => {}),
    [bus],
  )
  const getSnapshot = useCallback(
    () => (bus !== null ? bus.getSnapshot() : DEFAULT_VERSION_BANNER_SNAPSHOT),
    [bus],
  )
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (!snap.updateAvailable) return null
  return (
    <div className="version-banner" role="status">
      <HelmxIcon name="refresh-cw" size={13} />
      <span className="version-banner-text">
        {snap.deferReason !== null
          ? t('shell.version.bannerWithHint', { hint: versionDeferHint(snap.deferReason, t) })
          : t('shell.version.banner')}
      </span>
      <Button size="sm" onClick={snap.reloadNow}>
        {t('shell.version.refreshNow')}
      </Button>
    </div>
  )
}

function MobileNavToggleButton({
  toggleRef,
  sidebarOpen,
  isDrawerViewport,
  mobileSidebarId,
  onToggle,
}: {
  toggleRef: RefObject<HTMLButtonElement | null>
  sidebarOpen: boolean
  isDrawerViewport: boolean
  mobileSidebarId: string
  onToggle: () => void
}) {
  const { t } = useWebLocale()
  const attention = useGlobalAttention()
  const attentionSummary = composeAttentionSummary(attention.indicator, t)
  const label = attentionSummary !== '' ? `${t('shell.nav.toggleNav')} · ${attentionSummary}` : t('shell.nav.toggleNav')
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
      {attention.indicator.totalCount > 0 && attention.indicator.tone !== null ? (
        <span className="attention-status-dot mobile-nav-dot" data-tone={attention.indicator.tone} aria-hidden="true" />
      ) : null}
    </Button>
  )
}

function HelmxShellInner({
  connectionBannerDelayMs = CONNECTION_BANNER_DELAY_MS,
}: {
  connectionBannerDelayMs?: number
}) {
  const { authReady, authError, authenticated, sseConnected, connectionError } = useAuthConnection()
  const { primaryTarget, rightOpen, rightMaximized, focusedPanel } = useLocationTargets()
  const homeLandingPending = useHomeLandingPending()
  const sidebarCollapsed = useSidebarCollapsed()
  const rightStage = useRightStage()
  const groupedUi = useGroupedUi()
  const activeModal = useActiveModal()
  const { setActiveModal, setFocusedPanel, checkAuth, collapseRightStage } = useStoreActions()
  const { t } = useWebLocale()
  const [modalWindowRegistry] = useState(
    () => new ModalWindowRegistry({ initialDockRatio: loadModalDockRatio() }),
  )
  const modalWindowSnap = useSyncExternalStore(
    modalWindowRegistry.subscribe,
    modalWindowRegistry.getSnapshot,
    modalWindowRegistry.getSnapshot,
  )
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [showConnectionBanner, setShowConnectionBanner] = useState(false)
  const shellRef = useRef<HTMLDivElement | null>(null)
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null)
  const assignShellRef = useCallback((node: HTMLDivElement | null) => {
    shellRef.current = node
    setShellEl(node)
  }, [])
  const panesRef = useRef<HTMLDivElement | null>(null)
  const mainStageRef = useRef<HTMLElement | null>(null)
  const mobileNavToggleRef = useRef<HTMLButtonElement | null>(null)
  const sidebarRef = useRef<HTMLElement | null>(null)
  const isMobileDrawerOpenRef = useRef(false)
  const skipDrawerFocusRestoreRef = useRef(false)
  // Matches the `@media (max-width: 860px)` off-canvas mobile sidebar breakpoint in `responsive.css`.
  const isDrawerViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isInlineRightStage = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const showInlineRightStage = rightOpen && isInlineRightStage
  const mountInlineRightStage = isInlineRightStage && rightStage.tabs.length > 0
  const showOverlayRightStage = rightOpen && !isInlineRightStage
  const hasDockedModal = !isDrawerViewport && modalWindowSnap.dockedEntry !== null
  const rightOpenRef = useRef(rightOpen)
  rightOpenRef.current = rightOpen
  const handleModalDockActivate = useCallback(() => {
    if (rightOpenRef.current) {
      collapseRightStage()
    }
  }, [collapseRightStage])
  const prevShowInlineRightStageRef = useRef(showInlineRightStage)
  useEffect(() => {
    const wasInline = prevShowInlineRightStageRef.current
    prevShowInlineRightStageRef.current = showInlineRightStage
    if (!wasInline && showInlineRightStage && modalWindowSnap.dockedEntry !== null) {
      modalWindowRegistry.setMode(modalWindowSnap.dockedEntry.id, 'minimized')
    }
  }, [showInlineRightStage, modalWindowSnap.dockedEntry, modalWindowRegistry])
  const handleModalDockRatioCommit = useCallback((ratio: number) => {
    saveModalDockRatio(ratio)
  }, [])
  const isMobileDrawerOpen = isDrawerViewport && sidebarOpen
  const openMobileSidebar = useCallback(() => setSidebarOpen(true), [])
  const closeMobileSidebar = useCallback(() => setSidebarOpen(false), [])
  const closeMobileSidebarFromNavigation = useCallback(() => {
    skipDrawerFocusRestoreRef.current = true
    setSidebarOpen(false)
  }, [])
  const toggleMobileSidebar = useCallback(() => setSidebarOpen((open) => !open), [])
  useMobileDrawerSwipe({
    containerRef: shellRef,
    enabled: authReady && !authError && authenticated && isDrawerViewport && activeModal === null && !showOverlayRightStage,
    sidebarOpen,
    onOpen: openMobileSidebar,
    onClose: closeMobileSidebar,
  })
  const [splitRatio, setSplitRatio] = useState<number>(() =>
    hasStoredSplitRatio() ? loadSplitRatio() : resolveInitialRightStageRatio(rightStage, groupedUi),
  )
  const prevRightOpenForRatioRef = useRef(rightOpen)
  const activeRightFrame = activeRightStageFrame(rightStage)
  useEffect(() => {
    const wasOpen = prevRightOpenForRatioRef.current
    prevRightOpenForRatioRef.current = rightOpen
    if (!rightOpen) return
    if (hasStoredSplitRatio()) {
      setSplitRatio(loadSplitRatio())
      return
    }
    if (!wasOpen) {
      setSplitRatio(resolveInitialRightStageRatio(rightStage, groupedUi))
    } else if (shouldAutoWidenRightStage(activeRightFrame, groupedUi)) {
      setSplitRatio((prev) => Math.min(prev, DEFAULT_SPLIT_RATIO))
    }
  }, [rightOpen, activeRightFrame, rightStage, groupedUi])
  const [resizingSplit, setResizingSplit] = useState(false)
  const handleCommitSplitRatio = useCallback((next: number) => {
    setSplitRatio(saveSplitRatio(next))
  }, [])
  const closeModal = useCallback(() => setActiveModal(null), [setActiveModal])
  const focusPrimary = useCallback(() => setFocusedPanel?.('primary'), [setFocusedPanel])
  const focusSplit = useCallback(() => setFocusedPanel?.('split'), [setFocusedPanel])
  const renderRightTargetPane = useCallback(
    (
      target: Exclude<ResolvedTarget, { kind: 'conversation' }>,
    ) => (
      <Suspense fallback={<div className="screen-loading"><LoadingState label={t('conv.shell.loadingView')} iconSize={13} /></div>}>
        {renderPaneTarget(target, { panel: 'split' })}
      </Suspense>
    ),
    [t],
  )
  useSearchFocusAnchor()

  useEffect(() => {
    if (!authenticated || sseConnected) {
      setShowConnectionBanner(false)
      return
    }
    const timer = setTimeout(() => {
      setShowConnectionBanner(true)
    }, connectionBannerDelayMs)
    return () => clearTimeout(timer)
  }, [authenticated, sseConnected, connectionBannerDelayMs])

  useEffect(() => {
    if (activeModal !== null || showOverlayRightStage) {
      setSidebarOpen(false)
    }
  }, [activeModal, showOverlayRightStage])

  useEffect(() => {
    if (!isDrawerViewport && sidebarOpen) {
      setSidebarOpen(false)
    }
  }, [isDrawerViewport, sidebarOpen])

  // Close-time focus return to the hamburger, shared by the synchronous close effect and the
  // deferred Radix onCloseAutoFocus. Navigation closes opt out entirely (the navigation target
  // owns focus), an already re-opened drawer keeps its focus, and focus only moves when it would
  // otherwise be lost (body) or still sits inside the closing dialog.
  const restoreMobileToggleFocusIfEligible = useCallback(() => {
    if (skipDrawerFocusRestoreRef.current) return
    if (isMobileDrawerOpenRef.current || !isDrawerViewport || activeModal !== null || showOverlayRightStage) return
    const active = document.activeElement
    const sidebar = sidebarRef.current
    const focusLostOrInsideSidebar =
      active === null ||
      active === document.body ||
      (sidebar !== null && active instanceof Node && sidebar.contains(active))
    if (focusLostOrInsideSidebar) {
      mobileNavToggleRef.current?.focus({ preventScroll: true })
    }
  }, [isDrawerViewport, activeModal, showOverlayRightStage])

  const handleMobileDrawerCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault()
    restoreMobileToggleFocusIfEligible()
  }, [restoreMobileToggleFocusIfEligible])

  const handleMobileDrawerContainerTab = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return
    const sidebar = sidebarRef.current
    if (!sidebar || document.activeElement !== sidebar) return
    const focusables = listFocusableElements(sidebar)
    event.preventDefault()
    if (focusables.length === 0) {
      sidebar.focus()
      return
    }
    const target = event.shiftKey ? focusables[focusables.length - 1]! : focusables[0]!
    target.focus()
  }, [])

  // Synchronous close-time focus restoration. Radix Presence unmounts the closing dialog one
  // sync render after the state flip, so while this effect runs sidebarRef still points at the
  // dialog holding focus; moving focus to the toggle here avoids the body flash of the deferred
  // onCloseAutoFocus timer. Every fresh open clears the navigation skip so it never leaks.
  useEffect(() => {
    const wasOpen = isMobileDrawerOpenRef.current
    isMobileDrawerOpenRef.current = isMobileDrawerOpen
    if (isMobileDrawerOpen) {
      if (!wasOpen) skipDrawerFocusRestoreRef.current = false
      return
    }
    if (wasOpen) restoreMobileToggleFocusIfEligible()
  }, [isMobileDrawerOpen, restoreMobileToggleFocusIfEligible])

  // Compatibility bridge for synthetic window-targeted Escape/Tab events (real DOM events
  // inside the portal bubble through Radix DialogContent FocusScope / DismissableLayer).
  useEffect(() => {
    if (!isMobileDrawerOpen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      // Real DOM events inside the document bubble through Radix FocusScope / DismissableLayer;
      // only bridge synthetic non-element-targeted events (e.g. window.dispatchEvent).
      if (typeof Element !== 'undefined' && event.target instanceof Element) return
      const sidebar = sidebarRef.current
      if (Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"]')).some((el) => el !== sidebar)) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSidebarOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      if (!sidebar) return
      const active = document.activeElement
      if (
        active instanceof HTMLElement &&
        !sidebar.contains(active) &&
        active.closest('[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"]') !== null
      ) {
        return
      }
      const focusables = listFocusableElements(sidebar)
      if (focusables.length === 0) {
        event.preventDefault()
        sidebar.focus()
        return
      }
      const first = focusables[0]!
      const last = focusables[focusables.length - 1]!
      const insideSidebar = active instanceof HTMLElement && sidebar.contains(active)
      if (event.shiftKey) {
        if (!insideSidebar || active === first || active === sidebar) {
          event.preventDefault()
          last.focus()
        }
      } else if (!insideSidebar || active === last || active === sidebar) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isMobileDrawerOpen])

  if (!authReady) {
    return (
      <div className="app-loading-screen">
        <LoadingState label={t('shell.loading.connecting')} iconSize={14} />
      </div>
    )
  }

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

  const primaryConversationId =
    primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : undefined

  return (
    <ModalWindowProvider
      registry={modalWindowRegistry}
      canDock={!isDrawerViewport}
      onDockActivate={handleModalDockActivate}
      onDockRatioCommit={handleModalDockRatioCommit}
    >
      <div
        ref={assignShellRef}
        className={`helmx-shell${sidebarOpen ? ' sidebar-open' : ''}${sidebarCollapsed ? ' sidebar-collapsed' : ''}${hasDockedModal ? ' has-modal-dock' : ''}`}
        onClick={(event) => {
          const target = event.target instanceof Element ? event.target : null
          if (target === null) return
          // Clicks inside a portalled plugin sidebar are gated by `[data-sidebar-nav-close="true"]`
          // in Sidebar.tsx so tree chevrons and regular controls keep the mobile drawer open.
          if (target.closest('.sidebar-plugin-slot') !== null) {
            return
          }
          if (target.closest('.nav-item') !== null) {
            closeMobileSidebarFromNavigation()
          }
        }}
      >
        <MobileNavToggleButton
          toggleRef={mobileNavToggleRef}
          sidebarOpen={sidebarOpen}
          isDrawerViewport={isDrawerViewport}
          mobileSidebarId={MOBILE_SIDEBAR_ID}
          onToggle={toggleMobileSidebar}
        />
        {/* First Tab stop: jump straight to the main stage instead of walking the sidebar rail. */}
        <a
          className="helmx-skip-link"
          href="#helmx-main"
          onClick={(event) => {
            event.preventDefault()
            mainStageRef.current?.focus({ preventScroll: true })
          }}
        >
          {t('shell.nav.skipToMain')}
        </a>
        <Sidebar
          id={MOBILE_SIDEBAR_ID}
          drawerMode={isDrawerViewport}
          drawerOpen={sidebarOpen}
          sidebarRef={sidebarRef}
          portalContainer={shellEl}
          onClose={closeMobileSidebar}
          onNavigateClose={closeMobileSidebarFromNavigation}
          onCloseAutoFocus={handleMobileDrawerCloseAutoFocus}
          onContainerTabKeyDown={handleMobileDrawerContainerTab}
        />

        <main
          ref={mainStageRef}
          id="helmx-main"
          tabIndex={-1}
          className="helmx-main-stage"
          aria-hidden={isMobileDrawerOpen || undefined}
          inert={isMobileDrawerOpen || undefined}
        >
          {showConnectionBanner && !sseConnected && (
            <div className="connection-banner" role="status">
              <span>{connectionError ?? t('shell.connection.syncing')}</span>
              <span className="connection-banner-hint">{t('shell.connection.autoRefresh')}</span>
            </div>
          )}
          <VersionBannerSlot />
          <HubUpgradedNotice />
          <HubUpdateCard />
          <WorkspaceTabBar />
          <div
            ref={panesRef}
            className={`helmx-panes${showInlineRightStage ? ' has-right' : ''}${showInlineRightStage && rightMaximized ? ' is-right-maximized' : ''}${showInlineRightStage && !rightMaximized && resizingSplit ? ' is-resizing' : ''}`}
            style={
              showInlineRightStage && !rightMaximized
                ? ({ '--helmx-split-ratio': String(splitRatio) } as CSSProperties)
                : undefined
            }
          >
            <div
              className="helmx-primary-pane"
              data-helmx-panel="primary"
              data-helmx-panel-focused={showInlineRightStage && !rightMaximized && focusedPanel === 'primary' ? 'true' : undefined}
              aria-hidden={(showInlineRightStage && rightMaximized) || undefined}
              inert={(showInlineRightStage && rightMaximized) || undefined}
              onPointerDownCapture={focusPrimary}
              onFocusCapture={focusPrimary}
            >
              <MobileWorkspaceTabControls>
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
                      {/* 会话窗口保活舞台：主屏会话在此按 LRU 缓存于 <Activity>，切屏/切会话只翻
                          mode；非会话目标与舞台互斥渲染（舞台折叠为 display:none）。 */}
                      <ConversationWindowStage
                        activeConversationId={primaryTarget.kind === 'conversation' ? primaryTarget.conversationId : null}
                      />
                      {/* 插件屏窗口保活舞台：主屏插件视图按 canonical tabKey 缓存于 <Activity>，
                          切换同屏多文档标签或其他视图时保留滚动与局部态。 */}
                      <ScreenWindowStage
                        activeScreenTarget={primaryTarget.kind === 'screen' ? primaryTarget : null}
                      />
                      {renderPaneTarget(primaryTarget, { panel: 'primary' })}
                    </>
                  )}
                </Suspense>
              </MobileWorkspaceTabControls>
            </div>

            {showInlineRightStage && !rightMaximized ? (
              <SplitResizeHandle
                ratio={splitRatio}
                containerRef={panesRef}
                onChange={setSplitRatio}
                onCommit={handleCommitSplitRatio}
                onDraggingChange={setResizingSplit}
              />
            ) : null}
            {mountInlineRightStage && (
              <div
                className={`helmx-right-pane${showInlineRightStage ? '' : ' is-collapsed'}`}
                hidden={!showInlineRightStage}
                aria-hidden={!showInlineRightStage || undefined}
                inert={!showInlineRightStage || undefined}
                data-helmx-panel="split"
                data-helmx-panel-focused={showInlineRightStage && !rightMaximized && focusedPanel === 'split' ? 'true' : undefined}
                onPointerDownCapture={showInlineRightStage ? focusSplit : undefined}
                onFocusCapture={showInlineRightStage ? focusSplit : undefined}
              >
                <RightStageShell
                  inline
                  activeConversationId={primaryConversationId}
                  renderTargetPane={renderRightTargetPane}
                />
              </div>
            )}
          </div>
          <ModalMinimizedBar />
        </main>

        <ModalDockStageSlot />

        {showOverlayRightStage && (
          <RightStageShell
            inline={false}
            activeConversationId={primaryConversationId}
            renderTargetPane={renderRightTargetPane}
          />
        )}

        <ViewerWindowStage
          ArtifactPreviewModal={ArtifactPreviewModal}
          WorkspaceFilePreviewModal={WorkspaceFilePreviewModal}
          HubChangelogModal={HubChangelogModal}
          SkillPreviewModal={SkillPreviewModal}
        />

        {activeModal?.kind === 'command-palette' && (
          <Suspense fallback={<div className="screen-loading screen-loading-overlay"><LoadingState label={t('conv.shell.loadingCommandPalette')} iconSize={13} /></div>}>
            <OmniboxModal onClose={closeModal} />
          </Suspense>
        )}
        {activeModal?.kind === 'shortcuts' && (
          <Suspense fallback={<div className="screen-loading screen-loading-overlay"><LoadingState label={t('modals.shortcuts.loading')} iconSize={13} /></div>}>
            <ShortcutsModal onClose={closeModal} />
          </Suspense>
        )}

        <ToastOverlay />
      </div>
    </ModalWindowProvider>
  )
}

export interface AppProps {
  connectionBannerDelayMs?: number
  escAbortWindowMs?: number
}

export function App({ connectionBannerDelayMs, escAbortWindowMs }: AppProps) {
  const versionBusRef = useRef<VersionBannerBus | null>(null)
  if (versionBusRef.current === null) {
    versionBusRef.current = createVersionBannerBus()
  }
  const versionBus = versionBusRef.current
  const clearPreloadError = useCallback(() => {
    versionBus.clearPreloadErrorRef.current?.()
  }, [versionBus])

  return (
    <HelmxStoreProvider {...(escAbortWindowMs !== undefined ? { escAbortWindowMs } : {})}>
      <TooltipProvider delayDuration={300}>
        <VersionBannerContext.Provider value={versionBus}>
          <LazyRetryContext.Provider value={clearPreloadError}>
            <ScreenSidebarSlotProvider>
              <QuietNotifierMount />
              <VersionWatcherMount bus={versionBus} />
              <HelmxShellInner {...(connectionBannerDelayMs !== undefined ? { connectionBannerDelayMs } : {})} />
            </ScreenSidebarSlotProvider>
          </LazyRetryContext.Provider>
        </VersionBannerContext.Provider>
      </TooltipProvider>
    </HelmxStoreProvider>
  )
}
