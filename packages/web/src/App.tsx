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
import { standbyDraftKey } from './conversation/standby-model.js'
import { RightStageShell, type RightStageTargetRenderOptions } from './conversation/RightStageShell.js'
import { resolveInitialRightStageRatio, shouldAutoWidenRightStage } from './conversation/right-stage-view-model.js'
import { useWebLocale } from './i18n/use-web-locale.js'
import { isElementVisibleInDocument } from './lib/dom-visibility.js'
import { activeRightStageFrame } from './lib/right-stage-model.js'
import { useSearchFocusAnchor } from './lib/use-search-focus-anchor.js'
import { HelmxStoreProvider } from './lib/HelmxStoreProvider.js'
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
  useSidebarCollapsed,
  useStoreActions,
} from './lib/store-context.js'
import { RIGHT_STAGE_INLINE_MIN_WIDTH, SPLIT_NARROW_MAX_WIDTH, type FocusedPanel, type ResolvedTarget } from './lib/types.js'
import { ScreenHost } from './screens/ScreenHost.js'
import { ScreenWindowStage } from './screens/ScreenWindowStage.js'
import { AuthGate } from './shell/AuthGate.js'
import { ConnectionBanner, DEFAULT_CONNECTION_BANNER_DELAY_MS } from './shell/ConnectionBanner.js'
import { MobileBottomNav } from './shell/MobileBottomNav.js'
import { MobileWorkspaceTabControls } from './shell/MobileWorkspaceTabControls.js'
import { ScreenSidebarSlotProvider } from './shell/ScreenSidebarSlotProvider.js'
import { focusVisibleElementInContainer, hasDialogOpen } from './shell/shortcuts-model.js'
import { Sidebar } from './shell/Sidebar.js'
import { ToastOverlay } from './shell/ToastOverlay.js'
import { useMobileKeyboardOpen } from './shell/use-mobile-keyboard-open.js'
import { useQuietNotifier } from './shell/use-quiet-notifier.js'
import { useVersionWatcher } from './shell/use-version-watcher.js'
import {
  createVersionBannerBus,
  useVersionBanner,
  VersionBannerContext,
  type VersionBannerBus,
} from './shell/version-banner-bus.js'
import { versionDeferHint } from './shell/version-watch-model.js'
import { useMobileNavAttention } from './shell/use-attention-indicator.js'
import { HubUpdateCard } from './shell/HubUpdateCard.js'
import { HubUpgradedNotice } from './shell/HubUpgradedNotice.js'
import { useMobileDrawerSwipe } from './shell/use-mobile-drawer-swipe.js'
import { useMaxWidthMediaQuery, useMediaQuery, useMinWidthMediaQuery } from './lib/use-media-query.js'
import {
  DEFAULT_SPLIT_RATIO,
  hasStoredSplitRatio,
  loadSplitRatio,
  saveSplitRatio,
} from './shell/split-ratio-model.js'
import { loadModalDockRatio, saveModalDockRatio } from './shell/viewer-window-pool-model.js'
import { ViewerWindowStage } from './shell/ViewerWindowStage.js'
import { WorkspaceTabBar } from './shell/WorkspaceTabBar.js'
import { AppearancePreferencesSync } from './ui/AppearancePreferencesSync.js'
import { SplitResizeHandle } from './ui/SplitResizeHandle.js'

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
  options: { panel: 'primary' | 'split' } & RightStageTargetRenderOptions,
): ReactNode {
  const { panel, visible, tabKey, onTabMetaChange } = options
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
          visible={visible}
          tabKey={tabKey}
          onTabMetaChange={onTabMetaChange}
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

/** Leaf watcher mount: isolates draft/focus/version state subscriptions from `HelmxShellInner`. */
function VersionWatcherMount({
  bus,
  initialEntry,
}: {
  bus: VersionBannerBus
  initialEntry?: string | null
}) {
  const versionWatch = useVersionWatcher(initialEntry !== undefined ? { initialEntry } : {})
  bus.probeNowRef.current = versionWatch.probeNow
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
  const { t } = useWebLocale()
  const snap = useVersionBanner()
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
  const navAttention = useMobileNavAttention()
  const label = navAttention.summary !== '' ? `${t('shell.nav.toggleNav')} · ${navAttention.summary}` : t('shell.nav.toggleNav')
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
      {navAttention.tone !== null ? (
        <StatusLight tone={navAttention.tone} size="sm" decorative className="mobile-nav-dot" />
      ) : null}
    </Button>
  )
}

function HelmxShellInner({
  connectionBannerDelayMs = DEFAULT_CONNECTION_BANNER_DELAY_MS,
}: {
  connectionBannerDelayMs?: number
}) {
  const { authReady, authError, authenticated } = useAuthConnection()
  const { primaryTarget, rightOpen, rightMaximized, focusedPanel } = useLocationTargets()
  const focusMode = useFocusMode()
  const homeLandingPending = useHomeLandingPending()
  const sidebarCollapsed = useSidebarCollapsed()
  const rightStage = useRightStage()
  const hasRememberedRightConversations = useHasRememberedRightConversations()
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
  const [mobileTabSwitcherOpen, setMobileTabSwitcherOpen] = useState(false)
  const [mobileBottomNavMenuOpen, setMobileBottomNavMenuOpen] = useState(false)
  const mobileTabSwitcherOpenRef = useRef(false)
  mobileTabSwitcherOpenRef.current = mobileTabSwitcherOpen
  const mobileTabSwitcherOpenedBySwipeRef = useRef(false)
  const hasWorkspaceTabs = useHasWorkspaceTabs()
  const shellRef = useRef<HTMLDivElement | null>(null)
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null)
  const assignShellRef = useCallback((node: HTMLDivElement | null) => {
    shellRef.current = node
    setShellEl(node)
  }, [])
  // Single persistent DOM host for ToastOverlay so moving it into/out of the open mobile
  // drawer dialog keeps ToastOverlay mounted once (preserving in-flight actions and timers).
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
  // Matches the `@media (max-width: 860px)` off-canvas mobile sidebar breakpoint in `responsive.css`.
  const isDrawerViewport = useMaxWidthMediaQuery(SPLIT_NARROW_MAX_WIDTH)
  const isInlineRightStage = useMinWidthMediaQuery(RIGHT_STAGE_INLINE_MIN_WIDTH)
  const showInlineRightStage = rightOpen && isInlineRightStage
  const mountInlineRightStage =
    isInlineRightStage && (rightStage.tabs.length > 0 || hasRememberedRightConversations)
  const showOverlayRightStage = rightOpen && !isInlineRightStage
  const hasDockedModal = !isDrawerViewport && !focusMode && modalWindowSnap.dockedEntry !== null
  const mobileKeyboardOpen = useMobileKeyboardOpen(
    isDrawerViewport && authenticated && !homeLandingPending && !focusMode,
  )
  const shortViewport = useMediaQuery('(max-height: 450px)')
  const showMobileBottomNav =
    isDrawerViewport && !shortViewport && authenticated && !homeLandingPending && !focusMode && !mobileKeyboardOpen
  const preFocusElementRef = useRef<HTMLElement | null>(null)
  const preFocusTestIdRef = useRef<string | null>(null)
  const lastPreFocusElementRef = useRef<HTMLElement | null>(null)
  const lastPreFocusTestIdRef = useRef<string | null>(null)
  const preFocusDockedModalIdRef = useRef<string | null>(null)
  const autoFocusedOnEnterRef = useRef(false)
  const justRestoredFocusFromFocusModeRef = useRef(false)
  const prevFocusModeRef = useRef(focusMode)
  useEffect(() => {
    const wasFocusMode = prevFocusModeRef.current
    prevFocusModeRef.current = focusMode
    if (!wasFocusMode && focusMode) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      const hasLiveActive = active !== null && active !== document.body && active !== document.documentElement
      const capturedEl = hasLiveActive ? active : lastPreFocusElementRef.current
      preFocusElementRef.current = capturedEl
      preFocusTestIdRef.current =
        (hasLiveActive ? active.getAttribute('data-testid') : null) ??
        lastPreFocusTestIdRef.current
      autoFocusedOnEnterRef.current = false
      setSidebarOpen(false)
      setMobileTabSwitcherOpen(false)
      const dockedEntry = modalWindowRegistry.getSnapshot().dockedEntry
      if (dockedEntry !== null) {
        preFocusDockedModalIdRef.current = dockedEntry.id
        modalWindowRegistry.setMode(dockedEntry.id, 'minimized')
      } else {
        preFocusDockedModalIdRef.current = null
      }
      const inHiddenChrome =
        !hasLiveActive ||
        active.closest(
          '.helmx-sidebar, .workspace-tab-bar, .helmx-right-pane, .helmx-modal-dock-slot, .mobile-bottom-nav, .mobile-nav-toggle',
        ) !== null
      if (inHiddenChrome && primaryPaneRef.current !== null) {
        autoFocusedOnEnterRef.current = true
        focusVisibleElementInContainer(primaryPaneRef.current, {
          preferSelector: '[data-composer-draft-managed="true"]:not([disabled])',
        })
      }
      return
    }
    if (wasFocusMode && !focusMode) {
      const dockedModalId = preFocusDockedModalIdRef.current
      preFocusDockedModalIdRef.current = null
      if (dockedModalId !== null && !isDrawerViewport && !rightOpenRef.current) {
        const stillMinimized = modalWindowRegistry
          .getSnapshot()
          .entries.some((entry) => entry.id === dockedModalId && entry.mode === 'minimized')
        if (stillMinimized) {
          modalWindowRegistry.setMode(dockedModalId, 'docked')
        }
      }
      const active = document.activeElement
      const previousEl = preFocusElementRef.current
      const previousTestId = preFocusTestIdRef.current
      const autoFocused = autoFocusedOnEnterRef.current
      autoFocusedOnEnterRef.current = false
      preFocusElementRef.current = null
      preFocusTestIdRef.current = null
      const shouldRestoreFocus =
        active === null ||
        active === document.body ||
        active === document.documentElement ||
        (active instanceof Element &&
          (active.closest('.focus-mode-exit-btn') !== null || !isElementVisibleInDocument(active)))
      if (shouldRestoreFocus || autoFocused) {
        const remountedTrigger =
          (previousEl === null || !previousEl.isConnected) && previousTestId !== null
            ? shellRef.current?.querySelector<HTMLElement>(`[data-testid="${previousTestId}"]`) ?? null
            : null
        const targetToFocus =
          previousEl !== null && previousEl.isConnected ? previousEl : remountedTrigger
        if (
          targetToFocus !== null &&
          targetToFocus.isConnected &&
          isElementVisibleInDocument(targetToFocus, { checkInert: true, checkVisibilityStyle: true })
        ) {
          justRestoredFocusFromFocusModeRef.current = true
          targetToFocus.focus({ preventScroll: true })
        } else if (shouldRestoreFocus && primaryPaneRef.current !== null) {
          focusVisibleElementInContainer(primaryPaneRef.current, {
            preferSelector: '[data-composer-draft-managed="true"]:not([disabled])',
          })
        }
      }
    }
  }, [focusMode, isDrawerViewport, modalWindowRegistry])
  const rightOpenRef = useRef(rightOpen)
  rightOpenRef.current = rightOpen
  const handleModalDockActivate = useCallback(() => {
    if (rightOpenRef.current) {
      collapseRightStage()
    }
  }, [collapseRightStage])
  const prevShowInlineRightStageRef = useRef(showInlineRightStage)
  const prevRightStageFocusRef = useRef<{
    showInlineRightStage: boolean
    focusedPanel: FocusedPanel
    activeKey: string
  }>({
    showInlineRightStage,
    focusedPanel,
    activeKey: rightStage.activeKey,
  })
  useEffect(() => {
    const wasInline = prevShowInlineRightStageRef.current
    prevShowInlineRightStageRef.current = showInlineRightStage
    if (!wasInline && showInlineRightStage && modalWindowSnap.dockedEntry !== null) {
      modalWindowRegistry.setMode(modalWindowSnap.dockedEntry.id, 'minimized')
    }
  }, [showInlineRightStage, modalWindowSnap.dockedEntry, modalWindowRegistry])
  useEffect(() => {
    const prev = prevRightStageFocusRef.current
    prevRightStageFocusRef.current = {
      showInlineRightStage,
      focusedPanel,
      activeKey: rightStage.activeKey,
    }
    if (justRestoredFocusFromFocusModeRef.current) {
      justRestoredFocusFromFocusModeRef.current = false
      return
    }
    if (!authenticated || activeModal !== null || hasDialogOpen()) return
    const active = document.activeElement
    const rightPane = rightPaneRef.current
    const primaryPane = primaryPaneRef.current

    if (showInlineRightStage && focusedPanel === 'split') {
      const justOpened = !prev.showInlineRightStage
      const justFocusedSplit = prev.focusedPanel !== 'split'
      const switchedFrame = prev.activeKey !== rightStage.activeKey
      const focusInsideRight =
        rightPane !== null && active instanceof Node && rightPane.contains(active)
      if ((justOpened || justFocusedSplit || switchedFrame) && rightPane !== null && !focusInsideRight) {
        // Focus the non-chrome pane container (`tabIndex=-1`, mirroring overlay `DialogContent`)
        // instead of the first header tab button so opening/switching right-stage frames keeps
        // panel keyboard routing intact without lighting up a spurious focus box on the tab bar
        // or popping up a touch soft keyboard.
        rightPane.focus({ preventScroll: true })
      }
      return
    }

    if (prev.showInlineRightStage && !showInlineRightStage) {
      const focusLostOrInRight =
        active === null ||
        active === document.body ||
        active === document.documentElement ||
        (rightPane !== null && active instanceof Node && rightPane.contains(active))
      if (focusLostOrInRight && primaryPane !== null) {
        focusVisibleElementInContainer(primaryPane, {
          preferSelector: '[data-composer-draft-managed="true"]:not([disabled])',
        })
      }
    }
  }, [authenticated, activeModal, showInlineRightStage, focusedPanel, rightStage.activeKey])
  const handleModalDockRatioCommit = useCallback((ratio: number) => {
    saveModalDockRatio(ratio)
  }, [])
  const isMobileDrawerOpen = isDrawerViewport && sidebarOpen
  const canSwipeOpenMobileTabSwitcher = isDrawerViewport && !homeLandingPending && hasWorkspaceTabs
  const canKeepMobileTabSwitcher = isDrawerViewport && !homeLandingPending
  const openMobileSidebar = useCallback(() => {
    setMobileTabSwitcherOpen(false)
    setSidebarOpen(true)
  }, [])
  const closeMobileSidebar = useCallback(() => setSidebarOpen(false), [])
  const closeMobileSidebarFromNavigation = useCallback(() => {
    skipDrawerFocusRestoreRef.current = true
    setSidebarOpen(false)
  }, [])
  const toggleMobileSidebar = useCallback(() => {
    setSidebarOpen((open) => {
      if (!open) setMobileTabSwitcherOpen(false)
      return !open
    })
  }, [])
  const handleMobileTabSwitcherOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setMobileTabSwitcherOpen(false)
      return
    }
    mobileTabSwitcherOpenedBySwipeRef.current = false
    setSidebarOpen(false)
    setMobileTabSwitcherOpen(true)
  }, [])
  const openMobileTabSwitcherBySwipe = useCallback(() => {
    mobileTabSwitcherOpenedBySwipeRef.current = true
    setSidebarOpen(false)
    setMobileTabSwitcherOpen(true)
  }, [])
  const closeMobileTabSwitcherBySwipe = useCallback(() => {
    setMobileTabSwitcherOpen(false)
  }, [])
  const handleMobileTabSwitcherCloseAutoFocus = useCallback((event: Event) => {
    if (!mobileTabSwitcherOpenedBySwipeRef.current) return
    mobileTabSwitcherOpenedBySwipeRef.current = false
    event.preventDefault()
    if (mobileTabSwitcherOpenRef.current) return
    const active = document.activeElement
    const focusLostOrInsideSwitcher =
      active === null ||
      active === document.body ||
      (active instanceof Element && active.closest('.mobile-workspace-tab-switcher') !== null)
    if (focusLostOrInsideSwitcher) {
      mainStageRef.current?.focus({ preventScroll: true })
    }
  }, [])
  useMobileDrawerSwipe({
    containerRef: shellRef,
    enabled:
      authReady &&
      !authError &&
      authenticated &&
      isDrawerViewport &&
      !focusMode &&
      activeModal === null &&
      !showOverlayRightStage &&
      !mobileBottomNavMenuOpen,
    sidebarOpen,
    tabSwitcherOpen: mobileTabSwitcherOpen,
    canOpenTabSwitcher: canSwipeOpenMobileTabSwitcher,
    onOpenSidebar: openMobileSidebar,
    onCloseSidebar: closeMobileSidebar,
    onOpenTabSwitcher: openMobileTabSwitcherBySwipe,
    onCloseTabSwitcher: closeMobileTabSwitcherBySwipe,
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
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const handleCommitSplitRatio = useCallback((next: number) => {
    setSplitRatio(saveSplitRatio(next))
  }, [])
  const closeModal = useCallback(() => setActiveModal(null), [setActiveModal])
  const focusPrimary = useCallback(() => setFocusedPanel?.('primary'), [setFocusedPanel])
  const focusSplit = useCallback(() => setFocusedPanel?.('split'), [setFocusedPanel])
  const renderRightTargetPane = useCallback(
    (
      target: Exclude<ResolvedTarget, { kind: 'conversation' }>,
      options?: RightStageTargetRenderOptions,
    ) => (
      <Suspense fallback={<div className="screen-loading"><LoadingState label={t('conv.shell.loadingView')} iconSize={13} /></div>}>
        {renderPaneTarget(target, { panel: 'split', ...options })}
      </Suspense>
    ),
    [t],
  )
  useSearchFocusAnchor()

  useEffect(() => {
    if (activeModal !== null || showOverlayRightStage) {
      setSidebarOpen(false)
      setMobileTabSwitcherOpen(false)
    }
  }, [activeModal, showOverlayRightStage])

  useEffect(() => {
    if (!isDrawerViewport && sidebarOpen) {
      setSidebarOpen(false)
    }
  }, [isDrawerViewport, sidebarOpen])

  useEffect(() => {
    if (!canKeepMobileTabSwitcher && mobileTabSwitcherOpen) {
      setMobileTabSwitcherOpen(false)
    }
  }, [canKeepMobileTabSwitcher, mobileTabSwitcherOpen])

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

  useIsomorphicLayoutEffect(() => {
    if (shellEl === null || toastPortalHost === null || isMobileDrawerOpen) return
    if (toastPortalHost.parentElement !== shellEl) {
      shellEl.appendChild(toastPortalHost)
    }
  }, [shellEl, toastPortalHost, isMobileDrawerOpen])

  useEffect(() => {
    return () => {
      toastPortalHost?.remove()
    }
  }, [toastPortalHost])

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
        className={`helmx-shell${sidebarOpen ? ' sidebar-open' : ''}${sidebarCollapsed ? ' sidebar-collapsed' : ''}${focusMode ? ' is-focus-mode' : ''}${showMobileBottomNav ? ' has-mobile-bottom-nav' : ''}${hasDockedModal ? ' has-modal-dock' : ''}${resizingSidebar && !isDrawerViewport && !sidebarCollapsed && !focusMode ? ' is-resizing-sidebar' : ''}`}
        onFocusCapture={(event) => {
          if (focusMode) return
          const target = event.target instanceof HTMLElement ? event.target : null
          if (target === null || target === shellRef.current) return
          lastPreFocusElementRef.current = target
          lastPreFocusTestIdRef.current = target.getAttribute('data-testid')
        }}
        onPointerDownCapture={(event) => {
          if (focusMode) return
          const target = event.target instanceof Element ? event.target.closest<HTMLElement>(FOCUSABLE_SELECTOR) : null
          if (target === null) return
          lastPreFocusElementRef.current = target
          lastPreFocusTestIdRef.current = target.getAttribute('data-testid')
        }}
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
        {!focusMode && (
          <MobileNavToggleButton
            toggleRef={mobileNavToggleRef}
            sidebarOpen={sidebarOpen}
            isDrawerViewport={isDrawerViewport}
            mobileSidebarId={MOBILE_SIDEBAR_ID}
            onToggle={toggleMobileSidebar}
          />
        )}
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
          toastPortalHost={toastPortalHost}
          onClose={closeMobileSidebar}
          onNavigateClose={closeMobileSidebarFromNavigation}
          onCloseAutoFocus={handleMobileDrawerCloseAutoFocus}
          onContainerTabKeyDown={handleMobileDrawerContainerTab}
          onResizingChange={setResizingSidebar}
        />

        <main
          ref={mainStageRef}
          id="helmx-main"
          tabIndex={-1}
          className="helmx-main-stage"
          aria-hidden={isMobileDrawerOpen || undefined}
          inert={isMobileDrawerOpen || undefined}
        >
          <ConnectionBanner connectionBannerDelayMs={connectionBannerDelayMs} />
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
                <RightStageShell
                  inline
                  activeConversationId={primaryConversationId}
                  renderTargetPane={renderRightTargetPane}
                />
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
            <OmniboxModal
              onClose={closeModal}
              splitMode={activeModal.splitMode === true}
              {...(activeModal.initialScope !== undefined ? { initialScope: activeModal.initialScope } : {})}
            />
          </Suspense>
        )}
        {activeModal?.kind === 'shortcuts' && (
          <Suspense fallback={<div className="screen-loading screen-loading-overlay"><LoadingState label={t('modals.shortcuts.loading')} iconSize={13} /></div>}>
            <ShortcutsModal onClose={closeModal} />
          </Suspense>
        )}

        {toastPortalHost !== null ? createPortal(<ToastOverlay />, toastPortalHost) : <ToastOverlay />}
      </div>
    </ModalWindowProvider>
  )
}

export interface AppProps {
  connectionBannerDelayMs?: number
  escAbortWindowMs?: number
  /** Pre-captured initial production build signature (from `main.tsx`). */
  initialProductionEntry?: string | null
}

export function App({ connectionBannerDelayMs, escAbortWindowMs, initialProductionEntry }: AppProps) {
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
