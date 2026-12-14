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
import {
  isImeComposingEvent,
  useKeepAliveBoundary,
  usePersistedState,
  useScreenTabHost,
  type KeepAliveBoundaryHandle,
} from '@helmx/ui'
import {
  useHostProfiles,
  usePanelShortcut,
  usePluginContext,
  usePluginTranslator,
  usePlugins,
  useScreenParams,
  type HelmxPanel,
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
import { isTerminalElementVisible } from './parse-helpers.ts'
import {
  XtermManager,
  stripTerminalQueryResponses,
  type ScrollbackStateSnapshot,
  type SearchResultsSnapshot,
  type XtermAddonConstructors,
} from './xterm-manager.ts'
import {
  MOBILE_HEIGHT_SETTLE_MS,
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
  dataTransferHasFileDrag,
  extractDroppedFiles,
  formatAttachedPathsForTerminal,
  isLocalhostHostname,
  uploadTerminalAttachment,
  type ExtractedTerminalUrl,
} from './clipboard-links.ts'
import {
  INITIAL_MOBILE_MODIFIERS,
  applyMobileModifiersToInput,
  consumeOneShotModifiers,
  createKeybindingRunner,
  dispatchSendBoxText,
  hasActiveMobileModifier,
  syncXtermTextareaMobileLock,
  type KeybindingRunner,
  type MobileBottomPanel,
  type MobileModifierState,
  type TerminalKeybinding,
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
  toggleKeybar: () => void
  cycleThemeMode: () => void
  scrollToBottom: () => void
  sendSequence: (sequence: string) => void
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
  processOverride?: string | null
  onProcessOverrideChange?: (next: string | null) => void
  onUnpinShortcuts?: () => void
  onOpenShortcutsPopover?: () => void
  onOpenShortcutsManager?: () => void
  onOpenShortcutsCreate?: () => void
  onSaveDraftAsMacro?: (text: string, process?: string) => void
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
  processOverride = null,
  onProcessOverrideChange,
  onUnpinShortcuts,
  onOpenShortcutsPopover,
  onOpenShortcutsManager,
  onOpenShortcutsCreate,
  onSaveDraftAsMacro,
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
  const screenParams = useScreenParams()
  const fallbackPanel: HelmxPanel = screenParams?.isSplit === true ? 'split' : 'primary'
  const { active: screenActive } = useScreenTabHost()
  const effectiveActive = active && screenActive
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
  const [uploadingAttachmentCount, setUploadingAttachmentCount] = useState(0)
  const [fileDragOver, setFileDragOver] = useState(false)
  const fileDragDepthRef = useRef(0)
  const uploadAbortControllersRef = useRef<Set<AbortController>>(new Set())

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

  const keybarChecked = keybarVisibility === 'show' || (keybarVisibility === 'auto' && isMobileLayout)
  const baseXtermNativeKeyboardDisabled =
    !active || selectMode || (keybarChecked && mobileActivePanel !== 'none')
  const xtermNativeKeyboardDisabled = baseXtermNativeKeyboardDisabled || touchSelecting
  const isViewportVisible = active && pageVisible

  const latestRef = useRef({
    active,
    autoFocusBlocked,
    baseXtermNativeKeyboardDisabled,
    xtermNativeKeyboardDisabled,
    isViewportVisible,
    copyOnSelect,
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
    for (const controller of uploadAbortControllersRef.current) {
      controller.abort()
    }
    uploadAbortControllersRef.current.clear()
  }, [])

  const uploadTerminalAttachments = useCallback(
    async (files: readonly File[]): Promise<string[]> => {
      const targetTerminalId = latestRef.current.terminalId
      if (files.length === 0 || targetTerminalId === '') return []
      const controller = new AbortController()
      uploadAbortControllersRef.current.add(controller)
      let remaining = files.length
      setUploadingAttachmentCount((prev) => prev + files.length)
      const uploadedPaths: string[] = []
      try {
        for (const file of files) {
          if (controller.signal.aborted || latestRef.current.terminalId !== targetTerminalId) {
            break
          }
          try {
            const uploaded = await uploadTerminalAttachment(
              (p, init) => ctx.fetchRoute(p, init),
              targetTerminalId,
              file,
              controller.signal,
            )
            if (!controller.signal.aborted && latestRef.current.terminalId === targetTerminalId) {
              uploadedPaths.push(uploaded.path)
            }
          } catch (err) {
            if (controller.signal.aborted) break
            const rawMsg = err instanceof Error ? err.message : formatErrorMessage(err)
            const detail =
              rawMsg === 'attachment_too_large'
                ? latestRef.current.t(TERMINAL_COPY.attachmentUploadTooLarge)
                : rawMsg
            ctx.notify(`${latestRef.current.t(TERMINAL_COPY.attachmentUploadFailed)}: ${detail}`, 'error')
          } finally {
            remaining -= 1
            setUploadingAttachmentCount((prev) => Math.max(0, prev - 1))
          }
        }
      } finally {
        if (remaining > 0) {
          setUploadingAttachmentCount((prev) => Math.max(0, prev - remaining))
        }
        uploadAbortControllersRef.current.delete(controller)
      }
      if (controller.signal.aborted || latestRef.current.terminalId !== targetTerminalId) {
        return []
      }
      return uploadedPaths
    },
    [ctx],
  )

  const handlePasteFilesToTerminal = useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (wsClientRef.current?.isInputLocked) return
      const targetTerminalId = latestRef.current.terminalId
      const paths = await uploadTerminalAttachments(files)
      if (paths.length === 0 || latestRef.current.terminalId !== targetTerminalId) return
      const formatted = formatAttachedPathsForTerminal(paths)
      if (formatted.length === 0) return
      await dispatchSendBoxText({
        term: managerRef.current?.getTerminal() ?? null,
        text: formatted,
        submit: false,
        sendSequence: (seq) => wsClientRef.current?.sendData(seq),
      })
    },
    [uploadTerminalAttachments],
  )

  const handleCanvasDragEnter = useCallback((e: ReactDragEvent<HTMLDivElement>): void => {
    if (wsClientRef.current?.isInputLocked || !dataTransferHasFileDrag(e.dataTransfer)) return
    e.preventDefault()
    fileDragDepthRef.current += 1
    setFileDragOver(true)
  }, [])

  const handleCanvasDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (wsClientRef.current?.isInputLocked || !dataTransferHasFileDrag(e.dataTransfer)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!fileDragOver) setFileDragOver(true)
    },
    [fileDragOver],
  )

  const handleCanvasDragLeave = useCallback((): void => {
    fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1)
    if (fileDragDepthRef.current === 0) setFileDragOver(false)
  }, [])

  const handleCanvasDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      fileDragDepthRef.current = 0
      setFileDragOver(false)
      if (wsClientRef.current?.isInputLocked) return
      const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer)
      if (files.length === 0 && skippedDirectories.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      if (skippedDirectories.length > 0) {
        ctx.notify(latestRef.current.t(TERMINAL_COPY.attachmentDirectoryUnsupported), 'warning')
      }
      if (files.length > 0) {
        void handlePasteFilesToTerminal(files)
      }
    },
    [ctx, handlePasteFilesToTerminal],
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
    managerRef.current?.resetRenderer()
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
    handlePasteFilesToTerminal,
    revealTransientStatusNow,
  })
  actionsRef.current = {
    handleAdjustFontSize,
    handleResetFontSize,
    handleToggleSendBox,
    handleClearTerminal,
    handlePasteFilesToTerminal,
    revealTransientStatusNow,
  }

  useEffect(() => {
    if (!effectiveActive || !pendingMobileLink || typeof document === 'undefined' || typeof window === 'undefined') return
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || isImeComposingEvent(e)) return
      if (!isTerminalElementVisible(mobileLinkPillRef.current)) return
      if (e.key === 'Escape') { e.preventDefault(); setPendingMobileLink(null) }
    }
    const handleOutside = (e: Event): void => {
      const pill = mobileLinkPillRef.current
      if (!isTerminalElementVisible(pill)) return
      if (pill && e.target && pill.contains(e.target as Node)) return
      setPendingMobileLink(null)
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): dismiss floating mobile link confirmation pill on Esc while focus stays in xterm (gated by effectiveActive/visibility/IME)
    window.addEventListener('keydown', handleKeyDown)
    document.addEventListener('pointerdown', handleOutside)
    document.addEventListener('mousedown', handleOutside)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.removeEventListener('pointerdown', handleOutside)
      document.removeEventListener('mousedown', handleOutside)
    }
  }, [effectiveActive, pendingMobileLink])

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
        if (finalData === '\x1a' && latestRef.current.terminalPresetId !== 'shell') {
          finalData = '\x1f'
        }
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
      onPasteFiles: (files) => void actionsRef.current.handlePasteFilesToTerminal(files),
      isAgentTerminal: () => latestRef.current.terminalPresetId !== 'shell',
      onAgentCtrlVInsecureHint: () => ctx.notify(latestRef.current.t(TERMINAL_COPY.pasteAgentCtrlVInsecureHint), 'warning'),
      onAgentUndo: () => {
        if (wsClient.isInputLocked) {
          actionsRef.current.revealTransientStatusNow()
          return
        }
        wsClient.sendData('\x1f')
      },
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
  }, [xtermNativeKeyboardDisabled, mobileActivePanel, keybarChecked, terminal.id, compact])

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
    const isMobile = isMobileLayoutRef.current
    const panelOpen = mobilePanelLockedRef.current || mobileActivePanelRef.current !== 'none'
    const osKeyboardOpen = mobileKeyboardOpenRef.current || Boolean(stageRef.current?.hasAttribute('data-keyboard-visible'))
    const transientOverlayOpen = mobilePanelLockedRef.current || osKeyboardOpen
    const overlayOpen = panelOpen || osKeyboardOpen
    // On mobile, SendBox is a persistent input bar whose locked stage height prevents shrinkage;
    // freeze xterm fitting only for transient tall overlays (OS keyboard, bottom deck) or select mode
    // so recovering full rows after keyboard dismiss is never blocked while SendBox stays open.
    // On desktop cold-mount before an unlocked height baseline exists, also avoid freezing initial fit.
    const freezeFit =
      (isMobile || lockedStageSizeRef.current === null ? transientOverlayOpen : overlayOpen) ||
      selectModeRef.current
    managerRef.current?.setFitFrozen(freezeFit)
    panControllerRef.current?.setActive(isMobile || overlayOpen)
    if (overlayOpen && lockedStageSizeRef.current === null) {
      const baseline = lastUnlockedStageSizeRef.current
      if (baseline !== null) {
        lockedStageSizeRef.current = baseline
        setLockedStageSize(baseline)
      }
    } else if (!overlayOpen && !isMobile && lockedStageSizeRef.current !== null) {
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
      const isTransientOverlayOpen = mobilePanelLockedRef.current || osKeyboardOpen
      const isBottomOverlayOpen = isTransientOverlayOpen || mobileActivePanelRef.current !== 'none'
      if (!isBottomOverlayOpen) lastUnlockedStageSizeRef.current = { width, height }

      if (isMobileLayoutRef.current) {
        if (lockedStageSizeRef.current === null && isTransientOverlayOpen) {
          mobilePanBus.setVisibleHeight(height)
          return
        }
        const next = resolveNextLockedStageSize(lockedStageSizeRef.current, {
          width,
          height,
          isKeyboardOpen: isTransientOverlayOpen,
          allowShrinkForLayoutChange: false,
        })
        if (next !== lockedStageSizeRef.current) {
          lockedStageSizeRef.current = next
          setLockedStageSize(next)
        }
        mobilePanBus.setVisibleHeight(height)
        const lockedH = lockedStageSizeRef.current?.height ?? 0
        if (!isTransientOverlayOpen && lockedH > 0 && height >= lockedH) {
          if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0)
          managerRef.current?.refreshCanvas()
        }
        return
      }

      if (isBottomOverlayOpen) {
        const base = lockedStageSizeRef.current ?? lastUnlockedStageSizeRef.current
        const next = base
          ? resolveNextLockedStageSize(base, { width, height, isKeyboardOpen: true, allowShrinkForLayoutChange: false })
          : null
        if (next !== null && next !== lockedStageSizeRef.current) {
          lockedStageSizeRef.current = next
          setLockedStageSize(next)
        }
        mobilePanBus.setVisibleHeight(height)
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
    let keyboardCloseSettleTimer: ReturnType<typeof setTimeout> | null = null
    const clearKeyboardCloseSettleTimer = (): void => {
      if (keyboardCloseSettleTimer !== null) {
        clearTimeout(keyboardCloseSettleTimer)
        keyboardCloseSettleTimer = null
      }
    }

    const detach = attachVisualViewportSync(el, {
      onResize: ({ keyboardOpen }) => {
        const wasOpen = mobileKeyboardOpenRef.current
        mobileKeyboardOpenRef.current = keyboardOpen
        if (keyboardOpen) clearKeyboardCloseSettleTimer()
        syncFitFreezeAndStageLock()
        if (canvasHostRef.current && canvasHostRef.current.scrollTop !== 0) canvasHostRef.current.scrollTop = 0
        syncStageSizeRef.current()
        if (wasOpen && !keyboardOpen) {
          if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0)
          if (!touchSelectingRef.current) {
            panControllerRef.current?.onPanEnd()
            panControllerRef.current?.reset('always')
          }
          managerRef.current?.refreshCanvas()
          clearKeyboardCloseSettleTimer()
          // Reconcile once after Android/iOS keyboard slide-down & `100dvh` reflow settle.
          keyboardCloseSettleTimer = setTimeout(() => {
            keyboardCloseSettleTimer = null
            if (mobileKeyboardOpenRef.current) return
            if (canvasHostRef.current && canvasHostRef.current.scrollTop !== 0) canvasHostRef.current.scrollTop = 0
            syncStageSizeRef.current()
            if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0)
            if (!touchSelectingRef.current) panControllerRef.current?.sync(true)
            if (!mobilePanelLockedRef.current && !selectModeRef.current) {
              managerRef.current?.fitIfVisible(false, true)
            }
            managerRef.current?.refreshCanvas()
          }, MOBILE_HEIGHT_SETTLE_MS)
        }
        setMobileKeyboardOpen(keyboardOpen)
      },
      onScrollReset: () => {
        if (canvasHostRef.current && canvasHostRef.current.scrollTop !== 0) canvasHostRef.current.scrollTop = 0
      },
    })

    return () => {
      clearKeyboardCloseSettleTimer()
      detach()
    }
  }, [syncFitFreezeAndStageLock])

  const lockedStageHeight =
    isMobileLayout || hasBottomPanelOpen || mobileKeyboardOpen ? (lockedStageSize?.height ?? null) : null

  useIsomorphicLayoutEffect(() => {
    const transientOverlayOpen = mobilePanelLocked || mobileKeyboardOpen
    const overlayOpen = hasBottomPanelOpen || mobileKeyboardOpen
    managerRef.current?.setFitFrozen(
      (isMobileLayout || lockedStageSize === null ? transientOverlayOpen : overlayOpen) || selectMode,
    )
    panControllerRef.current?.setActive(isMobileLayout || overlayOpen)
  }, [isMobileLayout, lockedStageSize, mobilePanelLocked, hasBottomPanelOpen, selectMode, mobileKeyboardOpen, terminal.id, compact])

  useEffect(() => {
    if (!active) return
    if ((isMobileLayout || hasBottomPanelOpen || mobileKeyboardOpen) && !touchSelectingRef.current) {
      panControllerRef.current?.sync(false)
    }
    if (
      lockedStageHeight !== null &&
      !mobileKeyboardOpen &&
      !mobilePanelLocked &&
      !selectMode &&
      (isMobileLayout || !hasBottomPanelOpen)
    ) {
      managerRef.current?.scheduleFit(false)
    }
  }, [isMobileLayout, mobilePanelLocked, hasBottomPanelOpen, mobileKeyboardOpen, selectMode, active, lockedStageHeight])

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

  const handleConsumePendingSendBoxInsert = useCallback((seq: number): void => {
    setPendingSendBoxInsert((prev) => (prev?.seq === seq ? null : prev))
  }, [])

  const handleFocusTerminal = useCallback((): void => {
    if (!latestRef.current.xtermNativeKeyboardDisabled) managerRef.current?.focus()
  }, [])

  usePanelShortcut(
    stageRef,
    'focus-composer',
    () => {
      if (
        !effectiveActive ||
        autoFocusBlocked ||
        urlDrawerOpen ||
        selectMode ||
        xtermNativeKeyboardDisabled
      ) {
        return false
      }
      if (!isTerminalElementVisible(stageRef.current)) return false
      const manager = managerRef.current
      if (manager === null) return false
      manager.focus()
      return true
    },
    fallbackPanel,
  )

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
      const payload = cleaned === '\x1a' && latestRef.current.terminalPresetId !== 'shell' ? '\x1f' : cleaned
      if (wsClientRef.current?.isInputLocked) {
        if (!isNonKeyboardTerminalData(payload)) revealTransientStatusNow()
        return
      }
      if (!isNonKeyboardTerminalData(payload)) mobilePanBus.resetToCursor(resolvePanResetModeForInput(payload))
      wsClientRef.current?.sendData(payload)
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
      toggleKeybar: handleToggleKeybar,
      cycleThemeMode: handleCycleThemeMode,
      scrollToBottom: handleScrollToBottom,
      sendSequence: handleSendMobileSequence,
    }
    return () => { if (controllerRef) controllerRef.current = null }
  }, [
    controllerRef, handleToggleSendBox, handleInsertToSendBox, handleFocusTerminal, handleOpenSearch,
    handleCloseSearch, handleOpenUrlDrawer, handleOpenSelectMode, handleAdjustFontSize, handleResetFontSize,
    handleRedraw, handleClearTerminal, handleToggleKeybar, handleCycleThemeMode,
    handleScrollToBottom, handleSendMobileSequence,
  ])

  useEffect(() => {
    onViewportStateChange?.({
      desktopSendBoxOpen,
      searchOpen,
      fontSize,
      defaultFontSize,
      keybarVisibility,
      keybarChecked,
      themeMode,
    })
  }, [onViewportStateChange, desktopSendBoxOpen, searchOpen, fontSize, defaultFontSize, keybarVisibility, keybarChecked, themeMode])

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

  const sendMobileSequenceRef = useRef(handleSendMobileSequence)
  sendMobileSequenceRef.current = handleSendMobileSequence
  const desktopKeybindingRunnerRef = useRef<KeybindingRunner | null>(null)
  if (desktopKeybindingRunnerRef.current === null) {
    desktopKeybindingRunnerRef.current = createKeybindingRunner((seq) => sendMobileSequenceRef.current(seq))
  }
  useEffect(() => () => desktopKeybindingRunnerRef.current?.cancel(), [])
  useEffect(() => {
    if (inputLocked) desktopKeybindingRunnerRef.current?.cancel()
  }, [inputLocked])

  const handleRunDesktopKeybinding = useCallback(
    (binding: TerminalKeybinding): void => {
      if (inputLocked) {
        revealTransientStatusNow()
        return
      }
      void desktopKeybindingRunnerRef.current?.run(binding)
    },
    [inputLocked, revealTransientStatusNow],
  )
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
          activeProcess={terminal.activeProcess}
          foregroundCommand={terminal.foregroundCommand}
          processOverride={processOverride}
          preferencesOverride={preferences}
          onSendSequence={handleSendMobileSequence}
          onInsertToSendBox={handleInsertToSendBox}
          onOpenProcessSwitcher={onOpenShortcutsPopover}
          onOpenManager={onOpenShortcutsManager}
          onUnpin={onUnpinShortcuts}
        />
      ) : null}

      <div
        ref={canvasHostRef}
        className={`term-canvas-host${fileDragOver ? ' term-canvas-host--drag-over' : ''}`}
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
          uploadingAttachmentCount={uploadingAttachmentCount}
          fileDragOver={fileDragOver}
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
            nodeId={terminal.nodeId}
            activePresetId={terminal.presetId}
            activeProcess={terminal.activeProcess}
            foregroundCommand={terminal.foregroundCommand}
            processOverride={processOverride}
            preferencesOverride={preferences}
            disabled={inputLocked}
            onBlockedAttempt={revealTransientStatusNow}
            getXterm={getXterm}
            onSendSequence={handleSendMobileSequence}
            onRunKeybinding={handleRunDesktopKeybinding}
            onOpenShortcutsManager={onOpenShortcutsManager}
            onSaveDraftAsMacro={onSaveDraftAsMacro}
            onClose={() => {
              setDesktopSendBoxOpen(false)
              if (!latestRef.current.xtermNativeKeyboardDisabled) managerRef.current?.focus()
            }}
            autoFocus
            pendingInsert={pendingSendBoxInsert}
            onConsumePendingInsert={handleConsumePendingSendBoxInsert}
            onUploadAttachments={uploadTerminalAttachments}
          />
        ) : null}

        {selectMode ? (
          <TextSelectionOverlay
            text={selectSnapshot}
            terminal={terminal}
            active={effectiveActive}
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
        isVisible={keybarChecked}
        defaultSendBoxOpen={isMobileLayout}
        osKeyboardOpen={mobileKeyboardOpen}
        terminalId={terminal.id}
        nodeId={terminal.nodeId}
        activePresetId={terminal.presetId}
        activeProcess={terminal.activeProcess}
        foregroundCommand={terminal.foregroundCommand}
        processOverride={processOverride}
        onProcessOverrideChange={onProcessOverrideChange}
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
        onOpenKeybindingCreate={onOpenShortcutsCreate}
        onSaveDraftAsMacro={onSaveDraftAsMacro}
        onUploadAttachments={uploadTerminalAttachments}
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
