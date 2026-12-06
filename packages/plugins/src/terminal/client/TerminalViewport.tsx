/**
 * Interactive Terminal Viewport (`TerminalViewport`), unified `...` `<DropdownMenu>`
 * (`TerminalMoreMenu`), and native HTML `<pre>` Text Selection Overlay:
 * - Zero duplicate header chrome (NO `.term-viewport-bar`; primary `screen.tsx` and
 *   right-stage `workbench.tsx` each own a single unified header bar);
 * - Zero-footprint floating overlays inside the canvas (frosted top-right Search Pill,
 *   auto-fading Copied Pill, bottom-right Scroll-to-Bottom Pill only when scrolled up,
 *   and zero-reflow floating desktop Composer-grade `SendBox`);
 * - Mounts xterm.js INSIDE the plugin root (zero `document.body` offscreen DOM);
 * - Enforces `active && !fitFrozen && width > 0 && height > 0` ResizeObserver guard via `XtermManager`;
 * - Syncs Quiet Surface light/dark CSS tokens with ±3 WebGL atlas isolation and public `clearTextureAtlas()`;
 * - Complete clipboard suite, URL Extractor `<DetailDrawer>`, opt-in Desktop Notifications,
 *   touch inertia scrolling, 380ms long-press selection trigger, 2-finger pinch zoom, and
 *   GPU `translate3d` mobile viewport pan while mobile soft keyboard is open (`fitFrozen`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import {
  Button,
  Callout,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  SearchBox,
  usePersistedState,
} from '@helmx/ui'
import {
  useHostProfiles,
  usePluginContext,
  usePluginLocale,
  usePluginTranslator,
} from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  TERMINAL_DEFAULT_FONT_SIZE,
  TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MIN_FONT_SIZE,
  TERMINAL_PLUGIN_ID,
  buildTerminalScreenTarget,
  parsePersistedBoolean,
  parsePersistedCanvasTheme,
  parsePersistedFontSize,
  parsePersistedKeybarVisibility,
  resolveTerminalStatusPresentation,
  type KeybarVisibilityOverride,
  type TerminalCanvasThemeMode,
  type TerminalConnectionPhase,
  type TerminalListItem,
  type TerminalRuntimeDetail,
} from './types.ts'
import {
  TerminalWsClient,
  type TerminalWsClientOptions,
} from './ws-client.ts'
import {
  XtermManager,
  type SearchResultsSnapshot,
  type XtermAddonConstructors,
} from './xterm-manager.ts'
import {
  applyCtrlModifier,
  attachMobileViewportPan,
  attachTouchInertiaScroll,
  attachVisualViewportSync,
  type MobileViewportPanController,
} from './mobile-helpers.ts'
import {
  copyTextPreservingFocus,
  dispatchDesktopNotification,
  isDesktopNotificationSupported,
  type ExtractedTerminalUrl,
} from './clipboard-links.ts'
import type { CtrlModifierMode } from './keybindings.ts'
import { MobileControls } from './MobileControls.tsx'
import { SendBox } from './SendBox.tsx'
import { UrlExtractorDrawer } from './UrlExtractorDrawer.tsx'

export interface TerminalViewportUiState {
  desktopSendBoxOpen: boolean
  searchOpen: boolean
  fontSize: number
  desktopNotifications: boolean
  keybarVisibility: KeybarVisibilityOverride
  keybarChecked: boolean
  canvasTheme: TerminalCanvasThemeMode
}

export interface TerminalViewportController {
  toggleSendBox: () => void
  openSearch: () => void
  closeSearch: () => void
  openUrlExtractor: () => void
  openSelectMode: () => void
  adjustFontSize: (delta: number) => void
  resetFontSize: () => void
  redraw: () => void
  toggleNotifications: () => Promise<void>
  toggleKeybar: () => void
  toggleCanvasTheme: () => void
  scrollToBottom: () => void
}

function detectMobileKeybarDefault(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return (
      window.matchMedia('(max-width: 860px)').matches ||
      window.matchMedia('(pointer: coarse)').matches
    )
  } catch {
    return false
  }
}

export interface TerminalMoreMenuProps {
  terminal?: TerminalListItem
  viewportState: TerminalViewportUiState
  controllerRef: RefObject<TerminalViewportController | null>
  inline?: boolean
  onOpenPresets?: () => void
  onOpenFullScreen?: () => void
  onRestart?: () => void
  onRequestClose?: () => void
}

export function TerminalMoreMenu({
  terminal,
  viewportState,
  controllerRef,
  inline,
  onOpenPresets,
  onOpenFullScreen,
  onRestart,
  onRequestClose,
}: TerminalMoreMenuProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()

  const status = useMemo(
    () => (terminal ? resolveTerminalStatusPresentation(terminal, locale) : null),
    [terminal, locale],
  )

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IconButton
          variant="ghost"
          size="sm"
          icon="more-horizontal"
          label={t(TERMINAL_COPY.moreActions)}
          data-testid="terminal-more-menu-trigger"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        portalled
        inline={inline}
        className="term-more-menu"
        data-testid="terminal-more-menu"
      >
        {terminal ? (
          <>
            <DropdownMenuLabel
              className="term-more-menu-meta"
              title={`${terminal.nodeId} · ${terminal.cwd}`}
            >
              <span className="term-more-menu-path mono">
                {terminal.nodeId} · {terminal.cwd}
              </span>
              {status !== null && status.tone !== null ? (
                <span className="term-more-menu-status">
                  {status.badgeLabel ?? status.tooltip}
                </span>
              ) : null}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              icon="search"
              shortcut="Cmd+F"
              onSelect={() => controllerRef.current?.openSearch()}
            >
              {t(TERMINAL_COPY.search)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="globe"
              onSelect={() => controllerRef.current?.openUrlExtractor()}
            >
              {t(TERMINAL_COPY.extractLinks)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="copy"
              onSelect={() => controllerRef.current?.openSelectMode()}
            >
              {t(TERMINAL_COPY.selectText)}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              icon="zoom-in"
              trailing={`${viewportState.fontSize}px`}
              disabled={viewportState.fontSize >= TERMINAL_MAX_FONT_SIZE}
              onSelect={() => controllerRef.current?.adjustFontSize(1)}
            >
              {t(TERMINAL_COPY.fontSizeIncrease)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="zoom-out"
              disabled={viewportState.fontSize <= TERMINAL_MIN_FONT_SIZE}
              onSelect={() => controllerRef.current?.adjustFontSize(-1)}
            >
              {t(TERMINAL_COPY.fontSizeDecrease)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="rotate-ccw"
              trailing={`${TERMINAL_DEFAULT_FONT_SIZE}px`}
              disabled={viewportState.fontSize === TERMINAL_DEFAULT_FONT_SIZE}
              onSelect={() => controllerRef.current?.resetFontSize()}
            >
              {t(TERMINAL_COPY.fontSizeReset)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="refresh-cw"
              onSelect={() => controllerRef.current?.redraw()}
            >
              {t(TERMINAL_COPY.redraw)}
            </DropdownMenuItem>
            {onOpenPresets ? (
              <DropdownMenuItem icon="sliders" onSelect={onOpenPresets}>
                {t(TERMINAL_COPY.managePresets)}
              </DropdownMenuItem>
            ) : null}
            {onOpenFullScreen ? (
              <DropdownMenuItem icon="external-link" onSelect={onOpenFullScreen}>
                {t(TERMINAL_COPY.openFullScreen)}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              icon={viewportState.desktopNotifications ? 'bell' : 'bell-off'}
              checked={viewportState.desktopNotifications}
              onSelect={() => void controllerRef.current?.toggleNotifications()}
            >
              {t(TERMINAL_COPY.desktopNotifications)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="keyboard"
              checked={viewportState.keybarChecked}
              onSelect={() => controllerRef.current?.toggleKeybar()}
            >
              {t(TERMINAL_COPY.showBottomKeybar)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="moon"
              checked={viewportState.canvasTheme === 'dark'}
              onSelect={() => controllerRef.current?.toggleCanvasTheme()}
            >
              {t(TERMINAL_COPY.alwaysDarkCanvas)}
            </DropdownMenuItem>
            {onRestart || onRequestClose ? <DropdownMenuSeparator /> : null}
            {onRestart ? (
              <DropdownMenuItem icon="rotate-cw" onSelect={onRestart}>
                {t(TERMINAL_COPY.restart)}
              </DropdownMenuItem>
            ) : null}
            {onRequestClose ? (
              <DropdownMenuItem icon="trash-2" danger onSelect={onRequestClose}>
                {t(TERMINAL_COPY.closeTerminal)}
              </DropdownMenuItem>
            ) : null}
          </>
        ) : onOpenPresets ? (
          <DropdownMenuItem icon="sliders" onSelect={onOpenPresets}>
            {t(TERMINAL_COPY.managePresets)}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export interface TextSelectionOverlayProps {
  text: string
  terminal: TerminalListItem
  onClose: () => void
  onAskHelmx: (selectedText: string) => void
}

export function TextSelectionOverlay({
  text,
  terminal,
  onClose,
  onAskHelmx,
}: TextSelectionOverlayProps): ReactNode {
  const t = usePluginTranslator()
  const preRef = useRef<HTMLPreElement | null>(null)
  const [copied, setCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const el = preRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [text])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const readSelectedOrFallback = (): string => {
    const rawSelection = typeof window !== 'undefined' ? window.getSelection()?.toString() : ''
    if (rawSelection && rawSelection.trim().length > 0) return rawSelection
    return text
  }

  const handleSelectAll = (): void => {
    const el = preRef.current
    if (!el || typeof document === 'undefined' || typeof window === 'undefined') return
    const range = document.createRange()
    range.selectNodeContents(el)
    const sel = window.getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  }

  const handleCopy = async (): Promise<void> => {
    const content = readSelectedOrFallback()
    const ok = await copyTextPreservingFocus(content)
    if (ok) {
      setCopied(true)
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null
        setCopied(false)
      }, 2000)
    }
  }

  const handleAsk = (): void => {
    const content = readSelectedOrFallback()
    onAskHelmx(content)
  }

  return (
    <div
      className="term-select-overlay"
      role="region"
      aria-label={t(TERMINAL_COPY.selectOverlayTitle)}
      data-testid="terminal-select-overlay"
      data-terminal-id={terminal.id}
    >
      <div className="term-select-overlay-bar">
        <div className="term-select-overlay-title">
          <span>{t(TERMINAL_COPY.selectOverlayTitle)}</span>
          <span className="term-select-overlay-hint">{t(TERMINAL_COPY.selectOverlayHint)}</span>
        </div>
        <div className="term-select-overlay-actions">
          <Button
            variant="secondary"
            size="sm"
            onPointerDown={(e) => e.preventDefault()}
            onClick={handleSelectAll}
          >
            {t(TERMINAL_COPY.selectAll)}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={copied ? 'check' : 'copy'}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => void handleCopy()}
          >
            {copied ? t(TERMINAL_COPY.copied) : t(TERMINAL_COPY.copy)}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="sparkles"
            onPointerDown={(e) => e.preventDefault()}
            onClick={handleAsk}
          >
            {t(TERMINAL_COPY.askHelmx)}
          </Button>
          <IconButton
            variant="ghost"
            size="sm"
            icon="x"
            label={t(TERMINAL_COPY.exitSelectMode)}
            onClick={onClose}
          />
        </div>
      </div>
      <pre ref={preRef} className="term-select-overlay-pre">
        {text !== '' ? text : t(TERMINAL_COPY.emptyOutput)}
      </pre>
    </div>
  )
}

export interface TerminalViewportProps {
  terminal: TerminalListItem
  /** Whether this viewport is currently visible/active (gates WebGL lease & ResizeObserver). */
  active: boolean
  /** Compact mode for right-stage WorkbenchPanel. */
  compact?: boolean
  /** Render drawers inline (SSR / Happy-DOM tests). */
  inlineDrawer?: boolean
  /** Optional imperative handle ref for parent topbar/menu controls. */
  controllerRef?: RefObject<TerminalViewportController | null>
  /** Notifies parent topbar whenever viewport UI state (SendBox/font/notifications/keybar) changes. */
  onViewportStateChange?: (state: TerminalViewportUiState) => void
  onRuntimeUpdate?: (detail: TerminalRuntimeDetail) => void
  onRestart?: () => void
  /** Injectable test overrides for WS client & xterm constructors. */
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

export function TerminalViewport({
  terminal,
  active,
  compact = false,
  inlineDrawer,
  controllerRef,
  onViewportStateChange,
  onRuntimeUpdate,
  onRestart,
  wsOptionsOverride,
  xtermCtors,
}: TerminalViewportProps): ReactNode {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const profiles = useHostProfiles()

  const [fontSize, setFontSize] = usePersistedState<number>(
    'terminal-font-size',
    TERMINAL_DEFAULT_FONT_SIZE,
    {
      tier: 'local',
      parse: parsePersistedFontSize,
    },
  )
  const [copyOnSelect] = usePersistedState<boolean>('copy-on-select', true, {
    tier: 'local',
    parse: parsePersistedBoolean,
  })
  const [desktopNotifications, setDesktopNotifications] = usePersistedState<boolean>(
    'desktop-notifications',
    false,
    {
      tier: 'local',
      parse: parsePersistedBoolean,
    },
  )
  const [keybarVisibility, setKeybarVisibility] = usePersistedState<KeybarVisibilityOverride>(
    'terminal-keybar-visibility',
    'auto',
    {
      tier: 'local',
      parse: parsePersistedKeybarVisibility,
    },
  )
  const [canvasTheme, setCanvasTheme] = usePersistedState<TerminalCanvasThemeMode>(
    'terminal-canvas-theme',
    'follow',
    {
      tier: 'local',
      parse: parsePersistedCanvasTheme,
    },
  )

  const effectiveTerminalTheme: 'light' | 'dark' =
    canvasTheme === 'dark' ? 'dark' : ctx.theme

  const [connectionPhase, setConnectionPhase] = useState<TerminalConnectionPhase>('connecting')
  const [statusReason, setStatusReason] = useState<string | undefined>(undefined)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false)
  const [searchRegex, setSearchRegex] = useState(false)
  const [searchRegexError, setSearchRegexError] = useState(false)
  const [searchMatch, setSearchMatch] = useState<SearchResultsSnapshot>({
    resultIndex: -1,
    resultCount: 0,
  })
  const [selectMode, setSelectMode] = useState(false)
  const [selectSnapshot, setSelectSnapshot] = useState('')
  const [urlDrawerOpen, setUrlDrawerOpen] = useState(false)
  const [extractedUrls, setExtractedUrls] = useState<ExtractedTerminalUrl[]>([])
  const [copiedNotice, setCopiedNotice] = useState(false)
  const [isAtBottom, setIsAtBottom] = useState(true)
  const [ctrlMode, setCtrlMode] = useState<CtrlModifierMode>('off')
  const [desktopSendBoxOpen, setDesktopSendBoxOpen] = useState(false)
  const [mobileKeyboardOpen, setMobileKeyboardOpen] = useState(false)
  const [mobilePanelLocked, setMobilePanelLocked] = useState(false)
  const [pageVisible, setPageVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible',
  )

  const stageRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const managerRef = useRef<XtermManager | null>(null)
  const wsClientRef = useRef<TerminalWsClient | null>(null)
  const panControllerRef = useRef<MobileViewportPanController | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusedRef = useRef(false)
  const ctrlModeRef = useRef<CtrlModifierMode>(ctrlMode)
  ctrlModeRef.current = ctrlMode
  const selectModeRef = useRef(selectMode)
  selectModeRef.current = selectMode
  const copyOnSelectRef = useRef(copyOnSelect)
  copyOnSelectRef.current = copyOnSelect
  const desktopNotificationsRef = useRef(desktopNotifications)
  desktopNotificationsRef.current = desktopNotifications
  const onRuntimeUpdateRef = useRef(onRuntimeUpdate)
  onRuntimeUpdateRef.current = onRuntimeUpdate
  const activeRef = useRef(active)
  activeRef.current = active
  const terminalTitleRef = useRef(terminal.title)
  terminalTitleRef.current = terminal.title
  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize
  const effectiveTerminalThemeRef = useRef(effectiveTerminalTheme)
  effectiveTerminalThemeRef.current = effectiveTerminalTheme
  const tRef = useRef(t)
  tRef.current = t

  const keybarChecked =
    keybarVisibility === 'show'
      ? true
      : keybarVisibility === 'hide'
        ? false
        : detectMobileKeybarDefault()

  const flashCopiedNotice = useCallback((): void => {
    setCopiedNotice(true)
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null
      setCopiedNotice(false)
    }, 1500)
  }, [])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [])

  const isViewportVisible = active && pageVisible
  const isViewportVisibleRef = useRef(isViewportVisible)
  isViewportVisibleRef.current = isViewportVisible

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    const onVisibilityChange = (): void => {
      setPageVisible(document.visibilityState === 'visible')
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  const isForegroundFocused = useCallback((): boolean => {
    const docVisible =
      typeof document === 'undefined' ? true : document.visibilityState === 'visible'
    return docVisible && activeRef.current
  }, [])

  const fireDesktopAlert = useCallback(
    (title: string, body: string): void => {
      dispatchDesktopNotification({
        enabled: desktopNotificationsRef.current,
        terminalTitle: terminalTitleRef.current,
        title,
        body,
        isForegroundFocused: isForegroundFocused(),
        onSelect: () => {
          ctx.openScreen(buildTerminalScreenTarget({ id: terminal.id }))
        },
      })
    },
    [ctx, terminal.id, isForegroundFocused],
  )

  const handleAdjustFontSize = useCallback(
    (delta: number): void => {
      const next = Math.max(
        TERMINAL_MIN_FONT_SIZE,
        Math.min(TERMINAL_MAX_FONT_SIZE, fontSizeRef.current + delta),
      )
      setFontSize(next)
    },
    [setFontSize],
  )

  const handleResetFontSize = useCallback((): void => {
    setFontSize(TERMINAL_DEFAULT_FONT_SIZE)
  }, [setFontSize])

  const handleOpenSelectMode = useCallback((): void => {
    const snapshot = managerRef.current?.extractBufferText(2000) ?? ''
    setSelectSnapshot(snapshot)
    setSelectMode(true)
  }, [])

  const handleOpenSelectModeRef = useRef(handleOpenSelectMode)
  handleOpenSelectModeRef.current = handleOpenSelectMode
  const handleAdjustFontSizeRef = useRef(handleAdjustFontSize)
  handleAdjustFontSizeRef.current = handleAdjustFontSize

  // Mount xterm + WS client for this terminalId (kept alive inside <Activity>, never on document.body).
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const wsClient = new TerminalWsClient({
      terminalId: terminal.id,
      ctx,
      ...wsOptionsOverride,
      onPhaseChange: (phase, reason) => {
        setConnectionPhase(phase)
        setStatusReason(reason)
        wsOptionsOverride?.onPhaseChange?.(phase, reason)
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
        wsOptionsOverride?.onStatus?.(frame)
      },
      onRuntime: (detail) => {
        onRuntimeUpdateRef.current?.(detail)
        wsOptionsOverride?.onRuntime?.(detail)
      },
      onError: (code, msg) => {
        wsOptionsOverride?.onError?.(code, msg)
      },
    })
    wsClientRef.current = wsClient

    const manager = new XtermManager({
      leaseId: `${terminal.id}:${compact ? 'wb' : 'main'}`,
      theme: effectiveTerminalThemeRef.current,
      fontSize: fontSizeRef.current,
      active: activeRef.current,
      copyOnSelectEnabled: copyOnSelectRef.current,
      defaultNotificationTitle: tRef.current(TERMINAL_COPY.notificationBellTitle),
      ctors: xtermCtors,
      onData: (data) => {
        if (wsClient.isInputLocked) return
        if (ctrlModeRef.current !== 'off' && data.length === 1) {
          wsClient.sendData(applyCtrlModifier(data))
          if (ctrlModeRef.current === 'once') {
            setCtrlMode('off')
          }
          return
        }
        wsClient.sendData(data)
      },
      onResize: (cols, rows) => {
        wsClient.sendResize(cols, rows)
      },
      onFocusChange: (focused) => {
        focusedRef.current = focused
        // Drive server focus from viewport visibility (active && pageVisible), NEVER textarea blur!
        // Clicking topbar, SendBox, sidebar, or opening mobile virtual keyboard must NOT drop focus to false.
        if (focused && isViewportVisibleRef.current) {
          wsClient.sendFocus(true)
        }
      },
      onClipboardCopy: () => {
        flashCopiedNotice()
      },
      onPasteError: (reason) => {
        if (reason === 'insecure') {
          ctx.notify(tRef.current(TERMINAL_COPY.pasteInsecureHint), 'warning')
        } else if (reason === 'denied') {
          ctx.notify(tRef.current(TERMINAL_COPY.pasteDeniedHint), 'warning')
        }
      },
      onOpenSearch: () => {
        handleOpenSearch()
      },
      onZoom: (dir) => {
        if (dir === 'reset') {
          setFontSize(TERMINAL_DEFAULT_FONT_SIZE)
        } else {
          handleAdjustFontSizeRef.current(dir === 'in' ? 1 : -1)
        }
      },
      onSearchResults: (res) => {
        setSearchMatch(res)
      },
      onBell: () => {
        fireDesktopAlert(
          tRef.current(TERMINAL_COPY.notificationBellTitle),
          tRef.current(TERMINAL_COPY.notificationBellBody),
        )
      },
      onOscNotification: (payload) => {
        fireDesktopAlert(payload.title, payload.body)
      },
      onWriteParsed: () => {
        panControllerRef.current?.sync(true)
      },
      onScrollPositionChange: (atBottom) => {
        setIsAtBottom(atBottom)
      },
    })
    managerRef.current = manager
    manager.mount(container)
    wsClient.connect()

    const panController = attachMobileViewportPan(container, () => manager.getCursorRowRatio())
    panControllerRef.current = panController

    const detachTouch = attachTouchInertiaScroll({
      container,
      getWheelTarget: () => container.querySelector('.xterm-screen'),
      disabled: () => selectModeRef.current,
      onLongPress: () => {
        handleOpenSelectModeRef.current()
      },
      onPinchZoom: (dir) => {
        handleAdjustFontSizeRef.current(dir === 'in' ? 1 : -1)
      },
      onVerticalPanDelta: (dy) => panController.consumeVerticalDelta(dy),
    })

    return () => {
      detachTouch()
      panController.dispose()
      panControllerRef.current = null
      wsClient.dispose()
      manager.dispose()
      if (wsClientRef.current === wsClient) wsClientRef.current = null
      if (managerRef.current === manager) managerRef.current = null
    }
    // Re-create only when terminal identity changes; theme/fontSize/active/prefs sync via dedicated effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal.id, compact])

  // Sync active state (WebGL single-lease & ResizeObserver guard).
  useEffect(() => {
    managerRef.current?.setActive(active)
  }, [active])

  // Sync server-side focus strictly from viewport visibility (`active && pageVisible`).
  useEffect(() => {
    wsClientRef.current?.sendFocus(isViewportVisible)
  }, [isViewportVisible, terminal.id, compact])

  // Sync Quiet Surface / Always Dark Canvas theme changes live (public clearTextureAtlas + ±3 RGB offset).
  useEffect(() => {
    managerRef.current?.setTheme(effectiveTerminalTheme)
  }, [effectiveTerminalTheme])

  // Sync persisted font size live.
  useEffect(() => {
    managerRef.current?.setFontSize(fontSize)
  }, [fontSize])

  // Sync copy-on-select preference live.
  useEffect(() => {
    managerRef.current?.setCopyOnSelectEnabled(copyOnSelect)
  }, [copyOnSelect])

  // Sync mobile visualViewport height state when OS soft keyboard opens/closes.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    return attachVisualViewportSync(el, ({ keyboardOpen }) => {
      setMobileKeyboardOpen(keyboardOpen)
    })
  }, [])

  // Coordinate FitAddon freeze and GPU viewport pan across OS soft keyboard, mobile panels, and select mode.
  useEffect(() => {
    managerRef.current?.setFitFrozen(mobilePanelLocked || selectMode || mobileKeyboardOpen)
    panControllerRef.current?.setActive(mobileKeyboardOpen || mobilePanelLocked)
  }, [mobilePanelLocked, selectMode, mobileKeyboardOpen, terminal.id, compact])

  // Fire opt-in desktop notifications on background attention / unread done transitions.
  const prevSignalRef = useRef<{ kind: string; unread: boolean }>({
    kind: terminal.agentSignal.kind,
    unread: terminal.unreadAttention,
  })
  useEffect(() => {
    const prev = prevSignalRef.current
    const currKind = terminal.agentSignal.kind
    const currUnread = terminal.unreadAttention
    prevSignalRef.current = { kind: currKind, unread: currUnread }

    if (currKind === 'needs_attention' && prev.kind !== 'needs_attention') {
      fireDesktopAlert(
        t(TERMINAL_COPY.notificationNeedsAttention),
        terminal.agentSignal.summary ?? terminal.title,
      )
    } else if (
      currUnread &&
      !prev.unread &&
      (terminal.processState === 'running' || terminal.processState === 'exited')
    ) {
      fireDesktopAlert(
        t(TERMINAL_COPY.notificationDone),
        terminal.agentSignal.summary ?? terminal.title,
      )
    }
  }, [
    terminal.agentSignal.kind,
    terminal.agentSignal.summary,
    terminal.unreadAttention,
    terminal.processState,
    terminal.title,
    fireDesktopAlert,
    t,
  ])

  // Run in-terminal search whenever query or search flags change.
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
      const opts = {
        caseSensitive: searchCaseSensitive,
        regex: searchRegex,
        incremental,
      }
      if (direction === 'prev') mgr.findPrevious(query, opts)
      else mgr.findNext(query, opts)
    },
    [searchCaseSensitive, searchRegex],
  )

  useEffect(() => {
    if (!searchOpen) return
    runSearch('next', searchQuery, true)
  }, [searchOpen, searchQuery, runSearch])

  const handleOpenSearch = useCallback((): void => {
    setSearchOpen(true)
    const input = searchInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [])

  useEffect(() => {
    if (!searchOpen) return
    const input = searchInputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [searchOpen])

  const handleCloseSearch = useCallback((): void => {
    setSearchOpen(false)
    setSearchQuery('')
    setSearchRegexError(false)
    setSearchMatch({ resultIndex: -1, resultCount: 0 })
    managerRef.current?.clearSearch()
    managerRef.current?.focus()
  }, [])

  const handleRedraw = useCallback((): void => {
    managerRef.current?.fitIfVisible(true)
    wsClientRef.current?.sendRedraw()
  }, [])

  const handleReconnectNow = useCallback((): void => {
    wsClientRef.current?.reconnectNow()
  }, [])

  const handleOpenUrlDrawer = useCallback((): void => {
    setExtractedUrls(managerRef.current?.extractUrls() ?? [])
    setUrlDrawerOpen(true)
  }, [])

  const handleToggleNotifications = useCallback(async (): Promise<void> => {
    if (desktopNotifications) {
      setDesktopNotifications(false)
      return
    }
    if (!isDesktopNotificationSupported()) {
      ctx.notify(t(TERMINAL_COPY.notificationsUnsupported), 'warning')
      return
    }
    if (Notification.permission === 'granted') {
      setDesktopNotifications(true)
      return
    }
    if (Notification.permission === 'denied') {
      ctx.notify(t(TERMINAL_COPY.notificationsDenied), 'warning')
      return
    }
    try {
      const permission = await Notification.requestPermission()
      if (permission === 'granted') {
        setDesktopNotifications(true)
      } else {
        ctx.notify(t(TERMINAL_COPY.notificationsDenied), 'warning')
      }
    } catch {
      ctx.notify(t(TERMINAL_COPY.notificationsDenied), 'warning')
    }
  }, [desktopNotifications, setDesktopNotifications, ctx, t])

  const handleToggleKeybar = useCallback((): void => {
    setKeybarVisibility(keybarChecked ? 'hide' : 'show')
  }, [keybarChecked, setKeybarVisibility])

  const handleToggleCanvasTheme = useCallback((): void => {
    setCanvasTheme(canvasTheme === 'dark' ? 'follow' : 'dark')
  }, [canvasTheme, setCanvasTheme])

  const handleScrollToBottom = useCallback((): void => {
    managerRef.current?.scrollToBottom()
  }, [])

  const handleToggleSendBox = useCallback((): void => {
    setDesktopSendBoxOpen((prev) => {
      if (prev) {
        managerRef.current?.focus()
      }
      return !prev
    })
  }, [])

  // Bind imperative controller handle & notify parent header of state updates.
  useEffect(() => {
    if (!controllerRef) return
    controllerRef.current = {
      toggleSendBox: handleToggleSendBox,
      openSearch: handleOpenSearch,
      closeSearch: handleCloseSearch,
      openUrlExtractor: handleOpenUrlDrawer,
      openSelectMode: handleOpenSelectMode,
      adjustFontSize: handleAdjustFontSize,
      resetFontSize: handleResetFontSize,
      redraw: handleRedraw,
      toggleNotifications: handleToggleNotifications,
      toggleKeybar: handleToggleKeybar,
      toggleCanvasTheme: handleToggleCanvasTheme,
      scrollToBottom: handleScrollToBottom,
    }
    return () => {
      if (controllerRef) controllerRef.current = null
    }
  }, [
    controllerRef,
    handleToggleSendBox,
    handleOpenSearch,
    handleCloseSearch,
    handleOpenUrlDrawer,
    handleOpenSelectMode,
    handleAdjustFontSize,
    handleResetFontSize,
    handleRedraw,
    handleToggleNotifications,
    handleToggleKeybar,
    handleToggleCanvasTheme,
    handleScrollToBottom,
  ])

  useEffect(() => {
    onViewportStateChange?.({
      desktopSendBoxOpen,
      searchOpen,
      fontSize,
      desktopNotifications,
      keybarVisibility,
      keybarChecked,
      canvasTheme,
    })
  }, [
    onViewportStateChange,
    desktopSendBoxOpen,
    searchOpen,
    fontSize,
    desktopNotifications,
    keybarVisibility,
    keybarChecked,
    canvasTheme,
  ])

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
      const defaultProfile =
        profiles?.find((p) => p.id === 'assistant')?.id ??
        profiles?.[0]?.id ??
        'assistant'
      ctx.openAgentStandby(defaultProfile, {
        split: true,
        references: [ref],
        ...(excerpt !== ''
          ? { appendText: `\`\`\`text\n${excerpt}\n\`\`\`\n\n` }
          : {}),
      })
      setSelectMode(false)
    },
    [ctx, profiles, terminal.id, terminal.title, terminal.nodeId, terminal.cwd],
  )

  const handleSendMobileSequence = useCallback((seq: string): void => {
    wsClientRef.current?.sendData(seq)
  }, [])

  const getXterm = useCallback(() => managerRef.current?.getTerminal() ?? null, [])

  const inputLocked =
    connectionPhase === 'reconnecting' ||
    connectionPhase === 'connecting' ||
    connectionPhase === 'authenticating' ||
    terminal.processState === 'offline'

  const isNodeRestarting =
    connectionPhase === 'reconnecting' && statusReason === 'node_restarting'

  const searchCountLabel = useMemo(() => {
    if (searchQuery === '') return ''
    if (searchRegexError) return t(TERMINAL_COPY.invalidRegex)
    if (searchMatch.resultCount > 0 && searchMatch.resultIndex >= 0) {
      return `${searchMatch.resultIndex + 1} / ${searchMatch.resultCount}`
    }
    if (searchMatch.resultCount > 0) {
      return `${searchMatch.resultCount}`
    }
    return t(TERMINAL_COPY.noMatches)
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
      {/* Honest status banners (node restarting / reconnecting / offline / exited) */}
      {connectionPhase === 'reconnecting' ? (
        <div className="term-banner-wrap" data-testid="terminal-reconnecting-banner">
          <Callout tone="warn">
            <div className="term-banner-row">
              <span>
                {isNodeRestarting
                  ? t(TERMINAL_COPY.nodeRestartingBanner)
                  : t(TERMINAL_COPY.reconnectingBanner)}
              </span>
              <Button variant="secondary" size="xs" icon="refresh-cw" onClick={handleReconnectNow}>
                {t(TERMINAL_COPY.reconnectNow)}
              </Button>
            </div>
          </Callout>
        </div>
      ) : terminal.processState === 'offline' ? (
        <div className="term-banner-wrap" data-testid="terminal-offline-banner">
          <Callout tone="warn">
            <span>{t(TERMINAL_COPY.offlineBanner)}</span>
          </Callout>
        </div>
      ) : terminal.processState === 'exited' ? (
        <div className="term-banner-wrap" data-testid="terminal-exited-banner">
          <Callout tone="info">
            <div className="term-banner-row">
              <span>
                {t(TERMINAL_COPY.exitedBanner)}
                {terminal.exitCode !== undefined && terminal.exitCode !== null
                  ? ` (exit ${terminal.exitCode})`
                  : ''}
              </span>
              {onRestart ? (
                <Button variant="secondary" size="xs" icon="rotate-cw" onClick={onRestart}>
                  {t(TERMINAL_COPY.restart)}
                </Button>
              ) : null}
            </div>
          </Callout>
        </div>
      ) : null}

      {/* Edge-to-edge xterm canvas + zero-footprint floating overlays */}
      <div className="term-canvas-host">
        <div
          ref={containerRef}
          className="term-xterm-container"
          data-testid="terminal-xterm-container"
          onClick={() => {
            if (!selectMode) managerRef.current?.focus()
          }}
        />

        {/* Floating Top-Right Search Pill (0px height when closed) */}
        {searchOpen ? (
          <div className="term-search-pill" data-testid="terminal-search-bar">
            <div className="term-search-pill-input">
              <SearchBox
                size="sm"
                surface="frameless"
                inputRef={searchInputRef}
                value={searchQuery}
                placeholder={t(TERMINAL_COPY.searchPlaceholder)}
                onChange={(next) => {
                  setSearchQuery(next)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    runSearch(e.shiftKey ? 'prev' : 'next', searchQuery, false)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    handleCloseSearch()
                  }
                }}
              />
            </div>
            {searchCountLabel !== '' ? (
              <span
                className={`term-search-count mono${searchRegexError || searchMatch.resultCount === 0 ? ' term-search-count--warn' : ''}`}
                data-testid="terminal-search-count"
              >
                {searchCountLabel}
              </span>
            ) : null}
            <Button
              variant={searchCaseSensitive ? 'secondary' : 'ghost'}
              size="xs"
              aria-pressed={searchCaseSensitive}
              title={t(TERMINAL_COPY.caseSensitive)}
              aria-label={t(TERMINAL_COPY.caseSensitive)}
              onClick={() => setSearchCaseSensitive((prev) => !prev)}
            >
              <span className="mono">Aa</span>
            </Button>
            <Button
              variant={searchRegex ? 'secondary' : 'ghost'}
              size="xs"
              aria-pressed={searchRegex}
              title={t(TERMINAL_COPY.regexMode)}
              aria-label={t(TERMINAL_COPY.regexMode)}
              onClick={() => setSearchRegex((prev) => !prev)}
            >
              <span className="mono">.*</span>
            </Button>
            <IconButton
              variant="ghost"
              size="xs"
              icon="chevron-up"
              label={t(TERMINAL_COPY.prevMatch)}
              disabled={searchQuery === '' || searchRegexError}
              onClick={() => runSearch('prev', searchQuery, false)}
            />
            <IconButton
              variant="ghost"
              size="xs"
              icon="chevron-down"
              label={t(TERMINAL_COPY.nextMatch)}
              disabled={searchQuery === '' || searchRegexError}
              onClick={() => runSearch('next', searchQuery, false)}
            />
            <IconButton
              variant="ghost"
              size="xs"
              icon="x"
              label={t(TERMINAL_COPY.cancel)}
              onClick={handleCloseSearch}
            />
          </div>
        ) : null}

        {/* Floating Top-Right Subtle Copied Pill (1.5s auto-fade, zero layout shift) */}
        {copiedNotice ? (
          <div
            className={`term-copied-pill${searchOpen ? ' term-copied-pill--below-search' : ''}`}
            role="status"
            data-testid="terminal-copied-indicator"
          >
            <HelmxIcon name="check" size={12} />
            <span>{t(TERMINAL_COPY.copied)}</span>
          </div>
        ) : null}

        {/* Floating Bottom-Right Scroll-to-Bottom Pill (ONLY visible when scrolled away from bottom) */}
        {!isAtBottom && !selectMode ? (
          <button
            type="button"
            className={`term-scroll-bottom-pill${desktopSendBoxOpen ? ' term-scroll-bottom-pill--above-sendbox' : ''}`}
            aria-label={t(TERMINAL_COPY.scrollToBottom)}
            title={t(TERMINAL_COPY.scrollToBottom)}
            data-testid="terminal-scroll-bottom-pill"
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleScrollToBottom}
          >
            <HelmxIcon name="arrow-down" size={14} />
          </button>
        ) : null}

        {/* Zero-Reflow Floating Desktop Composer-Grade SendBox */}
        {desktopSendBoxOpen && !selectMode ? (
          <SendBox
            mode="desktop"
            terminalId={terminal.id}
            disabled={inputLocked}
            getXterm={getXterm}
            onSendSequence={handleSendMobileSequence}
            onClose={() => {
              setDesktopSendBoxOpen(false)
              managerRef.current?.focus()
            }}
            autoFocus
          />
        ) : null}

        {selectMode ? (
          <TextSelectionOverlay
            text={selectSnapshot}
            terminal={terminal}
            onClose={() => setSelectMode(false)}
            onAskHelmx={handleAskHelmx}
          />
        ) : null}
      </div>

      {/* Precision 7x2 mobile keybar & optional built-in virtual keyboard (auto-hidden on desktop) */}
      <MobileControls
        disabled={inputLocked}
        visibility={keybarVisibility}
        terminalId={terminal.id}
        ctrlMode={ctrlMode}
        onCtrlModeChange={setCtrlMode}
        getXterm={getXterm}
        onPanelOpenChange={setMobilePanelLocked}
        onSendSequence={handleSendMobileSequence}
        onOpenSelectMode={handleOpenSelectMode}
      />

      {/* Right-side URL Extractor DetailDrawer */}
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
