/**
 * xterm.js lifecycle manager for `builtin:terminal`:
 * bounded LRU WebGL lease pool, curated Light/Dark themes with deterministic ANSI atlas isolation,
 * 100% public DOM/xterm APIs (zero `_core`), mobile height-settle & fit-freeze guards,
 * content-anchored reconnect hydration scroll preservation, clipboard/URL/search integration.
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
import { MOBILE_HEIGHT_SETTLE_MS, findAttachedContentBottomRow, isMobileViewport, type MobilePanTermMetrics } from './mobile-helpers.ts'
import {
  attachCanvasRightClickCopy, attachCopyOnSelect, copyTextPreservingFocus,
  createTerminalKeyEventHandler, createWrappedUrlLinkProvider, decodeOsc52Payload,
  extractPastedFilesFromClipboardData, extractTerminalUrls, openSafeExternalUrl,
  type ExtractedTerminalUrl, type TerminalZoomDirection,
} from './clipboard-links.ts'

function resolveCjsExport<T>(mod: unknown, name: string): T {
  const rec = mod as Record<string, unknown> | undefined
  const val = rec?.[name] ?? (rec?.['default'] as Record<string, unknown> | undefined)?.[name]
  if (val !== undefined) return val as T
  throw new Error(`Missing export "${name}" in @xterm module`)
}

export const REMOTE_REPORT_DEBOUNCE_MS = 150
export { MOBILE_HEIGHT_SETTLE_MS }
export const DEFAULT_DESKTOP_MAX_WEBGL_LEASES = 12
export const DEFAULT_MOBILE_MAX_WEBGL_LEASES = 6
export const LIGHT_MODE_MINIMUM_CONTRAST_RATIO = 2.5

let defaultMobileHeightSettleMsOverride: number | null = null
export function setMobileHeightSettleMsForTest(ms: number | undefined): void {
  defaultMobileHeightSettleMsOverride = ms === undefined ? null : Math.max(1, Math.floor(ms))
}

const TERMINAL_QUERY_RESPONSE_RE = /\x1b\[\?[0-9;]*\$y|\x1b\[[?>][0-9;]*c|\x1b\]1[012];rgb:[^\x07\x1b]*(?:\x07|\x1b\\)/g
export const stripTerminalQueryResponses = (data: string): string =>
  data.includes('\x1b') ? data.replace(TERMINAL_QUERY_RESPONSE_RE, '') : data

// --- Bounded LRU WebGL lease pool ---
interface WebglLeaseEntry { ownerId: string; releaseSelf: () => void; isActive: () => boolean }
let maxWebglLeasesOverride: number | null = null
const webglLeases = new Map<string, WebglLeaseEntry>()

export const resolveMaxWebglLeases = (isMobile = isMobileViewport()): number =>
  isMobile ? DEFAULT_MOBILE_MAX_WEBGL_LEASES : DEFAULT_DESKTOP_MAX_WEBGL_LEASES
export const getMaxWebglLeases = (isMobile?: boolean): number => maxWebglLeasesOverride ?? resolveMaxWebglLeases(isMobile)
export const setMaxWebglLeasesForTest = (limit: number | null): void => { maxWebglLeasesOverride = limit === null ? null : Math.max(1, Math.floor(limit)) }
export const getWebglLeaseOwners = (): string[] => [...webglLeases.keys()]
export function getActiveWebglLeaseOwner(): string | null {
  let latest: string | null = null
  for (const key of webglLeases.keys()) latest = key
  return latest
}

export function acquireWebglLease(ownerId: string, releaseSelf: () => void, isActive: () => boolean = () => true, maxLeases: number = getMaxWebglLeases()): void {
  const cap = Math.max(1, Math.floor(maxLeases))
  if (webglLeases.has(ownerId)) { webglLeases.delete(ownerId); webglLeases.set(ownerId, { ownerId, releaseSelf, isActive }); return }
  while (webglLeases.size >= cap) {
    let victim: WebglLeaseEntry | undefined
    for (const e of webglLeases.values()) if (!e.isActive()) { victim = e; break }
    victim ??= webglLeases.values().next().value
    if (!victim) break
    webglLeases.delete(victim.ownerId)
    victim.releaseSelf()
  }
  webglLeases.set(ownerId, { ownerId, releaseSelf, isActive })
}

export const releaseWebglLease = (ownerId: string): void => { webglLeases.delete(ownerId) }
export function resetWebglLeaseRegistryForTest(): void {
  for (const e of [...webglLeases.values()]) { webglLeases.delete(e.ownerId); e.releaseSelf() }
  webglLeases.clear(); maxWebglLeasesOverride = null
}

// --- Curated Light (Helmx Quiet Paper) & Dark (Dracula-family) xterm themes ---
export const TERMINAL_LIGHT_THEME = {
  background: '#f4f4f6', foreground: '#2e313d', cursor: '#5258cc', cursorAccent: '#f4f4f6',
  selectionBackground: 'rgba(82, 88, 204, 0.16)', selectionInactiveBackground: 'rgba(46, 49, 61, 0.09)',
  scrollbarSliderBackground: 'rgba(46, 49, 61, 0.18)', scrollbarSliderHoverBackground: 'rgba(46, 49, 61, 0.30)', scrollbarSliderActiveBackground: 'rgba(46, 49, 61, 0.42)',
  black: '#1f2128', red: '#b83b44', green: '#2f7653', yellow: '#8a6617', blue: '#316c8a', magenta: '#6e59a5', cyan: '#2c7278', white: '#6e717e',
  brightBlack: '#787b87', brightRed: '#c94a53', brightGreen: '#38855f', brightYellow: '#9e5829', brightBlue: '#3b7ca0', brightMagenta: '#7e68b8', brightCyan: '#35838a', brightWhite: '#3a3d4a',
} as const

export const TERMINAL_DARK_THEME = {
  background: '#1e1e1e', foreground: '#f8f8f2', cursor: '#a78bfa', cursorAccent: '#1e1e1e',
  selectionBackground: '#3e3e3e', selectionForeground: '#ffffff',
  scrollbarSliderBackground: 'rgba(248, 248, 242, 0.22)', scrollbarSliderHoverBackground: 'rgba(248, 248, 242, 0.34)', scrollbarSliderActiveBackground: 'rgba(248, 248, 242, 0.46)',
  black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#61afef', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
  brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5', brightBlue: '#80bfff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff',
} as const

const ATLAS_BLUE_DELTAS = [1, -1, 2, -2, 3, -3, 4, -4] as const
const ATLAS_GREEN_DELTAS = [0, 1, -1, 2, -2] as const
const atlasBucketSlots = new Map<string, number>()
let nextAtlasBucketSlot = 0
export const resetAtlasBucketRegistryForTest = (): void => { atlasBucketSlots.clear(); nextAtlasBucketSlot = 0 }

function parseColorRgb(raw: string): [number, number, number] | null {
  const s = raw.trim()
  const h3 = /^#([0-9a-f]{3})$/i.exec(s)
  if (h3) { const h = h3[1]!; return [parseInt(h[0]! + h[0]!, 16), parseInt(h[1]! + h[1]!, 16), parseInt(h[2]! + h[2]!, 16)] }
  const h6 = /^#([0-9a-f]{6})$/i.exec(s)
  if (h6) { const h = h6[1]!; return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)] }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/.exec(s)
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null
}

export function applyAtlasColorOffset(color: string, blueOffset: number, greenOffset = 0): string {
  if (!blueOffset && !greenOffset) return color
  const rgb = parseColorRgb(color)
  if (!rgb) return color
  const hex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')
  return `#${hex(rgb[0])}${hex(rgb[1] + greenOffset)}${hex(rgb[2] + blueOffset)}`
}

export function buildXtermTheme(mode: 'light' | 'dark', atlasBucket?: string | number): ITheme {
  const base = mode === 'light' ? TERMINAL_LIGHT_THEME : TERMINAL_DARK_THEME
  if (atlasBucket === undefined) return { ...base }
  const key = String(atlasBucket)
  let rem = atlasBucketSlots.get(key)
  if (rem === undefined) { rem = nextAtlasBucketSlot++; atlasBucketSlots.set(key, rem) }
  const pick = (arr: readonly number[]): number => { const v = arr[rem! % arr.length]!; rem = Math.floor(rem! / arr.length); return v }
  const b0 = pick(ATLAS_BLUE_DELTAS), b1 = pick(ATLAS_BLUE_DELTAS), b2 = pick(ATLAS_BLUE_DELTAS)
  const g0 = pick(ATLAS_GREEN_DELTAS), g1 = pick(ATLAS_GREEN_DELTAS), g2 = pick(ATLAS_GREEN_DELTAS)
  return { ...base, black: applyAtlasColorOffset(base.black, b0, g0), brightBlack: applyAtlasColorOffset(base.brightBlack, b1, g1), blue: applyAtlasColorOffset(base.blue, b2, g2) }
}

export function resolveTerminalFontFamily(): string {
  // 无 DOM 时才用的兜底，须与 @helmx/ui tokens.css 的 --font-mono 保持一致（含中文字体，避免落到新宋体）
  const fb = 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "Cascadia Mono", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC", monospace'
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.getComputedStyle !== 'function') return fb
  return window.getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || fb
}

// --- Exact Edge-to-Edge Fit Dimension Calculator (100% Public DOM APIs, ZERO `_core`) ---
export interface ExactDimensions { cols: number; rows: number }
export type ExactDimensionsTerminal = Pick<Terminal, 'cols' | 'rows'> & { element?: HTMLElement | null }

const measureInlineBox = (el: HTMLElement | null): { width: number; height: number } => {
  if (!el?.style) return { width: 0, height: 0 }
  const w = parseFloat(el.style.width), h = parseFloat(el.style.height)
  return { width: Number.isFinite(w) && w > 0 ? w : 0, height: Number.isFinite(h) && h > 0 ? h : 0 }
}

export function proposeExactDimensions(term: ExactDimensionsTerminal, container: HTMLElement, fallbackPropose: () => ExactDimensions | undefined, isMobile: boolean): ExactDimensions | undefined {
  const cRect = container.getBoundingClientRect?.()
  const rawW = container.clientWidth > 0 ? container.clientWidth : (cRect?.width ?? 0)
  const rawH = container.clientHeight > 0 ? container.clientHeight : (cRect?.height ?? 0)
  if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW <= 0 || rawH <= 0) return undefined

  const cs = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(container) : null
  const px = (prop: string): number => (cs ? parseFloat(cs.getPropertyValue(prop)) || 0 : 0)
  const sbW = isMobile ? 0 : 4
  const availWNoSb = Math.max(0, rawW - px('padding-left') - px('padding-right'))
  const availW = Math.max(0, availWNoSb - sbW)
  const availH = Math.max(0, rawH - px('padding-top') - px('padding-bottom'))

  const rootEl = term.element ?? container
  const screenEl = rootEl.querySelector?.('.xterm-screen') as HTMLElement | null
  if (screenEl && term.cols > 0 && term.rows > 0) {
    const sRect = screenEl.getBoundingClientRect?.()
    let sw = sRect && Number.isFinite(sRect.width) && sRect.width > 0 ? sRect.width : 0
    let sh = sRect && Number.isFinite(sRect.height) && sRect.height > 0 ? sRect.height : 0
    if (!sw || !sh) {
      const box = measureInlineBox(screenEl)
      const resolved = box.width > 0 && box.height > 0 ? box : measureInlineBox(screenEl.querySelector?.('canvas') as HTMLElement | null)
      if (resolved.width > 0 && resolved.height > 0) { sw = resolved.width; sh = resolved.height }
    }
    if (sw > 0 && sh > 0) return { cols: Math.max(2, Math.floor(availW / (sw / term.cols))), rows: Math.max(1, Math.floor(availH / (sh / term.rows))) }
  }

  const fallback = fallbackPropose()
  if (!fallback) return undefined

  if (typeof rootEl.querySelectorAll === 'function') {
    let bestW = 0, bestLen = 0
    for (const node of rootEl.querySelectorAll('.xterm-char-measure-element')) {
      const el = node as HTMLElement, len = (el.textContent ?? '').length
      if (!len) continue
      const rw = el.getBoundingClientRect?.().width ?? 0, w = rw > 0 ? rw : el.offsetWidth
      if (Number.isFinite(w) && w > 0 && len >= bestLen) { bestLen = len; bestW = w / len }
    }
    if (bestW > 0) return { cols: Math.max(2, Math.floor(availW / bestW)), rows: fallback.rows }
  }

  const scrollable = rootEl.querySelector?.('.xterm-scrollable-element, .xterm-viewport') as HTMLElement | null
  if (scrollable && scrollable.offsetWidth > 0 && fallback.cols > 2) {
    const fbAvail = availWNoSb - 14
    if (14 > sbW && fbAvail > 0) return { cols: Math.max(fallback.cols, Math.floor(availW / (fbAvail / fallback.cols))), rows: fallback.rows }
  }
  return fallback
}

// --- Interfaces & Content-Anchored Hydration Scroll Preservation ---
export interface XtermAddonConstructors {
  TerminalCtor?: typeof Terminal; FitAddonCtor?: typeof FitAddon; SearchAddonCtor?: typeof SearchAddon
  WebLinksAddonCtor?: typeof WebLinksAddon; WebglAddonCtor?: typeof WebglAddon
}
export interface SearchResultsSnapshot { resultIndex: number; resultCount: number }
export interface ScrollbackStateSnapshot { scrolledUp: boolean; newLines: number }
export interface HydrationScrollAnchor {
  viewportY: number; baseY: number; distanceFromBottom: number; previousNewLines: number
  windowOffset: number; windowLines: string[]; fallbackOffset: number; fallbackLine: string
}
export interface ScrollAnchorBufferLike {
  readonly type?: 'normal' | 'alternate' | string; readonly baseY: number; readonly viewportY: number; readonly length: number
  getLine?(index: number): { translateToString(trimRight?: boolean): string } | undefined
}
export interface ScrollAnchorTerminalLike { readonly rows: number; readonly buffer?: { readonly active?: ScrollAnchorBufferLike } }

export function captureHydrationScrollAnchor(term: ScrollAnchorTerminalLike, previousNewLines = 0): HydrationScrollAnchor | null {
  const buf = term.buffer?.active
  if (!buf || (buf.type !== undefined && buf.type !== 'normal') || buf.baseY <= 0 || buf.viewportY >= buf.baseY) return null
  const viewportY = Math.max(0, buf.viewportY), maxVis = Math.min(Math.max(1, term.rows || 1), Math.max(0, buf.length - viewportY))
  let windowOffset = 0, fallbackOffset = 0, fallbackLine = '', firstNonEmpty = -1
  const windowLines: string[] = []
  if (typeof buf.getLine === 'function') {
    for (let i = 0; i < maxVis; i += 1) {
      const text = buf.getLine(viewportY + i)?.translateToString(true) ?? '', trimmed = text.trim()
      if (firstNonEmpty === -1 && trimmed) firstNonEmpty = i
      if (trimmed.length >= 4 && trimmed.length > fallbackLine.trim().length) { fallbackOffset = i; fallbackLine = text }
    }
    if (firstNonEmpty !== -1) {
      windowOffset = firstNonEmpty
      for (let k = 0; k < Math.min(5, maxVis - firstNonEmpty); k += 1) windowLines.push(buf.getLine(viewportY + firstNonEmpty + k)?.translateToString(true) ?? '')
    }
  }
  return { viewportY, baseY: buf.baseY, distanceFromBottom: Math.max(0, buf.baseY - viewportY), previousNewLines: Math.max(0, previousNewLines), windowOffset, windowLines, fallbackOffset, fallbackLine }
}

export function resolveHydrationScrollAnchorLine(buf: ScrollAnchorBufferLike, anchor: HydrationScrollAnchor): number | null {
  if (!buf || (buf.type !== undefined && buf.type !== 'normal') || buf.baseY <= 0) return null
  const expectedY = Math.min(anchor.viewportY, buf.baseY)
  const readLine = (idx: number): string => buf.getLine?.(idx)?.translateToString(true) ?? ''
  const findClosest = (limit: number, offset: number, match: (row: number) => boolean): number | null => {
    let best: number | null = null, bestDist = Infinity
    for (let row = 0; row <= limit; row += 1) {
      if (!match(row)) continue
      const cand = Math.max(0, Math.min(buf.baseY, row - offset)), dist = Math.abs(cand - expectedY)
      if (dist < bestDist) { bestDist = dist; best = cand }
    }
    return best
  }
  if (typeof buf.getLine === 'function') {
    if (anchor.windowLines.length > 0 && buf.length >= anchor.windowLines.length) {
      const found = findClosest(buf.length - anchor.windowLines.length, anchor.windowOffset, (r) => anchor.windowLines.every((l, k) => readLine(r + k) === l))
      if (found !== null) return found
    }
    if (anchor.fallbackLine.trim().length >= 4) {
      const found = findClosest(buf.length - 1, anchor.fallbackOffset, (r) => readLine(r) === anchor.fallbackLine)
      if (found !== null) return found
    }
  }
  return Math.max(0, Math.min(buf.baseY, buf.baseY - anchor.distanceFromBottom))
}

export interface XtermManagerOptions {
  leaseId: string; theme?: 'light' | 'dark'; fontSize: number; active: boolean
  resizeDebounceMs?: number; mobileHeightSettleMs?: number; isMobile?: () => boolean; copyOnSelectEnabled?: boolean
  canHandleKeys?: () => boolean
  onData?: (data: string) => void; onResize?: (cols: number, rows: number) => void; onFocusChange?: (focused: boolean) => void
  onClipboardCopy?: (text: string) => void; onPasteFiles?: (files: File[]) => void; onPasteError?: (reason: 'insecure' | 'denied' | 'empty') => void
  onAgentCtrlVInsecureHint?: () => void; onAgentUndo?: () => void; isAgentTerminal?: () => boolean
  onOpenSearch?: () => void; onZoom?: (direction: TerminalZoomDirection) => void; onToggleSendBox?: () => void
  onOpenShortcuts?: () => void; onClearTerminal?: () => void; onSearchResults?: (result: SearchResultsSnapshot) => void
  onWriteParsed?: () => void; onScrollPositionChange?: (isAtBottom: boolean) => void
  onScrollbackStateChange?: (state: ScrollbackStateSnapshot) => void; onMobileLinkTap?: (url: string) => void
  ctors?: XtermAddonConstructors
}

type TimerKey = 'resize' | 'remoteReport' | 'mobileSettle' | 'unfreeze' | 'webglRestore'

export class XtermManager {
  readonly leaseId: string
  private readonly terminal: Terminal
  private readonly fitAddon: FitAddon
  private readonly searchAddon: SearchAddon
  private readonly webLinksAddon: WebLinksAddon
  private readonly WebglAddonCtor: typeof WebglAddon
  private readonly remoteReportDebounceMs: number
  private readonly mobileHeightSettleMs: number
  private readonly isMobileFn: () => boolean
  private readonly opts: XtermManagerOptions

  private webglAddon: WebglAddon | null = null
  private container: HTMLElement | null = null
  private resizeObserver: ResizeObserver | null = null
  private readonly timers: Partial<Record<TimerKey, ReturnType<typeof setTimeout>>> = {}
  private rafId: number | null = null
  private active: boolean
  private fitFrozen = false; private frozenDirty = false; private frozenForce = false
  private copyOnSelectEnabled: boolean; private disposed = false
  private lastIsAtBottom = true; private lastScrollBaseY = 0; private lastScrolledUp = false; private scrollbackNewLines = 0
  private suppressScrollSync = false; private hydrationPending = false
  private pendingResetFrame: TerminalResetFrame | null = null
  private pendingHydrationAnchor: HydrationScrollAnchor | null = null
  private lastContainerSize = { width: 0, height: 0 }
  private lastEmittedSize: { cols: number; rows: number } | null = null
  private readonly disposables: Array<{ dispose(): void }> = []
  private containerCleanups: Array<() => void> = []

  constructor(options: XtermManagerOptions) {
    this.opts = options; this.leaseId = options.leaseId; this.active = options.active
    this.remoteReportDebounceMs = options.resizeDebounceMs ?? REMOTE_REPORT_DEBOUNCE_MS
    this.mobileHeightSettleMs = options.mobileHeightSettleMs ?? defaultMobileHeightSettleMsOverride ?? MOBILE_HEIGHT_SETTLE_MS
    this.isMobileFn = options.isMobile ?? isMobileViewport
    this.copyOnSelectEnabled = options.copyOnSelectEnabled ?? true

    const TerminalCtor = options.ctors?.TerminalCtor ?? resolveCjsExport<typeof Terminal>(xtermMod, 'Terminal')
    const FitCtor = options.ctors?.FitAddonCtor ?? resolveCjsExport<typeof FitAddon>(fitMod, 'FitAddon')
    const SearchCtor = options.ctors?.SearchAddonCtor ?? resolveCjsExport<typeof SearchAddon>(searchMod, 'SearchAddon')
    const WebLinksCtor = options.ctors?.WebLinksAddonCtor ?? resolveCjsExport<typeof WebLinksAddon>(webLinksMod, 'WebLinksAddon')
    this.WebglAddonCtor = options.ctors?.WebglAddonCtor ?? resolveCjsExport<typeof WebglAddon>(webglMod, 'WebglAddon')

    const initialTheme = options.theme ?? 'dark'
    this.terminal = new TerminalCtor({
      fontSize: options.fontSize, fontFamily: resolveTerminalFontFamily(), fontWeight: '400', fontWeightBold: '600',
      lineHeight: 1.25, theme: buildXtermTheme(initialTheme, this.leaseId),
      minimumContrastRatio: initialTheme === 'light' ? LIGHT_MODE_MINIMUM_CONTRAST_RATIO : 1,
      cursorBlink: true, scrollback: 5000, allowProposedApi: true, rescaleOverlappingGlyphs: true,
      convertEol: false, macOptionIsMeta: true, macOptionClickForcesSelection: true,
      linkHandler: { activate: (e, txt) => this.handleLinkActivate(e, txt) },
    })

    this.fitAddon = new FitCtor()
    const origPropose = typeof this.fitAddon.proposeDimensions === 'function' ? this.fitAddon.proposeDimensions.bind(this.fitAddon) : () => undefined
    this.fitAddon.proposeDimensions = () => this.container ? proposeExactDimensions(this.terminal, this.container, origPropose, this.isMobileFn()) : origPropose()
    this.searchAddon = new SearchCtor()
    this.webLinksAddon = new WebLinksCtor((e, uri) => this.handleLinkActivate(e, uri))
    this.terminal.loadAddon(this.fitAddon as unknown as ITerminalAddon)
    this.terminal.loadAddon(this.searchAddon as unknown as ITerminalAddon)

    if (typeof this.terminal.registerLinkProvider === 'function') {
      const base = createWrappedUrlLinkProvider(this.terminal)
      this.disposables.push(this.terminal.registerLinkProvider({
        provideLinks: (lineNo, cb) => base.provideLinks(lineNo, (links) =>
          cb(links?.length ? links.map((l) => ({ ...l, activate: (ev, txt) => this.handleLinkActivate(ev, txt) })) : links)),
      }))
    } else {
      this.terminal.loadAddon(this.webLinksAddon as unknown as ITerminalAddon)
    }

    if (options.onData) {
      const emit = options.onData
      this.disposables.push(this.terminal.onData((raw) => { const c = stripTerminalQueryResponses(raw); if (c) emit(c) }))
    }

    this.lastScrollBaseY = this.terminal.buffer?.active?.baseY ?? 0
    const anchorLocked = (): boolean => this.hydrationPending && this.pendingHydrationAnchor !== null
    if (typeof this.terminal.onScroll === 'function') this.disposables.push(this.terminal.onScroll(() => { if (!this.suppressScrollSync && !anchorLocked()) this.syncScrollbackState(false) }))
    if (typeof this.terminal.onWriteParsed === 'function') this.disposables.push(this.terminal.onWriteParsed(() => { options.onWriteParsed?.(); if (!anchorLocked()) this.syncScrollbackState(true) }))
    if (typeof this.terminal.buffer?.onBufferChange === 'function') this.disposables.push(this.terminal.buffer.onBufferChange(() => { if (!this.suppressScrollSync && !anchorLocked()) this.syncScrollbackState(false) }))
    if (options.onSearchResults && typeof this.searchAddon.onDidChangeResults === 'function') {
      this.disposables.push(this.searchAddon.onDidChangeResults((r) => options.onSearchResults?.({ resultIndex: r.resultIndex, resultCount: r.resultCount })))
    }

    const handleKey = createTerminalKeyEventHandler({
      getTerminal: () => (this.disposed ? null : this.terminal),
      onCopied: (text) => this.opts.onClipboardCopy?.(text),
      onPaste: (text) => { if (typeof this.terminal.paste === 'function') this.terminal.paste(text); else options.onData?.(text) },
      onPasteFiles: options.onPasteFiles, onPasteError: options.onPasteError,
      onAgentCtrlVInsecureHint: options.onAgentCtrlVInsecureHint, onAgentUndo: options.onAgentUndo,
      isAgentTerminal: options.isAgentTerminal, onOpenSearch: options.onOpenSearch, onZoom: options.onZoom,
      onToggleSendBox: options.onToggleSendBox, onOpenShortcuts: options.onOpenShortcuts, onClearTerminal: options.onClearTerminal,
    })
    this.terminal.attachCustomKeyEventHandler?.((event) => options.canHandleKeys?.() !== false && handleKey(event))

    if (typeof this.terminal.parser?.registerOscHandler === 'function') {
      this.disposables.push(this.terminal.parser.registerOscHandler(52, (data) => {
        const decoded = decodeOsc52Payload(data)
        if (decoded) void copyTextPreservingFocus(decoded).then((ok) => { if (ok) this.opts.onClipboardCopy?.(decoded) })
        return true
      }))
    }
  }

  get instance(): Terminal { return this.terminal }
  get hasWebgl(): boolean { return this.webglAddon !== null }
  get isActive(): boolean { return this.active }
  get isFitFrozen(): boolean { return this.fitFrozen }
  getTerminal(): Terminal | null { return this.disposed ? null : this.terminal }
  setCopyOnSelectEnabled(enabled: boolean): void { this.copyOnSelectEnabled = enabled }

  getFittedSize(): { cols: number; rows: number } | null {
    if (this.disposed || this.lastEmittedSize === null) return null
    const { cols, rows } = this.terminal
    return cols > 0 && rows > 0 ? { cols, rows } : null
  }

  mount(container: HTMLElement): void {
    if (this.disposed) return
    this.container = container
    this.terminal.open(container)

    const ta = this.terminal.textarea
    if (ta) {
      const onF = () => this.opts.onFocusChange?.(true), onB = () => this.opts.onFocusChange?.(false)
      ta.addEventListener('focus', onF); ta.addEventListener('blur', onB)
      this.containerCleanups.push(() => { ta.removeEventListener('focus', onF); ta.removeEventListener('blur', onB) })
    }

    const cancelAnchor = (): void => { if (!this.disposed) this.pendingHydrationAnchor = null }
    container.addEventListener('wheel', cancelAnchor, { passive: true, capture: true })
    container.addEventListener('touchmove', cancelAnchor, { passive: true, capture: true })
    this.containerCleanups.push(() => { container.removeEventListener('wheel', cancelAnchor, { capture: true }); container.removeEventListener('touchmove', cancelAnchor, { capture: true }) })

    if (this.opts.onPasteFiles) {
      const onPaste = (ev: Event): void => {
        if (this.disposed || this.opts.canHandleKeys?.() === false) return
        const ce = ev as ClipboardEvent, files = extractPastedFilesFromClipboardData(ce.clipboardData)
        if (!files.length) return
        ce.preventDefault(); ce.stopPropagation(); this.opts.onPasteFiles?.(files)
      }
      container.addEventListener('paste', onPaste, { capture: true })
      this.containerCleanups.push(() => container.removeEventListener('paste', onPaste, { capture: true }))
    }

    const getTerm = () => (this.disposed ? null : this.terminal), onCopied = (t: string) => this.opts.onClipboardCopy?.(t)
    this.containerCleanups.push(
      attachCopyOnSelect({ container, getTerminal: getTerm, isEnabled: () => this.copyOnSelectEnabled, onCopied }),
      attachCanvasRightClickCopy({ container, getTerminal: getTerm, onCopied }),
    )

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        if (this.disposed || !this.active) return
        if (this.fitFrozen) { this.frozenDirty = true; return }
        const { width, height } = this.readContainerSize(entries[entries.length - 1])
        if (width <= 0 || height <= 0) return
        this.clearTimer('unfreeze'); this.clearTimer('mobileSettle')
        if (this.isMobileFn() && this.lastContainerSize.width > 0 && width === this.lastContainerSize.width && height !== this.lastContainerSize.height) {
          this.timers.mobileSettle = setTimeout(() => {
            delete this.timers.mobileSettle
            if (this.disposed || !this.active) return
            if (this.fitFrozen) { this.frozenDirty = true; return }
            this.fitIfVisible(false, true); this.refreshCanvas()
          }, this.mobileHeightSettleMs)
          return
        }
        this.scheduleFit(false)
      })
      this.resizeObserver.observe(container)
    }

    if (typeof document !== 'undefined' && document.fonts && document.fonts.status !== 'loaded' && typeof document.fonts.ready?.then === 'function') {
      void document.fonts.ready.then(() => { if (!this.disposed && this.active && !this.fitFrozen) this.fitIfVisible(true, false) })
    }
    if (this.active) { this.tryAttachWebgl(); this.fitIfVisible(false, true) }
  }

  setActive(nextActive: boolean): void {
    if (this.disposed) return
    const wasActive = this.active; this.active = nextActive
    if (!nextActive) { if (wasActive) { this.cancelPendingFit(); this.clearTimer('webglRestore') } return }
    this.tryAttachWebgl()
    if (!wasActive) {
      if (!this.lastScrolledUp) this.scrollToBottom()
      this.refreshCanvas()
      if (!this.fitFrozen) this.scheduleFitOnNextFrame(false)
    }
  }

  handleVisibilityRestore(): void {
    if (this.disposed || !this.active) return
    if (!this.lastScrolledUp && !this.isAtBottom()) this.scrollToBottom()
    this.refreshCanvas()
  }

  completeHydration(): void {
    if (this.disposed) return
    if (this.pendingResetFrame !== null) this.flushPendingReset()
    if (!this.hydrationPending) return
    const finish = (): void => { if (!this.disposed && this.hydrationPending) { this.hydrationPending = false; this.applyPendingHydrationAnchor() } }
    if (typeof this.terminal.write === 'function' && this.terminal.write.length >= 2) {
      let called = false
      this.terminal.write('', () => { if (!called) { called = true; finish() } })
      return
    }
    finish()
  }

  private applyPendingHydrationAnchor(): void {
    const anchor = this.pendingHydrationAnchor; this.pendingHydrationAnchor = null
    const buf = this.terminal.buffer?.active
    if (!anchor) { this.syncScrollbackState(false); return }
    const target = buf ? resolveHydrationScrollAnchorLine(buf, anchor) : null
    if (buf && target !== null && target < buf.baseY) {
      this.suppressScrollSync = true
      try {
        if (typeof this.terminal.scrollToLine === 'function') this.terminal.scrollToLine(target)
        else if (typeof this.terminal.scrollLines === 'function') this.terminal.scrollLines(target - buf.viewportY)
      } catch { /* ignore */ } finally { this.suppressScrollSync = false }
      this.commitScrollbackState(true, anchor.previousNewLines + Math.max(0, buf.baseY - anchor.baseY), buf.baseY)
      return
    }
    this.commitScrollbackState(false, 0, buf?.baseY ?? 0)
  }

  setFitFrozen(frozen: boolean): void {
    if (this.disposed || this.fitFrozen === frozen) return
    this.fitFrozen = frozen
    if (frozen) {
      if (this.timers.resize !== undefined || this.rafId !== null || this.timers.mobileSettle !== undefined) this.frozenDirty = true
      this.cancelPendingFit(); return
    }
    if (!this.active) return
    const force = this.frozenForce, dirty = this.frozenDirty
    this.frozenDirty = this.frozenForce = false
    this.refreshCanvas()
    if (!force && !dirty) return
    if (this.isMobileFn()) {
      this.clearTimer('unfreeze')
      this.timers.unfreeze = setTimeout(() => {
        delete this.timers.unfreeze
        if (!this.disposed && this.active && !this.fitFrozen) { this.fitIfVisible(force, true); this.refreshCanvas() }
      }, this.mobileHeightSettleMs)
    } else {
      this.scheduleFit(force)
    }
  }

  setTheme(mode: 'light' | 'dark', atlasBucket: string | number = this.leaseId): void {
    if (this.disposed) return
    this.terminal.options.theme = buildXtermTheme(mode, atlasBucket)
    this.terminal.options.minimumContrastRatio = mode === 'light' ? LIGHT_MODE_MINIMUM_CONTRAST_RATIO : 1
    this.clearTextureAtlas(); this.refreshCanvas()
  }

  clearTextureAtlas(): void { if (!this.disposed && typeof this.terminal.clearTextureAtlas === 'function') { try { this.terminal.clearTextureAtlas() } catch { /* ignore */ } } }
  refreshCanvas(): void { if (!this.disposed && this.terminal.rows > 0 && typeof this.terminal.refresh === 'function') { try { this.terminal.refresh(0, this.terminal.rows - 1) } catch { /* ignore */ } } }

  resetRenderer(): void {
    if (this.disposed) return
    this.clearTimer('webglRestore')
    if (this.webglAddon !== null) this.detachWebgl()
    this.clearTextureAtlas()
    if (this.active && this.container) this.tryAttachWebgl()
    this.refreshCanvas()
  }

  setFontSize(size: number): void {
    if (this.disposed || this.terminal.options.fontSize === size) return
    this.terminal.options.fontSize = size; this.clearTextureAtlas(); this.fitIfVisible(true, true)
  }

  writeBinary(bytes: Uint8Array): void { if (!this.disposed && bytes.byteLength > 0) { if (this.pendingResetFrame) this.flushPendingReset(); this.terminal.write(bytes) } }
  writeText(text: string): void { if (!this.disposed && text.length > 0) { if (this.pendingResetFrame) this.flushPendingReset(); this.terminal.write(text) } }

  applyReset(frame: TerminalResetFrame): void {
    if (this.disposed) return
    if (frame.alternateOn) this.pendingHydrationAnchor = null
    else if (this.pendingHydrationAnchor === null) this.pendingHydrationAnchor = captureHydrationScrollAnchor(this.terminal, this.scrollbackNewLines)
    this.hydrationPending = true; this.pendingResetFrame = frame
  }

  private flushPendingReset(): void {
    const frame = this.pendingResetFrame
    if (!frame || this.disposed) return
    this.pendingResetFrame = null
    this.suppressScrollSync = true
    try { this.terminal.reset() } finally { this.suppressScrollSync = false }
    this.lastScrollBaseY = 0
    if (this.pendingHydrationAnchor === null && (this.lastScrolledUp || this.scrollbackNewLines !== 0)) {
      this.lastScrolledUp = false; this.scrollbackNewLines = 0
      this.opts.onScrollbackStateChange?.({ scrolledUp: false, newLines: 0 })
    }
    if (!this.fitFrozen && this.lastEmittedSize === null && Number.isFinite(frame.cols) && Number.isFinite(frame.rows) && frame.cols > 0 && frame.rows > 0 && typeof this.terminal.resize === 'function') {
      const c = Math.floor(frame.cols), r = Math.floor(frame.rows)
      if (this.terminal.cols !== c || this.terminal.rows !== r) this.terminal.resize(c, r)
    }
    this.terminal.write((frame.alternateOn ? '\x1b[?1049h\x1b[H' : '\x1b[H') + (frame.cursorVisible ? '\x1b[?25h' : '\x1b[?25l'))
  }

  fitIfVisible(forceEmit = false, immediateReport = false): boolean {
    if (this.disposed || !this.active || !this.container) return false
    if (this.fitFrozen) { this.frozenDirty = true; if (forceEmit) this.frozenForce = true; return false }
    const { width, height } = this.readContainerSize()
    if (width <= 0 || height <= 0) return false
    const sizeChanged = this.lastContainerSize.width !== width || this.lastContainerSize.height !== height
    if (!forceEmit && this.lastEmittedSize !== null && !(this.terminal.cols === 80 && this.terminal.rows === 24) && !sizeChanged) return false
    try {
      const proposed = this.fitAddon.proposeDimensions?.()
      if (proposed && Number.isFinite(proposed.cols) && Number.isFinite(proposed.rows) && proposed.cols > 0 && proposed.rows > 0 && typeof this.terminal.resize === 'function') {
        const c = Math.floor(proposed.cols), r = Math.floor(proposed.rows)
        if (this.terminal.cols !== c || this.terminal.rows !== r) { this.terminal.resize(c, r); this.refreshCanvas() }
      } else { this.fitAddon.fit() }
    } catch { return false }
    const { cols, rows } = this.terminal
    if (cols <= 0 || rows <= 0) return false
    this.lastContainerSize = { width, height }
    return this.reportDimensionsIfChanged(cols, rows, forceEmit, immediateReport)
  }

  scheduleFit(forceEmit = false): void {
    if (this.disposed || !this.active) return
    if (this.fitFrozen) { this.frozenDirty = true; if (forceEmit) this.frozenForce = true; return }
    this.scheduleFitOnNextFrame(forceEmit)
  }

  focus(): void { if (!this.disposed && this.active) { try { this.terminal.focus() } catch { /* ignore */ } } }
  blur(): void { if (!this.disposed) { try { this.terminal.blur() } catch { /* ignore */ } } }
  isAtBottom(): boolean { const buf = this.disposed ? null : this.terminal.buffer?.active; return !buf || buf.viewportY >= buf.baseY }

  private handleLinkActivate(event: MouseEvent | undefined, text: string): void {
    if (this.disposed || !text || (typeof this.terminal.hasSelection === 'function' && this.terminal.hasSelection())) return
    if (this.isMobileFn()) { if (this.opts.onMobileLinkTap) { this.opts.onMobileLinkTap(text); return } }
    else if (event && !event.ctrlKey && !event.metaKey) return
    openSafeExternalUrl(text)
  }

  private commitScrollbackState(scrolledUp: boolean, newLines: number, baseY: number): void {
    this.lastScrollBaseY = baseY
    const changed = this.lastScrolledUp !== scrolledUp || this.scrollbackNewLines !== newLines
    this.lastScrolledUp = scrolledUp; this.scrollbackNewLines = newLines
    if (!this.disposed && this.opts.onScrollPositionChange) {
      const atBottom = this.isAtBottom()
      if (atBottom !== this.lastIsAtBottom) { this.lastIsAtBottom = atBottom; this.opts.onScrollPositionChange(atBottom) }
    }
    if (changed) this.opts.onScrollbackStateChange?.({ scrolledUp, newLines })
  }

  private syncScrollbackState(trackNewLines: boolean): void {
    const buf = this.disposed ? null : this.terminal.buffer?.active
    if (!buf) return
    const inHistory = (buf.type === undefined || buf.type === 'normal') && buf.baseY > 0 && buf.viewportY < buf.baseY
    if (!inHistory) { this.commitScrollbackState(false, 0, buf.baseY); return }
    const delta = trackNewLines ? Math.max(0, buf.baseY - this.lastScrollBaseY) : 0
    this.commitScrollbackState(true, this.lastScrolledUp ? this.scrollbackNewLines + delta : delta, buf.baseY)
  }

  scrollToBottom(): void {
    if (this.disposed) return
    this.pendingHydrationAnchor = null
    try { this.terminal.scrollToBottom(); this.commitScrollbackState(false, 0, this.terminal.buffer?.active?.baseY ?? this.lastScrollBaseY) } catch { /* ignore */ }
  }

  findNext(term: string, opts?: ISearchOptions): boolean { if (this.disposed || !term) return false; try { return this.searchAddon.findNext(term, opts) } catch { return false } }
  findPrevious(term: string, opts?: ISearchOptions): boolean { if (this.disposed || !term) return false; try { return this.searchAddon.findPrevious(term, opts) } catch { return false } }
  clearSearch(): void { if (!this.disposed) { try { this.searchAddon.clearDecorations() } catch { /* ignore */ } } }

  getCursorRowRatio(): number {
    return this.disposed || !this.terminal.rows || this.terminal.rows <= 0 ? 0 : Math.max(0, Math.min(1, ((this.terminal.buffer?.active?.cursorY ?? 0) + 1) / this.terminal.rows))
  }

  getMobilePanMetrics(): MobilePanTermMetrics | null {
    if (this.disposed || !this.terminal.rows || this.terminal.rows <= 0) return null
    const rows = this.terminal.rows, active = this.terminal.buffer?.active
    const cursorY = active?.cursorY ?? 0, baseY = active?.baseY ?? 0, viewportY = active?.viewportY ?? baseY
    const contentBottomRow = typeof active?.getLine === 'function'
      ? findAttachedContentBottomRow(rows, cursorY, (row) => Boolean(active.getLine(baseY + row)?.translateToString(true).trim().length))
      : undefined
    const measured = (this.container?.querySelector('.xterm-rows > div') as HTMLElement | null)?.getBoundingClientRect?.().height ?? 0
    const cellHeight = Number.isFinite(measured) && measured > 0 ? measured : undefined
    return {
      rows, cursorY, ...(cellHeight !== undefined ? { cellHeight } : {}), ...(contentBottomRow !== undefined ? { contentBottomRow } : {}),
      isScrolledUpInNormalBuffer: Boolean(active && active.type === 'normal' && baseY > 0 && viewportY < baseY),
    }
  }

  extractUrls(maxLines = 4000): ExtractedTerminalUrl[] { return this.disposed ? [] : extractTerminalUrls(this.terminal, maxLines) }

  extractBufferText(maxLines = 2000): string {
    const buf = this.disposed ? null : this.terminal.buffer?.active
    if (!buf) return ''
    const lines: string[] = []
    for (let i = Math.max(0, buf.length - maxLines); i < buf.length; i += 1) {
      const line = buf.getLine(i)
      if (!line) continue
      const text = line.translateToString(true)
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text
      else lines.push(text)
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    return lines.join('\n')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true; this.active = false; this.hydrationPending = false; this.pendingResetFrame = null; this.pendingHydrationAnchor = null
    this.cancelPendingFit(); this.clearTimer('remoteReport'); this.clearTimer('webglRestore')
    this.resizeObserver?.disconnect(); this.resizeObserver = null
    for (const c of this.containerCleanups) { try { c() } catch { /* ignore */ } }
    this.containerCleanups = []
    this.detachWebgl()
    for (const d of this.disposables) { try { d.dispose() } catch { /* ignore */ } }
    this.disposables.length = 0
    try { this.terminal.dispose() } catch { /* ignore */ }
    this.container = null
  }

  private readContainerSize(entry?: ResizeObserverEntry): { width: number; height: number } {
    const c = this.container
    if (!c) return { width: 0, height: 0 }
    if (c.clientWidth > 0 && c.clientHeight > 0) return { width: Math.round(c.clientWidth), height: Math.round(c.clientHeight) }
    if (entry?.contentRect && (entry.contentRect.width > 0 || entry.contentRect.height > 0)) return { width: Math.round(entry.contentRect.width), height: Math.round(entry.contentRect.height) }
    const rect = c.getBoundingClientRect()
    return { width: Math.round(rect?.width ?? 0), height: Math.round(rect?.height ?? 0) }
  }

  private reportDimensionsIfChanged(cols: number, rows: number, forceEmit: boolean, immediateReport: boolean): boolean {
    if (!forceEmit && this.lastEmittedSize?.cols === cols && this.lastEmittedSize?.rows === rows) return false
    this.clearTimer('remoteReport')
    if (immediateReport || forceEmit || this.lastEmittedSize === null) {
      this.lastEmittedSize = { cols, rows }; this.opts.onResize?.(cols, rows); return true
    }
    this.timers.remoteReport = setTimeout(() => {
      delete this.timers.remoteReport
      if (this.disposed || !this.active || this.fitFrozen) return
      const { cols: curCols, rows: curRows } = this.terminal
      if (curCols <= 0 || curRows <= 0 || (this.lastEmittedSize?.cols === curCols && this.lastEmittedSize?.rows === curRows)) return
      this.lastEmittedSize = { cols: curCols, rows: curRows }; this.opts.onResize?.(curCols, curRows)
    }, this.remoteReportDebounceMs)
    return true
  }

  private scheduleFitOnNextFrame(forceEmit: boolean): void {
    if (this.disposed || !this.active || this.fitFrozen) return
    if (typeof requestAnimationFrame === 'function') {
      if (this.rafId !== null) cancelAnimationFrame(this.rafId)
      this.rafId = requestAnimationFrame(() => { this.rafId = null; this.fitIfVisible(forceEmit, false) })
    } else {
      this.clearTimer('resize')
      this.timers.resize = setTimeout(() => { delete this.timers.resize; this.fitIfVisible(forceEmit, false) }, 0)
    }
  }

  private clearTimer(key: TimerKey): void { const h = this.timers[key]; if (h !== undefined) { clearTimeout(h); delete this.timers[key] } }

  private cancelPendingFit(): void {
    this.clearTimer('resize'); this.clearTimer('mobileSettle'); this.clearTimer('unfreeze')
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(this.rafId); this.rafId = null }
  }

  private tryAttachWebgl(): void {
    if (this.disposed || !this.active || !this.container) return
    acquireWebglLease(this.leaseId, () => this.detachWebglInternal(), () => this.active && !this.disposed, getMaxWebglLeases(this.isMobileFn()))
    if (this.webglAddon !== null) return
    try {
      const addon = new this.WebglAddonCtor({ preserveDrawingBuffer: true })
      addon.onContextLoss(() => {
        this.detachWebgl(); this.clearTextureAtlas()
        if (!this.disposed && this.active) {
          this.clearTimer('webglRestore')
          this.timers.webglRestore = setTimeout(() => {
            delete this.timers.webglRestore
            if (!this.disposed && this.active) { this.tryAttachWebgl(); this.clearTextureAtlas() }
          }, 250)
        }
      })
      this.terminal.loadAddon(addon as unknown as ITerminalAddon)
      this.webglAddon = addon
    } catch { releaseWebglLease(this.leaseId); this.webglAddon = null }
  }

  private detachWebgl(): void { releaseWebglLease(this.leaseId); this.detachWebglInternal() }
  private detachWebglInternal(): void {
    const addon = this.webglAddon; this.webglAddon = null
    if (addon) { try { addon.dispose() } catch { /* ignore */ } }
  }
}
