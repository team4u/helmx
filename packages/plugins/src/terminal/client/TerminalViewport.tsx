/**
 * Interactive Terminal Viewport (`TerminalViewport`).
 * Non-render lifecycle orchestration lives in `./viewport-session.ts` (`TerminalViewportSession`).
 * Re-exports `TerminalMoreMenu` & `TextSelectionOverlay` from `./ViewportOverlays.tsx`.
 * Exports only PascalCase React components and TS types (strict Fast Refresh).
 */
import './terminal-input.css'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { useKeepAliveBoundary, usePersistedState, useScreenTabHost } from '@helmx/ui'
import { useHostProfiles, usePanelShortcut, usePluginContext, usePluginTranslator, usePlugins, useScreenParams, type HelmxPanel } from '@helmx/plugin-client'
import {
  TERMINAL_COPY, TERMINAL_DESKTOP_DEFAULT_FONT_SIZE, TERMINAL_DESKTOP_FONT_SIZE_KEY,
  TERMINAL_MOBILE_DEFAULT_FONT_SIZE, TERMINAL_MOBILE_FONT_SIZE_KEY, isPluginActive,
  nextTerminalThemeMode, parsePersistedBoolean, parsePersistedFontSize,
  parsePersistedKeybarVisibility, parsePersistedTerminalThemeMode,
  resolveDefaultTerminalFontSize, resolveEffectiveTerminalTheme,
  type KeybarVisibilityOverride, type TerminalListItem, type TerminalRuntimeDetail, type TerminalThemeMode,
} from './types.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import { isTerminalElementVisible } from './parse-helpers.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import { isMobileViewport } from './mobile-helpers.ts'
import type { TerminalPreferencesDoc } from './keybindings.ts'
import {
  DEFAULT_RECONNECT_GRACE_MS, TerminalViewportSession, deriveViewportStatusPill, resolveMobileLinkMeta, type ViewportSessionHost,
} from './viewport-session.ts'
import { MobileControls } from './MobileControls.tsx'
import { SendBox } from './SendBox.tsx'
import { DesktopMacroStrip } from './ShortcutDrawers.tsx'
import { UrlExtractorDrawer } from './UrlExtractorDrawer.tsx'
import {
  TerminalMoreMenu, TextSelectionOverlay, ViewportMobileLinkPill, ViewportNoticePills,
  ViewportSearchPill, ViewportStatusPill, type TerminalMoreMenuProps, type TextSelectionOverlayProps,
} from './ViewportOverlays.tsx'

export { TerminalMoreMenu, TextSelectionOverlay, type TerminalMoreMenuProps, type TextSelectionOverlayProps }

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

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

export function TerminalViewport(props: TerminalViewportProps): ReactNode {
  const {
    terminal, active, autoFocusOnActivate = false, autoFocusBlocked = false, compact = false,
    inlineDrawer, controllerRef, preferences, shortcutsPinned = false, processOverride = null,
    onProcessOverrideChange, onUnpinShortcuts, onOpenShortcutsPopover, onOpenShortcutsManager,
    onOpenShortcutsCreate, onSaveDraftAsMacro, onOpenToolbarManager, onViewportStateChange,
    onRestart, reconnectGraceMs = DEFAULT_RECONNECT_GRACE_MS,
  } = props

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

  const portForwardActive = useMemo(() => isPluginActive(plugins, 'builtin:port-forward'), [plugins])
  const [isMobileLayout, setIsMobileLayout] = useState<boolean>(() => isMobileViewport())
  const [desktopFontSize, setDesktopFontSize] = usePersistedState<number>(TERMINAL_DESKTOP_FONT_SIZE_KEY, TERMINAL_DESKTOP_DEFAULT_FONT_SIZE, { tier: 'local', parse: parsePersistedFontSize })
  const [mobileFontSize, setMobileFontSize] = usePersistedState<number>(TERMINAL_MOBILE_FONT_SIZE_KEY, TERMINAL_MOBILE_DEFAULT_FONT_SIZE, { tier: 'local', parse: parsePersistedFontSize })
  const [copyOnSelect] = usePersistedState<boolean>('copy-on-select', true, { tier: 'local', parse: parsePersistedBoolean })
  const [keybarVisibility, setKeybarVisibility] = usePersistedState<KeybarVisibilityOverride>('terminal-keybar-visibility', 'auto', { tier: 'local', parse: parsePersistedKeybarVisibility })
  const [themeMode, setThemeMode] = usePersistedState<TerminalThemeMode>('terminal-theme-mode', 'follow', { tier: 'local', parse: parsePersistedTerminalThemeMode })

  const defaultFontSize = resolveDefaultTerminalFontSize(isMobileLayout)
  const fontSize = isMobileLayout ? mobileFontSize : desktopFontSize
  const setFontSize = isMobileLayout ? setMobileFontSize : setDesktopFontSize
  const effectiveTerminalTheme = resolveEffectiveTerminalTheme(themeMode, ctx.theme)
  const keybarChecked = keybarVisibility === 'show' || (keybarVisibility === 'auto' && isMobileLayout)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasHostRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const mobileLinkPillRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const toggleKeybar = useCallback(() => setKeybarVisibility(keybarChecked ? 'hide' : 'show'), [keybarChecked, setKeybarVisibility])
  const cycleThemeMode = useCallback(() => setThemeMode((prev) => nextTerminalThemeMode(prev)), [setThemeMode])

  const hostPayload: ViewportSessionHost = {
    props, ctx, t, viewportId, effectiveActive, portForwardActive, profiles, isMobileLayout,
    fontSize, defaultFontSize, copyOnSelect, keybarChecked, effectiveTerminalTheme, keepAliveBoundary,
    setFontSize, toggleKeybar, cycleThemeMode,
    getEl: (k) =>
      k === 'stage' ? stageRef.current
        : k === 'host' ? canvasHostRef.current
          : k === 'container' ? containerRef.current
            : k === 'search' ? searchInputRef.current : mobileLinkPillRef.current,
  }

  const sessionRef = useRef<TerminalViewportSession | null>(null)
  if (sessionRef.current === null) sessionRef.current = new TerminalViewportSession(hostPayload)
  const session = sessionRef.current
  session.syncHost(hostPayload)

  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  const hasBottomPanelOpen = snap.mobilePanelLocked || snap.mobileActivePanel !== 'none'
  const lockedStageHeight = isMobileLayout || hasBottomPanelOpen || snap.mobileKeyboardOpen ? (snap.lockedStageSize?.height ?? null) : null
  const isViewportVisible = active && snap.pageVisible
  const xtermNativeKeyboardDisabled = session.xtermNativeKeyboardDisabled

  const isNodeRestarting = snap.connectionPhase === 'reconnecting' && snap.statusReason === 'node_restarting'
  const isTerminalConnError = snap.connectionPhase === 'error' || snap.connectionPhase === 'closed'
  const inputLocked =
    snap.connectionPhase === 'reconnecting' || snap.connectionPhase === 'connecting' ||
    snap.connectionPhase === 'authenticating' || isTerminalConnError || terminal.processState === 'offline'
  const isGraceGated =
    !isNodeRestarting && !isTerminalConnError && terminal.processState !== 'offline' &&
    (snap.connectionPhase === 'connecting' || snap.connectionPhase === 'authenticating' || snap.connectionPhase === 'reconnecting')
  const controlsDisabled = inputLocked && !(isGraceGated && !snap.transientGraceElapsed)

  useEffect(() => () => session.cleanupTransientResources(), [session])
  useEffect(() => session.attachPageVisibility(), [session])
  useEffect(() => { if (terminal.processState !== 'exited' && snap.exitedDismissedGen !== null) session.patch({ exitedDismissedGen: null }) }, [session, terminal.processState, snap.exitedDismissedGen])
  useEffect(() => { if (inputLocked) session.cancelDesktopKeybindingRunner() }, [session, inputLocked])
  useEffect(() => {
    if (!isGraceGated) { session.patch({ transientGraceElapsed: false }); return }
    if (reconnectGraceMs <= 0) { session.patch({ transientGraceElapsed: true }); return }
    const timer = setTimeout(() => session.patch({ transientGraceElapsed: true }), reconnectGraceMs)
    return () => clearTimeout(timer)
  }, [session, isGraceGated, reconnectGraceMs])

  useEffect(() => session.mountRuntime(containerRef.current, `${terminal.id}:${compact ? '1' : '0'}`, keepAliveBoundary), [session, terminal.id, compact, viewportId, keepAliveBoundary])
  useIsomorphicLayoutEffect(() => { session.setActive(active); return () => session.setActive(false) }, [session, active])
  useEffect(() => session.scheduleAutoFocus(), [session, active, isMobileLayout, autoFocusOnActivate, autoFocusBlocked, terminal.id, compact])
  useEffect(() => { session.syncTextareaLock() }, [session, xtermNativeKeyboardDisabled, snap.mobileActivePanel, keybarChecked, terminal.id, compact])
  useEffect(() => session.syncWsFocus(isViewportVisible), [session, isViewportVisible, terminal.id, compact])
  useEffect(() => { session.syncOptions() }, [session, effectiveTerminalTheme, fontSize, copyOnSelect])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = (): void => setIsMobileLayout(isMobileViewport())
    update()
    window.addEventListener('resize', update)
    const mqs: MediaQueryList[] = []
    if (typeof window.matchMedia === 'function') {
      for (const q of ['(max-width: 860px)', '(pointer: coarse)']) {
        try { const mq = window.matchMedia(q); if (typeof mq.addEventListener === 'function') { mq.addEventListener('change', update); mqs.push(mq) } } catch { /* ignore */ }
      }
    }
    return () => { window.removeEventListener('resize', update); for (const mq of mqs) mq.removeEventListener('change', update) }
  }, [])

  useIsomorphicLayoutEffect(() => session.attachStageHost(canvasHostRef.current, active), [session, isMobileLayout, active])
  useEffect(() => session.attachVisualViewport(stageRef.current), [session])
  useIsomorphicLayoutEffect(() => { session.syncFitFreezeAndStageLock(false) }, [session, isMobileLayout, snap.lockedStageSize, snap.mobilePanelLocked, hasBottomPanelOpen, snap.selectMode, snap.mobileKeyboardOpen, terminal.id, compact])
  useEffect(() => { session.syncAfterLayoutChange(lockedStageHeight, hasBottomPanelOpen) }, [session, isMobileLayout, snap.mobilePanelLocked, hasBottomPanelOpen, snap.mobileKeyboardOpen, snap.selectMode, active, lockedStageHeight])
  useEffect(() => { if (snap.searchOpen) session.runSearch('next', snap.searchQuery, true) }, [session, snap.searchOpen, snap.searchQuery, snap.searchCaseSensitive, snap.searchRegex])
  useEffect(() => { if (snap.searchOpen && searchInputRef.current) { searchInputRef.current.focus(); searchInputRef.current.select() } }, [snap.searchOpen])
  useEffect(() => session.attachPendingMobileLinkDismiss(), [session, effectiveActive, snap.pendingMobileLink])

  usePanelShortcut(stageRef, 'focus-composer', () => {
    if (!effectiveActive || autoFocusBlocked || snap.urlDrawerOpen || snap.selectMode || xtermNativeKeyboardDisabled) return false
    if (!isTerminalElementVisible(stageRef.current) || session.getManager() === null) return false
    session.focusManager()
    return true
  }, fallbackPanel)

  useEffect(() => {
    if (!controllerRef) return
    controllerRef.current = session.controller
    return () => { controllerRef.current = null }
  }, [controllerRef, session])

  useEffect(() => {
    onViewportStateChange?.({
      desktopSendBoxOpen: snap.desktopSendBoxOpen, searchOpen: snap.searchOpen,
      fontSize, defaultFontSize, keybarVisibility, keybarChecked, themeMode,
    })
  }, [onViewportStateChange, snap.desktopSendBoxOpen, snap.searchOpen, fontSize, defaultFontSize, keybarVisibility, keybarChecked, themeMode])

  const pendingMobileLinkMeta = useMemo(() => resolveMobileLinkMeta(snap.pendingMobileLink?.url ?? null, terminal.nodeId, portForwardActive), [snap.pendingMobileLink, terminal.nodeId, portForwardActive])
  const statusPill = useMemo(() => deriveViewportStatusPill(terminal, snap, isNodeRestarting, isTerminalConnError, isGraceGated, Boolean(onRestart), t), [terminal, snap, isNodeRestarting, isTerminalConnError, isGraceGated, onRestart, t])
  const searchCountLabel = useMemo(() => {
    if (!snap.searchQuery) return ''
    if (snap.searchRegexError) return t(TERMINAL_COPY.invalidRegex)
    if (snap.searchMatch.resultCount > 0 && snap.searchMatch.resultIndex >= 0) return `${snap.searchMatch.resultIndex + 1} / ${snap.searchMatch.resultCount}`
    return snap.searchMatch.resultCount > 0 ? `${snap.searchMatch.resultCount}` : t(TERMINAL_COPY.noMatches)
  }, [snap.searchQuery, snap.searchRegexError, snap.searchMatch, t])

  const sharedInputProps = {
    terminalId: terminal.id,
    nodeId: terminal.nodeId,
    activePresetId: terminal.presetId,
    activeProcess: terminal.activeProcess,
    foregroundCommand: terminal.foregroundCommand,
    processOverride,
    onBlockedAttempt: session.revealTransientStatusNow,
    getXterm: session.getXterm,
    onSendSequence: session.sendMobileSequence,
    onSaveDraftAsMacro,
    onUploadAttachments: session.uploadTerminalAttachments,
  }

  return (
    <div ref={stageRef} className={`term-viewport-root${compact ? ' term-viewport-root--compact' : ''}`} data-testid="terminal-viewport" data-terminal-id={terminal.id} data-canvas-theme={effectiveTerminalTheme} data-input-locked={inputLocked ? 'true' : 'false'}>
      {shortcutsPinned ? (
        <DesktopMacroStrip
          disabled={controlsDisabled}
          activePresetId={terminal.presetId}
          activeProcess={terminal.activeProcess}
          foregroundCommand={terminal.foregroundCommand}
          processOverride={processOverride}
          preferencesOverride={preferences}
          onSendSequence={session.sendMobileSequence}
          onInsertToSendBox={session.insertToSendBox}
          onOpenProcessSwitcher={onOpenShortcutsPopover}
          onOpenManager={onOpenShortcutsManager}
          onUnpin={onUnpinShortcuts}
        />
      ) : null}

      <div
        ref={canvasHostRef}
        className={`term-canvas-host${snap.fileDragOver ? ' term-canvas-host--drag-over' : ''}`}
        data-activity-scroll="manual"
        onDragEnter={session.handleCanvasDragEnter}
        onDragOver={session.handleCanvasDragOver}
        onDragLeave={session.handleCanvasDragLeave}
        onDrop={session.handleCanvasDrop}
        onPointerDown={(e) => session.blurMobileSendBoxIfFocused(e.target)}
        onClick={(e) => session.blurMobileSendBoxIfFocused(e.target)}
      >
        <div
          ref={containerRef}
          className={`term-xterm-container${lockedStageHeight ? ' term-xterm-container--locked' : ''}${snap.touchSelecting ? ' term-touch-selecting' : ''}`}
          style={lockedStageHeight ? { height: `${lockedStageHeight}px` } : undefined}
          data-testid="terminal-xterm-container"
          data-swipe-allow={!snap.selectMode && !snap.touchSelecting ? 'true' : undefined}
          onClick={() => { if (!xtermNativeKeyboardDisabled && !snap.touchSelecting) session.focusManager() }}
        />

        {statusPill && !snap.selectMode ? (
          <ViewportStatusPill pill={statusPill} belowSearch={snap.searchOpen} onReconnect={session.reconnectNow} onRestart={onRestart} onDismiss={() => session.patch({ exitedDismissedGen: terminal.generation })} />
        ) : null}

        {snap.searchOpen ? (
          <ViewportSearchPill
            inputRef={searchInputRef}
            query={snap.searchQuery}
            countLabel={searchCountLabel}
            caseSensitive={snap.searchCaseSensitive}
            regex={snap.searchRegex}
            regexError={snap.searchRegexError}
            match={snap.searchMatch}
            onQueryChange={(q) => session.patch({ searchQuery: q })}
            onToggleCase={() => session.patch({ searchCaseSensitive: !snap.searchCaseSensitive })}
            onToggleRegex={() => session.patch({ searchRegex: !snap.searchRegex })}
            onSearch={(dir) => session.runSearch(dir, snap.searchQuery, false)}
            onClose={session.closeSearch}
          />
        ) : null}

        <ViewportNoticePills
          uploadingAttachmentCount={snap.uploadingAttachmentCount}
          fileDragOver={snap.fileDragOver}
          selectMode={snap.selectMode}
          touchSelecting={snap.touchSelecting}
          copiedNotice={snap.copiedNotice}
          belowSearch={snap.searchOpen || statusPill !== null}
          scrollbackState={snap.scrollbackState}
          desktopSendBoxOpen={snap.desktopSendBoxOpen}
          hasMobileLink={snap.pendingMobileLink !== null}
          onScrollToBottom={session.scrollToBottom}
        />

        {snap.pendingMobileLink && !snap.selectMode ? (
          <ViewportMobileLinkPill
            pillRef={mobileLinkPillRef}
            url={snap.pendingMobileLink.url}
            isHttp={pendingMobileLinkMeta?.isHttp === true}
            forwardPort={pendingMobileLinkMeta?.forwardPort}
            forwarding={snap.forwardingMobileLink}
            onCopy={session.copyPendingMobileLink}
            onForward={() => void session.handleMobileLinkPortForward(pendingMobileLinkMeta?.forwardPort)}
            onDismiss={() => session.patch({ pendingMobileLink: null })}
          />
        ) : null}

        {snap.desktopSendBoxOpen && !snap.selectMode ? (
          <SendBox
            {...sharedInputProps}
            mode="desktop"
            preferencesOverride={preferences}
            disabled={inputLocked}
            onRunKeybinding={(b) => session.runDesktopKeybinding(b, inputLocked)}
            onOpenShortcutsManager={onOpenShortcutsManager}
            onClose={() => { session.patch({ desktopSendBoxOpen: false }); if (!session.xtermNativeKeyboardDisabled) session.focusManager() }}
            autoFocus
            pendingInsert={snap.pendingSendBoxInsert}
            onConsumePendingInsert={session.consumePendingSendBoxInsert}
          />
        ) : null}

        {snap.selectMode ? (
          <TextSelectionOverlay
            text={snap.selectSnapshot}
            terminal={terminal}
            active={effectiveActive}
            onClose={() => session.patch({ selectMode: false })}
            onExtractLinks={() => { session.patch({ selectMode: false }); session.openUrlDrawer() }}
            onAskHelmx={session.handleAskHelmx}
          />
        ) : null}
      </div>

      <MobileControls
        {...sharedInputProps}
        disabled={controlsDisabled}
        sendDisabled={inputLocked}
        visibility={keybarVisibility}
        isVisible={keybarChecked}
        defaultSendBoxOpen={isMobileLayout}
        osKeyboardOpen={snap.mobileKeyboardOpen}
        onProcessOverrideChange={onProcessOverrideChange}
        modifiers={snap.modifiers}
        onModifiersChange={(next) => session.patch({ modifiers: next })}
        preferences={preferences}
        onPanelOpenChange={session.handleMobilePanelOpenChange}
        onActivePanelChange={session.handleMobileActivePanelChange}
        onOpenSelectMode={session.openSelectMode}
        onOpenToolbarManager={onOpenToolbarManager}
        onOpenKeybindingManager={onOpenShortcutsManager}
        onOpenKeybindingCreate={onOpenShortcutsCreate}
      />

      <UrlExtractorDrawer open={snap.urlDrawerOpen} inline={inlineDrawer} terminal={terminal} urls={snap.extractedUrls} onClose={() => session.patch({ urlDrawerOpen: false })} onRefresh={session.refreshExtractedUrls} />
    </div>
  )
}
