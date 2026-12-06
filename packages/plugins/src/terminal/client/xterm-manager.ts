/**
 * xterm.js lifecycle manager for `builtin:terminal`:
 * - Module-scoped single-lease WebGL manager (only the active visible terminal holds a WebGL context;
 *   background or `<Activity mode="hidden">` terminals immediately release WebGL back to DOM/Canvas);
 * - Theme-adaptive Quiet Surface CSS variable sync with deterministic ±3 RGB channel micro-offset
 *   and public `term.clearTextureAtlas()` on theme switch & WebGL context restore (ZERO private `_core` access);
 * - Safe `ResizeObserver` guard (`active && !fitFrozen && width > 0 && height > 0`) so `<Activity mode="hidden">`
 *   and open mobile keyboards/panels NEVER shrink remote `tmux` rows;
 * - Complete clipboard suite (copy-on-select >4px drag, smart Ctrl/Cmd+C, Ctrl+Shift+C/V, headless
 *   right-click copy-if-selection, OSC 52 write-only 1 MiB cap, host Mod+K / search / zoom pass-through);
 * - Multi-line wrapped URL `ILinkProvider`, SearchAddon result count subscription, and OSC 9/777/99 notifications.
 */
import * as xtermMod from '@xterm/xterm'
import type { ITerminalAddon, ITheme, Terminal } from '@xterm/xterm'
import * as fitMod from '@xterm/addon-fit'
import type { FitAddon } from '@xterm/addon-fit'
import * as searchMod from '@xterm/addon-search'
import type { ISearchOptions, SearchAddon } from '@xterm/addon-search'
import * as webLinksMod from '@xterm/addon-web-links'
import type { WebLinksAddon } from '@xterm/addon-web-links'
import * as webglMod from '@xterm/addon-webgl'
import type { WebglAddon } from '@xterm/addon-webgl'
import type { TerminalResetFrame } from './types.ts'
import {
  attachCanvasRightClickCopy,
  attachCopyOnSelect,
  copyTextPreservingFocus,
  createTerminalKeyEventHandler,
  createWrappedUrlLinkProvider,
  decodeOsc52Payload,
  extractTerminalUrls,
  parseOsc9Notification,
  parseOsc777Notification,
  parseOsc99Notification,
  type ExtractedTerminalUrl,
  type TerminalNotificationPayload,
  type TerminalZoomDirection,
} from './clipboard-links.ts'

function resolveCjsExport<T>(mod: unknown, name: string): T {
  const rec = mod as Record<string, unknown> | undefined
  if (rec && rec[name] !== undefined) return rec[name] as T
  const def = rec?.['default'] as Record<string, unknown> | undefined
  if (def && def[name] !== undefined) return def[name] as T
  throw new Error(`Missing export "${name}" in @xterm module`)
}

const DefaultTerminalCtor = (): typeof Terminal => resolveCjsExport<typeof Terminal>(xtermMod, 'Terminal')
const DefaultFitAddonCtor = (): typeof FitAddon => resolveCjsExport<typeof FitAddon>(fitMod, 'FitAddon')
const DefaultSearchAddonCtor = (): typeof SearchAddon => resolveCjsExport<typeof SearchAddon>(searchMod, 'SearchAddon')
const DefaultWebLinksAddonCtor = (): typeof WebLinksAddon =>
  resolveCjsExport<typeof WebLinksAddon>(webLinksMod, 'WebLinksAddon')
const DefaultWebglAddonCtor = (): typeof WebglAddon => resolveCjsExport<typeof WebglAddon>(webglMod, 'WebglAddon')

export const RESIZE_DEBOUNCE_MS = 80

const TERMINAL_QUERY_RESPONSE_RE =
  /\x1b\[\?[0-9;]*\$y|\x1b\[[?>][0-9;]*c|\x1b\]1[012];rgb:[^\x07\x1b]*(?:\x07|\x1b\\)/g

/**
 * Strips synthetic xterm.js terminal query replies (DECRPM, DA1/DA2, OSC 10/11/12)
 * before forwarding `onData` to tmux, since tmux terminates PTY queries server-side
 * and late browser replies otherwise leak verbatim into interactive CLI prompts.
 */
export function stripTerminalQueryResponses(data: string): string {
  if (!data.includes('\x1b')) return data
  return data.replace(TERMINAL_QUERY_RESPONSE_RE, '')
}

// ---------------------------------------------------------------------------
// Single-lease WebGL registry (only one active terminal holds a WebGL context)
// ---------------------------------------------------------------------------

let activeWebglLeaseId: string | null = null
const webglLeaseReleasers = new Map<string, () => void>()

export function getActiveWebglLeaseOwner(): string | null {
  return activeWebglLeaseId
}

export function acquireWebglLease(ownerId: string, releaseSelf: () => void): void {
  if (activeWebglLeaseId !== null && activeWebglLeaseId !== ownerId) {
    const prevId = activeWebglLeaseId
    const prevRelease = webglLeaseReleasers.get(prevId)
    activeWebglLeaseId = null
    webglLeaseReleasers.delete(prevId)
    prevRelease?.()
  }
  activeWebglLeaseId = ownerId
  webglLeaseReleasers.set(ownerId, releaseSelf)
}

export function releaseWebglLease(ownerId: string): void {
  webglLeaseReleasers.delete(ownerId)
  if (activeWebglLeaseId === ownerId) {
    activeWebglLeaseId = null
  }
}

export function resetWebglLeaseRegistryForTest(): void {
  for (const [, release] of [...webglLeaseReleasers.entries()]) {
    release()
  }
  webglLeaseReleasers.clear()
  activeWebglLeaseId = null
}

// ---------------------------------------------------------------------------
// Quiet Surface CSS variable theme builder with ±3 RGB atlas micro-offset
// ---------------------------------------------------------------------------

function readCssVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  if (!style) return fallback
  const val = style.getPropertyValue(name).trim()
  return val !== '' ? val : fallback
}

function parseColorRgb(raw: string): [number, number, number] | null {
  const s = raw.trim()
  const hex3 = /^#([0-9a-f]{3})$/i.exec(s)
  if (hex3) {
    const h = hex3[1]!
    return [
      parseInt(h[0]! + h[0]!, 16),
      parseInt(h[1]! + h[1]!, 16),
      parseInt(h[2]! + h[2]!, 16),
    ]
  }
  const hex6 = /^#([0-9a-f]{6})$/i.exec(s)
  if (hex6) {
    const h = hex6[1]!
    return [
      parseInt(h.slice(0, 2), 16),
      parseInt(h.slice(2, 4), 16),
      parseInt(h.slice(4, 6), 16),
    ]
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/.exec(s)
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  }
  return null
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)))
}

function formatRgbHex(r: number, g: number, b: number): string {
  const hex = (v: number) => clampByte(v).toString(16).padStart(2, '0')
  return `#${hex(r)}${hex(g)}${hex(b)}`
}

/**
 * Applies a deterministic ±1..±3 RGB channel micro-offset so WebGL texture atlas
 * glyph keys stay strictly isolated across light/dark switches and buckets using
 * only xterm's public theme API (zero `_core` monkey-patching).
 */
export function applyAtlasColorOffset(color: string, offset: number): string {
  if (offset === 0) return color
  const rgb = parseColorRgb(color)
  if (!rgb) return color
  return formatRgbHex(rgb[0] + offset, rgb[1] + offset, rgb[2] + offset)
}

function computeAtlasOffset(mode: 'light' | 'dark', atlasBucket?: string | number): number {
  const sign = mode === 'light' ? 1 : -1
  if (atlasBucket === undefined) return sign * 3
  const str = String(atlasBucket)
  let hash = 0
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0
  }
  const magnitude = (Math.abs(hash) % 3) + 1 // 1..3
  return sign * magnitude
}

export const LIGHT_MODE_MINIMUM_CONTRAST_RATIO = 4.5

export function buildXtermTheme(mode: 'light' | 'dark', atlasBucket?: string | number): ITheme {
  const style =
    typeof window !== 'undefined' && typeof document !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(document.documentElement)
      : null
  const docTheme =
    typeof document !== 'undefined' ? document.documentElement?.getAttribute('data-theme') : null
  // Only sample host CSS variables when the document's active theme matches the requested canvas mode;
  // forcing a dark terminal canvas while Helmx is in Light Mode must use the dark surface fallback.
  const activeStyle =
    style !== null && (mode === 'dark' ? docTheme === 'dark' : docTheme !== 'dark') ? style : null

  const offset = computeAtlasOffset(mode, atlasBucket)

  if (mode === 'light') {
    const rawBg = readCssVar(activeStyle, '--code-bg', readCssVar(activeStyle, '--bg', '#f8f8fa'))
    const rawFg = readCssVar(activeStyle, '--fg', '#1c1c21')
    const background = applyAtlasColorOffset(rawBg, -Math.abs(offset))
    const foreground = applyAtlasColorOffset(rawFg, Math.abs(offset))
    const cursor = readCssVar(activeStyle, '--accent', '#4f46e5')
    return {
      background,
      foreground,
      cursor,
      cursorAccent: background,
      selectionBackground: 'rgba(79, 70, 229, 0.18)',
      selectionForeground: undefined,
      black: '#18181b',
      red: '#b91c1c',
      green: '#15803d',
      yellow: '#92400e',
      blue: '#1d4ed8',
      magenta: '#6d28d9',
      cyan: '#0e7490',
      white: '#3f3f46',
      brightBlack: '#52525b',
      brightRed: '#dc2626',
      brightGreen: '#166534',
      brightYellow: '#a16207',
      brightBlue: '#2563eb',
      brightMagenta: '#7c3aed',
      brightCyan: '#0f766e',
      brightWhite: '#18181b',
    }
  }

  const rawBg = readCssVar(activeStyle, '--code-bg', readCssVar(activeStyle, '--bg', '#151519'))
  const rawFg = readCssVar(activeStyle, '--fg', '#ededf1')
  const background = applyAtlasColorOffset(rawBg, Math.abs(offset))
  const foreground = applyAtlasColorOffset(rawFg, -Math.abs(offset))
  const cursor = readCssVar(activeStyle, '--accent', '#a5b4fc')
  const selectionBg = readCssVar(activeStyle, '--accent-bg', '#2b2c47')
  const ok = readCssVar(activeStyle, '--ok', '#6fd99b')
  const warn = readCssVar(activeStyle, '--warn', '#f2b544')
  const err = readCssVar(activeStyle, '--err', '#f28b82')
  const blue = readCssVar(activeStyle, '--code-token-keyword', '#69add0')
  const magenta = readCssVar(activeStyle, '--code-token-type', '#a798d7')
  const cyan = readCssVar(activeStyle, '--code-token-variable', '#5db3ba')
  const muted = readCssVar(activeStyle, '--fg-muted', '#8b8b94')
  return {
    background,
    foreground,
    cursor,
    cursorAccent: background,
    selectionBackground: selectionBg,
    selectionForeground: foreground,
    black: '#232327',
    red: err,
    green: ok,
    yellow: warn,
    blue,
    magenta,
    cyan,
    white: '#d9d9e0',
    brightBlack: muted,
    brightRed: '#f87171',
    brightGreen: '#86efac',
    brightYellow: '#fcd34d',
    brightBlue: '#a5b4fc',
    brightMagenta: '#c4b5fd',
    brightCyan: '#67e8f9',
    brightWhite: '#f8fafc',
  }
}

export function resolveTerminalFontFamily(): string {
  const fallback = 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "Cascadia Mono", monospace'
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return fallback
  }
  const val = window.getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim()
  return val !== '' ? val : fallback
}

// ---------------------------------------------------------------------------
// Interfaces for injectable constructors (testing + clean boundaries)
// ---------------------------------------------------------------------------

export interface XtermAddonConstructors {
  TerminalCtor?: typeof Terminal
  FitAddonCtor?: typeof FitAddon
  SearchAddonCtor?: typeof SearchAddon
  WebLinksAddonCtor?: typeof WebLinksAddon
  WebglAddonCtor?: typeof WebglAddon
}

export interface SearchResultsSnapshot {
  resultIndex: number
  resultCount: number
}

export interface XtermManagerOptions {
  leaseId: string
  theme: 'light' | 'dark'
  fontSize: number
  active: boolean
  resizeDebounceMs?: number
  copyOnSelectEnabled?: boolean
  defaultNotificationTitle?: string
  onData?: (data: string) => void
  onResize?: (cols: number, rows: number) => void
  onBell?: () => void
  onFocusChange?: (focused: boolean) => void
  onClipboardCopy?: (text: string) => void
  onPasteError?: (reason: 'insecure' | 'denied' | 'empty') => void
  onOpenSearch?: () => void
  onZoom?: (direction: TerminalZoomDirection) => void
  onSearchResults?: (result: SearchResultsSnapshot) => void
  onOscNotification?: (payload: TerminalNotificationPayload) => void
  onWriteParsed?: () => void
  onScrollPositionChange?: (isAtBottom: boolean) => void
  ctors?: XtermAddonConstructors
}

export class XtermManager {
  readonly leaseId: string
  private readonly terminal: Terminal
  private readonly fitAddon: FitAddon
  private readonly searchAddon: SearchAddon
  private readonly webLinksAddon: WebLinksAddon
  private readonly WebglAddonCtor: typeof WebglAddon
  private readonly resizeDebounceMs: number
  private readonly onResizeCb?: (cols: number, rows: number) => void
  private readonly onFocusChangeCb?: (focused: boolean) => void
  private readonly onClipboardCopyCb?: (text: string) => void
  private readonly onScrollPositionChangeCb?: (isAtBottom: boolean) => void

  private webglAddon: WebglAddon | null = null
  private webglRestoreTimer: ReturnType<typeof setTimeout> | null = null
  private container: HTMLElement | null = null
  private resizeObserver: ResizeObserver | null = null
  private resizeTimer: ReturnType<typeof setTimeout> | null = null
  private rafId: number | null = null
  private active: boolean
  private fitFrozen = false
  private copyOnSelectEnabled: boolean
  private disposed = false
  private lastIsAtBottom = true
  private lastEmittedSize: { cols: number; rows: number } | null = null
  private readonly disposables: Array<{ dispose(): void }> = []
  private containerCleanups: Array<() => void> = []

  constructor(options: XtermManagerOptions) {
    this.leaseId = options.leaseId
    this.active = options.active
    this.resizeDebounceMs = options.resizeDebounceMs ?? RESIZE_DEBOUNCE_MS
    this.copyOnSelectEnabled = options.copyOnSelectEnabled ?? true
    this.onResizeCb = options.onResize
    this.onFocusChangeCb = options.onFocusChange
    this.onClipboardCopyCb = options.onClipboardCopy
    this.onScrollPositionChangeCb = options.onScrollPositionChange

    const TerminalCtor = options.ctors?.TerminalCtor ?? DefaultTerminalCtor()
    const FitCtor = options.ctors?.FitAddonCtor ?? DefaultFitAddonCtor()
    const SearchCtor = options.ctors?.SearchAddonCtor ?? DefaultSearchAddonCtor()
    const WebLinksCtor = options.ctors?.WebLinksAddonCtor ?? DefaultWebLinksAddonCtor()
    this.WebglAddonCtor = options.ctors?.WebglAddonCtor ?? DefaultWebglAddonCtor()

    this.terminal = new TerminalCtor({
      fontSize: options.fontSize,
      fontFamily: resolveTerminalFontFamily(),
      lineHeight: 1.25,
      theme: buildXtermTheme(options.theme),
      minimumContrastRatio: options.theme === 'light' ? LIGHT_MODE_MINIMUM_CONTRAST_RATIO : 1,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      convertEol: false,
      macOptionIsMeta: true,
    })

    this.fitAddon = new FitCtor()
    this.searchAddon = new SearchCtor()
    this.webLinksAddon = new WebLinksCtor()

    this.terminal.loadAddon(this.fitAddon as unknown as ITerminalAddon)
    this.terminal.loadAddon(this.searchAddon as unknown as ITerminalAddon)

    // Prefer our multi-line soft-wrapped ILinkProvider when supported; fall back to WebLinksAddon otherwise.
    if (typeof this.terminal.registerLinkProvider === 'function') {
      this.disposables.push(
        this.terminal.registerLinkProvider(createWrappedUrlLinkProvider(this.terminal)),
      )
    } else {
      this.terminal.loadAddon(this.webLinksAddon as unknown as ITerminalAddon)
    }

    if (options.onData) {
      const emitData = options.onData
      this.disposables.push(
        this.terminal.onData((raw) => {
          const cleaned = stripTerminalQueryResponses(raw)
          if (cleaned.length > 0) {
            emitData(cleaned)
          }
        }),
      )
    }
    if (options.onBell) {
      this.disposables.push(this.terminal.onBell(options.onBell))
    }
    if (typeof this.terminal.onScroll === 'function') {
      this.disposables.push(
        this.terminal.onScroll(() => {
          this.emitScrollPositionIfChanged()
        }),
      )
    }
    if (typeof this.terminal.onWriteParsed === 'function') {
      this.disposables.push(
        this.terminal.onWriteParsed(() => {
          options.onWriteParsed?.()
          this.emitScrollPositionIfChanged()
        }),
      )
    }

    if (
      options.onSearchResults &&
      typeof this.searchAddon.onDidChangeResults === 'function'
    ) {
      this.disposables.push(
        this.searchAddon.onDidChangeResults((res) => {
          options.onSearchResults?.({
            resultIndex: res.resultIndex,
            resultCount: res.resultCount,
          })
        }),
      )
    }

    // Smart clipboard shortcuts, Mod+K host pass-through, search, and zoom
    if (typeof this.terminal.attachCustomKeyEventHandler === 'function') {
      this.terminal.attachCustomKeyEventHandler(
        createTerminalKeyEventHandler({
          getTerminal: () => (this.disposed ? null : this.terminal),
          onCopied: (text) => this.onClipboardCopyCb?.(text),
          onPaste: (text) => {
            if (typeof this.terminal.paste === 'function') {
              this.terminal.paste(text)
            } else {
              options.onData?.(text)
            }
          },
          onPasteError: options.onPasteError,
          onOpenSearch: options.onOpenSearch,
          onZoom: options.onZoom,
        }),
      )
    }

    // OSC 52 write-only clipboard (1 MiB cap, rejects '?' queries) & OSC 9/777/99 desktop notifications
    const parser = this.terminal.parser
    if (parser && typeof parser.registerOscHandler === 'function') {
      this.disposables.push(
        parser.registerOscHandler(52, (data) => {
          const decoded = decodeOsc52Payload(data)
          if (decoded) {
            void copyTextPreservingFocus(decoded).then((ok) => {
              if (ok) this.onClipboardCopyCb?.(decoded)
            })
          }
          return true
        }),
      )

      const fallbackTitle = options.defaultNotificationTitle ?? 'Terminal'
      if (options.onOscNotification) {
        const emit = options.onOscNotification
        this.disposables.push(
          parser.registerOscHandler(9, (data) => {
            const parsed = parseOsc9Notification(data, fallbackTitle)
            if (parsed) emit(parsed)
            return true
          }),
        )
        this.disposables.push(
          parser.registerOscHandler(777, (data) => {
            const parsed = parseOsc777Notification(data, fallbackTitle)
            if (parsed) emit(parsed)
            return true
          }),
        )
        this.disposables.push(
          parser.registerOscHandler(99, (data) => {
            const parsed = parseOsc99Notification(data, fallbackTitle)
            if (parsed) emit(parsed)
            return true
          }),
        )
      }
    }
  }

  get instance(): Terminal {
    return this.terminal
  }

  getTerminal(): Terminal | null {
    return this.disposed ? null : this.terminal
  }

  get hasWebgl(): boolean {
    return this.webglAddon !== null
  }

  get isActive(): boolean {
    return this.active
  }

  get isFitFrozen(): boolean {
    return this.fitFrozen
  }

  setCopyOnSelectEnabled(enabled: boolean): void {
    this.copyOnSelectEnabled = enabled
  }

  mount(container: HTMLElement): void {
    if (this.disposed) return
    this.container = container
    this.terminal.open(container)

    const textarea = this.terminal.textarea
    if (textarea) {
      const handleFocus = () => this.onFocusChangeCb?.(true)
      const handleBlur = () => this.onFocusChangeCb?.(false)
      textarea.addEventListener('focus', handleFocus)
      textarea.addEventListener('blur', handleBlur)
      this.containerCleanups.push(() => {
        textarea.removeEventListener('focus', handleFocus)
        textarea.removeEventListener('blur', handleBlur)
      })
    }

    // Copy-on-select (>4px drag / double-triple click) & headless canvas right-click copy
    this.containerCleanups.push(
      attachCopyOnSelect({
        container,
        getTerminal: () => (this.disposed ? null : this.terminal),
        isEnabled: () => this.copyOnSelectEnabled,
        onCopied: (text) => this.onClipboardCopyCb?.(text),
      }),
    )
    this.containerCleanups.push(
      attachCanvasRightClickCopy({
        container,
        getTerminal: () => (this.disposed ? null : this.terminal),
        onCopied: (text) => this.onClipboardCopyCb?.(text),
      }),
    )

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        if (this.disposed || !this.active || this.fitFrozen) return
        const entry = entries[entries.length - 1]
        const rect = entry?.contentRect ?? container.getBoundingClientRect()
        if (!rect || rect.width <= 0 || rect.height <= 0) return
        this.scheduleFit(false)
      })
      this.resizeObserver.observe(container)
    }

    if (this.active) {
      this.tryAttachWebgl()
      this.fitIfVisible(false)
    }
  }

  setActive(nextActive: boolean): void {
    if (this.disposed) return
    const wasActive = this.active
    this.active = nextActive
    if (!nextActive) {
      this.cancelPendingFit()
      this.detachWebgl()
      return
    }
    this.tryAttachWebgl()
    if (!wasActive && !this.fitFrozen) {
      this.scheduleFitOnNextFrame(false)
    }
  }

  /**
   * Freezes `FitAddon.fit()` and `onResize` emissions while mobile soft keyboard or bottom
   * panel is open so remote `tmux` rows are never shrunk; flushes one debounced fit on unfreeze.
   */
  setFitFrozen(frozen: boolean): void {
    if (this.disposed || this.fitFrozen === frozen) return
    this.fitFrozen = frozen
    if (frozen) {
      this.cancelPendingFit()
      return
    }
    if (this.active) {
      this.scheduleFit(false)
    }
  }

  setTheme(mode: 'light' | 'dark'): void {
    if (this.disposed) return
    this.terminal.options.theme = buildXtermTheme(mode)
    this.terminal.options.minimumContrastRatio =
      mode === 'light' ? LIGHT_MODE_MINIMUM_CONTRAST_RATIO : 1
    this.clearTextureAtlas()
  }

  clearTextureAtlas(): void {
    if (this.disposed) return
    if (typeof this.terminal.clearTextureAtlas === 'function') {
      try {
        this.terminal.clearTextureAtlas()
      } catch {
        /* ignore in headless DOM */
      }
    }
  }

  setFontSize(size: number): void {
    if (this.disposed) return
    if (this.terminal.options.fontSize === size) return
    this.terminal.options.fontSize = size
    this.clearTextureAtlas()
    this.fitIfVisible(false)
  }

  writeBinary(bytes: Uint8Array): void {
    if (this.disposed || bytes.byteLength === 0) return
    this.terminal.write(bytes)
  }

  writeText(text: string): void {
    if (this.disposed || text.length === 0) return
    this.terminal.write(text)
  }

  applyReset(frame: TerminalResetFrame): void {
    if (this.disposed) return
    this.terminal.reset()
    let seq = ''
    if (frame.alternateOn) {
      seq += '\x1b[?1049h'
    }
    seq += frame.cursorVisible ? '\x1b[?25h' : '\x1b[?25l'
    const row = Math.max(1, Math.floor(frame.cursorY) + 1)
    const col = Math.max(1, Math.floor(frame.cursorX) + 1)
    seq += `\x1b[${row};${col}H`
    this.terminal.write(seq)
  }

  fitIfVisible(forceEmit = false): boolean {
    if (this.disposed || !this.active || this.fitFrozen || !this.container) return false
    const rect = this.container.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    try {
      this.fitAddon.fit()
    } catch {
      return false
    }
    const cols = this.terminal.cols
    const rows = this.terminal.rows
    if (cols <= 0 || rows <= 0) return false
    if (!forceEmit && this.lastEmittedSize?.cols === cols && this.lastEmittedSize?.rows === rows) {
      return false
    }
    this.lastEmittedSize = { cols, rows }
    this.onResizeCb?.(cols, rows)
    return true
  }

  scheduleFit(forceEmit = false): void {
    if (this.disposed || !this.active || this.fitFrozen) return
    if (this.resizeTimer !== null) {
      clearTimeout(this.resizeTimer)
    }
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null
      this.fitIfVisible(forceEmit)
    }, this.resizeDebounceMs)
  }

  focus(): void {
    if (this.disposed || !this.active) return
    try {
      this.terminal.focus()
    } catch {
      /* ignore in headless DOM */
    }
  }

  blur(): void {
    if (this.disposed) return
    try {
      this.terminal.blur()
    } catch {
      /* ignore */
    }
  }

  isAtBottom(): boolean {
    if (this.disposed) return true
    const buf = this.terminal.buffer?.active
    if (!buf) return true
    return buf.viewportY >= buf.baseY
  }

  private emitScrollPositionIfChanged(): void {
    if (this.disposed || !this.onScrollPositionChangeCb) return
    const atBottom = this.isAtBottom()
    if (atBottom !== this.lastIsAtBottom) {
      this.lastIsAtBottom = atBottom
      this.onScrollPositionChangeCb(atBottom)
    }
  }

  scrollToBottom(): void {
    if (this.disposed) return
    try {
      this.terminal.scrollToBottom()
      this.emitScrollPositionIfChanged()
    } catch {
      /* ignore */
    }
  }

  findNext(term: string, opts?: ISearchOptions): boolean {
    if (this.disposed || term === '') return false
    try {
      return this.searchAddon.findNext(term, opts)
    } catch {
      return false
    }
  }

  findPrevious(term: string, opts?: ISearchOptions): boolean {
    if (this.disposed || term === '') return false
    try {
      return this.searchAddon.findPrevious(term, opts)
    } catch {
      return false
    }
  }

  clearSearch(): void {
    if (this.disposed) return
    try {
      this.searchAddon.clearDecorations()
    } catch {
      /* ignore */
    }
  }

  /** Returns normalized cursor row position (`0..1`) using strictly public xterm APIs. */
  getCursorRowRatio(): number {
    if (this.disposed) return 0
    const rows = this.terminal.rows
    if (!rows || rows <= 0) return 0
    const cursorY = this.terminal.buffer?.active?.cursorY ?? 0
    return Math.max(0, Math.min(1, (cursorY + 1) / rows))
  }

  extractUrls(maxLines = 4000): ExtractedTerminalUrl[] {
    if (this.disposed) return []
    return extractTerminalUrls(this.terminal, maxLines)
  }

  extractBufferText(maxLines = 2000): string {
    if (this.disposed) return ''
    const buf = this.terminal.buffer?.active
    if (!buf) return ''
    const total = buf.length
    const start = Math.max(0, total - maxLines)
    const lines: string[] = []
    for (let i = start; i < total; i += 1) {
      const line = buf.getLine(i)
      if (!line) continue
      const text = line.translateToString(true)
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] = `${lines[lines.length - 1]}${text}`
      } else {
        lines.push(text)
      }
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop()
    }
    return lines.join('\n')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.active = false
    this.cancelPendingFit()
    if (this.webglRestoreTimer !== null) {
      clearTimeout(this.webglRestoreTimer)
      this.webglRestoreTimer = null
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
    }
    for (const cleanup of this.containerCleanups) {
      try {
        cleanup()
      } catch {
        /* ignore */
      }
    }
    this.containerCleanups = []
    this.detachWebgl()
    for (const d of this.disposables) {
      try {
        d.dispose()
      } catch {
        /* ignore */
      }
    }
    this.disposables.length = 0
    try {
      this.terminal.dispose()
    } catch {
      /* ignore */
    }
    this.container = null
  }

  private scheduleFitOnNextFrame(forceEmit: boolean): void {
    if (this.disposed || !this.active || this.fitFrozen) return
    if (typeof requestAnimationFrame === 'function') {
      if (this.rafId !== null) cancelAnimationFrame(this.rafId)
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null
        this.fitIfVisible(forceEmit)
      })
    } else {
      this.scheduleFit(forceEmit)
    }
  }

  private cancelPendingFit(): void {
    if (this.resizeTimer !== null) {
      clearTimeout(this.resizeTimer)
      this.resizeTimer = null
    }
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
  }

  private tryAttachWebgl(): void {
    if (this.disposed || !this.active || !this.container || this.webglAddon !== null) return
    acquireWebglLease(this.leaseId, () => {
      this.detachWebglInternal()
    })
    try {
      const addon = new this.WebglAddonCtor()
      addon.onContextLoss(() => {
        this.detachWebgl()
        this.clearTextureAtlas()
        if (!this.disposed && this.active) {
          if (this.webglRestoreTimer !== null) clearTimeout(this.webglRestoreTimer)
          this.webglRestoreTimer = setTimeout(() => {
            this.webglRestoreTimer = null
            if (!this.disposed && this.active) {
              this.tryAttachWebgl()
              this.clearTextureAtlas()
            }
          }, 250)
        }
      })
      this.terminal.loadAddon(addon as unknown as ITerminalAddon)
      this.webglAddon = addon
      this.clearTextureAtlas()
    } catch {
      // Headless / WebGL-unsupported browser: gracefully keep DOM/Canvas renderer.
      releaseWebglLease(this.leaseId)
      this.webglAddon = null
    }
  }

  private detachWebgl(): void {
    releaseWebglLease(this.leaseId)
    this.detachWebglInternal()
  }

  private detachWebglInternal(): void {
    const addon = this.webglAddon
    this.webglAddon = null
    if (!addon) return
    try {
      addon.dispose()
    } catch {
      /* ignore */
    }
  }
}
