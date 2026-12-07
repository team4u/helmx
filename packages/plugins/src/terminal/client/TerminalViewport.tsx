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
 * - Syncs curated Light (`#f4f4f6` Helmx Quiet Paper) & Dark (`#1e1e1e` Dracula-family) xterm themes
 *   following host Light/Dark mode by default (or user Light/Dark override) with WebGL atlas
 *   isolation and public `clearTextureAtlas()`;
 * - Complete clipboard suite, URL Extractor `<DetailDrawer>`, opt-in Desktop Notifications,
 *   touch inertia scrolling, 320ms long-press selection trigger, 2-finger pinch zoom, and
 *   GPU `translate3d` mobile viewport pan while mobile soft keyboard is open (`fitFrozen`).
 * Exports only React components and TS types (Fast Refresh compliant).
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
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  Kbd,
  SearchBox,
  formatShortcutDisplay,
  useKeepAliveBoundary,
  usePersistedState,
  type KeepAliveBoundaryHandle,
} from '@helmx/ui'
import {
  useHostProfiles,
  usePluginContext,
  usePluginLocale,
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
  formatScrollToBottomWithCount,
  isPluginActive,
  nextTerminalThemeMode,
  parsePersistedBoolean,
  parsePersistedFontSize,
  parsePersistedKeybarVisibility,
  parsePersistedTerminalThemeMode,
  resolveDefaultTerminalFontSize,
  resolveEffectiveTerminalTheme,
  resolveTerminalStatusPresentation,
  type KeybarVisibilityOverride,
  type TerminalConnectionPhase,
  type TerminalListItem,
  type TerminalRuntimeDetail,
  type TerminalThemeMode,
} from './types.ts'
import {
  TerminalWsClient,
  type TerminalWsClientOptions,
} from './ws-client.ts'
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
  dataTransferHasImageDrag,
  dispatchDesktopNotification,
  extractDroppedImageFiles,
  formatPastedImagePathsForTerminal,
  formatTerminalShortcut,
  isDesktopNotificationSupported,
  isLocalhostHostname,
  openSafeExternalUrl,
  uploadTerminalPasteImage,
  type ExtractedTerminalUrl,
} from './clipboard-links.ts'
import {
  INITIAL_MOBILE_MODIFIERS,
  TERMINAL_INPUT_COPY,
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

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export const DEFAULT_RECONNECT_GRACE_MS = 1_500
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
    return (
      window.matchMedia('(max-width: 860px)').matches ||
      window.matchMedia('(pointer: coarse)').matches
    )
  } catch {
    return false
  }
}

const TOUCH_SELECTING_HINT = {
  en: 'Drag to select, release to copy',
  'zh-CN': '拖动划选，松手自动复制',
} as const

export interface TerminalMoreMenuProps {
  terminal?: TerminalListItem
  viewportState: TerminalViewportUiState
  controllerRef: RefObject<TerminalViewportController | null>
  inline?: boolean
  onOpenPresets?: () => void
  onOpenShortcutsManager?: () => void
  onOpenToolbarManager?: () => void
  onOpenFullScreen?: () => void
  /**
   * Open the create-terminal drawer. Rendered as the FIRST menu item but only visible on
   * mobile (`<= 680px`): it is the counterpart of the desktop standalone topbar primary button
   * (`.term-topbar-new-terminal-btn`); the two swap per viewport via `terminal.css`.
   */
  onOpenCreate?: () => void
  onRequestRename?: () => void
  onRestart?: () => void
  onRequestClose?: () => void
}

export function TerminalMoreMenu({
  terminal,
  viewportState,
  controllerRef,
  inline,
  onOpenPresets,
  onOpenShortcutsManager,
  onOpenToolbarManager,
  onOpenFullScreen,
  onOpenCreate,
  onRequestRename,
  onRestart,
  onRequestClose,
}: TerminalMoreMenuProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const searchShortcut = formatTerminalShortcut('⌘F', 'Ctrl+Shift+F')
  const clearShortcut = formatShortcutDisplay('Mod+Shift+L')
  const zoomOutShortcut = formatTerminalShortcut('⌘-', 'Ctrl+Shift+-')
  const zoomResetShortcut = formatTerminalShortcut('⌘0', 'Ctrl+Shift+0')
  const zoomInShortcut = formatTerminalShortcut('⌘=', 'Ctrl+Shift+=')

  const status = useMemo(
    () => (terminal ? resolveTerminalStatusPresentation(terminal, locale) : null),
    [terminal, locale],
  )

  const globalManagementItems = (
    <>
      {onOpenPresets ? (
        <DropdownMenuItem
          icon="sliders"
          data-testid="terminal-menu-manage-presets"
          onSelect={onOpenPresets}
        >
          {t(TERMINAL_COPY.managePresets)}
        </DropdownMenuItem>
      ) : null}
      {onOpenShortcutsManager ? (
        <DropdownMenuItem
          icon="zap"
          data-testid="terminal-menu-manage-shortcuts"
          onSelect={onOpenShortcutsManager}
        >
          {t(TERMINAL_INPUT_COPY.shortcutDeckManage)}
        </DropdownMenuItem>
      ) : null}
      {onOpenToolbarManager ? (
        <DropdownMenuItem
          icon="sliders"
          data-testid="terminal-menu-manage-toolbar"
          onSelect={onOpenToolbarManager}
        >
          {t(TERMINAL_INPUT_COPY.customizeMobileToolbar)}
        </DropdownMenuItem>
      ) : null}
    </>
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
        {onOpenCreate ? (
          // Mobile-only counterpart of the desktop topbar primary button; `.term-more-new-terminal-slot`
          // swaps per viewport in terminal.css (hidden on desktop where the topbar button exists).
          <div className="term-more-new-terminal-slot">
            <DropdownMenuItem
              icon="plus"
              data-testid="terminal-menu-new-terminal"
              onSelect={onOpenCreate}
            >
              {t(TERMINAL_COPY.newTerminal)}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </div>
        ) : null}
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
              shortcut={<Kbd size="sm" desktopOnly>{searchShortcut}</Kbd>}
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
            {onRequestRename ? (
              <DropdownMenuItem
                icon="edit-3"
                data-testid="terminal-menu-rename"
                onSelect={onRequestRename}
              >
                {t(TERMINAL_COPY.rename)}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              icon="eraser"
              shortcut={<Kbd size="sm" desktopOnly>{clearShortcut}</Kbd>}
              data-testid="terminal-menu-clear"
              onSelect={() => void controllerRef.current?.clearTerminal()}
            >
              {t(TERMINAL_COPY.clearTerminal)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon="refresh-cw"
              onSelect={() => controllerRef.current?.redraw()}
            >
              {t(TERMINAL_COPY.redraw)}
            </DropdownMenuItem>
            <div
              className="term-more-menu-font-row"
              data-testid="terminal-menu-font-size-row"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key !== 'Escape') e.stopPropagation()
              }}
            >
              <span className="term-more-menu-font-label">
                <HelmxIcon name="zoom-in" size={14} className="term-more-menu-font-icon" />
                <span>{t(TERMINAL_COPY.fontSize)}</span>
              </span>
              <div className="term-more-menu-font-controls">
                <IconButton
                  variant="secondary"
                  size="xs"
                  icon="minus"
                  label={t(TERMINAL_COPY.fontSizeDecrease)}
                  title={`${t(TERMINAL_COPY.fontSizeDecrease)} (${zoomOutShortcut})`}
                  data-testid="terminal-menu-font-decrease"
                  disabled={viewportState.fontSize <= TERMINAL_MIN_FONT_SIZE}
                  onClick={() => controllerRef.current?.adjustFontSize(-1)}
                />
                <button
                  type="button"
                  className={`term-more-menu-font-value mono tabular-nums${viewportState.fontSize !== viewportState.defaultFontSize ? ' term-more-menu-font-value--modified' : ''}`}
                  data-testid="terminal-menu-reset-font"
                  disabled={viewportState.fontSize === viewportState.defaultFontSize}
                  title={
                    viewportState.fontSize !== viewportState.defaultFontSize
                      ? `${t(TERMINAL_COPY.fontSizeReset)} (${viewportState.defaultFontSize}px · ${zoomResetShortcut})`
                      : `${viewportState.fontSize}px`
                  }
                  aria-label={
                    viewportState.fontSize !== viewportState.defaultFontSize
                      ? `${t(TERMINAL_COPY.fontSizeReset)} (${viewportState.fontSize}px → ${viewportState.defaultFontSize}px)`
                      : `${t(TERMINAL_COPY.fontSize)} ${viewportState.fontSize}px`
                  }
                  onClick={() => controllerRef.current?.resetFontSize()}
                >
                  {viewportState.fontSize}px
                </button>
                <IconButton
                  variant="secondary"
                  size="xs"
                  icon="plus"
                  label={t(TERMINAL_COPY.fontSizeIncrease)}
                  title={`${t(TERMINAL_COPY.fontSizeIncrease)} (${zoomInShortcut})`}
                  data-testid="terminal-menu-font-increase"
                  disabled={viewportState.fontSize >= TERMINAL_MAX_FONT_SIZE}
                  onClick={() => controllerRef.current?.adjustFontSize(1)}
                />
              </div>
            </div>
            {globalManagementItems}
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
              icon={
                viewportState.themeMode === 'follow'
                  ? 'monitor'
                  : viewportState.themeMode === 'light'
                    ? 'sun'
                    : 'moon'
              }
              trailing={t(
                viewportState.themeMode === 'follow'
                  ? TERMINAL_COPY.themeModeFollow
                  : viewportState.themeMode === 'light'
                    ? TERMINAL_COPY.themeModeLight
                    : TERMINAL_COPY.themeModeDark,
              )}
              data-testid="terminal-menu-theme-mode"
              onSelect={() => controllerRef.current?.cycleThemeMode()}
            >
              {t(TERMINAL_COPY.themeModeLabel)}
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
        ) : (
          globalManagementItems
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export interface TextSelectionOverlayProps {
  text: string
  terminal: TerminalListItem
  onClose: () => void
  onExtractLinks?: () => void
  onAskHelmx: (selectedText: string) => void
}

export function TextSelectionOverlay({
  text,
  terminal,
  onClose,
  onExtractLinks,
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
          {onExtractLinks ? (
            <Button
              variant="secondary"
              size="sm"
              icon="globe"
              data-testid="terminal-select-extract-links-btn"
              onPointerDown={(e) => e.preventDefault()}
              onClick={onExtractLinks}
            >
              {t(TERMINAL_COPY.extractLinks)}
            </Button>
          ) : null}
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
  /** Auto-focus xterm canvas on mount / activation on PC (never steals focus on mobile or from overlays/inputs). */
  autoFocusOnActivate?: boolean
  /** Suppresses PC auto-focus while a parent drawer, modal, or popover is open. */
  autoFocusBlocked?: boolean
  /** Compact mode for right-stage WorkbenchPanel. */
  compact?: boolean
  /** Render drawers inline (SSR / Happy-DOM tests). */
  inlineDrawer?: boolean
  /** Optional imperative handle ref for parent topbar/menu controls. */
  controllerRef?: RefObject<TerminalViewportController | null>
  /** Server-synced shortcuts & mobile toolbar preferences. */
  preferences?: TerminalPreferencesDoc
  /** When true, renders the calm single-row horizontal `DesktopMacroStrip` above the canvas. */
  shortcutsPinned?: boolean
  /** Unpins the horizontal `DesktopMacroStrip`. */
  onUnpinShortcuts?: () => void
  /** Triggered by Cmd/Ctrl+Shift+M inside xterm to open the desktop shortcut palette. */
  onOpenShortcutsPopover?: () => void
  /** Opens KeybindingManagerDrawer from MobileShortcutDeck or DesktopMacroStrip. */
  onOpenShortcutsManager?: () => void
  /** Opens MobileToolbarManagerDrawer from MobileControls settings gear. */
  onOpenToolbarManager?: () => void
  /** Notifies parent topbar whenever viewport UI state (SendBox/font/notifications/keybar) changes. */
  onViewportStateChange?: (state: TerminalViewportUiState) => void
  onRuntimeUpdate?: (detail: TerminalRuntimeDetail) => void
  onRestart?: () => void
  /** Silent grace period in ms before transient connecting/reconnecting pill appears (defaults to 1500; 0 shows immediately). */
  reconnectGraceMs?: number
  /** Injectable test overrides for WS client & xterm constructors. */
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
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const profiles = useHostProfiles()
  const { plugins } = usePlugins()
  const viewportId = useId()
  const keepAliveBoundary = useKeepAliveBoundary()
  const keepAliveBoundaryRef = useRef(keepAliveBoundary)
  keepAliveBoundaryRef.current = keepAliveBoundary

  const portForwardActive = useMemo(
    () => isPluginActive(plugins, 'builtin:port-forward'),
    [plugins],
  )

  const [isMobileLayout, setIsMobileLayout] = useState<boolean>(() => isMobileViewport())

  const [desktopFontSize, setDesktopFontSize] = usePersistedState<number>(
    TERMINAL_DESKTOP_FONT_SIZE_KEY,
    TERMINAL_DESKTOP_DEFAULT_FONT_SIZE,
    {
      tier: 'local',
      parse: parsePersistedFontSize,
    },
  )
  const [mobileFontSize, setMobileFontSize] = usePersistedState<number>(
    TERMINAL_MOBILE_FONT_SIZE_KEY,
    TERMINAL_MOBILE_DEFAULT_FONT_SIZE,
    {
      tier: 'local',
      parse: parsePersistedFontSize,
    },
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
  const [themeMode, setThemeMode] = usePersistedState<TerminalThemeMode>(
    'terminal-theme-mode',
    'follow',
    {
      tier: 'local',
      parse: parsePersistedTerminalThemeMode,
    },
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
  const [searchMatch, setSearchMatch] = useState<SearchResultsSnapshot>({
    resultIndex: -1,
    resultCount: 0,
  })
  const [selectMode, setSelectMode] = useState(false)
  const [touchSelecting, setTouchSelecting] = useState(false)
  const [selectSnapshot, setSelectSnapshot] = useState('')
  const [urlDrawerOpen, setUrlDrawerOpen] = useState(false)
  const [extractedUrls, setExtractedUrls] = useState<ExtractedTerminalUrl[]>([])
  const [copiedNotice, setCopiedNotice] = useState(false)
  const [scrollbackState, setScrollbackState] = useState<ScrollbackStateSnapshot>({
    scrolledUp: false,
    newLines: 0,
  })
  const [pendingMobileLink, setPendingMobileLink] = useState<{ url: string } | null>(null)
  const [forwardingMobileLink, setForwardingMobileLink] = useState(false)
  const [modifiers, setModifiers] = useState<MobileModifierState>(INITIAL_MOBILE_MODIFIERS)
  const [desktopSendBoxOpen, setDesktopSendBoxOpen] = useState(false)
  const [pendingSendBoxInsert, setPendingSendBoxInsert] = useState<{
    seq: number
    text: string
  } | null>(null)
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
  const keepAliveRegRef = useRef<{
    boundary: KeepAliveBoundaryHandle
    unregister: () => void
    touch: () => void
  } | null>(null)
  const lastSyncedThemeRef = useRef<string | null>(null)
  const lastFocusSyncRef = useRef<{ ws: TerminalWsClient; focused: boolean } | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lockedStageSizeRef = useRef<LockedStageSize | null>(null)
  lockedStageSizeRef.current = lockedStageSize
  const mobileKeyboardOpenRef = useRef(mobileKeyboardOpen)
  const mobilePanelLockedRef = useRef(mobilePanelLocked)
  mobilePanelLockedRef.current = mobilePanelLocked
  const mobileActivePanelRef = useRef(mobileActivePanel)
  mobileActivePanelRef.current = mobileActivePanel
  const isMobileLayoutRef = useRef(isMobileLayout)
  isMobileLayoutRef.current = isMobileLayout
  const prevBottomPanelOpenRef = useRef(false)
  const prevMobileSendBoxRef = useRef(false)
  const allowShrinkOnceRef = useRef(false)
  const pendingShrinkOnKeyboardCloseRef = useRef(false)
  const shrinkSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncStageSizeRef = useRef<() => void>(() => {})
  const focusedRef = useRef(false)
  const modifiersRef = useRef<MobileModifierState>(modifiers)
  modifiersRef.current = modifiers
  const selectModeRef = useRef(selectMode)
  selectModeRef.current = selectMode
  const touchSelectingRef = useRef(touchSelecting)
  touchSelectingRef.current = touchSelecting
  const syntheticDispatchDepthRef = useRef(0)
  const syntheticDataBatchRef = useRef<string[] | null>(null)

  // Mirror tern's native keyboard mutual exclusion (`enableNativeKeyboard = active && !selectMode && !touchSelecting && mobileActivePanel === 'none'`):
  // hard-lock `.xterm-helper-textarea` whenever viewport is inactive, in select mode, touch-selecting,
  // or any mobile bottom panel (SendBox or VirtualKeyboard) is open so tapping/selecting never pops the OS keyboard.
  const baseXtermNativeKeyboardDisabled =
    !active || selectMode || (keybarVisibility !== 'hide' && mobileActivePanel !== 'none')
  const baseXtermNativeKeyboardDisabledRef = useRef(baseXtermNativeKeyboardDisabled)
  baseXtermNativeKeyboardDisabledRef.current = baseXtermNativeKeyboardDisabled

  const xtermNativeKeyboardDisabled = baseXtermNativeKeyboardDisabled || touchSelecting
  const xtermNativeKeyboardDisabledRef = useRef(xtermNativeKeyboardDisabled)
  xtermNativeKeyboardDisabledRef.current = xtermNativeKeyboardDisabled
  const copyOnSelectRef = useRef(copyOnSelect)
  copyOnSelectRef.current = copyOnSelect
  const desktopNotificationsRef = useRef(desktopNotifications)
  desktopNotificationsRef.current = desktopNotifications
  const onRuntimeUpdateRef = useRef(onRuntimeUpdate)
  onRuntimeUpdateRef.current = onRuntimeUpdate
  const onOpenShortcutsPopoverRef = useRef(onOpenShortcutsPopover)
  onOpenShortcutsPopoverRef.current = onOpenShortcutsPopover
  const handleToggleSendBoxRef = useRef<() => void>(() => {})
  const handleClearTerminalRef = useRef<() => Promise<void>>(async () => {})
  const activeRef = useRef(active)
  activeRef.current = active
  const autoFocusBlockedRef = useRef(autoFocusBlocked)
  autoFocusBlockedRef.current = autoFocusBlocked
  const searchOpenRef = useRef(searchOpen)
  searchOpenRef.current = searchOpen
  const desktopSendBoxOpenRef = useRef(desktopSendBoxOpen)
  desktopSendBoxOpenRef.current = desktopSendBoxOpen
  const urlDrawerOpenRef = useRef(urlDrawerOpen)
  urlDrawerOpenRef.current = urlDrawerOpen
  const terminalTitleRef = useRef(terminal.title)
  terminalTitleRef.current = terminal.title
  const terminalIdRef = useRef(terminal.id)
  terminalIdRef.current = terminal.id
  const terminalPresetIdRef = useRef(terminal.presetId)
  terminalPresetIdRef.current = terminal.presetId
  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize
  const effectiveTerminalThemeRef = useRef<'light' | 'dark'>(effectiveTerminalTheme)
  effectiveTerminalThemeRef.current = effectiveTerminalTheme
  const tRef = useRef(t)
  tRef.current = t

  const keybarChecked =
    keybarVisibility === 'show'
      ? true
      : keybarVisibility === 'hide'
        ? false
        : detectMobileKeybarDefault()

  const revealTransientStatusNow = useCallback((): void => {
    setTransientGraceElapsed(true)
  }, [])
  const revealTransientStatusNowRef = useRef(revealTransientStatusNow)
  revealTransientStatusNowRef.current = revealTransientStatusNow

  useEffect(() => {
    if (terminal.processState !== 'exited' && exitedDismissedGen !== null) {
      setExitedDismissedGen(null)
    }
  }, [terminal.processState, exitedDismissedGen])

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

  const handlePasteImagesRef = useRef<(files: readonly File[]) => void>(() => {})
  const uploadTerminalImages = useCallback(
    async (files: readonly File[]): Promise<string[]> => {
      const targetTerminalId = terminalIdRef.current
      if (files.length === 0 || targetTerminalId === '') return []
      setUploadingImageCount((prev) => prev + files.length)
      const uploadedPaths: string[] = []
      try {
        for (const file of files) {
          try {
            const uploaded = await uploadTerminalPasteImage(
              (path, init) => ctx.fetchRoute(path, init),
              targetTerminalId,
              file,
            )
            if (terminalIdRef.current === targetTerminalId) {
              uploadedPaths.push(uploaded.path)
            }
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : formatErrorMessage(err)
            const detail =
              rawMsg === 'image_too_large' ? tRef.current(TERMINAL_COPY.imageUploadTooLarge) : rawMsg
            ctx.notify(`${tRef.current(TERMINAL_COPY.imageUploadFailed)}: ${detail}`, 'error')
          } finally {
            setUploadingImageCount((prev) => Math.max(0, prev - 1))
          }
        }
      } catch {
        // Per-file failures already notified above.
      }
      return uploadedPaths
    },
    [ctx],
  )

  const handlePasteImagesToTerminal = useCallback(
    async (files: readonly File[]): Promise<void> => {
      if (wsClientRef.current?.isInputLocked) return
      const targetTerminalId = terminalIdRef.current
      const paths = await uploadTerminalImages(files)
      if (paths.length === 0 || terminalIdRef.current !== targetTerminalId) return
      const formatted = formatPastedImagePathsForTerminal(paths)
      if (formatted.length === 0) return
      await dispatchSendBoxText({
        term: managerRef.current?.getTerminal() ?? null,
        text: formatted,
        submit: false,
        sendSequence: (seq) => {
          wsClientRef.current?.sendData(seq)
        },
      })
    },
    [uploadTerminalImages],
  )
  handlePasteImagesRef.current = (files) => {
    void handlePasteImagesToTerminal(files)
  }

  const handleCanvasDragEnter = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (wsClientRef.current?.isInputLocked) return
      if (!dataTransferHasImageDrag(e.dataTransfer)) return
      e.preventDefault()
      imageDragDepthRef.current += 1
      setImageDragOver(true)
    },
    [],
  )

  const handleCanvasDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>): void => {
      if (wsClientRef.current?.isInputLocked) return
      if (!dataTransferHasImageDrag(e.dataTransfer)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!imageDragOver) setImageDragOver(true)
    },
    [imageDragOver],
  )

  const handleCanvasDragLeave = useCallback((): void => {
    if (imageDragDepthRef.current > 0) {
      imageDragDepthRef.current -= 1
    }
    if (imageDragDepthRef.current <= 0) {
      imageDragDepthRef.current = 0
      setImageDragOver(false)
    }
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

  const isViewportVisible = active && pageVisible
  const isViewportVisibleRef = useRef(isViewportVisible)
  isViewportVisibleRef.current = isViewportVisible

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return
    let wasVisible = document.visibilityState === 'visible'
    setPageVisible(wasVisible)
    const onVisibilityChange = (): void => {
      const nowVisible = document.visibilityState === 'visible'
      setPageVisible(nowVisible)
      if (!wasVisible && nowVisible && activeRef.current) {
        managerRef.current?.handleVisibilityRestore()
      }
      wasVisible = nowVisible
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  const unregisterKeepAlive = useCallback((): void => {
    const reg = keepAliveRegRef.current
    keepAliveRegRef.current = null
    reg?.unregister()
  }, [])

  const registerOrTouchKeepAlive = useCallback(
    (boundary: KeepAliveBoundaryHandle | null): void => {
      if (boundary === null) {
        unregisterKeepAlive()
        return
      }
      const existing = keepAliveRegRef.current
      if (existing !== null && existing.boundary === boundary) {
        existing.touch()
        return
      }
      existing?.unregister()
      const reg = boundary.registerCleanup(() => {
        disposeRuntimeRef.current()
      })
      keepAliveRegRef.current = {
        boundary,
        unregister: reg.unregister,
        touch: reg.touch,
      }
    },
    [unregisterKeepAlive],
  )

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
    setFontSize(defaultFontSize)
  }, [setFontSize, defaultFontSize])

  const handleOpenSelectMode = useCallback((): void => {
    const snapshot = managerRef.current?.extractBufferText(2000) ?? ''
    setSelectSnapshot(snapshot)
    setSelectMode(true)
  }, [])

  const handleAdjustFontSizeRef = useRef(handleAdjustFontSize)
  handleAdjustFontSizeRef.current = handleAdjustFontSize
  const handleResetFontSizeRef = useRef(handleResetFontSize)
  handleResetFontSizeRef.current = handleResetFontSize

  // Dismiss mobile link confirmation pill on Escape or tapping outside the pill.
  useEffect(() => {
    if (!pendingMobileLink || typeof document === 'undefined' || typeof window === 'undefined') {
      return
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setPendingMobileLink(null)
      }
    }
    const handleOutside = (event: Event): void => {
      const pill = mobileLinkPillRef.current
      if (!pill) return
      const target = event.target as Node | null
      if (target && pill.contains(target)) return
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
    if (!pendingMobileLink || port === undefined || terminal.nodeId === 'local' || !portForwardActive) {
      return
    }
    setForwardingMobileLink(true)
    try {
      const ruleName = `${terminal.title} :${port}`.slice(0, 64)
      await ctx.callAction(
        'create',
        {
          nodeId: terminal.nodeId,
          listenPort: port,
          targetPort: port,
          name: ruleName,
        },
        { pluginId: 'builtin:port-forward' },
      )
      ctx.notify(`${t(TERMINAL_COPY.portForwardCreated)}:${port}`, 'info')
      setPendingMobileLink(null)
    } catch (err) {
      ctx.notify(`${t(TERMINAL_COPY.portForwardConflict)} (${formatErrorMessage(err)})`, 'warning')
      ctx.openScreen('screen:builtin:port-forward/main')
      setPendingMobileLink(null)
    } finally {
      setForwardingMobileLink(false)
    }
  }, [pendingMobileLink, pendingMobileLinkMeta, terminal.nodeId, terminal.title, portForwardActive, ctx, t])

  // Mount xterm + WS client for this terminalId (preserved across `<Activity mode="hidden">` via
  // `KeepAliveBoundary`, never moved to `document.body`, and disposed deterministically on real unmount).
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
        if (keepAliveBoundary !== null && keepAliveBoundary.isHidden() && container.isConnected) {
          return
        }
        disposeRuntimeRef.current()
      }
    }

    // Dispose any stale runtime before mounting a fresh identity/mode.
    disposeRuntimeRef.current()

    const wsClient = new TerminalWsClient({
      terminalId: terminal.id,
      ctx,
      getInitialSize: () => managerRef.current?.getFittedSize() ?? null,
      isActive: () => activeRef.current,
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
        if (frame.phase === 'ready') {
          managerRef.current?.completeHydration()
        }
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

    const runSyntheticDispatch = (run: () => void): void => {
      if (syntheticDispatchDepthRef.current === 0) {
        syntheticDataBatchRef.current = []
      }
      syntheticDispatchDepthRef.current += 1
      try {
        run()
      } finally {
        syntheticDispatchDepthRef.current -= 1
        if (syntheticDispatchDepthRef.current === 0) {
          const batch = syntheticDataBatchRef.current
          syntheticDataBatchRef.current = null
          if (batch && batch.length > 0) {
            wsClient.sendData(batch.join(''))
          }
        }
      }
    }

    const manager = new XtermManager({
      leaseId: `${terminal.id}:${compact ? 'wb' : 'main'}:${viewportId}`,
      theme: effectiveTerminalThemeRef.current,
      fontSize: fontSizeRef.current,
      active: activeRef.current,
      isMobile: () => isMobileLayoutRef.current,
      copyOnSelectEnabled: copyOnSelectRef.current,
      defaultNotificationTitle: tRef.current(TERMINAL_COPY.notificationBellTitle),
      ctors: xtermCtors,
      onData: (data) => {
        const isSynthetic = syntheticDispatchDepthRef.current > 0
        if (wsClient.isInputLocked) {
          const probe = stripTerminalQueryResponses(data)
          if (!isSynthetic && probe.length > 0 && !isNonKeyboardTerminalData(probe)) {
            revealTransientStatusNowRef.current()
          }
          return
        }
        let finalData = data
        if (
          !isSynthetic &&
          hasActiveMobileModifier(modifiersRef.current) &&
          !isNonKeyboardTerminalData(data)
        ) {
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
      onPasteImages: (files) => {
        handlePasteImagesRef.current(files)
      },
      isAgentTerminal: () => terminalPresetIdRef.current !== 'shell',
      onAgentCtrlVInsecureHint: () => {
        ctx.notify(tRef.current(TERMINAL_COPY.pasteAgentCtrlVInsecureHint), 'warning')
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
          handleResetFontSizeRef.current()
        } else {
          handleAdjustFontSizeRef.current(dir === 'in' ? 1 : -1)
        }
      },
      onToggleSendBox: () => {
        handleToggleSendBoxRef.current()
      },
      onOpenShortcuts: () => {
        onOpenShortcutsPopoverRef.current?.()
      },
      onClearTerminal: () => {
        void handleClearTerminalRef.current()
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
        if (!activeRef.current || keepAliveBoundaryRef.current?.isHidden() === true) return
        panControllerRef.current?.scheduleSync()
      },
      onScrollbackStateChange: (next) => {
        setScrollbackState(next)
      },
      onMobileLinkTap: (url) => {
        setPendingMobileLink({ url })
      },
    })
    managerRef.current = manager
    lastSyncedThemeRef.current = effectiveTerminalThemeRef.current
    manager.mount(container)
    wsClient.connect()
    setScrollbackState({ scrolledUp: false, newLines: 0 })
    setPendingMobileLink(null)

    const panController = attachMobileViewportPan(
      container,
      () => manager.getCursorRowRatio(),
      {
        panBus: mobilePanBus,
        getLockedHeight: () => {
          const locked = lockedStageSizeRef.current?.height
          if (locked && locked > 0) return locked
          const rect = container.getBoundingClientRect()
          return Math.max(container.offsetHeight, Math.round(rect.height))
        },
        getTermMetrics: () => manager.getMobilePanMetrics(),
      },
    )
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
            baseXtermNativeKeyboardDisabledRef.current,
          )
        }
      },
      onSyntheticDispatch: runSyntheticDispatch,
      onCopied: () => {
        flashCopiedNotice()
      },
      onPinchZoom: (dir) => {
        handleAdjustFontSizeRef.current(dir === 'in' ? 1 : -1)
      },
      onPanStart: () => panController.onPanStart(),
      onPanEnd: () => panController.onPanEnd(),
      onVerticalPanDelta: (dy) => panController.consumeVerticalDelta(dy),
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
      if (keepAliveBoundary !== null && keepAliveBoundary.isHidden() && container.isConnected) {
        return
      }
      disposeRuntime()
    }
    // Re-create only when terminal identity or compact mode changes; theme/fontSize/active/prefs sync via dedicated effects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminal.id, compact, viewportId, keepAliveBoundary, registerOrTouchKeepAlive, unregisterKeepAlive])

  // Sync active state pre-paint (WebGL single-lease, bottom-pin scroll restore, canvas repaint & ResizeObserver guard).
  // Cleanup calls `setActive(false)` so `<Activity mode="hidden">` deactivates immediately without interfering with `dispose()`.
  useIsomorphicLayoutEffect(() => {
    managerRef.current?.setActive(active)
    if (active) {
      wsClientRef.current?.notifyActive()
    }
    return () => {
      managerRef.current?.setActive(false)
    }
  }, [active])

  // Auto-focus xterm canvas on PC when the full-screen terminal activates or switches terminals.
  // Mobile stays untouched (no OS keyboard pop), and open dialogs/drawers or external inputs are never stolen.
  useEffect(() => {
    if (!active || isMobileLayout || !autoFocusOnActivate) return
    let cancelled = false
    const tryFocus = (): void => {
      if (cancelled) return
      const blocked =
        autoFocusBlockedRef.current ||
        xtermNativeKeyboardDisabledRef.current ||
        searchOpenRef.current ||
        desktopSendBoxOpenRef.current ||
        selectModeRef.current ||
        urlDrawerOpenRef.current
      if (
        !shouldAutoFocusTerminalCanvas({
          active: activeRef.current,
          isMobile: isMobileLayoutRef.current,
          autoFocusOnActivate,
          blocked,
          container: containerRef.current,
        })
      ) {
        return
      }
      managerRef.current?.focus()
    }
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(tryFocus)
      return () => {
        cancelled = true
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      }
    }
    const timer = setTimeout(tryFocus, 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [active, isMobileLayout, autoFocusOnActivate, terminal.id, compact])

  useEffect(() => {
    syncXtermTextareaMobileLock(
      managerRef.current?.getTerminal() ?? null,
      xtermNativeKeyboardDisabled,
    )
  }, [xtermNativeKeyboardDisabled, mobileActivePanel, keybarVisibility, terminal.id, compact])

  // Sync server-side focus strictly from viewport visibility (`active && pageVisible`).
  // Cleanup drops server focus to `false` immediately when `<Activity mode="hidden">` hides the
  // subtree while keeping the WebSocket alive (preserving background status-light notifications).
  useEffect(() => {
    const ws = wsClientRef.current
    if (ws && (lastFocusSyncRef.current?.ws !== ws || lastFocusSyncRef.current.focused !== isViewportVisible)) {
      lastFocusSyncRef.current = { ws, focused: isViewportVisible }
      ws.sendFocus(isViewportVisible)
    }
    return () => {
      const currentWs = wsClientRef.current
      if (
        currentWs &&
        (lastFocusSyncRef.current?.ws !== currentWs || lastFocusSyncRef.current.focused !== false)
      ) {
        lastFocusSyncRef.current = { ws: currentWs, focused: false }
        currentWs.sendFocus(false)
      }
    }
  }, [isViewportVisible, terminal.id, compact])

  // Sync Light/Dark xterm palette and clear WebGL glyph atlas only when the effective canvas theme
  // actually changes (never on initial mount or `<Activity mode="visible">` wake with unchanged theme).
  useEffect(() => {
    if (lastSyncedThemeRef.current === effectiveTerminalTheme) return
    lastSyncedThemeRef.current = effectiveTerminalTheme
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

  // Track mobile breakpoint / coarse pointer state for locked-height mobile viewport pan.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = (): void => {
      setIsMobileLayout(isMobileViewport())
    }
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
          /* ignore */
        }
      }
    }
    return () => {
      window.removeEventListener('resize', update)
      for (const mq of mqs) {
        mq.removeEventListener('change', update)
      }
    }
  }, [])

  // Lock full-screen mobile canvas height via ResizeObserver on `.term-canvas-host` + `mobilePanBus`
  // so opening/closing the OS keyboard, SendBox, or Virtual Keyboard NEVER triggers tmux row shrinkage.
  useEffect(() => {
    const clearShrinkTimer = (): void => {
      if (shrinkSettleTimerRef.current !== null) {
        clearTimeout(shrinkSettleTimerRef.current)
        shrinkSettleTimerRef.current = null
      }
    }

    if (!isMobileLayout || !active) {
      clearShrinkTimer()
      allowShrinkOnceRef.current = false
      pendingShrinkOnKeyboardCloseRef.current = false
      syncStageSizeRef.current = () => {}
      if (!isMobileLayout) {
        mobilePanBus.setVisibleHeight(0)
        if (lockedStageSizeRef.current !== null) {
          lockedStageSizeRef.current = null
          setLockedStageSize(null)
        }
      }
      return
    }

    const stageEl = canvasHostRef.current
    if (!stageEl) return

    const syncStageSize = (): void => {
      const rect = stageEl.getBoundingClientRect()
      const width = Math.round(stageEl.clientWidth > 0 ? stageEl.clientWidth : rect.width)
      const height = Math.round(stageEl.clientHeight > 0 ? stageEl.clientHeight : rect.height)
      if (width <= 0 || height <= 0) return

      if (stageEl.scrollTop !== 0) {
        stageEl.scrollTop = 0
      }

      mobilePanBus.setVisibleHeight(height)

      const osKeyboardOpen =
        mobileKeyboardOpenRef.current ||
        Boolean(stageRef.current?.hasAttribute('data-keyboard-visible'))
      const isKeyboardOpen = mobilePanelLockedRef.current || osKeyboardOpen

      if (isKeyboardOpen) {
        clearShrinkTimer()
      } else if (
        pendingShrinkOnKeyboardCloseRef.current &&
        shrinkSettleTimerRef.current === null
      ) {
        shrinkSettleTimerRef.current = setTimeout(() => {
          shrinkSettleTimerRef.current = null
          if (!pendingShrinkOnKeyboardCloseRef.current) return
          const stillOpen =
            mobilePanelLockedRef.current ||
            mobileKeyboardOpenRef.current ||
            Boolean(stageRef.current?.hasAttribute('data-keyboard-visible'))
          if (stillOpen) return
          pendingShrinkOnKeyboardCloseRef.current = false
          allowShrinkOnceRef.current = true
          syncStageSize()
        }, MOBILE_HEIGHT_SETTLE_MS)
      }

      const next = resolveNextLockedStageSize(lockedStageSizeRef.current, {
        width,
        height,
        isKeyboardOpen,
        allowShrinkForLayoutChange: allowShrinkOnceRef.current,
      })

      if (next !== lockedStageSizeRef.current) {
        lockedStageSizeRef.current = next
        allowShrinkOnceRef.current = false
        pendingShrinkOnKeyboardCloseRef.current = false
        clearShrinkTimer()
        setLockedStageSize(next)
      } else if (!isKeyboardOpen && allowShrinkOnceRef.current) {
        allowShrinkOnceRef.current = false
      }

      const lockedH = lockedStageSizeRef.current?.height ?? 0
      if (!isKeyboardOpen && lockedH > 0 && height >= lockedH) {
        if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) {
          window.scrollTo(0, 0)
        }
        managerRef.current?.refreshCanvas()
      }
    }

    syncStageSizeRef.current = syncStageSize
    syncStageSize()

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        syncStageSizeRef.current = () => {}
        clearShrinkTimer()
      }
    }

    const observer = new ResizeObserver(() => {
      syncStageSize()
    })
    observer.observe(stageEl)

    return () => {
      observer.disconnect()
      syncStageSizeRef.current = () => {}
      clearShrinkTimer()
    }
  }, [isMobileLayout, active, mobilePanBus])

  // Re-anchor locked stage height once when user explicitly toggles mobile SendBox open
  // while no keyboard/bottom panel is active (never shrinking during multi-line typing).
  const showMobileSendBox = mobileActivePanel === 'sendbox'
  useEffect(() => {
    const prevBottomPanelOpen = prevBottomPanelOpenRef.current
    const prevSendBox = prevMobileSendBoxRef.current
    prevBottomPanelOpenRef.current = mobilePanelLocked
    prevMobileSendBoxRef.current = showMobileSendBox

    if (!isMobileLayout || !active) return

    if (!prevBottomPanelOpen && !mobilePanelLocked && !prevSendBox && showMobileSendBox) {
      const osKeyboardOpen =
        mobileKeyboardOpenRef.current ||
        Boolean(stageRef.current?.hasAttribute('data-keyboard-visible'))
      if (!osKeyboardOpen) {
        allowShrinkOnceRef.current = true
        pendingShrinkOnKeyboardCloseRef.current = false
        syncStageSizeRef.current()
      } else {
        pendingShrinkOnKeyboardCloseRef.current = true
      }
    }
  }, [isMobileLayout, active, showMobileSendBox, mobilePanelLocked])

  // Sync mobile visualViewport height, scroll reset, and `data-keyboard-visible` synchronously.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    return attachVisualViewportSync(el, {
      onResize: ({ keyboardOpen }) => {
        const wasOpen = mobileKeyboardOpenRef.current
        mobileKeyboardOpenRef.current = keyboardOpen
        managerRef.current?.setFitFrozen(
          mobilePanelLockedRef.current || selectModeRef.current || keyboardOpen,
        )
        if (canvasHostRef.current && canvasHostRef.current.scrollTop !== 0) {
          canvasHostRef.current.scrollTop = 0
        }
        syncStageSizeRef.current()
        if (wasOpen && !keyboardOpen) {
          if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) {
            window.scrollTo(0, 0)
          }
          if (!touchSelectingRef.current) {
            panControllerRef.current?.sync(true)
          }
          managerRef.current?.refreshCanvas()
        }
        setMobileKeyboardOpen(keyboardOpen)
      },
      onScrollReset: () => {
        if (canvasHostRef.current && canvasHostRef.current.scrollTop !== 0) {
          canvasHostRef.current.scrollTop = 0
        }
      },
    })
  }, [])

  const mobileLockedHeight = isMobileLayout ? (lockedStageSize?.height ?? null) : null

  // Coordinate FitAddon freeze and GPU viewport pan across OS soft keyboard, mobile panels, and select mode.
  useEffect(() => {
    managerRef.current?.setFitFrozen(mobilePanelLocked || selectMode || mobileKeyboardOpen)
    panControllerRef.current?.setActive(isMobileLayout || mobileKeyboardOpen || mobilePanelLocked)
  }, [isMobileLayout, mobilePanelLocked, selectMode, mobileKeyboardOpen, terminal.id, compact])

  // Sync viewport pan cleanly without animation when locked height updates on mobile.
  useEffect(() => {
    if (!isMobileLayout || !active || touchSelectingRef.current) return
    panControllerRef.current?.sync(false)
  }, [isMobileLayout, active, mobileLockedHeight])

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
    if (!xtermNativeKeyboardDisabledRef.current) {
      managerRef.current?.focus()
    }
  }, [])

  const handleRedraw = useCallback((): void => {
    managerRef.current?.fitIfVisible(true)
    wsClientRef.current?.sendRedraw()
  }, [])

  const handleClearTerminal = useCallback(async (): Promise<void> => {
    try {
      const res = (await ctx.callAction('clear', { id: terminal.id })) as {
        clearedHistory?: boolean
        alternateScreen?: boolean
      }
      if (res?.alternateScreen) {
        ctx.notify(t(TERMINAL_COPY.clearTerminalAlternateHint), 'info')
      }
    } catch (err) {
      ctx.notify(formatErrorMessage(err), 'error')
    }
  }, [ctx, terminal.id, t])
  handleClearTerminalRef.current = handleClearTerminal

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

  const handleCycleThemeMode = useCallback((): void => {
    setThemeMode((prev) => nextTerminalThemeMode(prev))
  }, [setThemeMode])

  const handleScrollToBottom = useCallback((): void => {
    managerRef.current?.scrollToBottom()
    setScrollbackState({ scrolledUp: false, newLines: 0 })
    if (isMobileLayoutRef.current) {
      mobilePanBus.resetToCursor('always')
    }
    if (!xtermNativeKeyboardDisabledRef.current) {
      managerRef.current?.focus()
    }
  }, [mobilePanBus])

  const handleToggleSendBox = useCallback((): void => {
    setDesktopSendBoxOpen((prev) => {
      if (prev && !xtermNativeKeyboardDisabledRef.current) {
        managerRef.current?.focus()
      }
      return !prev
    })
  }, [])
  handleToggleSendBoxRef.current = handleToggleSendBox

  const handleInsertToSendBox = useCallback((text: string): void => {
    sendBoxInsertSeqRef.current += 1
    setPendingSendBoxInsert({ seq: sendBoxInsertSeqRef.current, text })
    setDesktopSendBoxOpen(true)
  }, [])

  const handleFocusTerminal = useCallback((): void => {
    if (!xtermNativeKeyboardDisabledRef.current) {
      managerRef.current?.focus()
    }
  }, [])

  const blurMobileSendBoxIfFocused = useCallback((target: EventTarget | null): void => {
    if (mobileActivePanelRef.current !== 'sendbox' || typeof document === 'undefined') return
    const host = canvasHostRef.current
    const container = containerRef.current
    const isCanvasTap =
      target !== null &&
      (target === host ||
        (container !== null && (target === container || container.contains(target as Node))))
    if (!isCanvasTap) return
    const activeEl = document.activeElement as HTMLElement | null
    if (
      activeEl &&
      activeEl.tagName === 'TEXTAREA' &&
      activeEl.classList.contains('term-sendbox-textarea') &&
      typeof activeEl.blur === 'function'
    ) {
      activeEl.blur()
    }
  }, [])

  const handleSendMobileSequence = useCallback(
    (seq: string): void => {
      const cleaned = stripTerminalQueryResponses(seq)
      if (cleaned.length === 0) return
      if (wsClientRef.current?.isInputLocked) {
        if (!isNonKeyboardTerminalData(cleaned)) {
          revealTransientStatusNow()
        }
        return
      }
      if (!isNonKeyboardTerminalData(cleaned)) {
        mobilePanBus.resetToCursor(resolvePanResetModeForInput(cleaned))
      }
      wsClientRef.current?.sendData(cleaned)
    },
    [mobilePanBus, revealTransientStatusNow],
  )

  // Bind imperative controller handle & notify parent header of state updates.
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
    return () => {
      if (controllerRef) controllerRef.current = null
    }
  }, [
    controllerRef,
    handleToggleSendBox,
    handleInsertToSendBox,
    handleFocusTerminal,
    handleOpenSearch,
    handleCloseSearch,
    handleOpenUrlDrawer,
    handleOpenSelectMode,
    handleAdjustFontSize,
    handleResetFontSize,
    handleRedraw,
    handleClearTerminal,
    handleToggleNotifications,
    handleToggleKeybar,
    handleCycleThemeMode,
    handleScrollToBottom,
    handleSendMobileSequence,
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
  }, [
    onViewportStateChange,
    desktopSendBoxOpen,
    searchOpen,
    fontSize,
    defaultFontSize,
    desktopNotifications,
    keybarVisibility,
    keybarChecked,
    themeMode,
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

  const getXterm = useCallback(() => managerRef.current?.getTerminal() ?? null, [])

  const isNodeRestarting =
    connectionPhase === 'reconnecting' && statusReason === 'node_restarting'

  const isTerminalConnError =
    connectionPhase === 'error' || connectionPhase === 'closed'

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
    (connectionPhase === 'connecting' ||
      connectionPhase === 'authenticating' ||
      connectionPhase === 'reconnecting')

  useEffect(() => {
    if (!isGraceGatedTransientState) {
      setTransientGraceElapsed(false)
      return
    }
    if (reconnectGraceMs <= 0) {
      setTransientGraceElapsed(true)
      return
    }
    const timer = setTimeout(() => {
      setTransientGraceElapsed(true)
    }, reconnectGraceMs)
    return () => {
      clearTimeout(timer)
    }
  }, [isGraceGatedTransientState, reconnectGraceMs])

  const isSilentGraceActive = isGraceGatedTransientState && !transientGraceElapsed
  const controlsDisabled = inputLocked && !isSilentGraceActive

  const statusPill = useMemo((): {
    testId: string
    kind: 'offline' | 'node-restarting' | 'error' | 'connecting' | 'reconnecting' | 'exited'
    tone: 'neutral' | 'warn' | 'err'
    indicator: 'spinner' | 'dot'
    label: string
    tooltip?: string
    action: 'reconnect' | 'restart' | null
    dismissible?: boolean
  } | null => {
    if (terminal.processState === 'offline') {
      return {
        testId: 'terminal-offline-banner',
        kind: 'offline',
        tone: 'warn',
        indicator: 'dot',
        label: t(TERMINAL_COPY.offlineBanner),
        action: null,
      }
    }
    if (isNodeRestarting) {
      return {
        testId: 'terminal-reconnecting-banner',
        kind: 'node-restarting',
        tone: 'warn',
        indicator: 'spinner',
        label: t(TERMINAL_COPY.nodeRestartingBanner),
        action: 'reconnect',
      }
    }
    if (isTerminalConnError) {
      return {
        testId: 'terminal-error-banner',
        kind: 'error',
        tone: 'err',
        indicator: 'dot',
        label: t(TERMINAL_COPY.connectionErrorBanner),
        ...(statusReason ? { tooltip: statusReason } : {}),
        action: 'reconnect',
      }
    }
    if (isGraceGatedTransientState && transientGraceElapsed) {
      const isInitialAttach =
        reconnectFailures === 0 &&
        (connectionPhase === 'connecting' ||
          connectionPhase === 'authenticating' ||
          statusReason === 'attaching')
      if (isInitialAttach) {
        return {
          testId: 'terminal-connecting-banner',
          kind: 'connecting',
          tone: 'neutral',
          indicator: 'spinner',
          label: t(TERMINAL_COPY.connectingBanner),
          action: null,
        }
      }
      const stalled = reconnectFailures >= RECONNECT_STALLED_ATTEMPTS
      return {
        testId: 'terminal-reconnecting-banner',
        kind: 'reconnecting',
        tone: stalled ? 'warn' : 'neutral',
        indicator: stalled ? 'dot' : 'spinner',
        label: stalled
          ? t(TERMINAL_COPY.reconnectStalledBanner)
          : t(TERMINAL_COPY.reconnectingBanner),
        action: 'reconnect',
      }
    }
    if (terminal.processState === 'exited' && exitedDismissedGen !== terminal.generation) {
      return {
        testId: 'terminal-exited-banner',
        kind: 'exited',
        tone: 'neutral',
        indicator: 'dot',
        label: `${t(TERMINAL_COPY.exitedBanner)}${
          terminal.exitCode !== undefined && terminal.exitCode !== null
            ? ` (exit ${terminal.exitCode})`
            : ''
        }`,
        action: onRestart ? 'restart' : null,
        dismissible: true,
      }
    }
    return null
  }, [
    terminal.processState,
    terminal.exitCode,
    terminal.generation,
    isNodeRestarting,
    isTerminalConnError,
    isGraceGatedTransientState,
    transientGraceElapsed,
    reconnectFailures,
    connectionPhase,
    statusReason,
    exitedDismissedGen,
    onRestart,
    t,
  ])

  const shiftRightStatusPills = searchOpen || statusPill !== null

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
      {/* Non-occluding single-row horizontal DesktopMacroStrip when pinned */}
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

      {/* Edge-to-edge xterm canvas + zero-footprint floating overlays */}
      <div
        ref={canvasHostRef}
        className={`term-canvas-host${imageDragOver ? ' term-canvas-host--drag-over' : ''}`}
        data-activity-scroll="manual"
        onDragEnter={handleCanvasDragEnter}
        onDragOver={handleCanvasDragOver}
        onDragLeave={handleCanvasDragLeave}
        onDrop={handleCanvasDrop}
        onPointerDown={(e) => {
          blurMobileSendBoxIfFocused(e.target)
        }}
        onClick={(e) => {
          blurMobileSendBoxIfFocused(e.target)
        }}
      >
        <div
          ref={containerRef}
          className={`term-xterm-container${mobileLockedHeight ? ' term-xterm-container--locked' : ''}${touchSelecting ? ' term-touch-selecting' : ''}`}
          style={mobileLockedHeight ? { height: `${mobileLockedHeight}px` } : undefined}
          data-testid="terminal-xterm-container"
          data-swipe-allow={!selectMode && !touchSelecting ? 'true' : undefined}
          onClick={() => {
            if (!xtermNativeKeyboardDisabled && !touchSelectingRef.current) {
              managerRef.current?.focus()
            }
          }}
        />

        {/* Zero-reflow Floating Top-Center Status Pill (grace-gated for transient reconnects) */}
        {statusPill !== null && !selectMode ? (
          <div
            className={`term-status-pill${statusPill.tone !== 'neutral' ? ` term-status-pill--${statusPill.tone}` : ''}${statusPill.action === null && !statusPill.dismissible ? ' term-status-pill--text-only' : ''}${searchOpen ? ' term-status-pill--below-search' : ''}`}
            role="status"
            aria-live="polite"
            title={statusPill.tooltip}
            data-testid={statusPill.testId}
            data-status-pill={statusPill.kind}
          >
            {statusPill.indicator === 'spinner' ? (
              <HelmxIcon
                name="loader"
                size={12}
                className="term-status-pill-icon term-shortcut-running-spin"
              />
            ) : (
              <span className="term-status-pill-dot" aria-hidden="true" />
            )}
            <span className="term-status-pill-text">{statusPill.label}</span>
            {statusPill.action !== null || statusPill.dismissible ? (
              <div className="term-status-pill-actions">
                {statusPill.action === 'reconnect' ? (
                  <Button
                    variant="inline"
                    size="xs"
                    icon="refresh-cw"
                    onPointerDown={(e) => e.preventDefault()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleReconnectNow}
                  >
                    {t(TERMINAL_COPY.reconnectNow)}
                  </Button>
                ) : statusPill.action === 'restart' && onRestart ? (
                  <Button
                    variant="inline"
                    size="xs"
                    icon="rotate-cw"
                    onPointerDown={(e) => e.preventDefault()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={onRestart}
                  >
                    {t(TERMINAL_COPY.restart)}
                  </Button>
                ) : null}
                {statusPill.dismissible ? (
                  <IconButton
                    variant="ghost"
                    size="xs"
                    icon="x"
                    label={t(TERMINAL_COPY.dismissStatusPill)}
                    onPointerDown={(e) => e.preventDefault()}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setExitedDismissedGen(terminal.generation)}
                  />
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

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

        {/* Floating Top-Right Image Upload Status Pill (zero layout shift) */}
        {uploadingImageCount > 0 ? (
          <div
            className={`term-copied-pill${shiftRightStatusPills ? ' term-copied-pill--below-search' : ''}`}
            role="status"
            data-testid="terminal-image-uploading-indicator"
          >
            <HelmxIcon name="loader" size={12} className="term-shortcut-running-spin" />
            <span>{t(TERMINAL_COPY.imageUploading)}</span>
          </div>
        ) : null}

        {/* Floating Drag-and-Drop Image Target Overlay */}
        {imageDragOver && !selectMode ? (
          <div className="term-image-drop-overlay" data-testid="terminal-image-drop-overlay">
            <div className="term-image-drop-pill">
              <HelmxIcon name="upload" size={14} />
              <span>{t(TERMINAL_COPY.imageDropHint)}</span>
            </div>
          </div>
        ) : null}

        {/* Floating Top-Right Touch-Selection Hint Pill (non-interactive) */}
        {touchSelecting && uploadingImageCount === 0 ? (
          <div
            className={`term-copied-pill${shiftRightStatusPills ? ' term-copied-pill--below-search' : ''}`}
            role="status"
            data-testid="terminal-touch-selecting-indicator"
          >
            <HelmxIcon name="copy" size={12} />
            <span>{t(TOUCH_SELECTING_HINT)}</span>
          </div>
        ) : null}

        {/* Floating Top-Right Subtle Copied Pill (1.5s auto-fade, zero layout shift) */}
        {copiedNotice && !touchSelecting && uploadingImageCount === 0 ? (
          <div
            className={`term-copied-pill${shiftRightStatusPills ? ' term-copied-pill--below-search' : ''}`}
            role="status"
            data-testid="terminal-copied-indicator"
          >
            <HelmxIcon name="check" size={12} />
            <span>{t(TERMINAL_COPY.copied)}</span>
          </div>
        ) : null}

        {/* Floating Bottom-Right Scroll-to-Bottom Pill (ONLY visible when scrolled away from bottom) */}
        {scrollbackState.scrolledUp && !selectMode ? (
          <button
            type="button"
            className={`term-scroll-bottom-pill${desktopSendBoxOpen ? ' term-scroll-bottom-pill--above-sendbox' : ''}${pendingMobileLink ? ' term-scroll-bottom-pill--above-link-pill' : ''}`}
            aria-label={t(TERMINAL_COPY.scrollToBottom)}
            title={t(TERMINAL_COPY.scrollToBottom)}
            data-testid="terminal-scroll-bottom-pill"
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleScrollToBottom}
          >
            <HelmxIcon name="arrow-down-to-line" size={13} />
            <span className="tabular-nums">
              {scrollbackState.newLines > 0
                ? formatScrollToBottomWithCount(scrollbackState.newLines, locale)
                : t(TERMINAL_COPY.scrollToBottom)}
            </span>
          </button>
        ) : null}

        {/* Mobile Link Tap Confirmation Pill (Quiet Surface floating bar inside canvas) */}
        {pendingMobileLink && !selectMode ? (
          <div
            ref={mobileLinkPillRef}
            className="term-mobile-link-pill"
            role="dialog"
            aria-label={t(TERMINAL_COPY.extractedLinksTitle)}
            data-testid="terminal-mobile-link-pill"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="term-mobile-link-url mono" title={pendingMobileLink.url}>
              {pendingMobileLink.url}
            </span>
            <div className="term-mobile-link-actions">
              <Button
                variant="secondary"
                size="xs"
                icon="copy"
                onClick={() => {
                  const targetUrl = pendingMobileLink.url
                  setPendingMobileLink(null)
                  void copyTextPreservingFocus(targetUrl).then((ok) => {
                    if (ok) flashCopiedNotice()
                  })
                }}
              >
                {t(TERMINAL_COPY.copy)}
              </Button>
              {pendingMobileLinkMeta?.forwardPort !== undefined ? (
                <Button
                  variant="secondary"
                  size="xs"
                  icon="network"
                  pending={forwardingMobileLink}
                  disabled={forwardingMobileLink}
                  onClick={() => void handleMobileLinkPortForward()}
                >
                  {t(TERMINAL_COPY.portForwardShort)}
                </Button>
              ) : null}
              {pendingMobileLinkMeta?.isHttp ? (
                <Button
                  variant="primary"
                  size="xs"
                  icon="external-link"
                  onClick={() => {
                    openSafeExternalUrl(pendingMobileLink.url)
                    setPendingMobileLink(null)
                  }}
                >
                  {t(TERMINAL_COPY.openLink)}
                </Button>
              ) : null}
              <IconButton
                variant="ghost"
                size="xs"
                icon="x"
                label={t(TERMINAL_COPY.dismissLinkPrompt)}
                onClick={() => setPendingMobileLink(null)}
              />
            </div>
          </div>
        ) : null}

        {/* Zero-Reflow Floating Desktop Composer-Grade SendBox */}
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
              if (!xtermNativeKeyboardDisabledRef.current) {
                managerRef.current?.focus()
              }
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
            onExtractLinks={() => {
              setSelectMode(false)
              handleOpenUrlDrawer()
            }}
            onAskHelmx={handleAskHelmx}
          />
        ) : null}
      </div>

      {/* tern-style flex-wrap mobile keybar, shortcut deck, SendBox & virtual keyboard */}
      <MobileControls
        disabled={controlsDisabled}
        sendDisabled={inputLocked}
        onBlockedAttempt={revealTransientStatusNow}
        visibility={keybarVisibility}
        terminalId={terminal.id}
        activePresetId={terminal.presetId}
        modifiers={modifiers}
        onModifiersChange={setModifiers}
        preferences={preferences}
        getXterm={getXterm}
        onPanelOpenChange={setMobilePanelLocked}
        onActivePanelChange={setMobileActivePanel}
        onSendSequence={handleSendMobileSequence}
        onOpenSelectMode={handleOpenSelectMode}
        onOpenToolbarManager={onOpenToolbarManager}
        onOpenKeybindingManager={onOpenShortcutsManager}
        onUploadImages={uploadTerminalImages}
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
