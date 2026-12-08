/**
 * Interactive Terminal Viewport (`TerminalViewport`).
 * Re-exports `TerminalMoreMenu` & `TextSelectionOverlay` from `./ViewportOverlays.tsx`.
 * Exports only PascalCase React components and TS types (strict Fast Refresh).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type ReactNode,
  type RefObject,
} from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import { useKeepAliveBoundary, usePersistedState, type KeepAliveBoundaryHandle } from '@helmx/ui'
import {
  useHostProfiles,
  usePluginContext,
  usePluginTranslator,
  usePlugins,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  TERMINAL_DESKTOP_DEFAULT_FONT_SIZE,
  TERMINAL_DESKTOP_FONT_SIZE_KEY,
  TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MIN_FONT_SIZE,
  TERMINAL_MOBILE_DEFAULT_FONT_SIZE,
  TERMINAL_MOBILE_FONT_SIZE_KEY,
  TERMINAL_PLUGIN_ID,
  buildTerminalScreenTarget,
  formatErrorMessage,
  isPluginActive,
  nextTerminalThemeMode,
  parsePersistedBoolean,
  parsePersistedFontSize,
  parsePersistedKeybarVisibility,
  parsePersistedTerminalThemeMode,
  resolveDefaultTerminalFontSize,
  resolveEffectiveTerminalTheme,
  type KeybarVisibilityOverride,
  type TerminalConnectionPhase,
  type TerminalListItem,
  type TerminalRuntimeDetail,
  type TerminalThemeMode,
} from './types.ts'
import { TerminalWsClient, type TerminalWsClientOptions } from './ws-client.ts'
import {
  XtermManager,
  stripTerminalQueryResponses,
  type ScrollbackStateSnapshot,
  type SearchResultsSnapshot,
  type XtermAddonConstructors,
} from './xterm-manager.ts'
import {
  attachMobileViewportPan,
  attachTouchInertiaScroll,
  attachVisualViewportSync,
  createMobileStagePanBus,
  isMobileViewport,
  isNonKeyboardTerminalData,
  resolveNextLockedStageSize,
  resolvePanResetModeForInput,
  shouldAutoFocusTerminalCanvas,
  type LockedStageSize,
  type MobileViewportPanController,
} from './mobile-helpers.ts'
import {
  copyTextPreservingFocus,
  dataTransferHasImageDrag,
  dispatchDesktopNotification,
  extractDroppedImageFiles,
  formatPastedImagePathsForTerminal,
  isDesktopNotificationSupported,
  isLocalhostHostname,
  uploadTerminalPasteImage,
  type ExtractedTerminalUrl,
} from './clipboard-links.ts'
import {
  INITIAL_MOBILE_MODIFIERS,
  applyMobileModifiersToInput,
  consumeOneShotModifiers,
  dispatchSendBoxText,
  hasActiveMobileModifier,
  syncXtermTextareaMobileLock,
  type MobileBottomPanel,
  type MobileModifierState,
  type TerminalPreferencesDoc,
} from './keybindings.ts'
import { MobileControls } from './MobileControls.tsx'
import { SendBox } from './SendBox.tsx'
import { DesktopMacroStrip } from './ShortcutDrawers.tsx'
import { UrlExtractorDrawer } from './UrlExtractorDrawer.tsx'
import {
  TerminalMoreMenu,
  TextSelectionOverlay,
  ViewportMobileLinkPill,
  ViewportNoticePills,
  ViewportSearchPill,
  ViewportStatusPill,
  type TerminalMoreMenuProps,
  type TextSelectionOverlayProps,
  type ViewportStatusPillSpec,
} from './ViewportOverlays.tsx'

export {
  TerminalMoreMenu,
  TextSelectionOverlay,
  type TerminalMoreMenuProps,
  type TextSelectionOverlayProps,
}

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
const DEFAULT_RECONNECT_GRACE_MS = 1_500
const RECONNECT_STALLED_ATTEMPTS = 3

export interface TerminalViewportUiState {
  desktopSendBoxOpen: boolean
  searchOpen: boolean
  fontSize: number
  defaultFontSize: number
  desktopNotifications: boolean
  keybarVisibility: KeybarVisibilityOverride
  keybarChecked: boolean
  themeMode: TerminalThemeMode
}

export interface TerminalViewportController {
  toggleSendBox: () => void
  insertToSendBox: (text: string) => void
  focusTerminal: () => void
  openSearch: () => void
  closeSearch: () => void
  openUrlExtractor: () => void
  openSelectMode: () => void
  adjustFontSize: (delta: number) => void
  resetFontSize: () => void
  redraw: () => void
  clearTerminal: () => Promise<void>
  toggleNotifications: () => Promise<void>
  toggleKeybar: () => void
  cycleThemeMode: () => void
  scrollToBottom: () => void
  sendSequence: (sequence: string) => void
}

function detectMobileKeybarDefault(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(max-width: 860px)').matches || window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

export interface TerminalViewportProps {
  terminal: TerminalListItem
  active: boolean
  autoFocusOnActivate?: boolean
  autoFocusBlocked?: boolean
  compact?: boolean
  inlineDrawer?: boolean
  controllerRef?: RefObject<TerminalViewportController | null>
  preferences?: TerminalPreferencesDoc
  shortcutsPinned?: boolean
  onUnpinShortcuts?: () => void
  onOpenShortcutsPopover?: () => void
  onOpenShortcutsManager?: () => void
  onOpenToolbarManager?: () => void
  onViewportStateChange?: (state: TerminalViewportUiState) => void
  onRuntimeUpdate?: (detail: TerminalRuntimeDetail) => void
  onRestart?: () => void
  reconnectGraceMs?: number
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

export function TerminalViewport({
  terminal,
  active,
  autoFocusOnActivate = false,
  autoFocusBlocked = false,
  compact = false,
  inlineDrawer,
  controllerRef,
  preferences,
  shortcutsPinned = false,
  onUnpinShortcuts,
  onOpenShortcutsPopover,
  onOpenShortcutsManager,
  onOpenToolbarManager,
  onViewportStateChange,
  onRuntimeUpdate,
  onRestart,
  reconnectGraceMs = DEFAULT_RECONNECT_GRACE_MS,
  wsOptionsOverride,
  xtermCtors,
}: TerminalViewportProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const profiles = useHostProfiles()
  const { plugins } = usePlugins()
  const viewportId = useId()
  const keepAliveBoundary = useKeepAliveBoundary()
  const keepAliveBoundaryRef = useRef(keepAliveBoundary)
  keepAliveBoundaryRef.current = keepAliveBoundary

  const portForwardActive = useMemo(() => isPluginActive(plugins, 'builtin:port-forward'), [plugins])
  const [isMobileLayout, setIsMobileLayout] = useState<boolean>(() => isMobileViewport())

  const [desktopFontSize, setDesktopFontSize] = usePersistedState<number>(
    TERMINAL_DESKTOP_FONT_SIZE_KEY,
    TERMINAL_DESKTOP_DEFAULT_FONT_SIZE,
    { tier: 'local', parse: parsePersistedFontSize },
  )
  const [mobileFontSize, setMobileFontSize] = usePersistedState<number>(
    TERMINAL_MOBILE_FONT_SIZE_KEY,
    TERMINAL_MOBILE_DEFAULT_FONT_SIZE,
    { tier: 'local', parse: parsePersistedFontSize },
  )
  const defaultFontSize = resolveDefaultTerminalFontSize(isMobileLayout)
  const fontSize = isMobileLayout ? mobileFontSize : desktopFontSize
  const setFontSize = isMobileLayout ? setMobileFontSize : setDesktopFontSize
  const [copyOnSelect] = usePersistedState<boolean>('copy-on-select', true, {
    tier: 'local',
    parse: parsePersistedBoolean,
  })
  const [desktopNotifications, setDesktopNotifications] = usePersistedState<boolean>(
    'desktop-notifications',
    false,
    { tier: 'local', parse: parsePersistedBoolean },
  )
  const [keybarVisibility, setKeybarVisibility] = usePersistedState<KeybarVisibilityOverride>(
    'terminal-keybar-visibility',
    'auto',
    { tier: 'local', parse: parsePersistedKeybarVisibility },
  )
  const [themeMode, setThemeMode] = usePersistedState<TerminalThemeMode>(
    'terminal-theme-mode',
    'follow',
    { tier: 'local', parse: parsePersistedTerminalThemeMode },
  )
  const effectiveTerminalTheme = resolveEffectiveTerminalTheme(themeMode, ctx.theme)

  const [connectionPhase, setConnectionPhase] = useState<TerminalConnectionPhase>('connecting')
  const [statusReason, setStatusReason] = useState<string | undefined>(undefined)
  const [reconnectFailures, setReconnectFailures] = useState(0)
  const [transientGraceElapsed, setTransientGraceElapsed] = useState(false)
  const [exitedDismissedGen, setExitedDismissedGen] = useState<number | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false)
  const [searchRegex, setSearchRegex] = useState(false)
  const [searchRegexError, setSearchRegexError] = useState(false)
  const [searchMatch, setSearchMatch] = useState<SearchResultsSnapshot>({ resultIndex: -1, resultCount: 0 })
  const [selectMode, setSelectMode] = useState(false)
  const [touchSelecting, setTouchSelecting] = useState(false)
  const [selectSnapshot, setSelectSnapshot] = useState('')
  const [urlDrawerOpen, setUrlDrawerOpen] = useState(false)
  const [extractedUrls, setExtractedUrls] = useState<ExtractedTerminalUrl[]>([])
  const [copiedNotice, setCopiedNotice] = useState(false)
  const [scrollbackState, setScrollbackState] = useState<ScrollbackStateSnapshot>({ scrolledUp: false, newLines: 0 })
  const [pendingMobileLink, setPendingMobileLink] = useState<{ url: string } | null>(null)
  const [forwardingMobileLink, setForwardingMobileLink] = useState(false)
  const [modifiers, setModifiers] = useState<MobileModifierState>(INITIAL_MOBILE_MODIFIERS)
  const [desktopSendBoxOpen, setDesktopSendBoxOpen] = useState(false)
  const [pendingSendBoxInsert, setPendingSendBoxInsert] = useState<{ seq: number; text: string } | null>(null)
  const sendBoxInsertSeqRef = useRef(0)
  const [mobileKeyboardOpen, setMobileKeyboardOpen] = useState(false)
  const [mobilePanelLocked, setMobilePanelLocked] = useState(false)
  const [mobileActivePanel, setMobileActivePanel] = useState<MobileBottomPanel>('none')
  const [lockedStageSize, setLockedStageSize] = useState<LockedStageSize | null>(null)
  const [pageVisible, setPageVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  )
  const [uploadingImageCount, setUploadingImageCount] = useState(0)
  const [imageDragOver, setImageDragOver] = useState(false)
  const imageDragDepthRef = useRef(0)

  const mobilePanBus = useMemo(() => createMobileStagePanBus(), [])
  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasHostRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mobileLinkPillRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const managerRef = useRef<XtermManager | null>(null)
  const wsClientRef = useRef<TerminalWsClient | null>(null)
  const panControllerRef = useRef<MobileViewportPanController | null>(null)
  const mountedHostRef = useRef<HTMLDivElement | null>(null)
  const mountedKeyRef = useRef<string>('')
  const disposeRuntimeRef = useRef<() => void>(() => {})
  const keepAliveRegRef = useRef<{ boundary: KeepAliveBoundaryHandle; unregister: () => void; touch: () => void } | null>(null)
  const lastSyncedThemeRef = useRef<string | null>(null)
  const lastFocusSyncRef = useRef<{ ws: TerminalWsClient; focused: boolean } | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lockedStageSizeRef = useRef<LockedStageSize | null>(null)
  lockedStageSizeRef.current = lockedStageSize
  const lastUnlockedStageSizeRef = useRef<LockedStageSize | null>(null)
  const mobileKeyboardOpenRef = useRef(mobileKeyboardOpen)
  const mobilePanelLockedRef = useRef(mobilePanelLocked)
  mobilePanelLockedRef.current = mobilePanelLocked
  const mobileActivePanelRef = useRef(mobileActivePanel)
  mobileActivePanelRef.current = mobileActivePanel
  const isMobileLayoutRef = useRef(isMobileLayout)
  isMobileLayoutRef.current = isMobileLayout
  const syncStageSizeRef = useRef<() => void>(() => {})
  const focusedRef = useRef(false)
  const modifiersRef = useRef(modifiers)
  modifiersRef.current = modifiers
  const selectModeRef = useRef(selectMode)
  selectModeRef.current = selectMode
  const touchSelectingRef = useRef(touchSelecting)
  touchSelectingRef.current = touchSelecting
  const syntheticDispatchDepthRef = useRef(0)
  const syntheticDataBatchRef = useRef<string[] | null>(null)

  const baseXtermNativeKeyboardDisabled =
    !active || selectMode || (keybarVisibility !== 'hide' && mobileActivePanel !== 'none')
  const xtermNativeKeyboardDisabled = baseXtermNativeKeyboardDisabled || touchSelecting
  const isViewportVisible = active && pageVisible

  const latestRef = useRef({
    active,
    autoFocusBlocked,
    baseXtermNativeKeyboardDisabled,
    xtermNativeKeyboardDisabled,
    isViewportVisible,
    copyOnSelect,
    desktopNotifications,
    searchOpen,
    desktopSendBoxOpen,
    urlDrawerOpen,
    terminalId: terminal.id,
    terminalTitle: terminal.title,
    terminalPresetId: terminal.presetId,
    fontSize,
    effectiveTerminalTheme,
    t,
    onRuntimeUpdate,
    onOpenShortcutsPopover,
  })
  latestRef.current = {
    active,
    autoFocusBlocked,
    baseXtermNativeKeyboardDisabled,
    xtermNativeKeyboardDisabled,
    isViewportVisible,
    copyOnSelect,
    desktopNotifications,
    searchOpen,
    desktopSendBoxOpen,
    urlDrawerOpen,
    terminalId: terminal.id,
    terminalTitle: terminal.title,
    terminalPresetId: terminal.presetId,
    fontSize,
    effectiveTerminalTheme,
    t,
    onRuntimeUpdate,
    onOpenShortcutsPopover,
  }

  const keybarChecked =
    keybarVisibility === 'show' ? true : keybarVisibility === 'hide' ? false : detectMobileKeybarDefault()

  const revealTransientStatusNow = useCallback((): void => setTransientGraceElapsed(true), [])

  useEffect(() => {
    if (terminal.processState !== 'exited' && exitedDismissedGen !== null) setExitedDismissedGen(null)
  }, [terminal.processState, exitedDismissedGen])

  const flashCopiedNotice = useCallback((): void => {
    setCopiedNotice(true)
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null
      setCopiedNotice(false)
    }, 1500)
  }, [])

  useEffect(() => () => {
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
  }, [])

  const uploadTerminalImages = useCallback(
    async (files: readonly File[]): Promise<string[]> => {
      const targetTerminalId = latestRef.current.terminalId
      if (files.length === 0 || targetTerminalId === '') return []
      setUploadingImageCount((prev) => prev + files.length)
      const uploadedPaths: string[] = []
      for (const file of files) {
        try {
          const uploaded = await uploadTerminalPasteImage((p, init) => ctx.fetchRoute(p, init), targetTerminalId, file)
          if (latestRef.current.terminalId === targetTerminalId) uploadedPaths.push(uploaded.path)
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : formatErrorMessage(err)
          const detail = rawMsg === 'image_too_large' ? latestRef.current.t(TERMINAL_COPY.imageUploadTooLarge) : rawMsg
          ctx.notify(`${latestRef.current.t(TERMINAL_COPY.imageUploadFailed)}: ${detail}`, 'error')
        } finally {
          setUploadingImageCount((prev) => Math.max(0, prev - 1))
        }
      }
      return uploadedPaths
    },
    [ctx],
  )

  const handlePasteImagesToTerminal = useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (wsClientRef.current?.isInputLocked) return
      const targetTerminalId = latestRef.current.terminalId
      const paths = await uploadTerminalImages(files)
      if (paths.length === 0 || latestRef.current.terminalId !== targetTerminalId) return
      const formatted = formatPastedImagePathsForTerminal(paths)
      if (formatted.length === 0) return
      await dispatchSendBoxText({
        term: managerRef.current?.getTerminal() ?? null,
        text: formatted,
        submit: false,
        sendSequence: (seq) => wsClientRef.current?.sendData(seq),
      })
    },
    [uploadTerminalImages],
  )

  const handleCanvasDragEnter = useCallback((e: ReactDragEvent<HTMLDivElement>): void => {
    if (wsClientRef.current?.isInputLocked || !dataTransferHasImageDrag(e.dataTransfer)) return
    e.preventDefault()
    imageDragDepthRef.current += 1
    setImageDragOver(true)
  }, [])

  const handleCanvasDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (wsClientRef.current?.isInputLocked || !dataTransferHasImageDrag(e.dataTransfer)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!imageDragOver) setImageDragOver(true)
    },
    [imageDragOver],
  )

  const handleCanvasDragLeave = useCallback((): void => {
    imageDragDepthRef.current = Math.max(0, imageDragDepthRef.current - 1)
    if (imageDragDepthRef.current === 0) setImageDragOver(false)
  }, [])

  const handleCanvasDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      imageDragDepthRef.current = 0
      setImageDragOver(false)
      if (wsClientRef.current?.isInputLocked) return
      const images = extractDroppedImageFiles(e.dataTransfer)
      if (images.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      void handlePasteImagesToTerminal(images)
    },
    [handlePasteImagesToTerminal],
  )

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    let wasVisible = document.visibilityState === 'visible'
    setPageVisible(wasVisible)
    const onVisibilityChange = (): void => {
      const nowVisible = document.visibilityState === 'visible'
      setPageVisible(nowVisible)
      if (!wasVisible && nowVisible && latestRef.current.active) managerRef.current?.handleVisibilityRestore()
      wasVisible = nowVisible
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [])

  const unregisterKeepAlive = useCallback((): void => {
    const reg = keepAliveRegRef.current
    keepAliveRegRef.current = null
    reg?.unregister()
  }, [])

  const registerOrTouchKeepAlive = useCallback(
    (boundary: KeepAliveBoundaryHandle | null): void => {
      if (boundary === null) { unregisterKeepAlive(); return }
      const existing = keepAliveRegRef.current
      if (existing !== null && existing.boundary === boundary) { existing.touch(); return }
      existing?.unregister()
      const reg = boundary.registerCleanup(() => disposeRuntimeRef.current())
      keepAliveRegRef.current = { boundary, unregister: reg.unregister, touch: reg.touch }
    },
    [unregisterKeepAlive],
  )

  const fireDesktopAlert = useCallback(
    (title: string, body: string): void => {
      const docVisible = typeof document === 'undefined' ? true : document.visibilityState === 'visible'
      dispatchDesktopNotification({
        enabled: latestRef.current.desktopNotifications,
        terminalTitle: latestRef.current.terminalTitle,
        title,
        body,
        isForegroundFocused: docVisible && latestRef.current.active,
        onSelect: () => ctx.openScreen(buildTerminalScreenTarget({ id: terminal.id })),
      })
    },
    [ctx, terminal.id],
  )

  const handleAdjustFontSize = useCallback(
    (delta: number): void => {
      setFontSize(Math.max(TERMINAL_MIN_FONT_SIZE, Math.min(TERMINAL_MAX_FONT_SIZE, latestRef.current.fontSize + delta)))
    },
    [setFontSize],
  )

  const handleResetFontSize = useCallback((): void => setFontSize(defaultFontSize), [setFontSize, defaultFontSize])

  const handleOpenSelectMode = useCallback((): void => {
    setSelectSnapshot(managerRef.current?.extractBufferText(2000) ?? '')
    setSelectMode(true)
  }, [])

  const handleOpenSearch = useCallback((): void => {
    setSearchOpen(true)
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }, [])

  const handleCloseSearch = useCallback((): void => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchRegexError(false)
    setSearchMatch({ resultIndex: -1, resultCount: 0 })
    managerRef.current?.clearSearch()
    if (!latestRef.current.xtermNativeKeyboardDisabled) managerRef.current?.focus()
  }, [])

  const handleRedraw = useCallback((): void => {
    managerRef.current?.fitIfVisible(true)
    wsClientRef.current?.sendRedraw()
  }, [])

  const handleClearTerminal = useCallback(async (): Promise<void> => {
    try {
      const res = (await ctx.callAction('clear', { id: terminal.id })) as { alternateScreen?: boolean }
      if (res?.alternateScreen) ctx.notify(t(TERMINAL_COPY.clearTerminalAlternateHint), 'info')
    } catch (err) {
      ctx.notify(formatErrorMessage(err), 'error')
    }
  }, [ctx, terminal.id, t])

  const handleToggleSendBox = useCallback((): void => {
    setDesktopSendBoxOpen((prev) => {
      if (prev && !latestRef.current.xtermNativeKeyboardDisabled) managerRef.current?.focus()
      return !prev
    })
  }, [])

  const actionsRef = useRef({
    handleAdjustFontSize,
    handleResetFontSize,
    handleToggleSendBox,
    handleClearTerminal,
    handlePasteImagesToTerminal,
    revealTransientStatusNow,
  })
  actionsRef.current = {
    handleAdjustFontSize,
    handleResetFontSize,
    handleToggleSendBox,
    handleClearTerminal,
    handlePasteImagesToTerminal,
    revealTransientStatusNow,
  }

  useEffect(() => {
    if (!pendingMobileLink || typeof document === 'undefined' || typeof window === 'undefined') return
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') { e.preventDefault(); setPendingMobileLink(null) }
    }
    const handleOutside = (e: Event): void => {
      const pill = mobileLinkPillRef.current
      if (pill && e.target && pill.contains(e.target as Node)) return
      setPendingMobileLink(null)
    }
    window.addEventListener('keydown', handleKeyDown)
    document.addEventListener('pointerdown', handleOutside)
    document.addEventListener('mousedown', handleOutside)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('pointerdown', handleOutside)
      document.removeEventListener('mousedown', handleOutside)
    }
  }, [pendingMobileLink])

  const pendingMobileLinkMeta = useMemo(() => {
    if (!pendingMobileLink) return null
    try {
      const parsed = new URL(pendingMobileLink.url)
      const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
      let forwardPort: number | undefined
      if (terminal.nodeId !== 'local' && portForwardActive && isLocalhostHostname(parsed.hostname)) {
        if (parsed.port !== '') {
          const n = Number(parsed.port)
          if (Number.isSafeInteger(n) && n >= 1 && n <= 65535) forwardPort = n
        } else {
          forwardPort = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80
        }
      }
      return { isHttp, forwardPort }
    } catch {
      return { isHttp: false, forwardPort: undefined }
    }
  }, [pendingMobileLink, terminal.nodeId, portForwardActive])

  const handleMobileLinkPortForward = useCallback(async (): Promise<void> => {
    const port = pendingMobileLinkMeta?.forwardPort
    if (!pendingMobileLink || port === undefined || terminal.nodeId === 'local' || !portForwardActive) return
    setForwardingMobileLink(true)
    try {
      await ctx.callAction(
        'create',
        { nodeId: terminal.nodeId, listenPort: port, targetPort: port, name: `${terminal.title} :${port}`.slice(0, 64) },
        { pluginId: 'builtin:port-forward' },
      )
      ctx.notify(`${t(TERMINAL_COPY.portForwardCreated)}:${port}`, 'info')
    } catch (err) {
      ctx.notify(`${t(TERMINAL_COPY.portForwardConflict)} (${formatErrorMessage(err)})`, 'warning')
      ctx.openScreen('screen:builtin:port-forward/main')
    } finally {
      setForwardingMobileLink(false)
      setPendingMobileLink(null)
    }
  }, [pendingMobileLink, pendingMobileLinkMeta, terminal.nodeId, terminal.title, portForwardActive, ctx, t])

  // Mount xterm + WS client for this terminalId (preserved across KeepAliveBoundary).
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const runtimeKey = `${terminal.id}:${compact ? '1' : '0'}`
    if (
      managerRef.current !== null &&
      wsClientRef.current !== null &&
      mountedHostRef.current === container &&
      mountedKeyRef.current === runtimeKey
    ) {
      registerOrTouchKeepAlive(keepAliveBoundary)
      return () => {
        if (keepAliveBoundary !== null && keepAliveBoundary.isHidden() && container.isConnected) return
        disposeRuntimeRef.current()
      }
    }

    disposeRuntimeRef.current()

    const wsClient = new TerminalWsClient({
      terminalId: terminal.id,
      ctx,
      getInitialSize: () => managerRef.current?.getFittedSize() ?? null,
      isActive: () => latestRef.current.active,
      ...wsOptionsOverride,
      onPhaseChange: (phase, reason) => {
        setConnectionPhase(phase)
        setStatusReason(reason)
        wsOptionsOverride?.onPhaseChange?.(phase, reason)
      },
      onReconnectAttempt: (attempt) => {
        setReconnectFailures(attempt)
        wsOptionsOverride?.onReconnectAttempt?.(attempt)
      },
      onReset: (frame) => {
        managerRef.current?.applyReset(frame)
        wsOptionsOverride?.onReset?.(frame)
      },
      onBinaryData: (bytes) => {
        managerRef.current?.writeBinary(bytes)
        wsOptionsOverride?.onBinaryData?.(bytes)
      },
      onStatus: (frame) => {
        setStatusReason(frame.reason)
        if (frame.phase === 'ready') managerRef.current?.completeHydration()
        wsOptionsOverride?.onStatus?.(frame)
      },
      onRuntime: (detail) => {
        latestRef.current.onRuntimeUpdate?.(detail)
        wsOptionsOverride?.onRuntime?.(detail)
      },
      onError: (code, msg) => wsOptionsOverride?.onError?.(code, msg),
    })
    wsClientRef.current = wsClient

    const runSyntheticDispatch = (run: () => void): void => {
      if (syntheticDispatchDepthRef.current === 0) syntheticDataBatchRef.current = []
      syntheticDispatchDepthRef.current += 1
      try {
        run()
      } finally {
        syntheticDispatchDepthRef.current -= 1
        if (syntheticDispatchDepthRef.current === 0) {
          const batch = syntheticDataBatchRef.current
          syntheticDataBatchRef.current = null
          if (batch && batch.length > 0) wsClient.sendData(batch.join(''))
        }
      }
    }

    const manager = new XtermManager({
      leaseId: `${terminal.id}:${compact ? 'wb' : 'main'}:${viewportId}`,
      theme: latestRef.current.effectiveTerminalTheme,
      fontSize: latestRef.current.fontSize,
      active: latestRef.current.active,
      isMobile: () => isMobileLayoutRef.current,
      copyOnSelectEnabled: latestRef.current.copyOnSelect,
      defaultNotificationTitle: latestRef.current.t(TERMINAL_COPY.notificationBellTitle),
      ctors: xtermCtors,
      onData: (data) => {
        const isSynthetic = syntheticDispatchDepthRef.current > 0
        if (wsClient.isInputLocked) {
          const probe = stripTerminalQueryResponses(data)
          if (!isSynthetic && probe.length > 0 && !isNonKeyboardTerminalData(probe)) {
            actionsRef.current.revealTransientStatusNow()
          }
          return
        }
        let finalData = data
        if (!isSynthetic && hasActiveMobileModifier(modifiersRef.current) && !isNonKeyboardTerminalData(data)) {
          finalData = applyMobileModifiersToInput(data, modifiersRef.current)
          const nextModifiers = consumeOneShotModifiers(modifiersRef.current)
          if (nextModifiers !== modifiersRef.current) {
            modifiersRef.current = nextModifiers
            setModifiers(nextModifiers)
          }
        }
        finalData = stripTerminalQueryResponses(finalData)
        if (finalData.length === 0) return
        if (!isSynthetic && !isNonKeyboardTerminalData(finalData)) {
          mobilePanBus.resetToCursor(resolvePanResetModeForInput(finalData))
        }
        if (isSynthetic && syntheticDataBatchRef.current !== null) {
          syntheticDataBatchRef.current.push(finalData)
          return
        }
        wsClient.sendData(finalData)
      },
      onResize: (cols, rows) => wsClient.sendResize(cols, rows),
      onFocusChange: (focused) => {
        focusedRef.current = focused
        if (focused && latestRef.current.isViewportVisible) wsClient.sendFocus(true)
      },
      onClipboardCopy: () => flashCopiedNotice(),
      onPasteImages: (files) => void actionsRef.current.handlePasteImagesToTerminal(files),
      isAgentTerminal: () => latestRef.current.terminalPresetId !== 'shell',
      onAgentCtrlVInsecureHint: () => ctx.notify(latestRef.current.t(TERMINAL_COPY.pasteAgentCtrlVInsecureHint), 'warning'),
      onPasteError: (reason) => {
        if (reason === 'insecure') ctx.notify(latestRef.current.t(TERMINAL_COPY.pasteInsecureHint), 'warning')
        else if (reason === 'denied') ctx.notify(latestRef.current.t(TERMINAL_COPY.pasteDeniedHint), 'warning')
      },
      onOpenSearch: () => handleOpenSearch(),
      onZoom: (dir) =>
        dir === 'reset'
          ? actionsRef.current.handleResetFontSize()
          : actionsRef.current.handleAdjustFontSize(dir === 'in' ? 1 : -1),
      onToggleSendBox: () => actionsRef.current.handleToggleSendBox(),
      onOpenShortcuts: () => latestRef.current.onOpenShortcutsPopover?.(),
      onClearTerminal: () => void actionsRef.current.handleClearTerminal(),
      onSearchResults: (res) => setSearchMatch(res),
      onBell: () =>
        fireDesktopAlert(
          latestRef.current.t(TERMINAL_COPY.notificationBellTitle),
          latestRef.current.t(TERMINAL_COPY.notificationBellBody),
        ),
      onOscNotification: (payload) => fireDesktopAlert(payload.title, payload.body),
      onWriteParsed: () => {
        if (latestRef.current.active && keepAliveBoundaryRef.current?.isHidden() !== true) {
          panControllerRef.current?.scheduleSync()
        }
      },
      onScrollbackStateChange: (next) => setScrollbackState(next),
      onMobileLinkTap: (url) => setPendingMobileLink({ url }),
    })
    managerRef.current = manager
    lastSyncedThemeRef.current = latestRef.current.effectiveTerminalTheme
    manager.mount(container)
    wsClient.connect()
    setScrollbackState({ scrolledUp: false, newLines: 0 })
    setPendingMobileLink(null)

    const panController = attachMobileViewportPan(container, () => manager.getCursorRowRatio(), {
      panBus: mobilePanBus,
      getLockedHeight: () => {
        const locked = lockedStageSizeRef.current?.height
        if (locked && locked > 0) return locked
        return Math.max(container.offsetHeight, Math.round(container.getBoundingClientRect().height))
      },
      getTermMetrics: () => manager.getMobilePanMetrics(),
    })
    panControllerRef.current = panController

    const detachTouch = attachTouchInertiaScroll({
      container,
      getWheelTarget: () => container.querySelector('.xterm-screen'),
      getTerm: () => managerRef.current?.getTerminal() ?? null,
      disabled: () => selectModeRef.current,
      onSelectionActiveChange: (selecting) => {
        touchSelectingRef.current = selecting
        if (selecting) {
          panController.onPanStart()
          syncXtermTextareaMobileLock(managerRef.current?.getTerminal() ?? null, true)
          setTouchSelecting(true)
        } else {
          panController.onPanEnd()
          setTouchSelecting(false)
          syncXtermTextareaMobileLock(
            managerRef.current?.getTerminal() ?? null,
            latestRef.current.baseXtermNativeKeyboardDisabled,
          )
        }
      },
      onSyntheticDispatch: runSyntheticDispatch,
      onCopied: () => flashCopiedNotice(),
      onPinchZoom: (dir) => actionsRef.current.handleAdjustFontSize(dir === 'in' ? 1 : -1),
      onPanStart: () => panController.onPanStart(),
      onPanEnd: () => panController.onPanEnd(),
      onVerticalPanDelta: (dy) => panController.consumeVerticalDelta(dy),
      panBus: mobilePanBus,
    })

    let runtimeDisposed = false
    const disposeRuntime = (): void => {
      if (runtimeDisposed) return
      runtimeDisposed = true
      detachTouch()
      syntheticDataBatchRef.current = null
      panController.dispose()
      if (panControllerRef.current === panController) panControllerRef.current = null
      wsClient.dispose()
      manager.dispose()
      if (wsClientRef.current === wsClient) wsClientRef.current = null
      if (managerRef.current === manager) managerRef.current = null
      if (mountedHostRef.current === container) mountedHostRef.current = null
      if (mountedKeyRef.current === runtimeKey) mountedKeyRef.current = ''
      if (disposeRuntimeRef.current === disposeRuntime) disposeRuntimeRef.current = () => {}
      if (lastFocusSyncRef.current?.ws === wsClient) lastFocusSyncRef.current = null
      unregisterKeepAlive()
    }

    mountedHostRef.current = container
    mountedKeyRef.current = runtimeKey
    disposeRuntimeRef.current = disposeRuntime
    registerOrTouchKeepAlive(keepAliveBoundary)

    return () => {
      if (keepAliveBoundary !== null && keepAliveBoundary.isHidden() && container.isConnected) return
      disposeRuntime()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal.id, compact, viewportId, keepAliveBoundary, registerOrTouchKeepAlive, unregisterKeepAlive])

  useIsomorphicLayoutEffect(() => {
    managerRef.current?.setActive(active)
    if (active) wsClientRef.current?.notifyActive()
    return () => { managerRef.current?.setActive(false) }
  }, [active])

  useEffect(() => {
    if (!active || isMobileLayout || !autoFocusOnActivate) return
    let cancelled = false
    const tryFocus = (): void => {
      if (cancelled) return
      const cur = latestRef.current
      const blocked =
        cur.autoFocusBlocked ||
        cur.xtermNativeKeyboardDisabled ||
        cur.searchOpen ||
        cur.desktopSendBoxOpen ||
        selectModeRef.current ||
        cur.urlDrawerOpen
      if (
        shouldAutoFocusTerminalCanvas({
          active: cur.active,
          isMobile: isMobileLayoutRef.current,
          autoFocusOnActivate,
          blocked,
          container: containerRef.current,
        })
      ) {
        managerRef.current?.focus()
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(tryFocus)
      return () => {
        cancelled = true
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      }
    }
    const timer = setTimeout(tryFocus, 0)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [active, isMobileLayout, autoFocusOnActivate, terminal.id, compact])

  useEffect(() => {
    syncXtermTextareaMobileLock(managerRef.current?.getTerminal() ?? null, xtermNativeKeyboardDisabled)
  }, [xtermNativeKeyboardDisabled, mobileActivePanel, keybarVisibility, terminal.id, compact])

  useEffect(() => {
    const ws = wsClientRef.current
    if (ws && (lastFocusSyncRef.current?.ws !== ws || lastFocusSyncRef.current.focused !== isViewportVisible)) {
      lastFocusSyncRef.current = { ws, focused: isViewportVisible }
      ws.sendFocus(isViewportVisible)
    }
    return () => {
      const currentWs = wsClientRef.current
      if (currentWs && (lastFocusSyncRef.current?.ws !== currentWs || lastFocusSyncRef.current.focused !== false)) {
        lastFocusSyncRef.current = { ws: currentWs, focused: false }
        currentWs.sendFocus(false)
      }
    }
  }, [isViewportVisible, terminal.id, compact])

  useEffect(() => {
    if (lastSyncedThemeRef.current === effectiveTerminalTheme) return
    lastSyncedThemeRef.current = effectiveTerminalTheme
    managerRef.current?.setTheme(effectiveTerminalTheme)
  }, [effectiveTerminalTheme])

  useEffect(() => { managerRef.current?.setFontSize(fontSize) }, [fontSize])
  useEffect(() => { managerRef.current?.setCopyOnSelectEnabled(copyOnSelect) }, [copyOnSelect])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = (): void => setIsMobileLayout(isMobileViewport())
    update()
    window.addEventListener('resize', update)
    const mqs: MediaQueryList[] = []
    if (typeof window.matchMedia === 'function') {
      for (const query of ['(max-width: 860px)', '(pointer: coarse)']) {
        try {
          const mq = window.matchMedia(query)
          if (typeof mq.addEventListener === 'function') {
            mq.addEventListener('change', update)
            mqs.push(mq)
          }
        } catch {
          // ignore
        }
      }
    }
    return () => {
      window.removeEventListener('resize', update)
      for (const mq of mqs) mq.removeEventListener('change', update)
    }
  }, [])

  const hasBottomPanelOpen = mobilePanelLocked || mobileActivePanel !== 'none'

  const syncFitFreezeAndStageLock = useCallback((): void => {
    const panelOpen = mobilePanelLockedRef.current || mobileActivePanelRef.current !== 'none'
    const osKeyboardOpen = mobileKeyboardOpenRef.current || Boolean(stageRef.current?.hasAttribute('data-keyboard-visible'))
    const overlayOpen = panelOpen || osKeyboardOpen
    managerRef.current?.setFitFrozen(overlayOpen || selectModeRef.current)
    panControllerRef.current?.setActive(isMobileLayoutRef.current || overlayOpen)
    if (overlayOpen && lockedStageSizeRef.current === null) {
      const baseline = lastUnlockedStageSizeRef.current
      if (baseline !== null) {
        lockedStageSizeRef.current = baseline
        setLockedStageSize(baseline)
      }
    } else if (!overlayOpen && !isMobileLayoutRef.current && lockedStageSizeRef.current !== null) {
      lockedStageSizeRef.current = null
      setLockedStageSize(null)
    }
  }, [])

  const handleMobilePanelOpenChange = useCallback(
    (locked: boolean): void => {
      mobilePanelLockedRef.current = locked
      syncFitFreezeAndStageLock()
      setMobilePanelLocked(locked)
    },
    [syncFitFreezeAndStageLock],
  )

  const handleMobileActivePanelChange = useCallback(
    (panel: MobileBottomPanel): void => {
      mobileActivePanelRef.current = panel
      syncFitFreezeAndStageLock()
      setMobileActivePanel(panel)
    },
    [syncFitFreezeAndStageLock],
  )

  useIsomorphicLayoutEffect(() => {
    if (!active) { syncStageSizeRef.current = () => {}; return }
    const stageEl = canvasHostRef.current
    if (!stageEl) return

    const syncStageSize = (): void => {
      const rect = stageEl.getBoundingClientRect()
      const width = Math.round(stageEl.clientWidth > 0 ? stageEl.clientWidth : rect.width)
      const height = Math.round(stageEl.clientHeight > 0 ? stageEl.clientHeight : rect.height)
      if (width <= 0 || height <= 0) return
      if (stageEl.scrollTop !== 0) stageEl.scrollTop = 0

      const osKeyboardOpen = mobileKeyboardOpenRef.current || Boolean(stageRef.current?.hasAttribute('data-keyboard-visible'))
      const isBottomOverlayOpen = mobilePanelLockedRef.current || mobileActivePanelRef.current !== 'none' || osKeyboardOpen
      if (!isBottomOverlayOpen) lastUnlockedStageSizeRef.current = { width, height }

      if (isMobileLayoutRef.current) {
        mobilePanBus.setVisibleHeight(height)
        if (lockedStageSizeRef.current === null && isBottomOverlayOpen) return
        const next = resolveNextLockedStageSize(lockedStageSizeRef.current, {
          width,
          height,
          isKeyboardOpen: isBottomOverlayOpen,
          allowShrinkForLayoutChange: false,
        })
        if (next !== lockedStageSizeRef.current) {
          lockedStageSizeRef.current = next
          setLockedStageSize(next)
        }
        const lockedH = lockedStageSizeRef.current?.height ?? 0
        if (!isBottomOverlayOpen && lockedH > 0 && height >= lockedH) {
          if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0)
          managerRef.current?.refreshCanvas()
        }
        return
      }

      if (isBottomOverlayOpen) {
        mobilePanBus.setVisibleHeight(height)
        const base = lockedStageSizeRef.current ?? lastUnlockedStageSizeRef.current
        const next = base
          ? resolveNextLockedStageSize(base, { width, height, isKeyboardOpen: true, allowShrinkForLayoutChange: false })
          : null
        if (next !== null && next !== lockedStageSizeRef.current) {
          lockedStageSizeRef.current = next
          setLockedStageSize(next)
        }
      } else {
        mobilePanBus.setVisibleHeight(0)
        if (lockedStageSizeRef.current !== null) {
          lockedStageSizeRef.current = null
          setLockedStageSize(null)
        }
      }
    }

    syncStageSizeRef.current = syncStageSize
    syncStageSize()
    if (typeof ResizeObserver === 'undefined') return () => { syncStageSizeRef.current = () => {} }
    const observer = new ResizeObserver(syncStageSize)
    observer.observe(stageEl)
    return () => { observer.disconnect(); syncStageSizeRef.current = () => {} }
  }, [isMobileLayout, active, mobilePanBus])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    return attachVisualViewportSync(el, {
      onResize: ({ keyboardOpen }) => {
        const wasOpen = mobileKeyboardOpenRef.current
        mobileKeyboardOpenRef.current = keyboardOpen
        syncFitFreezeAndStageLock()
        if (canvasHostRef.current && canvasHostRef.current.scrollTop !== 0) canvasHostRef.current.scrollTop = 0
        syncStageSizeRef.current()
        if (wasOpen && !keyboardOpen) {
          if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0)
          if (!touchSelectingRef.current) panControllerRef.current?.sync(true)
          managerRef.current?.refreshCanvas()
        }
        setMobileKeyboardOpen(keyboardOpen)
      },
      onScrollReset: () => {
        if (canvasHostRef.current && canvasHostRef.current.scrollTop !== 0) canvasHostRef.current.scrollTop = 0
      },
    })
  }, [syncFitFreezeAndStageLock])

  const lockedStageHeight =
    isMobileLayout || hasBottomPanelOpen || mobileKeyboardOpen ? (lockedStageSize?.height ?? null) : null

  useIsomorphicLayoutEffect(() => {
    const overlayOpen = hasBottomPanelOpen || mobileKeyboardOpen
    managerRef.current?.setFitFrozen(overlayOpen || selectMode)
    panControllerRef.current?.setActive(isMobileLayout || overlayOpen)
  }, [isMobileLayout, hasBottomPanelOpen, selectMode, mobileKeyboardOpen, terminal.id, compact])

  useEffect(() => {
    if ((isMobileLayout || hasBottomPanelOpen || mobileKeyboardOpen) && active && !touchSelectingRef.current) {
      panControllerRef.current?.sync(false)
    }
  }, [isMobileLayout, hasBottomPanelOpen, mobileKeyboardOpen, active, lockedStageHeight])

  const prevSignalRef = useRef({ kind: terminal.agentSignal.kind, unread: terminal.unreadAttention })
  useEffect(() => {
    const prev = prevSignalRef.current
    const currKind = terminal.agentSignal.kind
    const currUnread = terminal.unreadAttention
    prevSignalRef.current = { kind: currKind, unread: currUnread }
    if (currKind === 'needs_attention' && prev.kind !== 'needs_attention') {
      fireDesktopAlert(t(TERMINAL_COPY.notificationNeedsAttention), terminal.agentSignal.summary ?? terminal.title)
    } else if (currUnread && !prev.unread && (terminal.processState === 'running' || terminal.processState === 'exited')) {
      fireDesktopAlert(t(TERMINAL_COPY.notificationDone), terminal.agentSignal.summary ?? terminal.title)
    }
  }, [terminal.agentSignal.kind, terminal.agentSignal.summary, terminal.unreadAttention, terminal.processState, terminal.title, fireDesktopAlert, t])

  const runSearch = useCallback(
    (direction: 'next' | 'prev', query: string, incremental = false): void => {
      const mgr = managerRef.current
      if (!mgr || query === '') {
        mgr?.clearSearch()
        setSearchRegexError(false)
        setSearchMatch({ resultIndex: -1, resultCount: 0 })
        return
      }
      if (searchRegex) {
        try {
          new RegExp(query)
        } catch {
          setSearchRegexError(true)
          setSearchMatch({ resultIndex: -1, resultCount: 0 })
          mgr.clearSearch()
          return
        }
      }
      setSearchRegexError(false)
      const opts = { caseSensitive: searchCaseSensitive, regex: searchRegex, incremental }
      if (direction === 'prev') mgr.findPrevious(query, opts)
      else mgr.findNext(query, opts)
    },
    [searchCaseSensitive, searchRegex],
  )

  useEffect(() => { if (searchOpen) runSearch('next', searchQuery, true) }, [searchOpen, searchQuery, runSearch])
  useEffect(() => {
    if (searchOpen && searchInputRef.current) {
      searchInputRef.current.focus()
      searchInputRef.current.select()
    }
  }, [searchOpen])

  const handleReconnectNow = useCallback((): void => wsClientRef.current?.reconnectNow(), [])
  const handleOpenUrlDrawer = useCallback((): void => {
    setExtractedUrls(managerRef.current?.extractUrls() ?? [])
    setUrlDrawerOpen(true)
  }, [])

  const handleToggleNotifications = useCallback(async (): Promise<void> => {
    if (desktopNotifications) { setDesktopNotifications(false); return }
    if (!isDesktopNotificationSupported()) { ctx.notify(t(TERMINAL_COPY.notificationsUnsupported), 'warning'); return }
    if (Notification.permission === 'granted') { setDesktopNotifications(true); return }
    if (Notification.permission === 'denied') { ctx.notify(t(TERMINAL_COPY.notificationsDenied), 'warning'); return }
    try {
      if ((await Notification.requestPermission()) === 'granted') setDesktopNotifications(true)
      else ctx.notify(t(TERMINAL_COPY.notificationsDenied), 'warning')
    } catch {
      ctx.notify(t(TERMINAL_COPY.notificationsDenied), 'warning')
    }
  }, [desktopNotifications, setDesktopNotifications, ctx, t])

  const handleToggleKeybar = useCallback((): void => setKeybarVisibility(keybarChecked ? 'hide' : 'show'), [keybarChecked, setKeybarVisibility])
  const handleCycleThemeMode = useCallback((): void => setThemeMode((prev) => nextTerminalThemeMode(prev)), [setThemeMode])

  const handleScrollToBottom = useCallback((): void => {
    managerRef.current?.scrollToBottom()
    setScrollbackState({ scrolledUp: false, newLines: 0 })
    if (isMobileLayoutRef.current) mobilePanBus.resetToCursor('always')
    if (!latestRef.current.xtermNativeKeyboardDisabled) managerRef.current?.focus()
  }, [mobilePanBus])

  const handleInsertToSendBox = useCallback((text: string): void => {
    sendBoxInsertSeqRef.current += 1
    setPendingSendBoxInsert({ seq: sendBoxInsertSeqRef.current, text })
    setDesktopSendBoxOpen(true)
  }, [])

  const handleFocusTerminal = useCallback((): void => {
    if (!latestRef.current.xtermNativeKeyboardDisabled) managerRef.current?.focus()
  }, [])

  const blurMobileSendBoxIfFocused = useCallback((target: EventTarget | null): void => {
    if (mobileActivePanelRef.current !== 'sendbox' || typeof document === 'undefined') return
    const host = canvasHostRef.current
    const container = containerRef.current
    const isCanvasTap =
      target !== null && (target === host || (container !== null && (target === container || container.contains(target as Node))))
    if (!isCanvasTap) return
    const activeEl = document.activeElement as HTMLElement | null
    if (activeEl?.tagName === 'TEXTAREA' && activeEl.classList.contains('term-sendbox-textarea')) {
      activeEl.blur?.()
    }
  }, [])

  const handleSendMobileSequence = useCallback(
    (seq: string): void => {
      const cleaned = stripTerminalQueryResponses(seq)
      if (cleaned.length === 0) return
      if (wsClientRef.current?.isInputLocked) {
        if (!isNonKeyboardTerminalData(cleaned)) revealTransientStatusNow()
        return
      }
      if (!isNonKeyboardTerminalData(cleaned)) mobilePanBus.resetToCursor(resolvePanResetModeForInput(cleaned))
      wsClientRef.current?.sendData(cleaned)
    },
    [mobilePanBus, revealTransientStatusNow],
  )

  useEffect(() => {
    if (!controllerRef) return
    controllerRef.current = {
      toggleSendBox: handleToggleSendBox,
      insertToSendBox: handleInsertToSendBox,
      focusTerminal: handleFocusTerminal,
      openSearch: handleOpenSearch,
      closeSearch: handleCloseSearch,
      openUrlExtractor: handleOpenUrlDrawer,
      openSelectMode: handleOpenSelectMode,
      adjustFontSize: handleAdjustFontSize,
      resetFontSize: handleResetFontSize,
      redraw: handleRedraw,
      clearTerminal: handleClearTerminal,
      toggleNotifications: handleToggleNotifications,
      toggleKeybar: handleToggleKeybar,
      cycleThemeMode: handleCycleThemeMode,
      scrollToBottom: handleScrollToBottom,
      sendSequence: handleSendMobileSequence,
    }
    return () => { if (controllerRef) controllerRef.current = null }
  }, [
    controllerRef, handleToggleSendBox, handleInsertToSendBox, handleFocusTerminal, handleOpenSearch,
    handleCloseSearch, handleOpenUrlDrawer, handleOpenSelectMode, handleAdjustFontSize, handleResetFontSize,
    handleRedraw, handleClearTerminal, handleToggleNotifications, handleToggleKeybar, handleCycleThemeMode,
    handleScrollToBottom, handleSendMobileSequence,
  ])

  useEffect(() => {
    onViewportStateChange?.({
      desktopSendBoxOpen,
      searchOpen,
      fontSize,
      defaultFontSize,
      desktopNotifications,
      keybarVisibility,
      keybarChecked,
      themeMode,
    })
  }, [onViewportStateChange, desktopSendBoxOpen, searchOpen, fontSize, defaultFontSize, desktopNotifications, keybarVisibility, keybarChecked, themeMode])

  const handleAskHelmx = useCallback(
    (selectedText: string): void => {
      const trimmed = selectedText.trim()
      const excerpt = trimmed.length > 4000 ? trimmed.slice(-4000) : trimmed
      const ref: ContextReference = {
        provider: TERMINAL_PLUGIN_ID,
        id: terminal.id,
        label: terminal.title,
        hint: `${terminal.nodeId} · ${terminal.cwd}`,
        icon: 'terminal',
        target: buildTerminalScreenTarget({ id: terminal.id }),
      }
      const defaultProfile = profiles?.find((p) => p.id === 'assistant')?.id ?? profiles?.[0]?.id ?? 'assistant'
      ctx.openAgentStandby(defaultProfile, {
        split: true,
        references: [ref],
        ...(excerpt !== '' ? { appendText: `\`\`\`text\n${excerpt}\n\`\`\`\n\n` } : {}),
      })
      setSelectMode(false)
    },
    [ctx, profiles, terminal.id, terminal.title, terminal.nodeId, terminal.cwd],
  )

  const getXterm = useCallback(() => managerRef.current?.getTerminal() ?? null, [])

  const isNodeRestarting = connectionPhase === 'reconnecting' && statusReason === 'node_restarting'
  const isTerminalConnError = connectionPhase === 'error' || connectionPhase === 'closed'
  const inputLocked =
    connectionPhase === 'reconnecting' ||
    connectionPhase === 'connecting' ||
    connectionPhase === 'authenticating' ||
    isTerminalConnError ||
    terminal.processState === 'offline'
  const isGraceGatedTransientState =
    !isNodeRestarting &&
    !isTerminalConnError &&
    terminal.processState !== 'offline' &&
    (connectionPhase === 'connecting' || connectionPhase === 'authenticating' || connectionPhase === 'reconnecting')

  useEffect(() => {
    if (!isGraceGatedTransientState) { setTransientGraceElapsed(false); return }
    if (reconnectGraceMs <= 0) { setTransientGraceElapsed(true); return }
    const timer = setTimeout(() => setTransientGraceElapsed(true), reconnectGraceMs)
    return () => clearTimeout(timer)
  }, [isGraceGatedTransientState, reconnectGraceMs])

  const controlsDisabled = inputLocked && !(isGraceGatedTransientState && !transientGraceElapsed)

  const statusPill = useMemo((): ViewportStatusPillSpec | null => {
    if (terminal.processState === 'offline') {
      return { testId: 'terminal-offline-banner', kind: 'offline', tone: 'warn', indicator: 'dot', label: t(TERMINAL_COPY.offlineBanner), action: null }
    }
    if (isNodeRestarting) {
      return { testId: 'terminal-reconnecting-banner', kind: 'node-restarting', tone: 'warn', indicator: 'spinner', label: t(TERMINAL_COPY.nodeRestartingBanner), action: 'reconnect' }
    }
    if (isTerminalConnError) {
      return {
        testId: 'terminal-error-banner', kind: 'error', tone: 'err', indicator: 'dot',
        label: t(TERMINAL_COPY.connectionErrorBanner), ...(statusReason ? { tooltip: statusReason } : {}), action: 'reconnect',
      }
    }
    if (isGraceGatedTransientState && transientGraceElapsed) {
      if (reconnectFailures === 0 && (connectionPhase === 'connecting' || connectionPhase === 'authenticating' || statusReason === 'attaching')) {
        return { testId: 'terminal-connecting-banner', kind: 'connecting', tone: 'neutral', indicator: 'spinner', label: t(TERMINAL_COPY.connectingBanner), action: null }
      }
      const stalled = reconnectFailures >= RECONNECT_STALLED_ATTEMPTS
      return {
        testId: 'terminal-reconnecting-banner', kind: 'reconnecting',
        tone: stalled ? 'warn' : 'neutral', indicator: stalled ? 'dot' : 'spinner',
        label: stalled ? t(TERMINAL_COPY.reconnectStalledBanner) : t(TERMINAL_COPY.reconnectingBanner),
        action: 'reconnect',
      }
    }
    if (terminal.processState === 'exited' && exitedDismissedGen !== terminal.generation) {
      const exitSuffix = terminal.exitCode !== undefined && terminal.exitCode !== null ? ` (exit ${terminal.exitCode})` : ''
      return {
        testId: 'terminal-exited-banner', kind: 'exited', tone: 'neutral', indicator: 'dot',
        label: `${t(TERMINAL_COPY.exitedBanner)}${exitSuffix}`, action: onRestart ? 'restart' : null, dismissible: true,
      }
    }
    return null
  }, [terminal.processState, terminal.exitCode, terminal.generation, isNodeRestarting, isTerminalConnError, isGraceGatedTransientState, transientGraceElapsed, reconnectFailures, connectionPhase, statusReason, exitedDismissedGen, onRestart, t])

  const searchCountLabel = useMemo(() => {
    if (searchQuery === '') return ''
    if (searchRegexError) return t(TERMINAL_COPY.invalidRegex)
    if (searchMatch.resultCount > 0 && searchMatch.resultIndex >= 0) return `${searchMatch.resultIndex + 1} / ${searchMatch.resultCount}`
    return searchMatch.resultCount > 0 ? `${searchMatch.resultCount}` : t(TERMINAL_COPY.noMatches)
  }, [searchQuery, searchRegexError, searchMatch, t])

  return (
    <div
      ref={stageRef}
      className={`term-viewport-root${compact ? ' term-viewport-root--compact' : ''}`}
      data-testid="terminal-viewport"
      data-terminal-id={terminal.id}
      data-canvas-theme={effectiveTerminalTheme}
      data-input-locked={inputLocked ? 'true' : 'false'}
    >
      {shortcutsPinned ? (
        <DesktopMacroStrip
          disabled={controlsDisabled}
          activePresetId={terminal.presetId}
          preferencesOverride={preferences}
          onSendSequence={handleSendMobileSequence}
          onInsertToSendBox={handleInsertToSendBox}
          onOpenManager={onOpenShortcutsManager}
          onUnpin={onUnpinShortcuts}
        />
      ) : null}

      <div
        ref={canvasHostRef}
        className={`term-canvas-host${imageDragOver ? ' term-canvas-host--drag-over' : ''}`}
        data-activity-scroll="manual"
        onDragEnter={handleCanvasDragEnter}
        onDragOver={handleCanvasDragOver}
        onDragLeave={handleCanvasDragLeave}
        onDrop={handleCanvasDrop}
        onPointerDown={(e) => blurMobileSendBoxIfFocused(e.target)}
        onClick={(e) => blurMobileSendBoxIfFocused(e.target)}
      >
        <div
          ref={containerRef}
          className={`term-xterm-container${lockedStageHeight ? ' term-xterm-container--locked' : ''}${touchSelecting ? ' term-touch-selecting' : ''}`}
          style={lockedStageHeight ? { height: `${lockedStageHeight}px` } : undefined}
          data-testid="terminal-xterm-container"
          data-swipe-allow={!selectMode && !touchSelecting ? 'true' : undefined}
          onClick={() => { if (!xtermNativeKeyboardDisabled && !touchSelectingRef.current) managerRef.current?.focus() }}
        />

        {statusPill !== null && !selectMode ? (
          <ViewportStatusPill
            pill={statusPill}
            belowSearch={searchOpen}
            onReconnect={handleReconnectNow}
            onRestart={onRestart}
            onDismiss={() => setExitedDismissedGen(terminal.generation)}
          />
        ) : null}

        {searchOpen ? (
          <ViewportSearchPill
            inputRef={searchInputRef}
            query={searchQuery}
            countLabel={searchCountLabel}
            caseSensitive={searchCaseSensitive}
            regex={searchRegex}
            regexError={searchRegexError}
            match={searchMatch}
            onQueryChange={setSearchQuery}
            onToggleCase={() => setSearchCaseSensitive((p) => !p)}
            onToggleRegex={() => setSearchRegex((p) => !p)}
            onSearch={(dir) => runSearch(dir, searchQuery, false)}
            onClose={handleCloseSearch}
          />
        ) : null}

        <ViewportNoticePills
          uploadingImageCount={uploadingImageCount}
          imageDragOver={imageDragOver}
          selectMode={selectMode}
          touchSelecting={touchSelecting}
          copiedNotice={copiedNotice}
          belowSearch={searchOpen || statusPill !== null}
          scrollbackState={scrollbackState}
          desktopSendBoxOpen={desktopSendBoxOpen}
          hasMobileLink={pendingMobileLink !== null}
          onScrollToBottom={handleScrollToBottom}
        />

        {pendingMobileLink && !selectMode ? (
          <ViewportMobileLinkPill
            pillRef={mobileLinkPillRef}
            url={pendingMobileLink.url}
            isHttp={pendingMobileLinkMeta?.isHttp === true}
            forwardPort={pendingMobileLinkMeta?.forwardPort}
            forwarding={forwardingMobileLink}
            onCopy={() => {
              const targetUrl = pendingMobileLink.url
              setPendingMobileLink(null)
              void copyTextPreservingFocus(targetUrl).then((ok) => { if (ok) flashCopiedNotice() })
            }}
            onForward={() => void handleMobileLinkPortForward()}
            onDismiss={() => setPendingMobileLink(null)}
          />
        ) : null}

        {desktopSendBoxOpen && !selectMode ? (
          <SendBox
            mode="desktop"
            terminalId={terminal.id}
            disabled={inputLocked}
            onBlockedAttempt={revealTransientStatusNow}
            getXterm={getXterm}
            onSendSequence={handleSendMobileSequence}
            onClose={() => {
              setDesktopSendBoxOpen(false)
              if (!latestRef.current.xtermNativeKeyboardDisabled) managerRef.current?.focus()
            }}
            autoFocus
            pendingInsert={pendingSendBoxInsert}
            onUploadImages={uploadTerminalImages}
          />
        ) : null}

        {selectMode ? (
          <TextSelectionOverlay
            text={selectSnapshot}
            terminal={terminal}
            onClose={() => setSelectMode(false)}
            onExtractLinks={() => { setSelectMode(false); handleOpenUrlDrawer() }}
            onAskHelmx={handleAskHelmx}
          />
        ) : null}
      </div>

      <MobileControls
        disabled={controlsDisabled}
        sendDisabled={inputLocked}
        onBlockedAttempt={revealTransientStatusNow}
        visibility={keybarVisibility}
        osKeyboardOpen={mobileKeyboardOpen}
        terminalId={terminal.id}
        activePresetId={terminal.presetId}
        modifiers={modifiers}
        onModifiersChange={setModifiers}
        preferences={preferences}
        getXterm={getXterm}
        onPanelOpenChange={handleMobilePanelOpenChange}
        onActivePanelChange={handleMobileActivePanelChange}
        onSendSequence={handleSendMobileSequence}
        onOpenSelectMode={handleOpenSelectMode}
        onOpenToolbarManager={onOpenToolbarManager}
        onOpenKeybindingManager={onOpenShortcutsManager}
        onUploadImages={uploadTerminalImages}
      />

      <UrlExtractorDrawer
        open={urlDrawerOpen}
        inline={inlineDrawer}
        terminal={terminal}
        urls={extractedUrls}
        onClose={() => setUrlDrawerOpen(false)}
        onRefresh={() => setExtractedUrls(managerRef.current?.extractUrls() ?? [])}
      />
    </div>
  )
}
