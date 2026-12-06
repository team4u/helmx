/**
 * Interactive Terminal Viewport (`TerminalViewport`) and native HTML `<pre>` Text Selection Overlay:
 * - Mounts xterm.js INSIDE the plugin root (zero `document.body` offscreen DOM);
 * - Enforces `active && !fitFrozen && width > 0 && height > 0` ResizeObserver guard via `XtermManager`;
 * - Syncs Quiet Surface light/dark CSS tokens with ±3 WebGL atlas isolation and public `clearTextureAtlas()`;
 * - Conversation-aligned calm status presentation (`resolveTerminalStatusPresentation`): ZERO green
 *   `运行中` badge and ZERO status dot for idle/unknown/read-exited terminals;
 * - Complete clipboard suite (copy-on-select >4px drag + inline copied badge, smart Ctrl/Cmd+C,
 *   Ctrl+Shift+C/V, headless right-click copy-if-selection, OSC 52 write-only, HTTP LAN fallback);
 * - Enhanced in-terminal SearchBar (`<SearchBox>` + match count + Case Sensitive + Regex toggles);
 * - Right-side `<DetailDrawer>` URL Extractor (`UrlExtractorDrawer`) with `builtin:port-forward` integration;
 * - Opt-in Desktop Notifications (permission requested ONLY on explicit user click);
 * - Touch inertia scrolling, 380ms long-press selection trigger, 2-finger pinch zoom, and GPU `translate3d`
 *   mobile viewport pan while mobile soft keyboard is open (`fitFrozen`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import './terminal-input.css'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  Callout,
  IconButton,
  SearchBox,
  StatusLight,
  Tooltip,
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
  parsePersistedFontSize,
  resolveTerminalStatusPresentation,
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
import { TERMINAL_INPUT_COPY } from './keybindings.ts'
import { MobileControls } from './MobileControls.tsx'
import { SendBox } from './SendBox.tsx'
import {
  DesktopShortcutPopover,
  KeybindingManagerDrawer,
  MobileToolbarManagerDrawer,
} from './ShortcutDrawers.tsx'
import { UrlExtractorDrawer } from './UrlExtractorDrawer.tsx'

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
  onRuntimeUpdate?: (detail: TerminalRuntimeDetail) => void
  onRestart?: () => void
  onRequestClose?: () => void
  onSplitChanges?: () => void
  onOpenFullScreen?: () => void
  onOpenShortcutManager?: () => void
  onOpenToolbarManager?: () => void
  /** Injectable test overrides for WS client & xterm constructors. */
  wsOptionsOverride?: Partial<TerminalWsClientOptions>
  xtermCtors?: XtermAddonConstructors
}

export function TerminalViewport({
  terminal,
  active,
  compact = false,
  inlineDrawer,
  onRuntimeUpdate,
  onRestart,
  onRequestClose,
  onSplitChanges,
  onOpenFullScreen,
  onOpenShortcutManager,
  onOpenToolbarManager,
  wsOptionsOverride,
  xtermCtors,
}: TerminalViewportProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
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
  const [ctrlLatched, setCtrlLatched] = useState(false)
  const [desktopSendBoxOpen, setDesktopSendBoxOpen] = useState(false)
  const [mobileKeyboardOpen, setMobileKeyboardOpen] = useState(false)
  const [mobilePanelLocked, setMobilePanelLocked] = useState(false)
  const [localShortcutDrawerOpen, setLocalShortcutDrawerOpen] = useState(false)
  const [localToolbarDrawerOpen, setLocalToolbarDrawerOpen] = useState(false)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const managerRef = useRef<XtermManager | null>(null)
  const wsClientRef = useRef<TerminalWsClient | null>(null)
  const panControllerRef = useRef<MobileViewportPanController | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusedRef = useRef(false)
  const ctrlLatchedRef = useRef(ctrlLatched)
  ctrlLatchedRef.current = ctrlLatched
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
  const tRef = useRef(t)
  tRef.current = t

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

  const isForegroundFocused = useCallback((): boolean => {
    const docVisible =
      typeof document === 'undefined' ? true : document.visibilityState === 'visible'
    return docVisible && activeRef.current && focusedRef.current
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
      theme: ctx.theme,
      fontSize: fontSizeRef.current,
      active: activeRef.current,
      copyOnSelectEnabled: copyOnSelectRef.current,
      defaultNotificationTitle: tRef.current(TERMINAL_COPY.notificationBellTitle),
      ctors: xtermCtors,
      onData: (data) => {
        if (wsClient.isInputLocked) return
        if (ctrlLatchedRef.current && data.length === 1) {
          wsClient.sendData(applyCtrlModifier(data))
          setCtrlLatched(false)
          return
        }
        wsClient.sendData(data)
      },
      onResize: (cols, rows) => {
        wsClient.sendResize(cols, rows)
      },
      onFocusChange: (focused) => {
        focusedRef.current = focused
        // Focus clears unreadAttention ONLY on the server; never mutates agentSignal.kind.
        wsClient.sendFocus(focused)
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
        setSearchOpen(true)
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

  // Sync active state (WebGL single-lease & ResizeObserver guard + focus clearing unreadAttention).
  useEffect(() => {
    managerRef.current?.setActive(active)
    wsClientRef.current?.sendFocus(active)
  }, [active])

  // Sync Quiet Surface theme changes live (public clearTextureAtlas + ±3 RGB offset).
  useEffect(() => {
    managerRef.current?.setTheme(ctx.theme)
  }, [ctx.theme])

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

  const handleOpenShortcutManager = useCallback((): void => {
    if (onOpenShortcutManager) onOpenShortcutManager()
    else setLocalShortcutDrawerOpen(true)
  }, [onOpenShortcutManager])

  const handleOpenToolbarManager = useCallback((): void => {
    if (onOpenToolbarManager) onOpenToolbarManager()
    else setLocalToolbarDrawerOpen(true)
  }, [onOpenToolbarManager])

  const inputLocked =
    connectionPhase === 'reconnecting' ||
    connectionPhase === 'connecting' ||
    connectionPhase === 'authenticating' ||
    terminal.processState === 'offline'

  const isNodeRestarting =
    connectionPhase === 'reconnecting' && statusReason === 'node_restarting'

  const status = useMemo(
    () => resolveTerminalStatusPresentation(terminal, locale),
    [terminal, locale],
  )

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
      data-input-locked={inputLocked ? 'true' : 'false'}
    >
      {/* Compact domain status & action header (calm when idle: ZERO dot & ZERO running badge) */}
      <div className="term-viewport-bar">
        <div className="term-viewport-meta">
          {status.tone !== null ? (
            <StatusLight
              tone={status.tone}
              label={status.badgeLabel ?? status.tooltip}
              title={status.tooltip}
            />
          ) : null}
          <span className="term-viewport-title" title={terminal.title}>
            {terminal.title}
          </span>
          {status.badgeLabel !== undefined && status.badgeTone !== undefined ? (
            <Tooltip content={status.tooltip}>
              <Badge tone={status.badgeTone}>{status.badgeLabel}</Badge>
            </Tooltip>
          ) : null}
          {copiedNotice ? (
            <Badge tone="ok" icon="check" data-testid="terminal-copied-indicator">
              {t(TERMINAL_COPY.copied)}
            </Badge>
          ) : null}
          {!compact && terminal.cwd ? (
            <span className="term-viewport-cwd mono" title={terminal.cwd}>
              {terminal.nodeId} · {terminal.cwd}
            </span>
          ) : null}
        </div>

        <div className="term-viewport-actions">
          <IconButton
            variant="ghost"
            size="sm"
            icon="zoom-out"
            label={`${t(TERMINAL_COPY.fontSize)} -`}
            disabled={fontSize <= TERMINAL_MIN_FONT_SIZE}
            onClick={() => handleAdjustFontSize(-1)}
          />
          <IconButton
            variant="ghost"
            size="sm"
            icon="zoom-in"
            label={`${t(TERMINAL_COPY.fontSize)} +`}
            disabled={fontSize >= TERMINAL_MAX_FONT_SIZE}
            onClick={() => handleAdjustFontSize(1)}
          />
          <IconButton
            variant={desktopSendBoxOpen ? 'secondary' : 'ghost'}
            size="sm"
            icon="message-square"
            active={desktopSendBoxOpen}
            aria-pressed={desktopSendBoxOpen}
            label={t(TERMINAL_INPUT_COPY.toggleSendBox)}
            data-testid="terminal-desktop-sendbox-toggle"
            onClick={() => setDesktopSendBoxOpen((prev) => !prev)}
          />
          <DesktopShortcutPopover
            disabled={inputLocked}
            onSendSequence={handleSendMobileSequence}
            onOpenManager={handleOpenShortcutManager}
          />
          <IconButton
            variant={searchOpen ? 'secondary' : 'ghost'}
            size="sm"
            icon="search"
            active={searchOpen}
            label={t(TERMINAL_COPY.search)}
            onClick={() => {
              if (searchOpen) handleCloseSearch()
              else setSearchOpen(true)
            }}
          />
          <IconButton
            variant={urlDrawerOpen ? 'secondary' : 'ghost'}
            size="sm"
            icon="globe"
            active={urlDrawerOpen}
            label={t(TERMINAL_COPY.extractLinks)}
            onClick={handleOpenUrlDrawer}
          />
          <IconButton
            variant={desktopNotifications ? 'secondary' : 'ghost'}
            size="sm"
            icon={desktopNotifications ? 'bell' : 'bell-off'}
            active={desktopNotifications}
            aria-pressed={desktopNotifications}
            label={t(TERMINAL_COPY.desktopNotifications)}
            onClick={() => void handleToggleNotifications()}
          />
          <Button
            variant="secondary"
            size="sm"
            icon="refresh-cw"
            onClick={handleRedraw}
          >
            <span className="pane-action-label">{t(TERMINAL_COPY.redraw)}</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon="copy"
            onClick={handleOpenSelectMode}
          >
            <span className="pane-action-label">{t(TERMINAL_COPY.selectText)}</span>
          </Button>
          {onSplitChanges ? (
            <Button
              variant="secondary"
              size="sm"
              icon="file-diff"
              onClick={onSplitChanges}
            >
              <span className="pane-action-label">{t(TERMINAL_COPY.splitChanges)}</span>
            </Button>
          ) : null}
          {onOpenFullScreen ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon="external-link"
              label={t(TERMINAL_COPY.openFullScreen)}
              onClick={onOpenFullScreen}
            />
          ) : null}
          {terminal.processState === 'exited' && onRestart ? (
            <Button
              variant="secondary"
              size="sm"
              icon="rotate-cw"
              onClick={onRestart}
            >
              <span className="pane-action-label">{t(TERMINAL_COPY.restart)}</span>
            </Button>
          ) : null}
          {onRequestClose ? (
            <IconButton
              variant="ghost"
              size="sm"
              icon="trash-2"
              label={t(TERMINAL_COPY.closeTerminal)}
              onClick={onRequestClose}
            />
          ) : null}
        </div>
      </div>

      {/* Enhanced in-terminal search bar (match count + Aa + .* + prev/next) */}
      {searchOpen ? (
        <div className="term-search-bar" data-testid="terminal-search-bar">
          <div className="term-search-input">
            <SearchBox
              size="sm"
              surface="default"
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
            size="sm"
            aria-pressed={searchCaseSensitive}
            title={t(TERMINAL_COPY.caseSensitive)}
            aria-label={t(TERMINAL_COPY.caseSensitive)}
            onClick={() => setSearchCaseSensitive((prev) => !prev)}
          >
            <span className="mono">Aa</span>
          </Button>
          <Button
            variant={searchRegex ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={searchRegex}
            title={t(TERMINAL_COPY.regexMode)}
            aria-label={t(TERMINAL_COPY.regexMode)}
            onClick={() => setSearchRegex((prev) => !prev)}
          >
            <span className="mono">.*</span>
          </Button>
          <IconButton
            variant="ghost"
            size="sm"
            icon="chevron-up"
            label={t(TERMINAL_COPY.prevMatch)}
            disabled={searchQuery === '' || searchRegexError}
            onClick={() => runSearch('prev', searchQuery, false)}
          />
          <IconButton
            variant="ghost"
            size="sm"
            icon="chevron-down"
            label={t(TERMINAL_COPY.nextMatch)}
            disabled={searchQuery === '' || searchRegexError}
            onClick={() => runSearch('next', searchQuery, false)}
          />
          <IconButton
            variant="ghost"
            size="sm"
            icon="x"
            label={t(TERMINAL_COPY.cancel)}
            onClick={handleCloseSearch}
          />
        </div>
      ) : null}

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

      {/* Main xterm canvas mount (strictly inside plugin root; never document.body) */}
      <div className="term-canvas-host">
        <div
          ref={containerRef}
          className="term-xterm-container"
          data-testid="terminal-xterm-container"
          onClick={() => {
            if (!selectMode) managerRef.current?.focus()
          }}
        />
        {selectMode ? (
          <TextSelectionOverlay
            text={selectSnapshot}
            terminal={terminal}
            onClose={() => setSelectMode(false)}
            onAskHelmx={handleAskHelmx}
          />
        ) : null}
      </div>

      {/* Desktop collapsible quick-input SendBox with @ workspace file completion */}
      {desktopSendBoxOpen ? (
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

      {/* Ergonomic mobile keybar & optional built-in virtual keyboard */}
      <MobileControls
        disabled={inputLocked}
        terminalId={terminal.id}
        ctrlLatched={ctrlLatched}
        onCtrlLatchedChange={setCtrlLatched}
        getXterm={getXterm}
        onPanelOpenChange={setMobilePanelLocked}
        onSendSequence={handleSendMobileSequence}
        onScrollBottom={() => managerRef.current?.scrollToBottom()}
        onOpenSelectMode={handleOpenSelectMode}
        onOpenShortcutManager={handleOpenShortcutManager}
        onOpenToolbarManager={handleOpenToolbarManager}
        inlineDrawer={inlineDrawer}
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

      {!onOpenShortcutManager && localShortcutDrawerOpen ? (
        <KeybindingManagerDrawer
          open={localShortcutDrawerOpen}
          inline={inlineDrawer}
          onClose={() => setLocalShortcutDrawerOpen(false)}
        />
      ) : null}

      {!onOpenToolbarManager && localToolbarDrawerOpen ? (
        <MobileToolbarManagerDrawer
          open={localToolbarDrawerOpen}
          inline={inlineDrawer}
          onClose={() => setLocalToolbarDrawerOpen(false)}
        />
      ) : null}
    </div>
  )
}
