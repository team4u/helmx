/**
 * Pure presentation overlays and menus for `TerminalViewport`:
 * - `TerminalMoreMenu` (unified `...` dropdown menu)
 * - `TextSelectionOverlay` (native HTML `<pre>` selection + Ask Helmx)
 * - `ViewportStatusPill`, `ViewportSearchPill`, `ViewportNoticePills`, `ViewportMobileLinkPill`
 * Exports ONLY PascalCase React components and TS types (strict Fast Refresh).
 */
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  HelmxIcon,
  IconButton,
  Kbd,
  SearchBox,
  formatShortcutDisplay,
  isElementVisibleInDocument,
  isImeComposingEvent,
  useScreenTabHost,
} from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import {
  TERMINAL_COPY,
  TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MIN_FONT_SIZE,
  formatScrollToBottomWithCount,
  type TerminalListItem,
} from './types.ts'
import { TERMINAL_INPUT_COPY } from './keybindings.ts'
import { copyTextPreservingFocus, formatTerminalShortcut, openSafeExternalUrl } from './clipboard-links.ts'
import type { ScrollbackStateSnapshot, SearchResultsSnapshot } from './xterm-manager.ts'
import type { TerminalViewportController, TerminalViewportUiState } from './TerminalViewport.tsx'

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
  onOpenCreate?: () => void
  onRequestDuplicate?: () => void
  onRequestNewFromTerminal?: () => void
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
  onRequestDuplicate,
  onRequestNewFromTerminal,
  onRequestRename,
  onRestart,
  onRequestClose,
}: TerminalMoreMenuProps): ReactNode {
  const t = usePluginTranslator()
  const searchShortcut = formatTerminalShortcut('⌘F', 'Ctrl+Shift+F')
  const clearShortcut = formatShortcutDisplay('Mod+Shift+L')
  const zoomOutShortcut = formatTerminalShortcut('⌘-', 'Ctrl+Shift+-')
  const zoomResetShortcut = formatTerminalShortcut('⌘0', 'Ctrl+Shift+0')
  const zoomInShortcut = formatTerminalShortcut('⌘=', 'Ctrl+Shift+=')
  const fontModified = viewportState.fontSize !== viewportState.defaultFontSize

  const globalManagementItems = (
    <>
      {onOpenPresets ? (
        <DropdownMenuItem icon="sliders" data-testid="terminal-menu-manage-presets" onSelect={onOpenPresets}>
          {t(TERMINAL_COPY.managePresets)}
        </DropdownMenuItem>
      ) : null}
      {onOpenShortcutsManager ?? onOpenToolbarManager ? (
        <DropdownMenuItem
          icon="zap"
          data-testid="terminal-menu-manage-shortcuts"
          onSelect={onOpenShortcutsManager ?? onOpenToolbarManager}
        >
          {t(TERMINAL_INPUT_COPY.unifiedManagerTitle)}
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
      <DropdownMenuContent align="end" portalled inline={inline} className="term-more-menu" data-testid="terminal-more-menu">
        {onOpenCreate ? (
          <div className="term-more-new-terminal-slot">
            <DropdownMenuItem icon="plus" data-testid="terminal-menu-new-terminal" onSelect={onOpenCreate}>
              {t(TERMINAL_COPY.newTerminal)}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </div>
        ) : null}
        {terminal ? (
          <>
            <DropdownMenuItem
              icon="search"
              shortcut={<Kbd size="sm" desktopOnly>{searchShortcut}</Kbd>}
              onSelect={() => controllerRef.current?.openSearch()}
            >
              {t(TERMINAL_COPY.search)}
            </DropdownMenuItem>
            <DropdownMenuItem icon="globe" onSelect={() => controllerRef.current?.openUrlExtractor()}>
              {t(TERMINAL_COPY.extractLinks)}
            </DropdownMenuItem>
            <DropdownMenuItem icon="copy" onSelect={() => controllerRef.current?.openSelectMode()}>
              {t(TERMINAL_COPY.selectText)}
            </DropdownMenuItem>
            {onRequestRename ? (
              <DropdownMenuItem icon="edit-3" data-testid="terminal-menu-rename" onSelect={onRequestRename}>
                {t(TERMINAL_COPY.rename)}
              </DropdownMenuItem>
            ) : null}
            {onRequestDuplicate ? (
              <DropdownMenuItem icon="copy" data-testid="terminal-menu-duplicate" onSelect={onRequestDuplicate}>
                {t(TERMINAL_COPY.duplicateTerminal)}
              </DropdownMenuItem>
            ) : null}
            {onRequestNewFromTerminal ? (
              <DropdownMenuItem icon="layers" data-testid="terminal-menu-new-from-terminal" onSelect={onRequestNewFromTerminal}>
                {t(TERMINAL_COPY.newFromTerminal)}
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
            <DropdownMenuItem icon="refresh-cw" onSelect={() => controllerRef.current?.redraw()}>
              {t(TERMINAL_COPY.redraw)}
            </DropdownMenuItem>
            <div
              className="term-more-menu-font-row flex-between"
              data-testid="terminal-menu-font-size-row"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => { if (e.key !== 'Escape') e.stopPropagation() }}
            >
              <span className="term-more-menu-font-label flex-row-md">
                <HelmxIcon name="zoom-in" size={14} className="term-more-menu-font-icon shrink-0" />
                <span>{t(TERMINAL_COPY.fontSize)}</span>
              </span>
              <div className="flex-row-sm shrink-0">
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
                  className={`term-more-menu-font-value mono tabular-nums${fontModified ? ' term-more-menu-font-value--modified' : ''}`}
                  data-testid="terminal-menu-reset-font"
                  disabled={!fontModified}
                  title={
                    fontModified
                      ? `${t(TERMINAL_COPY.fontSizeReset)} (${viewportState.defaultFontSize}px · ${zoomResetShortcut})`
                      : `${viewportState.fontSize}px`
                  }
                  aria-label={
                    fontModified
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
              icon="keyboard"
              checked={viewportState.keybarChecked}
              onSelect={() => controllerRef.current?.toggleKeybar()}
            >
              {t(TERMINAL_COPY.showBottomKeybar)}
            </DropdownMenuItem>
            <DropdownMenuItem
              icon={viewportState.themeMode === 'follow' ? 'monitor' : viewportState.themeMode === 'light' ? 'sun' : 'moon'}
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
  active?: boolean
  onClose: () => void
  onExtractLinks?: () => void
  onAskHelmx: (selectedText: string) => void
}

export function TextSelectionOverlay({
  text,
  terminal,
  active = true,
  onClose,
  onExtractLinks,
  onAskHelmx,
}: TextSelectionOverlayProps): ReactNode {
  const t = usePluginTranslator()
  const { active: screenActive } = useScreenTabHost()
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const preRef = useRef<HTMLPreElement | null>(null)
  const [copied, setCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isActiveOverlay = active && screenActive

  useEffect(() => () => {
    if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
  }, [])

  useEffect(() => {
    if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight
  }, [text])

  useEffect(() => {
    if (!isActiveOverlay || typeof window === 'undefined') return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return
      if (
        !isElementVisibleInDocument(overlayRef.current, {
          checkInert: true,
          checkAriaHidden: true,
          checkVisibilityStyle: true,
        })
      ) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): dismiss non-focusable <pre> text selection overlay on Esc (gated by screenActive/visibility/IME)
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isActiveOverlay, onClose])

  const readSelectedOrFallback = (): string => {
    const rawSelection = typeof window !== 'undefined' ? window.getSelection()?.toString() : ''
    return rawSelection && rawSelection.trim().length > 0 ? rawSelection : text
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
    if (await copyTextPreservingFocus(readSelectedOrFallback())) {
      setCopied(true)
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null
        setCopied(false)
      }, 2000)
    }
  }

  return (
    <div
      ref={overlayRef}
      className="term-select-overlay flex-col"
      role="region"
      aria-label={t(TERMINAL_COPY.selectOverlayTitle)}
      data-testid="terminal-select-overlay"
      data-terminal-id={terminal.id}
    >
      <div className="term-select-overlay-bar flex-between flex-wrap shrink-0">
        <div className="term-select-overlay-title flex-row-md">
          <span>{t(TERMINAL_COPY.selectOverlayTitle)}</span>
          <span className="term-select-overlay-hint">{t(TERMINAL_COPY.selectOverlayHint)}</span>
        </div>
        <div className="flex-row-sm">
          <Button variant="secondary" size="sm" onPointerDown={(e) => e.preventDefault()} onClick={handleSelectAll}>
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
              className="term-select-overlay-desktop-only"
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
            onClick={() => onAskHelmx(readSelectedOrFallback())}
          >
            {t(TERMINAL_COPY.askHelmx)}
          </Button>
          <IconButton variant="ghost" size="sm" icon="x" label={t(TERMINAL_COPY.exitSelectMode)} onClick={onClose} />
        </div>
      </div>
      <pre ref={preRef} className="term-select-overlay-pre">
        {text !== '' ? text : t(TERMINAL_COPY.emptyOutput)}
      </pre>
    </div>
  )
}

export interface ViewportStatusPillSpec {
  testId: string
  kind: 'offline' | 'node-restarting' | 'error' | 'connecting' | 'reconnecting' | 'exited'
  tone: 'neutral' | 'warn' | 'err'
  indicator: 'spinner' | 'dot'
  label: string
  tooltip?: string
  action: 'reconnect' | 'restart' | null
  dismissible?: boolean
}

export interface ViewportStatusPillProps {
  pill: ViewportStatusPillSpec
  belowSearch: boolean
  onReconnect: () => void
  onRestart?: () => void
  onDismiss: () => void
}

export function ViewportStatusPill({
  pill,
  belowSearch,
  onReconnect,
  onRestart,
  onDismiss,
}: ViewportStatusPillProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <div
      className={`term-floating-pill term-status-pill${pill.tone !== 'neutral' ? ` term-status-pill--${pill.tone}` : ''}${pill.action === null && !pill.dismissible ? ' term-status-pill--text-only' : ''}${belowSearch ? ' term-status-pill--below-search' : ''}`}
      role="status"
      aria-live="polite"
      title={pill.tooltip}
      data-testid={pill.testId}
      data-status-pill={pill.kind}
    >
      {pill.indicator === 'spinner' ? (
        <HelmxIcon name="loader" size={12} className="term-status-pill-icon term-shortcut-running-spin shrink-0" />
      ) : (
        <span className="term-status-pill-dot shrink-0" aria-hidden="true" />
      )}
      <span className="term-status-pill-text truncate">{pill.label}</span>
      {pill.action !== null || pill.dismissible ? (
        <div className="flex-row-sm shrink-0">
          {pill.action === 'reconnect' ? (
            <Button
              variant="inline"
              size="xs"
              icon="refresh-cw"
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onReconnect}
            >
              {t(TERMINAL_COPY.reconnectNow)}
            </Button>
          ) : pill.action === 'restart' && onRestart ? (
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
          {pill.dismissible ? (
            <IconButton
              variant="ghost"
              size="xs"
              icon="x"
              label={t(TERMINAL_COPY.dismissStatusPill)}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onDismiss}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export interface ViewportSearchPillProps {
  inputRef: RefObject<HTMLInputElement | null>
  query: string
  countLabel: string
  caseSensitive: boolean
  regex: boolean
  regexError: boolean
  match: SearchResultsSnapshot
  onQueryChange: (next: string) => void
  onToggleCase: () => void
  onToggleRegex: () => void
  onSearch: (dir: 'next' | 'prev') => void
  onClose: () => void
}

export function ViewportSearchPill({
  inputRef,
  query,
  countLabel,
  caseSensitive,
  regex,
  regexError,
  match,
  onQueryChange,
  onToggleCase,
  onToggleRegex,
  onSearch,
  onClose,
}: ViewportSearchPillProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <div className="term-floating-pill term-search-pill" data-testid="terminal-search-bar">
      <div className="term-search-pill-input flex-1">
        <SearchBox
          size="sm"
          surface="frameless"
          inputRef={inputRef}
          value={query}
          placeholder={t(TERMINAL_COPY.searchPlaceholder)}
          onChange={onQueryChange}
          onKeyDown={(e) => {
            if (isImeComposingEvent(e)) return
            if (e.key === 'Enter') {
              e.preventDefault()
              onSearch(e.shiftKey ? 'prev' : 'next')
            } else if (e.key === 'Escape') {
              e.preventDefault()
              onClose()
            }
          }}
        />
      </div>
      {countLabel !== '' ? (
        <span
          className={`term-search-count mono tabular-nums nowrap shrink-0${regexError || match.resultCount === 0 ? ' term-search-count--warn' : ''}`}
          data-testid="terminal-search-count"
        >
          {countLabel}
        </span>
      ) : null}
      <Button
        variant={caseSensitive ? 'secondary' : 'ghost'}
        size="xs"
        aria-pressed={caseSensitive}
        title={t(TERMINAL_COPY.caseSensitive)}
        aria-label={t(TERMINAL_COPY.caseSensitive)}
        onClick={onToggleCase}
      >
        <span className="mono">Aa</span>
      </Button>
      <Button
        variant={regex ? 'secondary' : 'ghost'}
        size="xs"
        aria-pressed={regex}
        title={t(TERMINAL_COPY.regexMode)}
        aria-label={t(TERMINAL_COPY.regexMode)}
        onClick={onToggleRegex}
      >
        <span className="mono">.*</span>
      </Button>
      <IconButton
        variant="ghost"
        size="xs"
        icon="chevron-up"
        label={t(TERMINAL_COPY.prevMatch)}
        disabled={query === '' || regexError}
        onClick={() => onSearch('prev')}
      />
      <IconButton
        variant="ghost"
        size="xs"
        icon="chevron-down"
        label={t(TERMINAL_COPY.nextMatch)}
        disabled={query === '' || regexError}
        onClick={() => onSearch('next')}
      />
      <IconButton variant="ghost" size="xs" icon="x" label={t(TERMINAL_COPY.cancel)} onClick={onClose} />
    </div>
  )
}

export interface ViewportNoticePillsProps {
  uploadingAttachmentCount: number
  fileDragOver: boolean
  selectMode: boolean
  touchSelecting: boolean
  copiedNotice: boolean
  belowSearch: boolean
  scrollbackState: ScrollbackStateSnapshot
  desktopSendBoxOpen: boolean
  hasMobileLink: boolean
  onScrollToBottom: () => void
}

export function ViewportNoticePills({
  uploadingAttachmentCount,
  fileDragOver,
  selectMode,
  touchSelecting,
  copiedNotice,
  belowSearch,
  scrollbackState,
  desktopSendBoxOpen,
  hasMobileLink,
  onScrollToBottom,
}: ViewportNoticePillsProps): ReactNode {
  const t = usePluginTranslator()
  const locale = usePluginLocale()
  const rightPillClass = `term-floating-pill term-copied-pill${belowSearch ? ' term-copied-pill--below-search' : ''}`

  return (
    <>
      {uploadingAttachmentCount > 0 ? (
        <div className={rightPillClass} role="status" data-testid="terminal-attachment-uploading-indicator">
          <HelmxIcon name="loader" size={12} className="term-shortcut-running-spin" />
          <span>{t(TERMINAL_COPY.attachmentUploading)}</span>
        </div>
      ) : touchSelecting ? (
        <div className={rightPillClass} role="status" data-testid="terminal-touch-selecting-indicator">
          <HelmxIcon name="copy" size={12} />
          <span>{t(TOUCH_SELECTING_HINT)}</span>
        </div>
      ) : copiedNotice ? (
        <div className={rightPillClass} role="status" data-testid="terminal-copied-indicator">
          <HelmxIcon name="check" size={12} />
          <span>{t(TERMINAL_COPY.copied)}</span>
        </div>
      ) : null}

      {fileDragOver && !selectMode ? (
        <div className="term-image-drop-overlay" data-testid="terminal-file-drop-overlay">
          <div className="term-floating-pill term-image-drop-pill">
            <HelmxIcon name="upload" size={14} />
            <span>{t(TERMINAL_COPY.attachmentDropHint)}</span>
          </div>
        </div>
      ) : null}

      {scrollbackState.scrolledUp && !selectMode ? (
        <button
          type="button"
          className={`term-floating-pill term-scroll-bottom-pill${desktopSendBoxOpen ? ' term-scroll-bottom-pill--above-sendbox' : ''}${hasMobileLink ? ' term-scroll-bottom-pill--above-link-pill' : ''}`}
          aria-label={t(TERMINAL_COPY.scrollToBottom)}
          title={t(TERMINAL_COPY.scrollToBottom)}
          data-testid="terminal-scroll-bottom-pill"
          onPointerDown={(e) => e.preventDefault()}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onScrollToBottom}
        >
          <HelmxIcon name="arrow-down-to-line" size={13} />
          <span className="tabular-nums">
            {scrollbackState.newLines > 0
              ? formatScrollToBottomWithCount(scrollbackState.newLines, locale)
              : t(TERMINAL_COPY.scrollToBottom)}
          </span>
        </button>
      ) : null}
    </>
  )
}

export interface ViewportMobileLinkPillProps {
  pillRef: RefObject<HTMLDivElement | null>
  url: string
  isHttp: boolean
  forwardPort?: number
  forwarding: boolean
  onCopy: () => void
  onForward: () => void
  onDismiss: () => void
}

export function ViewportMobileLinkPill({
  pillRef,
  url,
  isHttp,
  forwardPort,
  forwarding,
  onCopy,
  onForward,
  onDismiss,
}: ViewportMobileLinkPillProps): ReactNode {
  const t = usePluginTranslator()
  return (
    <div
      ref={pillRef}
      className="term-floating-pill term-mobile-link-pill"
      role="dialog"
      aria-label={t(TERMINAL_COPY.extractedLinksTitle)}
      data-testid="terminal-mobile-link-pill"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="term-mobile-link-url flex-1 truncate mono" title={url}>{url}</span>
      <div className="flex-row-sm shrink-0">
        <Button variant="secondary" size="xs" icon="copy" onClick={onCopy}>
          {t(TERMINAL_COPY.copy)}
        </Button>
        {forwardPort !== undefined ? (
          <Button variant="secondary" size="xs" icon="network" pending={forwarding} disabled={forwarding} onClick={onForward}>
            {t(TERMINAL_COPY.portForwardShort)}
          </Button>
        ) : null}
        {isHttp ? (
          <Button
            variant="primary"
            size="xs"
            icon="external-link"
            onClick={() => {
              openSafeExternalUrl(url)
              onDismiss()
            }}
          >
            {t(TERMINAL_COPY.openLink)}
          </Button>
        ) : null}
        <IconButton variant="ghost" size="xs" icon="x" label={t(TERMINAL_COPY.dismissLinkPrompt)} onClick={onDismiss} />
      </div>
    </div>
  )
}
