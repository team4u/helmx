/**
 * Non-render viewport orchestration controller (`TerminalViewportSession`) for `TerminalViewport`:
 * owns XtermManager, TerminalWsClient, MobileViewportPanController, TouchInertiaScroll, KeepAlive
 * retention, synchronous mobile height-lock/fit-freeze, attachment uploads, search, and status pills.
 */
import type { ContextReference, PluginClientContext } from '@helmx/protocol/browser'
import { isImeComposingEvent, type KeepAliveBoundaryHandle, type LocalizedText } from '@helmx/ui'
import {
  TERMINAL_COPY,
  TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MIN_FONT_SIZE,
  TERMINAL_PLUGIN_ID,
  buildTerminalScreenTarget,
  formatErrorMessage,
  type TerminalConnectionPhase,
  type TerminalListItem,
} from './types.ts'
import { TerminalWsClient } from './ws-client.ts'
import { registerTerminalViewportControl } from './viewport-control.ts'
import { isTerminalElementVisible } from './parse-helpers.ts'
import {
  XtermManager,
  stripTerminalQueryResponses,
  type ScrollbackStateSnapshot,
  type SearchResultsSnapshot,
} from './xterm-manager.ts'
import {
  MOBILE_HEIGHT_SETTLE_MS,
  attachMobileViewportPan,
  attachTouchInertiaScroll,
  attachVisualViewportSync,
  createMobileStagePanBus,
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
} from './keybindings.ts'
import type { ViewportStatusPillSpec } from './ViewportOverlays.tsx'
import type { TerminalViewportController, TerminalViewportProps } from './TerminalViewport.tsx'

export const DEFAULT_RECONNECT_GRACE_MS = 1_500
const RECONNECT_STALLED_ATTEMPTS = 3

type Translator = (entry: LocalizedText) => string

export interface ViewportSessionHost {
  props: TerminalViewportProps
  ctx: PluginClientContext
  t: Translator
  viewportId: string
  effectiveActive: boolean
  portForwardActive: boolean
  profiles: readonly { id: string }[] | undefined
  isMobileLayout: boolean
  fontSize: number
  defaultFontSize: number
  copyOnSelect: boolean
  keybarChecked: boolean
  effectiveTerminalTheme: 'light' | 'dark'
  keepAliveBoundary: KeepAliveBoundaryHandle | null
  setFontSize: (size: number) => void
  toggleKeybar: () => void
  cycleThemeMode: () => void
  getEl: (kind: 'stage' | 'host' | 'container' | 'search' | 'mobileLink') => HTMLElement | null
}

export interface ViewportSessionSnapshot {
  connectionPhase: TerminalConnectionPhase
  statusReason: string | undefined
  reconnectFailures: number
  transientGraceElapsed: boolean
  exitedDismissedGen: number | null
  searchOpen: boolean
  searchQuery: string
  searchCaseSensitive: boolean
  searchRegex: boolean
  searchRegexError: boolean
  searchMatch: SearchResultsSnapshot
  selectMode: boolean
  touchSelecting: boolean
  selectSnapshot: string
  urlDrawerOpen: boolean
  extractedUrls: ExtractedTerminalUrl[]
  copiedNotice: boolean
  scrollbackState: ScrollbackStateSnapshot
  pendingMobileLink: { url: string } | null
  forwardingMobileLink: boolean
  modifiers: MobileModifierState
  desktopSendBoxOpen: boolean
  pendingSendBoxInsert: { seq: number; text: string } | null
  mobileKeyboardOpen: boolean
  mobilePanelLocked: boolean
  mobileActivePanel: MobileBottomPanel
  lockedStageSize: LockedStageSize | null
  pageVisible: boolean
  ownsControls: boolean
  uploadingAttachmentCount: number
  fileDragOver: boolean
}

export function deriveViewportStatusPill(
  terminal: TerminalListItem,
  snap: ViewportSessionSnapshot,
  isNodeRestarting: boolean,
  isTerminalConnError: boolean,
  isGraceGated: boolean,
  hasRestart: boolean,
  t: Translator,
): ViewportStatusPillSpec | null {
  if (terminal.processState === 'offline') {
    return { testId: 'terminal-offline-banner', kind: 'offline', tone: 'warn', indicator: 'dot', label: t(TERMINAL_COPY.offlineBanner), action: null }
  }
  if (isNodeRestarting) {
    return { testId: 'terminal-reconnecting-banner', kind: 'node-restarting', tone: 'warn', indicator: 'spinner', label: t(TERMINAL_COPY.nodeRestartingBanner), action: 'reconnect' }
  }
  if (isTerminalConnError) {
    return {
      testId: 'terminal-error-banner', kind: 'error', tone: 'err', indicator: 'dot',
      label: t(TERMINAL_COPY.connectionErrorBanner), ...(snap.statusReason ? { tooltip: snap.statusReason } : {}), action: 'reconnect',
    }
  }
  if (isGraceGated && snap.transientGraceElapsed) {
    if (snap.reconnectFailures === 0 && (snap.connectionPhase === 'connecting' || snap.connectionPhase === 'authenticating' || snap.statusReason === 'attaching')) {
      return { testId: 'terminal-connecting-banner', kind: 'connecting', tone: 'neutral', indicator: 'spinner', label: t(TERMINAL_COPY.connectingBanner), action: null }
    }
    const stalled = snap.reconnectFailures >= RECONNECT_STALLED_ATTEMPTS
    return {
      testId: 'terminal-reconnecting-banner', kind: 'reconnecting',
      tone: stalled ? 'warn' : 'neutral', indicator: stalled ? 'dot' : 'spinner',
      label: stalled ? t(TERMINAL_COPY.reconnectStalledBanner) : t(TERMINAL_COPY.reconnectingBanner),
      action: 'reconnect',
    }
  }
  if (terminal.processState === 'exited' && snap.exitedDismissedGen !== terminal.generation) {
    const suffix = terminal.exitCode !== undefined && terminal.exitCode !== null ? ` (exit ${terminal.exitCode})` : ''
    return {
      testId: 'terminal-exited-banner', kind: 'exited', tone: 'neutral', indicator: 'dot',
      label: `${t(TERMINAL_COPY.exitedBanner)}${suffix}`, action: hasRestart ? 'restart' : null, dismissible: true,
    }
  }
  return null
}

export function resolveMobileLinkMeta(
  url: string | null,
  nodeId: string,
  portForwardActive: boolean,
): { isHttp: boolean; forwardPort?: number } | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
    let forwardPort: number | undefined
    if (nodeId !== 'local' && portForwardActive && isLocalhostHostname(parsed.hostname)) {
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
}

interface ViewportRuntime {
  container: HTMLElement
  key: string
  dispose: () => void
  keepAlive?: { boundary: KeepAliveBoundaryHandle; unregister: () => void; touch: () => void }
}

export class TerminalViewportSession {
  private host: ViewportSessionHost
  private listeners = new Set<() => void>()
  private snap: ViewportSessionSnapshot
  readonly mobilePanBus = createMobileStagePanBus()
  readonly controller: TerminalViewportController

  private manager: XtermManager | null = null
  private wsClient: TerminalWsClient | null = null
  private panController: MobileViewportPanController | null = null
  private runtime: ViewportRuntime | undefined
  private lastSyncedTheme: string | null = null
  private controls: ReturnType<typeof registerTerminalViewportControl> | undefined
  private active = false
  private lastUnlockedStageSize: LockedStageSize | null = null
  private syncStageSizeFn: () => void = () => {}
  private copiedTimer: ReturnType<typeof setTimeout> | null = null
  private sendBoxInsertSeq = 0
  private fileDragDepth = 0
  private syntheticDispatchDepth = 0
  private syntheticDataBatch: string[] | null = null
  private readonly uploadAborts = new Set<AbortController>()
  private readonly desktopKeybindingRunner: KeybindingRunner

  constructor(initialHost: ViewportSessionHost) {
    this.host = initialHost
    this.snap = {
      connectionPhase: 'connecting', statusReason: undefined, reconnectFailures: 0,
      transientGraceElapsed: false, exitedDismissedGen: null,
      searchOpen: false, searchQuery: '', searchCaseSensitive: false, searchRegex: false, searchRegexError: false,
      searchMatch: { resultIndex: -1, resultCount: 0 },
      selectMode: false, touchSelecting: false, selectSnapshot: '',
      urlDrawerOpen: false, extractedUrls: [], copiedNotice: false,
      scrollbackState: { scrolledUp: false, newLines: 0 },
      pendingMobileLink: null, forwardingMobileLink: false,
      modifiers: INITIAL_MOBILE_MODIFIERS, desktopSendBoxOpen: false, pendingSendBoxInsert: null,
      mobileKeyboardOpen: false, mobilePanelLocked: false, mobileActivePanel: 'none',
      lockedStageSize: null,
      pageVisible: typeof document === 'undefined' ? true : document.visibilityState === 'visible',
      uploadingAttachmentCount: 0, fileDragOver: false, ownsControls: false,
    }
    this.desktopKeybindingRunner = createKeybindingRunner((seq) => this.sendMobileSequence(seq))
    this.controller = {
      toggleSendBox: () => {
        const next = !this.snap.desktopSendBoxOpen
        if (!next) this.focusManager()
        this.patch({ desktopSendBoxOpen: next })
      },
      insertToSendBox: (text) => this.insertToSendBox(text),
      focusTerminal: () => { this.focusManager() },
      openSearch: () => this.openSearch(),
      closeSearch: () => this.closeSearch(),
      openUrlExtractor: () => this.openUrlDrawer(),
      openSelectMode: () => this.openSelectMode(),
      adjustFontSize: (d) => this.adjustFontSize(d),
      resetFontSize: () => this.host.setFontSize(this.host.defaultFontSize),
      redraw: () => { this.manager?.resetRenderer(); this.manager?.fitIfVisible(true); this.wsClient?.sendRedraw() },
      clearTerminal: () => this.clearTerminal(),
      toggleKeybar: () => this.host.toggleKeybar(),
      cycleThemeMode: () => this.host.cycleThemeMode(),
      scrollToBottom: () => this.scrollToBottom(),
      sendSequence: (seq) => this.sendMobileSequence(seq),
    }
  }

  syncHost(next: ViewportSessionHost): void { this.host = next }
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  getSnapshot = (): ViewportSessionSnapshot => this.snap

  private notify(): void { for (const l of [...this.listeners]) l() }

  patch(partial: Partial<ViewportSessionSnapshot>): void {
    let changed = false
    for (const k of Object.keys(partial) as Array<keyof ViewportSessionSnapshot>) {
      if (!Object.is(this.snap[k], partial[k])) { changed = true; break }
    }
    if (!changed) return
    this.snap = { ...this.snap, ...partial }
    this.notify()
  }

  private get baseNativeKbDisabled(): boolean {
    return !this.canControl() || this.snap.selectMode || (this.host.keybarChecked && this.snap.mobileActivePanel !== 'none')
  }
  get xtermNativeKeyboardDisabled(): boolean { return this.baseNativeKbDisabled || this.snap.touchSelecting }
  getXterm = () => this.manager?.getTerminal() ?? null
  getManager = () => this.manager
  canControl = (): boolean => this.controls?.owns() === true
  focusManager = (): boolean => {
    if (this.xtermNativeKeyboardDisabled || !this.manager) return false
    this.manager.focus()
    return true
  }
  revealTransientStatusNow = (): void => this.patch({ transientGraceElapsed: true })
  reconnectNow = (): void => { this.wsClient?.reconnectNow() }
  cancelDesktopKeybindingRunner = (): void => { this.desktopKeybindingRunner.cancel() }

  cleanupTransientResources(): void {
    if (this.copiedTimer !== null) { clearTimeout(this.copiedTimer); this.copiedTimer = null }
    for (const c of this.uploadAborts) c.abort()
    this.uploadAborts.clear()
    this.desktopKeybindingRunner.cancel()
  }

  flashCopiedNotice = (): void => {
    this.patch({ copiedNotice: true })
    if (this.copiedTimer !== null) clearTimeout(this.copiedTimer)
    this.copiedTimer = setTimeout(() => { this.copiedTimer = null; this.patch({ copiedNotice: false }) }, 1500)
  }

  private bindRuntime(runtime: ViewportRuntime, boundary: KeepAliveBoundaryHandle | null): () => void {
    if (runtime.keepAlive?.boundary === boundary) runtime.keepAlive.touch()
    else {
      runtime.keepAlive?.unregister()
      runtime.keepAlive = boundary ? { boundary, ...boundary.registerCleanup(runtime.dispose) } : undefined
    }
    return () => {
      if (!boundary?.isHidden() || !runtime.container.isConnected) runtime.dispose()
    }
  }

  mountRuntime(container: HTMLElement | null, runtimeKey: string, keepAliveBoundary: KeepAliveBoundaryHandle | null): (() => void) | undefined {
    if (!container) return undefined
    if (this.runtime?.container === container && this.runtime.key === runtimeKey) {
      return this.bindRuntime(this.runtime, keepAliveBoundary)
    }

    this.runtime?.dispose()
    const { props, ctx, viewportId } = this.host
    const { terminal, compact = false, wsOptionsOverride, xtermCtors } = props

    const wsClient = new TerminalWsClient({
      terminalId: terminal.id,
      ctx,
      isActive: () => this.host.props.active,
      ...wsOptionsOverride,
      canControl: this.canControl,
      onPhaseChange: (phase, reason) => { this.patch({ connectionPhase: phase, statusReason: reason }); wsOptionsOverride?.onPhaseChange?.(phase, reason) },
      onReconnectAttempt: (attempt) => { this.patch({ reconnectFailures: attempt }); wsOptionsOverride?.onReconnectAttempt?.(attempt) },
      onReset: (frame) => { this.manager?.applyReset(frame); wsOptionsOverride?.onReset?.(frame) },
      onBinaryData: (bytes) => { this.manager?.writeBinary(bytes); wsOptionsOverride?.onBinaryData?.(bytes) },
      onStatus: (frame) => {
        this.patch({ statusReason: frame.reason })
        if (frame.phase === 'ready') this.manager?.completeHydration()
        wsOptionsOverride?.onStatus?.(frame)
      },
      onRuntime: (detail) => { this.host.props.onRuntimeUpdate?.(detail); wsOptionsOverride?.onRuntime?.(detail) },
      onError: (code, msg) => wsOptionsOverride?.onError?.(code, msg),
    })
    this.wsClient = wsClient

    const runSyntheticDispatch = (run: () => void): void => {
      if (this.syntheticDispatchDepth === 0) this.syntheticDataBatch = []
      this.syntheticDispatchDepth += 1
      try { run() } finally {
        this.syntheticDispatchDepth -= 1
        if (this.syntheticDispatchDepth === 0) {
          const batch = this.syntheticDataBatch
          this.syntheticDataBatch = null
          if (batch?.length) wsClient.sendData(batch.join(''))
        }
      }
    }

    const manager = new XtermManager({
      leaseId: `${terminal.id}:${compact ? 'wb' : 'main'}:${viewportId}`,
      theme: this.host.effectiveTerminalTheme,
      fontSize: this.host.fontSize,
      active: this.host.props.active,
      isMobile: () => this.host.isMobileLayout,
      copyOnSelectEnabled: this.host.copyOnSelect,
      ctors: xtermCtors,
      onData: (data) => {
        const isSyn = this.syntheticDispatchDepth > 0
        if (wsClient.isInputLocked) {
          const probe = stripTerminalQueryResponses(data)
          if (!isSyn && probe && !isNonKeyboardTerminalData(probe)) this.revealTransientStatusNow()
          return
        }
        let out = data
        if (!isSyn && hasActiveMobileModifier(this.snap.modifiers) && !isNonKeyboardTerminalData(data)) {
          out = applyMobileModifiersToInput(data, this.snap.modifiers)
          const nextMods = consumeOneShotModifiers(this.snap.modifiers)
          if (nextMods !== this.snap.modifiers) this.patch({ modifiers: nextMods })
        }
        out = stripTerminalQueryResponses(out)
        if (!out) return
        if (out === '\x1a' && this.host.props.terminal.presetId !== 'shell') out = '\x1f'
        if (!isSyn && !isNonKeyboardTerminalData(out)) this.mobilePanBus.resetToCursor(resolvePanResetModeForInput(out))
        if (isSyn && this.syntheticDataBatch !== null) { this.syntheticDataBatch.push(out); return }
        wsClient.sendData(out)
      },
      onResize: (cols, rows) => wsClient.sendResize(cols, rows),
      canHandleKeys: this.canControl,
      onClipboardCopy: () => this.flashCopiedNotice(),
      onPasteFiles: (files) => void this.handlePasteFilesToTerminal(files),
      isAgentTerminal: () => this.host.props.terminal.presetId !== 'shell',
      onAgentCtrlVInsecureHint: () => this.host.ctx.notify(this.host.t(TERMINAL_COPY.pasteAgentCtrlVInsecureHint), 'warning'),
      onAgentUndo: () => { if (wsClient.isInputLocked) this.revealTransientStatusNow(); else wsClient.sendData('\x1f') },
      onPasteError: (r) => {
        if (r === 'insecure') this.host.ctx.notify(this.host.t(TERMINAL_COPY.pasteInsecureHint), 'warning')
        else if (r === 'denied') this.host.ctx.notify(this.host.t(TERMINAL_COPY.pasteDeniedHint), 'warning')
      },
      onOpenSearch: () => this.openSearch(),
      onZoom: (dir) => (dir === 'reset' ? this.host.setFontSize(this.host.defaultFontSize) : this.adjustFontSize(dir === 'in' ? 1 : -1)),
      onToggleSendBox: () => this.controller.toggleSendBox(),
      onOpenShortcuts: () => this.host.props.onOpenShortcutsPopover?.(),
      onClearTerminal: () => void this.clearTerminal(),
      onSearchResults: (res) => this.patch({ searchMatch: res }),
      onWriteParsed: () => { if (this.host.props.active && this.host.keepAliveBoundary?.isHidden() !== true) this.panController?.scheduleSync() },
      onScrollbackStateChange: (next) => this.patch({ scrollbackState: next }),
      onMobileLinkTap: (url) => this.patch({ pendingMobileLink: { url } }),
    })
    this.manager = manager
    this.lastSyncedTheme = this.host.effectiveTerminalTheme
    manager.mount(container)
    const textarea = manager.getTerminal()?.textarea
    const textareaTabIndex = textarea?.getAttribute('tabindex') ?? null
    const stage = this.host.getEl('stage') ?? container
    this.controls = registerTerminalViewportControl({
      stage, terminalId: terminal.id,
      active: () => this.active && this.host.effectiveActive && this.snap.pageVisible && this.host.keepAliveBoundary?.isHidden() !== true,
      changed: (ownsControls) => {
        this.patch({ ownsControls })
        if (!ownsControls) {
          wsClient.sendFocus(false)
          manager.blur()
          this.desktopKeybindingRunner.cancel()
        } else {
          manager.fitIfVisible(false, true)
          const size = manager.getFittedSize()
          if (size) wsClient.sendResize(size.cols, size.rows)
          wsClient.sendFocus(true)
        }
        if (textarea) {
          if (!ownsControls) textarea.tabIndex = -1
          else if (textareaTabIndex === null) textarea.removeAttribute('tabindex')
          else textarea.setAttribute('tabindex', textareaTabIndex)
        }
        syncXtermTextareaMobileLock(manager.getTerminal(), !ownsControls || this.xtermNativeKeyboardDisabled)
      },
    })
    this.controls.sync()
    if (!this.canControl() && textarea) textarea.tabIndex = -1
    wsClient.connect()
    this.patch({ scrollbackState: { scrolledUp: false, newLines: 0 }, pendingMobileLink: null })

    const panController = attachMobileViewportPan(container, () => manager.getCursorRowRatio(), {
      panBus: this.mobilePanBus,
      getLockedHeight: () => {
        const locked = this.snap.lockedStageSize?.height
        return locked && locked > 0 ? locked : Math.max(container.offsetHeight, Math.round(container.getBoundingClientRect().height))
      },
      getTermMetrics: () => manager.getMobilePanMetrics(),
    })
    this.panController = panController

    const detachTouch = attachTouchInertiaScroll({
      container,
      getWheelTarget: () => container.querySelector('.xterm-screen'),
      getTerm: () => this.manager?.getTerminal() ?? null,
      disabled: () => this.snap.selectMode,
      onSelectionActiveChange: (selecting) => {
        if (selecting) {
          panController.onPanStart()
          syncXtermTextareaMobileLock(this.manager?.getTerminal() ?? null, true)
          this.patch({ touchSelecting: true })
        } else {
          panController.onPanEnd()
          this.patch({ touchSelecting: false })
          syncXtermTextareaMobileLock(this.manager?.getTerminal() ?? null, this.baseNativeKbDisabled)
        }
      },
      onSyntheticDispatch: runSyntheticDispatch,
      onCopied: () => this.flashCopiedNotice(),
      onPinchZoom: (dir) => this.adjustFontSize(dir === 'in' ? 1 : -1),
      onPanStart: () => panController.onPanStart(),
      onPanEnd: () => panController.onPanEnd(),
      onVerticalPanDelta: (dy) => panController.consumeVerticalDelta(dy),
      panBus: this.mobilePanBus,
    })

    const runtime: ViewportRuntime = {
      container,
      key: runtimeKey,
      dispose: () => {
        if (this.runtime !== runtime) return
        this.runtime = undefined
        runtime.keepAlive?.unregister()
        detachTouch()
        this.syntheticDataBatch = null
        panController.dispose()
        this.controls?.dispose()
        this.controls = undefined
        wsClient.dispose()
        manager.dispose()
        this.panController = null
        this.wsClient = null
        this.manager = null
      },
    }
    this.runtime = runtime
    return this.bindRuntime(runtime, keepAliveBoundary)
  }

  setActive(active: boolean): void {
    this.active = active
    this.manager?.setActive(active)
    this.controls?.sync()
    if (active) this.wsClient?.notifyActive()
  }

  scheduleAutoFocus(): (() => void) | undefined {
    const { active, autoFocusOnActivate = false, autoFocusBlocked = false } = this.host.props
    if (!active || this.host.isMobileLayout || !autoFocusOnActivate) return undefined
    let cancelled = false
    const tryFocus = (): void => {
      if (cancelled) return
      const blocked =
        autoFocusBlocked || this.xtermNativeKeyboardDisabled || this.snap.searchOpen ||
        this.snap.desktopSendBoxOpen || this.snap.selectMode || this.snap.urlDrawerOpen
      if (shouldAutoFocusTerminalCanvas({ active: this.host.props.active, isMobile: this.host.isMobileLayout, autoFocusOnActivate, blocked, container: this.host.getEl('container') })) {
        this.focusManager()
      }
    }
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(tryFocus)
      return () => { cancelled = true; if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id) }
    }
    const timer = setTimeout(tryFocus, 0)
    return () => { cancelled = true; clearTimeout(timer) }
  }

  syncTextareaLock(): void { syncXtermTextareaMobileLock(this.manager?.getTerminal() ?? null, this.xtermNativeKeyboardDisabled) }

  syncOptions(): void {
    if (this.lastSyncedTheme !== this.host.effectiveTerminalTheme) {
      this.lastSyncedTheme = this.host.effectiveTerminalTheme
      this.manager?.setTheme(this.host.effectiveTerminalTheme)
    }
    this.manager?.setFontSize(this.host.fontSize)
    this.manager?.setCopyOnSelectEnabled(this.host.copyOnSelect)
  }

  attachPageVisibility(): (() => void) | undefined {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    let wasVisible = document.visibilityState === 'visible'
    this.patch({ pageVisible: wasVisible })
    const onVis = (): void => {
      const nowVisible = document.visibilityState === 'visible'
      this.patch({ pageVisible: nowVisible })
      this.controls?.sync()
      if (!wasVisible && nowVisible && this.host.props.active) this.manager?.handleVisibilityRestore()
      wasVisible = nowVisible
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }

  attachPendingMobileLinkDismiss(): (() => void) | undefined {
    if (!this.canControl() || !this.snap.pendingMobileLink || typeof document === 'undefined' || typeof window === 'undefined') return undefined
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!this.canControl() || e.defaultPrevented || isImeComposingEvent(e) || !isTerminalElementVisible(this.host.getEl('mobileLink'))) return
      if (e.key === 'Escape') { e.preventDefault(); this.patch({ pendingMobileLink: null }) }
    }
    const onOutside = (e: Event): void => {
      const pill = this.host.getEl('mobileLink')
      if (!isTerminalElementVisible(pill) || (pill && e.target && pill.contains(e.target as Node))) return
      this.patch({ pendingMobileLink: null })
    }
    // helmx-hygiene-allow(no-raw-global-keydown-in-plugin): dismiss floating mobile link confirmation pill on Esc while focus stays in xterm (gated by effectiveActive/visibility/IME)
    window.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onOutside)
    document.addEventListener('mousedown', onOutside)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onOutside)
      document.removeEventListener('mousedown', onOutside)
    }
  }

  syncFitFreezeAndStageLock(updateLock = true): void {
    const isMobile = this.host.isMobileLayout
    const panelOpen = this.snap.mobilePanelLocked || this.snap.mobileActivePanel !== 'none'
    const osKb = this.snap.mobileKeyboardOpen || Boolean(this.host.getEl('stage')?.hasAttribute('data-keyboard-visible'))
    const transientOpen = this.snap.mobilePanelLocked || osKb
    const overlayOpen = panelOpen || osKb
    this.manager?.setFitFrozen((isMobile || this.snap.lockedStageSize === null ? transientOpen : overlayOpen) || this.snap.selectMode)
    this.panController?.setActive(isMobile || overlayOpen)
    if (!updateLock) return
    if (overlayOpen && this.snap.lockedStageSize === null && this.lastUnlockedStageSize !== null) {
      this.patch({ lockedStageSize: this.lastUnlockedStageSize })
    } else if (!overlayOpen && !isMobile && this.snap.lockedStageSize !== null) {
      this.patch({ lockedStageSize: null })
    }
  }

  handleMobilePanelOpenChange = (locked: boolean): void => {
    this.snap = { ...this.snap, mobilePanelLocked: locked }
    this.syncFitFreezeAndStageLock(true)
    this.notify()
  }

  handleMobileActivePanelChange = (panel: MobileBottomPanel): void => {
    this.snap = { ...this.snap, mobileActivePanel: panel }
    this.syncFitFreezeAndStageLock(true)
    this.notify()
  }

  attachStageHost(stageEl: HTMLElement | null, active: boolean): (() => void) | undefined {
    if (!active || !stageEl) { this.syncStageSizeFn = () => {}; return undefined }
    const syncStageSize = (): void => {
      const rect = stageEl.getBoundingClientRect()
      const width = Math.round(stageEl.clientWidth > 0 ? stageEl.clientWidth : rect.width)
      const height = Math.round(stageEl.clientHeight > 0 ? stageEl.clientHeight : rect.height)
      if (width <= 0 || height <= 0) return
      if (stageEl.scrollTop !== 0) stageEl.scrollTop = 0

      const osKb = this.snap.mobileKeyboardOpen || Boolean(this.host.getEl('stage')?.hasAttribute('data-keyboard-visible'))
      const isTransient = this.snap.mobilePanelLocked || osKb
      const isOverlay = isTransient || this.snap.mobileActivePanel !== 'none'
      if (!isOverlay) this.lastUnlockedStageSize = { width, height }

      if (this.host.isMobileLayout) {
        if (this.snap.lockedStageSize === null && isTransient) { this.mobilePanBus.setVisibleHeight(height); return }
        const next = resolveNextLockedStageSize(this.snap.lockedStageSize, { width, height, isKeyboardOpen: isTransient, allowShrinkForLayoutChange: false })
        if (next !== this.snap.lockedStageSize) this.patch({ lockedStageSize: next })
        this.mobilePanBus.setVisibleHeight(height)
        const lockedH = this.snap.lockedStageSize?.height ?? 0
        if (!isTransient && lockedH > 0 && height >= lockedH) {
          if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0)
          this.manager?.refreshCanvas()
        }
        return
      }
      if (isOverlay) {
        const base = this.snap.lockedStageSize ?? this.lastUnlockedStageSize
        const next = base ? resolveNextLockedStageSize(base, { width, height, isKeyboardOpen: true, allowShrinkForLayoutChange: false }) : null
        if (next !== null && next !== this.snap.lockedStageSize) this.patch({ lockedStageSize: next })
        this.mobilePanBus.setVisibleHeight(height)
      } else {
        this.mobilePanBus.setVisibleHeight(0)
        if (this.snap.lockedStageSize !== null) this.patch({ lockedStageSize: null })
      }
    }

    this.syncStageSizeFn = syncStageSize
    syncStageSize()
    if (typeof ResizeObserver === 'undefined') return () => { this.syncStageSizeFn = () => {} }
    const observer = new ResizeObserver(syncStageSize)
    observer.observe(stageEl)
    return () => { observer.disconnect(); this.syncStageSizeFn = () => {} }
  }

  attachVisualViewport(el: HTMLElement | null): (() => void) | undefined {
    if (!el) return undefined
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const clearSettle = (): void => { if (settleTimer !== null) { clearTimeout(settleTimer); settleTimer = null } }
    const resetHostScroll = (): void => { const h = this.host.getEl('host'); if (h && h.scrollTop !== 0) h.scrollTop = 0 }
    const resetWinScroll = (): void => { if (typeof window !== 'undefined' && (window.scrollY !== 0 || window.scrollX !== 0)) window.scrollTo(0, 0) }
    const detach = attachVisualViewportSync(el, {
      onResize: ({ keyboardOpen }) => {
        const wasOpen = this.snap.mobileKeyboardOpen
        this.snap = { ...this.snap, mobileKeyboardOpen: keyboardOpen }
        if (keyboardOpen) clearSettle()
        this.syncFitFreezeAndStageLock(true)
        resetHostScroll()
        this.syncStageSizeFn()
        if (wasOpen && !keyboardOpen) {
          resetWinScroll()
          if (!this.snap.touchSelecting) { this.panController?.onPanEnd(); this.panController?.reset('always') }
          this.manager?.refreshCanvas()
          clearSettle()
          settleTimer = setTimeout(() => {
            settleTimer = null
            if (this.snap.mobileKeyboardOpen) return
            resetHostScroll()
            this.syncStageSizeFn()
            resetWinScroll()
            if (!this.snap.touchSelecting) this.panController?.sync(true)
            if (!this.snap.mobilePanelLocked && !this.snap.selectMode) this.manager?.fitIfVisible(false, true)
            this.manager?.refreshCanvas()
          }, MOBILE_HEIGHT_SETTLE_MS)
        }
        this.notify()
      },
      onScrollReset: resetHostScroll,
    })
    return () => { clearSettle(); detach() }
  }

  syncAfterLayoutChange(lockedStageHeight: number | null, hasBottomPanelOpen: boolean): void {
    if (!this.host.props.active) return
    if ((this.host.isMobileLayout || hasBottomPanelOpen || this.snap.mobileKeyboardOpen) && !this.snap.touchSelecting) {
      this.panController?.sync(false)
    }
    if (lockedStageHeight !== null && !this.snap.mobileKeyboardOpen && !this.snap.mobilePanelLocked && !this.snap.selectMode && (this.host.isMobileLayout || !hasBottomPanelOpen)) {
      this.manager?.scheduleFit(false)
    }
  }

  adjustFontSize(delta: number): void {
    this.host.setFontSize(Math.max(TERMINAL_MIN_FONT_SIZE, Math.min(TERMINAL_MAX_FONT_SIZE, this.host.fontSize + delta)))
  }
  openSelectMode = (): void => this.patch({ selectSnapshot: this.manager?.extractBufferText(2000) ?? '', selectMode: true })
  openUrlDrawer = (): void => this.patch({ extractedUrls: this.manager?.extractUrls() ?? [], urlDrawerOpen: true })
  refreshExtractedUrls = (): void => this.patch({ extractedUrls: this.manager?.extractUrls() ?? [] })
  insertToSendBox = (text: string): void => this.patch({ pendingSendBoxInsert: { seq: ++this.sendBoxInsertSeq, text }, desktopSendBoxOpen: true })
  consumePendingSendBoxInsert = (seq: number): void => { if (this.snap.pendingSendBoxInsert?.seq === seq) this.patch({ pendingSendBoxInsert: null }) }

  openSearch(): void {
    this.patch({ searchOpen: true })
    const input = this.host.getEl('search') as HTMLInputElement | null
    if (this.canControl()) { input?.focus(); input?.select() }
  }

  closeSearch = (): void => {
    this.patch({ searchOpen: false, searchQuery: '', searchRegexError: false, searchMatch: { resultIndex: -1, resultCount: 0 } })
    this.manager?.clearSearch()
    this.focusManager()
  }

  runSearch(direction: 'next' | 'prev', query: string, incremental = false): void {
    const mgr = this.manager
    if (!mgr || !query) {
      mgr?.clearSearch()
      this.patch({ searchRegexError: false, searchMatch: { resultIndex: -1, resultCount: 0 } })
      return
    }
    if (this.snap.searchRegex) {
      try { new RegExp(query) } catch {
        this.patch({ searchRegexError: true, searchMatch: { resultIndex: -1, resultCount: 0 } })
        mgr.clearSearch()
        return
      }
    }
    this.patch({ searchRegexError: false })
    const opts = { caseSensitive: this.snap.searchCaseSensitive, regex: this.snap.searchRegex, incremental }
    if (direction === 'prev') mgr.findPrevious(query, opts)
    else mgr.findNext(query, opts)
  }

  async clearTerminal(): Promise<void> {
    try {
      const res = (await this.host.ctx.callAction('clear', { id: this.host.props.terminal.id })) as { alternateScreen?: boolean }
      if (res?.alternateScreen) this.host.ctx.notify(this.host.t(TERMINAL_COPY.clearTerminalAlternateHint), 'info')
    } catch (err) {
      this.host.ctx.notify(formatErrorMessage(err), 'error')
    }
  }

  scrollToBottom = (): void => {
    this.manager?.scrollToBottom()
    this.patch({ scrollbackState: { scrolledUp: false, newLines: 0 } })
    if (this.host.isMobileLayout) this.mobilePanBus.resetToCursor('always')
    this.focusManager()
  }

  sendMobileSequence = (seq: string): void => {
    const cleaned = stripTerminalQueryResponses(seq)
    if (!cleaned || !this.canControl()) return
    const payload = cleaned === '\x1a' && this.host.props.terminal.presetId !== 'shell' ? '\x1f' : cleaned
    if (this.wsClient?.isInputLocked) {
      if (!isNonKeyboardTerminalData(payload)) this.revealTransientStatusNow()
      return
    }
    if (!isNonKeyboardTerminalData(payload)) this.mobilePanBus.resetToCursor(resolvePanResetModeForInput(payload))
    this.wsClient?.sendData(payload)
  }

  runDesktopKeybinding = (binding: TerminalKeybinding, inputLocked: boolean): void => {
    if (inputLocked) { this.revealTransientStatusNow(); return }
    void this.desktopKeybindingRunner.run(binding)
  }

  blurMobileSendBoxIfFocused(target: EventTarget | null): void {
    if (this.snap.mobileActivePanel !== 'sendbox' || typeof document === 'undefined' || !target) return
    const host = this.host.getEl('host')
    const container = this.host.getEl('container')
    if (target !== host && !(container && (target === container || container.contains(target as Node)))) return
    const activeEl = document.activeElement as HTMLElement | null
    if (activeEl?.tagName === 'TEXTAREA' && activeEl.classList.contains('term-sendbox-textarea')) activeEl.blur?.()
  }

  handleAskHelmx = (selectedText: string): void => {
    const { props: { terminal }, profiles, ctx } = this.host
    const trimmed = selectedText.trim()
    const excerpt = trimmed.length > 4000 ? trimmed.slice(-4000) : trimmed
    const ref: ContextReference = {
      provider: TERMINAL_PLUGIN_ID, id: terminal.id, label: terminal.title,
      hint: `${terminal.nodeId} · ${terminal.cwd}`, icon: 'terminal', target: buildTerminalScreenTarget({ id: terminal.id }),
    }
    const defaultProfile = profiles?.find((p) => p.id === 'assistant')?.id ?? profiles?.[0]?.id ?? 'assistant'
    ctx.openAgentStandby(defaultProfile, {
      split: true, references: [ref], ...(excerpt !== '' ? { appendText: `\`\`\`text\n${excerpt}\n\`\`\`\n\n` } : {}),
    })
    this.patch({ selectMode: false })
  }

  async handleMobileLinkPortForward(forwardPort: number | undefined): Promise<void> {
    const { props: { terminal }, portForwardActive, ctx, t } = this.host
    if (!this.snap.pendingMobileLink || forwardPort === undefined || terminal.nodeId === 'local' || !portForwardActive) return
    this.patch({ forwardingMobileLink: true })
    try {
      await ctx.callAction(
        'create',
        { nodeId: terminal.nodeId, listenPort: forwardPort, targetPort: forwardPort, name: `${terminal.title} :${forwardPort}`.slice(0, 64) },
        { pluginId: 'builtin:port-forward' },
      )
      ctx.notify(`${t(TERMINAL_COPY.portForwardCreated)}:${forwardPort}`, 'success')
    } catch (err) {
      ctx.notify(`${t(TERMINAL_COPY.portForwardConflict)} (${formatErrorMessage(err)})`, 'warning')
      ctx.openScreen('screen:builtin:port-forward/main')
    } finally {
      this.patch({ forwardingMobileLink: false, pendingMobileLink: null })
    }
  }

  copyPendingMobileLink = (): void => {
    const url = this.snap.pendingMobileLink?.url
    if (!url) return
    this.patch({ pendingMobileLink: null })
    void copyTextPreservingFocus(url).then((ok) => { if (ok) this.flashCopiedNotice() })
  }

  uploadTerminalAttachments = async (files: readonly File[]): Promise<string[]> => {
    const targetId = this.host.props.terminal.id
    if (!this.canControl() || files.length === 0 || !targetId) return []
    const controller = new AbortController()
    this.uploadAborts.add(controller)
    let remaining = files.length
    this.patch({ uploadingAttachmentCount: this.snap.uploadingAttachmentCount + files.length })
    const uploadedPaths: string[] = []
    try {
      for (const file of files) {
        if (controller.signal.aborted || this.host.props.terminal.id !== targetId) break
        try {
          const uploaded = await uploadTerminalAttachment((p, init) => this.host.ctx.fetchRoute(p, init), targetId, file, controller.signal)
          if (!controller.signal.aborted && this.host.props.terminal.id === targetId) uploadedPaths.push(uploaded.path)
        } catch (err) {
          if (controller.signal.aborted) break
          const rawMsg = err instanceof Error ? err.message : formatErrorMessage(err)
          const detail = rawMsg === 'attachment_too_large' ? this.host.t(TERMINAL_COPY.attachmentUploadTooLarge) : rawMsg
          this.host.ctx.notify(`${this.host.t(TERMINAL_COPY.attachmentUploadFailed)}: ${detail}`, 'error')
        } finally {
          remaining -= 1
          this.patch({ uploadingAttachmentCount: Math.max(0, this.snap.uploadingAttachmentCount - 1) })
        }
      }
    } finally {
      if (remaining > 0) this.patch({ uploadingAttachmentCount: Math.max(0, this.snap.uploadingAttachmentCount - remaining) })
      this.uploadAborts.delete(controller)
    }
    return controller.signal.aborted || this.host.props.terminal.id !== targetId ? [] : uploadedPaths
  }

  private async handlePasteFilesToTerminal(files: readonly File[]): Promise<void> {
    if (!this.canControl() || this.wsClient?.isInputLocked) return
    const targetId = this.host.props.terminal.id
    const paths = await this.uploadTerminalAttachments(files)
    if (paths.length === 0 || this.host.props.terminal.id !== targetId) return
    const formatted = formatAttachedPathsForTerminal(paths)
    if (formatted) {
      await dispatchSendBoxText({
        term: this.manager?.getTerminal() ?? null, text: formatted, submit: false,
        sendSequence: (seq) => this.wsClient?.sendData(seq),
      })
    }
  }

  handleCanvasDragEnter = (e: { dataTransfer: DataTransfer | null; preventDefault(): void }): void => {
    if (!this.canControl() || this.wsClient?.isInputLocked || !dataTransferHasFileDrag(e.dataTransfer)) return
    e.preventDefault()
    this.fileDragDepth += 1
    this.patch({ fileDragOver: true })
  }

  handleCanvasDragOver = (e: { dataTransfer: DataTransfer | null; preventDefault(): void }): void => {
    if (!this.canControl() || this.wsClient?.isInputLocked || !dataTransferHasFileDrag(e.dataTransfer) || !e.dataTransfer) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!this.snap.fileDragOver) this.patch({ fileDragOver: true })
  }

  handleCanvasDragLeave = (): void => {
    this.fileDragDepth = Math.max(0, this.fileDragDepth - 1)
    if (this.fileDragDepth === 0) this.patch({ fileDragOver: false })
  }

  handleCanvasDrop = (e: { dataTransfer: DataTransfer | null; preventDefault(): void; stopPropagation(): void }): void => {
    this.fileDragDepth = 0
    this.patch({ fileDragOver: false })
    if (!this.canControl() || this.wsClient?.isInputLocked) return
    const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer)
    if (files.length === 0 && skippedDirectories.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    if (skippedDirectories.length > 0) this.host.ctx.notify(this.host.t(TERMINAL_COPY.attachmentDirectoryUnsupported), 'warning')
    if (files.length > 0) void this.handlePasteFilesToTerminal(files)
  }
}
