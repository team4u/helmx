/**
 * xterm.js lifecycle manager for `builtin:terminal`:
 * - Module-scoped single-lease WebGL manager (only the active visible terminal holds a WebGL context;
 *   background or `<Activity mode="hidden">` terminals immediately release WebGL back to DOM/Canvas);
 * - Host CSS variable theme synchronization for Quiet Surface light & dark themes;
 * - Safe `ResizeObserver` guard (`active && width > 0 && height > 0`) so `<Activity mode="hidden">`
 *   NEVER resizes remote `tmux` panes to 0x0;
 * - `80ms` debounced resize emission, SearchAddon, WebLinksAddon, buffer text extraction for
 *   `TextSelectionOverlay`, and clean teardown with zero `document.body` offscreen DOM.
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
// Quiet Surface CSS variable theme builder (light & dark)
// ---------------------------------------------------------------------------

function readCssVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  if (!style) return fallback
  const val = style.getPropertyValue(name).trim()
  return val !== '' ? val : fallback
}

export function buildXtermTheme(mode: 'light' | 'dark'): ITheme {
  const style =
    typeof window !== 'undefined' && typeof document !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(document.documentElement)
      : null

  if (mode === 'light') {
    const background = readCssVar(style, '--code-bg', '#f8f8fa')
    const foreground = readCssVar(style, '--fg', '#1c1c21')
    const cursor = readCssVar(style, '--accent', '#4f46e5')
    const selectionBg = readCssVar(style, '--accent-bg', '#eeedfd')
    const ok = readCssVar(style, '--ok', '#147638')
    const warn = readCssVar(style, '--warn', '#a14a07')
    const err = readCssVar(style, '--err', '#c53030')
    const blue = readCssVar(style, '--code-token-keyword', '#36728f')
    const magenta = readCssVar(style, '--code-token-type', '#725ea8')
    const cyan = readCssVar(style, '--code-token-variable', '#31767c')
    const muted = readCssVar(style, '--fg-muted', '#6e6e77')
    return {
      background,
      foreground,
      cursor,
      cursorAccent: background,
      selectionBackground: selectionBg,
      selectionForeground: foreground,
      black: '#1c1c21',
      red: err,
      green: ok,
      yellow: warn,
      blue,
      magenta,
      cyan,
      white: '#e3e3e8',
      brightBlack: muted,
      brightRed: '#dc2626',
      brightGreen: '#15803d',
      brightYellow: '#b45309',
      brightBlue: '#4f46e5',
      brightMagenta: '#7c3aed',
      brightCyan: '#0e7490',
      brightWhite: '#ffffff',
    }
  }

  const background = readCssVar(style, '--code-bg', '#151519')
  const foreground = readCssVar(style, '--fg', '#ededf1')
  const cursor = readCssVar(style, '--accent', '#a5b4fc')
  const selectionBg = readCssVar(style, '--accent-bg', '#2b2c47')
  const ok = readCssVar(style, '--ok', '#6fd99b')
  const warn = readCssVar(style, '--warn', '#f2b544')
  const err = readCssVar(style, '--err', '#f28b82')
  const blue = readCssVar(style, '--code-token-keyword', '#69add0')
  const magenta = readCssVar(style, '--code-token-type', '#a798d7')
  const cyan = readCssVar(style, '--code-token-variable', '#5db3ba')
  const muted = readCssVar(style, '--fg-muted', '#8b8b94')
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

export interface XtermManagerOptions {
  leaseId: string
  theme: 'light' | 'dark'
  fontSize: number
  active: boolean
  resizeDebounceMs?: number
  onData?: (data: string) => void
  onResize?: (cols: number, rows: number) => void
  onBell?: () => void
  onFocusChange?: (focused: boolean) => void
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

  private webglAddon: WebglAddon | null = null
  private container: HTMLElement | null = null
  private resizeObserver: ResizeObserver | null = null
  private resizeTimer: ReturnType<typeof setTimeout> | null = null
  private rafId: number | null = null
  private active: boolean
  private disposed = false
  private lastEmittedSize: { cols: number; rows: number } | null = null
  private readonly disposables: Array<{ dispose(): void }> = []
  private textareaCleanup: (() => void) | null = null

  constructor(options: XtermManagerOptions) {
    this.leaseId = options.leaseId
    this.active = options.active
    this.resizeDebounceMs = options.resizeDebounceMs ?? RESIZE_DEBOUNCE_MS
    this.onResizeCb = options.onResize
    this.onFocusChangeCb = options.onFocusChange

    const TerminalCtor = options.ctors?.TerminalCtor ?? DefaultTerminalCtor()
    const FitCtor = options.ctors?.FitAddonCtor ?? DefaultFitAddonCtor()
    const SearchCtor = options.ctors?.SearchAddonCtor ?? DefaultSearchAddonCtor()
    const WebLinksCtor = options.ctors?.WebLinksAddonCtor ?? DefaultWebLinksAddonCtor()
    this.WebglAddonCtor = options.ctors?.WebglAddonCtor ?? DefaultWebglAddonCtor()

    this.terminal = new TerminalCtor({
      fontSize: options.fontSize,
      fontFamily: resolveTerminalFontFamily(),
      theme: buildXtermTheme(options.theme),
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
    this.terminal.loadAddon(this.webLinksAddon as unknown as ITerminalAddon)

    if (options.onData) {
      this.disposables.push(this.terminal.onData(options.onData))
    }
    if (options.onBell) {
      this.disposables.push(this.terminal.onBell(options.onBell))
    }
  }

  get instance(): Terminal {
    return this.terminal
  }

  get hasWebgl(): boolean {
    return this.webglAddon !== null
  }

  get isActive(): boolean {
    return this.active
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
      this.textareaCleanup = () => {
        textarea.removeEventListener('focus', handleFocus)
        textarea.removeEventListener('blur', handleBlur)
      }
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        if (this.disposed || !this.active) return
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
    if (!wasActive) {
      this.scheduleFitOnNextFrame(false)
    }
  }

  setTheme(mode: 'light' | 'dark'): void {
    if (this.disposed) return
    this.terminal.options.theme = buildXtermTheme(mode)
  }

  setFontSize(size: number): void {
    if (this.disposed) return
    if (this.terminal.options.fontSize === size) return
    this.terminal.options.fontSize = size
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
    if (this.disposed || !this.active || !this.container) return false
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
    if (this.disposed || !this.active) return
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

  scrollToBottom(): void {
    if (this.disposed) return
    try {
      this.terminal.scrollToBottom()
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
    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
    }
    if (this.textareaCleanup) {
      this.textareaCleanup()
      this.textareaCleanup = null
    }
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
    if (this.disposed || !this.active) return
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
      })
      this.terminal.loadAddon(addon as unknown as ITerminalAddon)
      this.webglAddon = addon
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
