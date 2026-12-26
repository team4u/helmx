/**
 * Interactive Terminal Viewport (`TerminalViewport`).
 * Non-render lifecycle orchestration lives in `./viewport-session.ts` (`TerminalViewportSession`).
 * Re-exports `TerminalMoreMenu` & `TextSelectionOverlay` from `./ViewportOverlays.tsx`.
 * Exports only PascalCase React components and TS types (strict Fast Refresh).
 */
import './terminal-input.css'
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { useIsomorphicLayoutEffect, useKeepAliveBoundary, useScreenTabHost } from '@helmx/ui'
import { useHostProfiles, usePanelShortcut, usePluginContext, usePluginTranslator, usePlugins, useScreenParams, type HelmxPanel } from '@helmx/plugin-client'
import {
  TERMINAL_COPY, isPluginActive, resolveEffectiveTerminalTheme,
  type KeybarVisibilityOverride, type TerminalListItem, type TerminalRuntimeDetail, type TerminalThemeMode,
} from './types.ts'
import type { TerminalWsClientOptions } from './ws-client.ts'
import { isTerminalElementVisible } from './parse-helpers.ts'
import type { XtermAddonConstructors } from './xterm-manager.ts'
import { useTerminalAppearance } from './live-docs.ts'
import type { TerminalPreferencesDoc } from './keybindings.ts'
import {
  DEFAULT_RECONNECT_GRACE_MS, TerminalViewportSession, deriveViewportStatusPill, resolveMobileLinkMeta,
} from './viewport-session.ts'
import { MobileControls } from './MobileControls.tsx'
import { SendBox } from './SendBox.tsx'
import { DesktopMacroStrip } from './ShortcutDialogs.tsx'
import { UrlExtractorDialog } from './UrlExtractorDialog.tsx'
import {
  TerminalMoreMenu, TextSelectionOverlay, ViewportMobileLinkPill, ViewportNoticePills,
  ViewportSearchPill, ViewportStatusPill, type TerminalMoreMenuProps, type TextSelectionOverlayProps,
} from './ViewportOverlays.tsx'

export { TerminalMoreMenu, TextSelectionOverlay, type TerminalMoreMenuProps, type TextSelectionOverlayProps }

export interface TerminalViewportUiState {
  desktopSendBoxOpen: boolean
  searchOpen: boolean
  fontSize: number
  defaultFontSize: number
  keybarVisibility: KeybarVisibilityOverride
  keybarChecked: boolean
  themeMode: TerminalThemeMode
}

export type TerminalViewportController = Pick<TerminalViewportSession,
  'toggleSendBox' | 'insertToSendBox' | 'focusTerminal' | 'openSearch' | 'closeSearch' | 'openUrlExtractor' |
  'openSelectMode' | 'adjustFontSize' | 'resetFontSize' | 'redraw' | 'clearTerminal' | 'toggleKeybar' |
  'cycleThemeMode' | 'scrollToBottom' | 'sendSequence'
>

export interface TerminalViewportProps {
  terminal: TerminalListItem
  active: boolean
  autoFocusOnActivate?: boolean
  autoFocusBlocked?: boolean
  compact?: boolean
  inlineDialog?: boolean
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

function useViewportHost(props: TerminalViewportProps) {
  const ctx = usePluginContext()
  const t = usePluginTranslator()
  const profiles = useHostProfiles()
  const { plugins } = usePlugins()
  const viewportId = useId()
  const { active: screenActive } = useScreenTabHost()
  const effectiveActive = props.active && screenActive
  const keepAliveBoundary = useKeepAliveBoundary()

  const portForwardActive = useMemo(() => isPluginActive(plugins, 'builtin:port-forward'), [plugins])
  const appearance = useTerminalAppearance()
  const { keybarVisibility, isMobileLayout, themeMode } = appearance
  const keybarChecked = keybarVisibility === 'show' || (keybarVisibility === 'auto' && isMobileLayout)
  return {
    ...appearance, props, ctx, t, viewportId, effectiveActive, portForwardActive, profiles, keepAliveBoundary, keybarChecked,
    effectiveTerminalTheme: resolveEffectiveTerminalTheme(themeMode, ctx.theme),
    stageRef: useRef<HTMLDivElement>(null), canvasHostRef: useRef<HTMLDivElement>(null),
    containerRef: useRef<HTMLDivElement>(null), mobileLinkPillRef: useRef<HTMLDivElement>(null),
    searchInputRef: useRef<HTMLInputElement>(null),
  }
}

export type ViewportSessionHost = ReturnType<typeof useViewportHost>

export function TerminalViewport(props: TerminalViewportProps): ReactNode {
  const {
    terminal, active, autoFocusOnActivate = false, autoFocusBlocked = false, compact = false,
    inlineDialog, controllerRef, preferences, shortcutsPinned = false, processOverride = null,
    onProcessOverrideChange, onUnpinShortcuts, onOpenShortcutsPopover, onOpenShortcutsManager,
    onOpenShortcutsCreate, onSaveDraftAsMacro, onOpenToolbarManager, onViewportStateChange,
    onRestart, reconnectGraceMs = DEFAULT_RECONNECT_GRACE_MS,
  } = props

  const screenParams = useScreenParams()
  const fallbackPanel: HelmxPanel = screenParams?.isSplit === true ? 'split' : 'primary'
  const host = useViewportHost(props)
  const {
    t, viewportId, effectiveActive, portForwardActive, keepAliveBoundary, isMobileLayout, fontSize,
    defaultFontSize, copyOnSelect, keybarVisibility, keybarChecked, themeMode, effectiveTerminalTheme,
    stageRef, canvasHostRef, containerRef, searchInputRef, mobileLinkPillRef,
  } = host
  const [session] = useState(() => new TerminalViewportSession(host))
  session.syncHost(host)
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot)
  const hasBottomPanelOpen = snap.mobilePanelLocked || snap.mobileActivePanel !== 'none'
  const lockedStageHeight = isMobileLayout || hasBottomPanelOpen || snap.mobileKeyboardOpen ? (snap.lockedStageSize?.height ?? null) : null
  const xtermNativeKeyboardDisabled = session.xtermNativeKeyboardDisabled

  const isNodeRestarting = snap.connectionPhase === 'reconnecting' && snap.statusReason === 'node_restarting'
  const isTerminalConnError = snap.connectionPhase === 'error' || snap.connectionPhase === 'closed'
  const connecting = snap.connectionPhase === 'connecting' || snap.connectionPhase === 'authenticating' || snap.connectionPhase === 'reconnecting'
  const inputLocked = connecting || isTerminalConnError || terminal.processState === 'offline'
  const isGraceGated = connecting && !isNodeRestarting && terminal.processState !== 'offline'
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
  useEffect(() => { session.syncOptions() }, [session, effectiveTerminalTheme, fontSize, copyOnSelect])

  useIsomorphicLayoutEffect(() => session.attachStageHost(canvasHostRef.current, active), [session, isMobileLayout, active])
  useEffect(() => session.attachVisualViewport(stageRef.current), [session])
  useIsomorphicLayoutEffect(() => { session.syncFitFreezeAndStageLock(false) }, [session, isMobileLayout, snap.lockedStageSize, snap.mobilePanelLocked, hasBottomPanelOpen, snap.selectMode, snap.mobileKeyboardOpen, terminal.id, compact])
  useEffect(() => { session.syncAfterLayoutChange(lockedStageHeight, hasBottomPanelOpen) }, [session, isMobileLayout, snap.mobilePanelLocked, hasBottomPanelOpen, snap.mobileKeyboardOpen, snap.selectMode, active, lockedStageHeight])
  useEffect(() => { if (snap.searchOpen) session.runSearch('next', snap.searchQuery, true) }, [session, snap.searchOpen, snap.searchQuery, snap.searchCaseSensitive, snap.searchRegex])
  useEffect(() => { if (snap.searchOpen && session.canControl() && searchInputRef.current) { searchInputRef.current.focus(); searchInputRef.current.select() } }, [snap.searchOpen])
  useEffect(() => session.attachPendingMobileLinkDismiss(), [session, effectiveActive, snap.pendingMobileLink])

  usePanelShortcut(stageRef, 'focus-composer', () => {
    if (!effectiveActive || autoFocusBlocked || snap.urlDrawerOpen || snap.selectMode || xtermNativeKeyboardDisabled) return false
    if (!isTerminalElementVisible(stageRef.current) || session.getManager() === null) return false
    return session.focusTerminal()
  }, fallbackPanel)

  useEffect(() => {
    if (!controllerRef) return
    controllerRef.current = session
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

  const shortcutProps = {
    activePresetId: terminal.presetId,
    activeProcess: terminal.activeProcess,
    foregroundCommand: terminal.foregroundCommand,
    processOverride,
    onSendSequence: session.sendSequence,
  }
  const sharedInputProps = {
    ...shortcutProps,
    terminalId: terminal.id,
    nodeId: terminal.nodeId,
    onBlockedAttempt: session.revealTransientStatusNow,
    canAutoFocus: session.canControl,
    getXterm: session.getXterm,
    onSaveDraftAsMacro,
    onUploadAttachments: session.uploadTerminalAttachments,
  }

  return (
    <div ref={stageRef} className={`term-viewport-root${compact ? ' term-viewport-root--compact' : ''}`} data-testid="terminal-viewport" data-terminal-id={terminal.id} data-canvas-theme={effectiveTerminalTheme} data-input-locked={inputLocked ? 'true' : 'false'}>
      {shortcutsPinned ? (
        <DesktopMacroStrip
          disabled={controlsDisabled}
          {...shortcutProps}
          preferencesOverride={preferences}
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
          onClick={session.focusTerminal}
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

        <ViewportNoticePills snapshot={snap} belowSearch={snap.searchOpen || statusPill !== null} onScrollToBottom={session.scrollToBottom} />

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
            disabled={inputLocked || !snap.ownsControls}
            onRunKeybinding={(b) => session.runDesktopKeybinding(b, inputLocked)}
            onOpenShortcutsManager={onOpenShortcutsManager}
            onClose={() => { session.patch({ desktopSendBoxOpen: false }); if (!session.xtermNativeKeyboardDisabled) session.focusTerminal() }}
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
            onExtractLinks={() => { session.patch({ selectMode: false }); session.openUrlExtractor() }}
            onAskHelmx={session.handleAskHelmx}
          />
        ) : null}
      </div>

      <MobileControls
        {...sharedInputProps}
        disabled={controlsDisabled}
        sendDisabled={inputLocked || !snap.ownsControls}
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

      <UrlExtractorDialog open={snap.urlDrawerOpen} inline={inlineDialog} terminal={terminal} urls={snap.extractedUrls} onClose={() => session.patch({ urlDrawerOpen: false })} onRefresh={session.refreshExtractedUrls} />
    </div>
  )
}
