/**
 * xterm.js lifecycle manager for `builtin:terminal`:
 * - Module-scoped single-lease WebGL manager (pure preemption + dispose release):
 *   switching to a non-terminal view (conversation/notes) keeps the single WebGL context warm
 *   with zero rebuild flicker; another terminal acquiring the lease preempts it immediately;
 * - Dual curated terminal themes (`TERMINAL_LIGHT_THEME` Helmx Quiet Paper on `#f4f4f6` aligned with
 *   Markdown/code OKHSL desaturated inks and gentle `minimumContrastRatio: 2.5`, and `TERMINAL_DARK_THEME`
 *   Dracula-family on `#1e1e1e` with `1`) with deterministic ANSI micro-offsets and public
 *   `term.clearTextureAtlas()` on theme switch & WebGL context restore (100% public xterm.js APIs, ZERO `_core`);
 * - Pixel-idempotent `lastContainerSize` cache, rAF-coalesced local `fit()`, decoupled 150ms remote resize
 *   trailing debounce, `document.fonts.ready` calibration, and 180ms mobile same-width height-settle guard
 *   so `<Activity mode="hidden">` and open mobile keyboards/panels NEVER shrink remote `tmux` rows;
 * - `rescaleOverlappingGlyphs: true` for crisp CJK / box-drawing / spinner glyphs;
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
  MOBILE_HEIGHT_SETTLE_MS,
  findAttachedContentBottomRow,
  isMobileViewport,
  type MobilePanTermMetrics,
} from './mobile-helpers.ts'
import {
  attachCanvasRightClickCopy,
  attachCopyOnSelect,
  copyTextPreservingFocus,
  createTerminalKeyEventHandler,
  createWrappedUrlLinkProvider,
  decodeOsc52Payload,
  extractPastedImagesFromClipboardData,
  extractTerminalUrls,
  openSafeExternalUrl,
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
export const REMOTE_REPORT_DEBOUNCE_MS = 150
export { MOBILE_HEIGHT_SETTLE_MS }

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
// Curated Light (Helmx Quiet Paper) & Dark (Dracula-family) xterm themes
// with deterministic ANSI blue-channel atlas isolation
// ---------------------------------------------------------------------------

/**
 * Gentle minimum contrast floor applied in Light Mode: preserves soft borders,
 * dim hints, muted `brightBlack`, and all 16 Quiet Paper ANSI inks untouched
 * while rescuing invisible white/pale-yellow truecolor text emitted by
 * dark-assuming CLI tools inside `tmux`.
 */
export const LIGHT_MODE_MINIMUM_CONTRAST_RATIO = 2.5

/**
 * Curated Light terminal color theme (Helmx Quiet Paper on `#f4f4f6`, matching
 * Markdown `--bg` / Soft Ink `--prose-fg` and OKHSL desaturated `S×0.85` code
 * syntax hues so prolonged terminal sessions feel as calm as Markdown reading).
 */
export const TERMINAL_LIGHT_THEME = {
  background: '#f4f4f6',
  foreground: '#2e313d',
  cursor: '#5258cc',
  cursorAccent: '#f4f4f6',
  selectionBackground: 'rgba(82, 88, 204, 0.16)',
  selectionInactiveBackground: 'rgba(46, 49, 61, 0.09)',
  black: '#1f2128',
  red: '#b83b44',
  green: '#2f7653',
  yellow: '#8a6617',
  blue: '#316c8a',
  magenta: '#6e59a5',
  cyan: '#2c7278',
  white: '#6e717e',
  brightBlack: '#787b87',
  brightRed: '#c94a53',
  brightGreen: '#38855f',
  brightYellow: '#9e5829',
  brightBlue: '#3b7ca0',
  brightMagenta: '#7e68b8',
  brightCyan: '#35838a',
  brightWhite: '#3a3d4a',
} as const

/**
 * Curated Dark terminal color theme (Dracula-family on `#1e1e1e`, WCAG-AAA calibrated greens).
 */
export const TERMINAL_DARK_THEME = {
  background: '#1e1e1e',
  foreground: '#f8f8f2',
  cursor: '#a78bfa',
  cursorAccent: '#1e1e1e',
  selectionBackground: '#3e3e3e',
  selectionForeground: '#ffffff',
  black: '#21222c',
  red: '#ff5555',
  green: '#50fa7b',
  yellow: '#f1fa8c',
  blue: '#61afef',
  magenta: '#ff79c6',
  cyan: '#8be9fd',
  white: '#f8f8f2',
  brightBlack: '#6272a4',
  brightRed: '#ff6e6e',
  brightGreen: '#69ff94',
  brightYellow: '#ffffa5',
  brightBlue: '#80bfff',
  brightMagenta: '#ff92df',
  brightCyan: '#a4ffff',
  brightWhite: '#ffffff',
} as const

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
 * Applies a deterministic ±1..±4 blue-channel micro-offset to an ANSI color so
 * WebGL texture atlas glyph keys stay strictly isolated across terminal instances
 * without ever altering `background`, `foreground`, or `cursorAccent` (zero `_core`
 * monkey-patching; parity with `tern`'s `getIsolatedTerminalTheme`).
 */
export function applyAtlasColorOffset(color: string, offset: number): string {
  if (offset === 0) return color
  const rgb = parseColorRgb(color)
  if (!rgb) return color
  return formatRgbHex(rgb[0], rgb[1], rgb[2] + offset)
}

function computeAtlasChannelOffsets(atlasBucket?: string | number): readonly [number, number, number] {
  if (atlasBucket === undefined) return [0, 0, 0]
  const str = String(atlasBucket)
  let hash = 0
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0
  }
  const toDelta = (bits: number): number => {
    const mag = (bits & 3) + 1 // 1..4
    return (bits & 4) === 0 ? mag : -mag
  }
  return [
    toDelta(hash & 7),
    toDelta((hash >>> 3) & 7),
    toDelta((hash >>> 6) & 7),
  ]
}

export function buildXtermTheme(mode: 'light' | 'dark', atlasBucket?: string | number): ITheme {
  const base = mode === 'light' ? TERMINAL_LIGHT_THEME : TERMINAL_DARK_THEME
  const [blackDelta, brightBlackDelta, blueDelta] = computeAtlasChannelOffsets(atlasBucket)
  return {
    ...base,
    black: applyAtlasColorOffset(base.black, blackDelta),
    brightBlack: applyAtlasColorOffset(base.brightBlack, brightBlackDelta),
    blue: applyAtlasColorOffset(base.blue, blueDelta),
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
// Exact Edge-to-Edge Fit Dimension Calculator (100% Public DOM APIs, ZERO `_core`)
// ---------------------------------------------------------------------------

export interface ExactDimensions {
  cols: number
  rows: number
}

export type ExactDimensionsTerminal = Pick<Terminal, 'cols' | 'rows'> & {
  element?: HTMLElement | null
}

function readContainerPadding(container: HTMLElement): {
  left: number
  right: number
  top: number
  bottom: number
} {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return { left: 0, right: 0, top: 0, bottom: 0 }
  }
  const style = window.getComputedStyle(container)
  return {
    left: parseFloat(style.getPropertyValue('padding-left')) || 0,
    right: parseFloat(style.getPropertyValue('padding-right')) || 0,
    top: parseFloat(style.getPropertyValue('padding-top')) || 0,
    bottom: parseFloat(style.getPropertyValue('padding-bottom')) || 0,
  }
}

function measureInlineBoxSize(el: HTMLElement | null): { width: number; height: number } {
  if (!el || !el.style) return { width: 0, height: 0 }
  const width = parseFloat(el.style.width)
  const height = parseFloat(el.style.height)
  return {
    width: Number.isFinite(width) && width > 0 ? width : 0,
    height: Number.isFinite(height) && height > 0 ? height : 0,
  }
}

function measureCharElementCellWidth(rootEl: HTMLElement): number {
  if (typeof rootEl.querySelectorAll !== 'function') return 0
  const measureEls = rootEl.querySelectorAll('.xterm-char-measure-element')
  let bestWidth = 0
  let bestLen = 0
  for (const node of measureEls) {
    const el = node as HTMLElement
    const text = el.textContent ?? ''
    if (text.length === 0) continue
    const rectWidth =
      typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect().width : 0
    const width = rectWidth > 0 ? rectWidth : el.offsetWidth
    if (Number.isFinite(width) && width > 0 && text.length >= bestLen) {
      bestLen = text.length
      bestWidth = width / text.length
    }
  }
  return bestWidth
}

/**
 * Computes exact terminal grid `{ cols, rows }` using strictly public DOM APIs:
 * - Eliminates `@xterm/addon-fit`'s hardcoded `14px`/`15px` native scrollbar subtraction
 *   by subtracting only the actual CSS scrollbar width (`0px` on mobile, `4px` on desktop)
 *   and container CSS padding;
 * - Measures real rendered cell dimensions from `.xterm-screen`'s bounding box (or inline CSS
 *   canvas dimensions written synchronously by xterm/WebGL before first layout paint) divided
 *   by `term.cols` / `term.rows`;
 * - On cold open before `.xterm-screen` has size, uses `.xterm-char-measure-element` or adjusts
 *   `fallbackPropose()`'s horizontal scrollbar delta against `.xterm-viewport` so first mount
 *   avoids a 1-2 col jump (second `SIGWINCH`) one frame later, while still falling back cleanly
 *   to `fallbackPropose()` in headless DOM test environments.
 */
export function proposeExactDimensions(
  term: ExactDimensionsTerminal,
  container: HTMLElement,
  fallbackPropose: () => ExactDimensions | undefined,
  isMobile: boolean,
): ExactDimensions | undefined {
  const containerRect =
    typeof container.getBoundingClientRect === 'function'
      ? container.getBoundingClientRect()
      : null
  const rawWidth = container.clientWidth > 0 ? container.clientWidth : (containerRect?.width ?? 0)
  const rawHeight =
    container.clientHeight > 0 ? container.clientHeight : (containerRect?.height ?? 0)
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth <= 0 || rawHeight <= 0) {
    return undefined
  }

  const padding = readContainerPadding(container)
  const scrollbarWidth = isMobile ? 0 : 4
  const availableWidthNoScrollbar = Math.max(0, rawWidth - padding.left - padding.right)
  const availableWidth = Math.max(0, availableWidthNoScrollbar - scrollbarWidth)
  const availableHeight = Math.max(0, rawHeight - padding.top - padding.bottom)

  let cellWidth = 0
  let cellHeight = 0

  const rootEl = term.element ?? container
  const screenEl =
    typeof rootEl.querySelector === 'function'
      ? (rootEl.querySelector('.xterm-screen') as HTMLElement | null)
      : null
  if (screenEl && term.cols > 0 && term.rows > 0) {
    const screenRect =
      typeof screenEl.getBoundingClientRect === 'function'
        ? screenEl.getBoundingClientRect()
        : null
    let screenWidth =
      screenRect && Number.isFinite(screenRect.width) && screenRect.width > 0
        ? screenRect.width
        : 0
    let screenHeight =
      screenRect && Number.isFinite(screenRect.height) && screenRect.height > 0
        ? screenRect.height
        : 0

    if (screenWidth === 0 || screenHeight === 0) {
      const inlineScreen = measureInlineBoxSize(screenEl)
      if (inlineScreen.width > 0 && inlineScreen.height > 0) {
        screenWidth = inlineScreen.width
        screenHeight = inlineScreen.height
      } else if (typeof screenEl.querySelector === 'function') {
        const canvasEl = screenEl.querySelector('canvas') as HTMLElement | null
        const inlineCanvas = measureInlineBoxSize(canvasEl)
        if (inlineCanvas.width > 0 && inlineCanvas.height > 0) {
          screenWidth = inlineCanvas.width
          screenHeight = inlineCanvas.height
        }
      }
    }

    if (screenWidth > 0 && screenHeight > 0) {
      cellWidth = screenWidth / term.cols
      cellHeight = screenHeight / term.rows
    }
  }

  if (cellWidth > 0 && cellHeight > 0) {
    const cols = Math.max(2, Math.floor(availableWidth / cellWidth))
    const rows = Math.max(1, Math.floor(availableHeight / cellHeight))
    return { cols, rows }
  }

  const fallback = fallbackPropose()
  if (!fallback) return undefined

  const charCellWidth = measureCharElementCellWidth(rootEl)
  if (charCellWidth > 0) {
    return {
      cols: Math.max(2, Math.floor(availableWidth / charCellWidth)),
      rows: fallback.rows,
    }
  }

  const viewportEl =
    typeof rootEl.querySelector === 'function'
      ? (rootEl.querySelector('.xterm-viewport') as HTMLElement | null)
      : null
  if (viewportEl && viewportEl.offsetWidth > 0 && fallback.cols > 2) {
    const scrollAreaEl =
      typeof viewportEl.querySelector === 'function'
        ? (viewportEl.querySelector('.xterm-scroll-area') as HTMLElement | null)
        : null
    const measuredGap =
      scrollAreaEl && scrollAreaEl.offsetWidth > 0
        ? viewportEl.offsetWidth - scrollAreaEl.offsetWidth
        : 0
    // Mirrors xterm.js Viewport scrollbar fallback (`offsetWidth - scrollArea.offsetWidth || 15`).
    const xtermScrollbarWidth = measuredGap > 0 ? measuredGap : 15
    const fallbackAvailableWidth = availableWidthNoScrollbar - xtermScrollbarWidth
    if (xtermScrollbarWidth > scrollbarWidth && fallbackAvailableWidth > 0) {
      const estimatedCellWidth = fallbackAvailableWidth / fallback.cols
      return {
        cols: Math.max(fallback.cols, Math.floor(availableWidth / estimatedCellWidth)),
        rows: fallback.rows,
      }
    }
  }

  return fallback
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

export interface ScrollbackStateSnapshot {
  scrolledUp: boolean
  newLines: number
}

export interface HydrationScrollAnchor {
  viewportY: number
  baseY: number
  distanceFromBottom: number
  previousNewLines: number
  /** Offset from `viewportY` to the first line in `windowLines`. */
  windowOffset: number
  /** Up to 5 consecutive lines starting at the first non-empty visible line. */
  windowLines: string[]
  /** Offset from `viewportY` to `fallbackLine`. */
  fallbackOffset: number
  /** Longest non-empty visible line (>= 4 trimmed chars) used if the multi-line window misses. */
  fallbackLine: string
}

export interface ScrollAnchorBufferLike {
  readonly type?: 'normal' | 'alternate' | string
  readonly baseY: number
  readonly viewportY: number
  readonly length: number
  getLine?(index: number): { translateToString(trimRight?: boolean): string } | undefined
}

export interface ScrollAnchorTerminalLike {
  readonly rows: number
  readonly buffer?: { readonly active?: ScrollAnchorBufferLike }
}

/**
 * Captures a content-based scroll anchor from the currently visible viewport rows before a
 * reconnect `reset()` wipes the buffer. Returns `null` when the user is pinned to bottom
 * (`viewportY >= baseY`) or inside an alternate screen buffer.
 */
export function captureHydrationScrollAnchor(
  term: ScrollAnchorTerminalLike,
  previousNewLines = 0,
): HydrationScrollAnchor | null {
  const buf = term.buffer?.active
  if (
    !buf ||
    (buf.type !== undefined && buf.type !== 'normal') ||
    buf.baseY <= 0 ||
    buf.viewportY >= buf.baseY
  ) {
    return null
  }
  const viewportY = Math.max(0, buf.viewportY)
  const baseY = buf.baseY
  const rows = Math.max(1, term.rows || 1)
  const maxVisible = Math.min(rows, Math.max(0, buf.length - viewportY))
  let windowOffset = 0
  const windowLines: string[] = []
  let fallbackOffset = 0
  let fallbackLine = ''
  let firstNonEmpty = -1

  if (typeof buf.getLine === 'function') {
    for (let i = 0; i < maxVisible; i += 1) {
      const text = buf.getLine(viewportY + i)?.translateToString(true) ?? ''
      const trimmed = text.trim()
      if (firstNonEmpty === -1 && trimmed !== '') {
        firstNonEmpty = i
      }
      if (trimmed.length >= 4 && trimmed.length > fallbackLine.trim().length) {
        fallbackOffset = i
        fallbackLine = text
      }
    }
    if (firstNonEmpty !== -1) {
      windowOffset = firstNonEmpty
      const count = Math.min(5, maxVisible - firstNonEmpty)
      for (let k = 0; k < count; k += 1) {
        windowLines.push(buf.getLine(viewportY + firstNonEmpty + k)?.translateToString(true) ?? '')
      }
    }
  }

  return {
    viewportY,
    baseY,
    distanceFromBottom: Math.max(0, baseY - viewportY),
    previousNewLines: Math.max(0, previousNewLines),
    windowOffset,
    windowLines,
    fallbackOffset,
    fallbackLine,
  }
}

/**
 * Resolves the target `viewportY` row in a freshly hydrated buffer matching a previously
 * captured `HydrationScrollAnchor`:
 * 1. Exact consecutive multi-line window match (tie-broken closest to prior `viewportY`);
 * 2. Longest non-empty visible line match (tie-broken closest to prior `viewportY`);
 * 3. Deterministic `baseY - distanceFromBottom` fallback clamped to `[0, baseY]`.
 */
export function resolveHydrationScrollAnchorLine(
  buf: ScrollAnchorBufferLike,
  anchor: HydrationScrollAnchor,
): number | null {
  if (!buf || (buf.type !== undefined && buf.type !== 'normal') || buf.baseY <= 0) {
    return null
  }
  const expectedY = Math.min(anchor.viewportY, buf.baseY)
  const readLine = (idx: number): string => buf.getLine?.(idx)?.translateToString(true) ?? ''

  if (
    typeof buf.getLine === 'function' &&
    anchor.windowLines.length > 0 &&
    buf.length >= anchor.windowLines.length
  ) {
    let best: number | null = null
    let bestDist = Infinity
    const limit = buf.length - anchor.windowLines.length
    const first = anchor.windowLines[0]!
    for (let row = 0; row <= limit; row += 1) {
      if (readLine(row) !== first) continue
      let matched = true
      for (let k = 1; k < anchor.windowLines.length; k += 1) {
        if (readLine(row + k) !== anchor.windowLines[k]) {
          matched = false
          break
        }
      }
      if (!matched) continue
      const candidate = Math.max(0, Math.min(buf.baseY, row - anchor.windowOffset))
      const dist = Math.abs(candidate - expectedY)
      if (dist < bestDist) {
        bestDist = dist
        best = candidate
      }
    }
    if (best !== null) return best
  }

  if (typeof buf.getLine === 'function' && anchor.fallbackLine.trim().length >= 4) {
    let best: number | null = null
    let bestDist = Infinity
    for (let row = 0; row < buf.length; row += 1) {
      if (readLine(row) !== anchor.fallbackLine) continue
      const candidate = Math.max(0, Math.min(buf.baseY, row - anchor.fallbackOffset))
      const dist = Math.abs(candidate - expectedY)
      if (dist < bestDist) {
        bestDist = dist
        best = candidate
      }
    }
    if (best !== null) return best
  }

  return Math.max(0, Math.min(buf.baseY, buf.baseY - anchor.distanceFromBottom))
}

export interface XtermManagerOptions {
  leaseId: string
  theme?: 'light' | 'dark'
  fontSize: number
  active: boolean
  /** Trailing debounce for remote `onResize` reporting (defaults to `REMOTE_REPORT_DEBOUNCE_MS = 150`). */
  resizeDebounceMs?: number
  /** Mobile same-width height-settle window (defaults to `MOBILE_HEIGHT_SETTLE_MS = 180`). */
  mobileHeightSettleMs?: number
  /** Override mobile viewport detector (defaults to `isMobileViewport`). */
  isMobile?: () => boolean
  copyOnSelectEnabled?: boolean
  defaultNotificationTitle?: string
  onData?: (data: string) => void
  onResize?: (cols: number, rows: number) => void
  onBell?: () => void
  onFocusChange?: (focused: boolean) => void
  onClipboardCopy?: (text: string) => void
  onPasteImages?: (files: File[]) => void
  onPasteError?: (reason: 'insecure' | 'denied' | 'empty') => void
  onAgentCtrlVInsecureHint?: () => void
  isAgentTerminal?: () => boolean
  onOpenSearch?: () => void
  onZoom?: (direction: TerminalZoomDirection) => void
  onToggleSendBox?: () => void
  onOpenShortcuts?: () => void
  onClearTerminal?: () => void
  onSearchResults?: (result: SearchResultsSnapshot) => void
  onOscNotification?: (payload: TerminalNotificationPayload) => void
  onWriteParsed?: () => void
  onScrollPositionChange?: (isAtBottom: boolean) => void
  onScrollbackStateChange?: (state: ScrollbackStateSnapshot) => void
  onMobileLinkTap?: (url: string) => void
  ctors?: XtermAddonConstructors
}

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
  private readonly onResizeCb?: (cols: number, rows: number) => void
  private readonly onFocusChangeCb?: (focused: boolean) => void
  private readonly onClipboardCopyCb?: (text: string) => void
  private readonly onPasteImagesCb?: (files: File[]) => void
  private readonly onScrollPositionChangeCb?: (isAtBottom: boolean) => void
  private readonly onScrollbackStateChangeCb?: (state: ScrollbackStateSnapshot) => void
  private readonly onMobileLinkTapCb?: (url: string) => void

  private webglAddon: WebglAddon | null = null
  private webglRestoreTimer: ReturnType<typeof setTimeout> | null = null
  private container: HTMLElement | null = null
  private viewportEl: HTMLElement | null = null
  private resizeObserver: ResizeObserver | null = null
  private resizeTimer: ReturnType<typeof setTimeout> | null = null
  private remoteReportTimer: ReturnType<typeof setTimeout> | null = null
  private mobileHeightSettleTimer: ReturnType<typeof setTimeout> | null = null
  private unfreezeTimer: ReturnType<typeof setTimeout> | null = null
  private rafId: number | null = null
  private active: boolean
  private fitFrozen = false
  private frozenDirty = false
  private frozenForce = false
  private copyOnSelectEnabled: boolean
  private disposed = false
  private lastIsAtBottom = true
  private lastScrollBaseY = 0
  private lastScrolledUp = false
  private scrollbackNewLines = 0
  private suppressScrollSync = false
  private viewportNeedsScrollSync = false
  private hydrationPending = false
  private hydrationReadyReceived = false
  private pendingHydrationAnchor: HydrationScrollAnchor | null = null
  private pendingScrollGuard: { kind: 'bottom' } | { kind: 'line'; line: number } | null = null
  private scrollGuardRaf1: number | null = null
  private scrollGuardRaf2: number | null = null
  private scrollGuardTimer: ReturnType<typeof setTimeout> | null = null
  private lastContainerSize: { width: number; height: number } = { width: 0, height: 0 }
  private lastEmittedSize: { cols: number; rows: number } | null = null
  private readonly disposables: Array<{ dispose(): void }> = []
  private containerCleanups: Array<() => void> = []

  constructor(options: XtermManagerOptions) {
    this.leaseId = options.leaseId
    this.active = options.active
    this.remoteReportDebounceMs = options.resizeDebounceMs ?? REMOTE_REPORT_DEBOUNCE_MS
    this.mobileHeightSettleMs = options.mobileHeightSettleMs ?? MOBILE_HEIGHT_SETTLE_MS
    this.isMobileFn = options.isMobile ?? isMobileViewport
    this.copyOnSelectEnabled = options.copyOnSelectEnabled ?? true
    this.onResizeCb = options.onResize
    this.onFocusChangeCb = options.onFocusChange
    this.onClipboardCopyCb = options.onClipboardCopy
    this.onPasteImagesCb = options.onPasteImages
    this.onScrollPositionChangeCb = options.onScrollPositionChange
    this.onScrollbackStateChangeCb = options.onScrollbackStateChange
    this.onMobileLinkTapCb = options.onMobileLinkTap

    const TerminalCtor = options.ctors?.TerminalCtor ?? DefaultTerminalCtor()
    const FitCtor = options.ctors?.FitAddonCtor ?? DefaultFitAddonCtor()
    const SearchCtor = options.ctors?.SearchAddonCtor ?? DefaultSearchAddonCtor()
    const WebLinksCtor = options.ctors?.WebLinksAddonCtor ?? DefaultWebLinksAddonCtor()
    this.WebglAddonCtor = options.ctors?.WebglAddonCtor ?? DefaultWebglAddonCtor()

    const initialTheme = options.theme ?? 'dark'
    this.terminal = new TerminalCtor({
      fontSize: options.fontSize,
      fontFamily: resolveTerminalFontFamily(),
      fontWeight: '400',
      fontWeightBold: '600',
      lineHeight: 1.25,
      theme: buildXtermTheme(initialTheme, this.leaseId),
      minimumContrastRatio: initialTheme === 'light' ? LIGHT_MODE_MINIMUM_CONTRAST_RATIO : 1,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      rescaleOverlappingGlyphs: true,
      convertEol: false,
      macOptionIsMeta: true,
      macOptionClickForcesSelection: true,
      linkHandler: {
        activate: (event, text) => {
          this.handleLinkActivate(event, text)
        },
      },
    })

    this.fitAddon = new FitCtor()
    const originalPropose =
      typeof this.fitAddon.proposeDimensions === 'function'
        ? this.fitAddon.proposeDimensions.bind(this.fitAddon)
        : () => undefined
    this.fitAddon.proposeDimensions = () => {
      if (this.container) {
        return proposeExactDimensions(
          this.terminal,
          this.container,
          originalPropose,
          this.isMobileFn(),
        )
      }
      return originalPropose()
    }
    this.searchAddon = new SearchCtor()
    this.webLinksAddon = new WebLinksCtor((event, uri) => {
      this.handleLinkActivate(event, uri)
    })

    this.terminal.loadAddon(this.fitAddon as unknown as ITerminalAddon)
    this.terminal.loadAddon(this.searchAddon as unknown as ITerminalAddon)

    // Prefer our multi-line soft-wrapped ILinkProvider when supported; wrap activate so mobile taps
    // open the confirmation pill without requiring Ctrl/Cmd while desktop keeps Ctrl/Cmd+Click.
    if (typeof this.terminal.registerLinkProvider === 'function') {
      const baseProvider = createWrappedUrlLinkProvider(this.terminal)
      this.disposables.push(
        this.terminal.registerLinkProvider({
          provideLinks: (bufferLineNumber, callback) => {
            baseProvider.provideLinks(bufferLineNumber, (links) => {
              if (!links || links.length === 0) {
                callback(links)
                return
              }
              callback(
                links.map((link) => ({
                  ...link,
                  activate: (event, text) => {
                    this.handleLinkActivate(event, text)
                  },
                })),
              )
            })
          },
        }),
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
    this.lastScrollBaseY = this.terminal.buffer?.active?.baseY ?? 0
    if (typeof this.terminal.onScroll === 'function') {
      this.disposables.push(
        this.terminal.onScroll(() => {
          if (this.suppressScrollSync) return
          if (this.enforceScrollGuardIfDrifted()) return
          this.syncScrollbackState(false)
        }),
      )
    }
    if (typeof this.terminal.onWriteParsed === 'function') {
      this.disposables.push(
        this.terminal.onWriteParsed(() => {
          options.onWriteParsed?.()
          if (this.hydrationPending) {
            if (this.pendingHydrationAnchor === null) {
              this.enforceScrollGuardIfDrifted()
              const buf = this.terminal.buffer?.active
              if (buf && buf.baseY > 0) {
                this.scheduleScrollGuardRelease()
              }
            } else if (!this.hydrationReadyReceived) {
              const buf = this.terminal.buffer?.active
              if (buf && buf.baseY > 0) {
                this.scheduleScrollGuardRelease()
              }
            }
          }
          if (!this.hydrationPending || this.pendingHydrationAnchor === null) {
            this.syncScrollbackState(true)
          }
        }),
      )
    }
    if (typeof this.terminal.buffer?.onBufferChange === 'function') {
      this.disposables.push(
        this.terminal.buffer.onBufferChange(() => {
          if (this.suppressScrollSync) return
          if (this.hydrationPending && this.pendingHydrationAnchor !== null) return
          this.syncScrollbackState(false)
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
          onPasteImages: options.onPasteImages,
          onPasteError: options.onPasteError,
          onAgentCtrlVInsecureHint: options.onAgentCtrlVInsecureHint,
          isAgentTerminal: options.isAgentTerminal,
          onOpenSearch: options.onOpenSearch,
          onZoom: options.onZoom,
          onToggleSendBox: options.onToggleSendBox,
          onOpenShortcuts: options.onOpenShortcuts,
          onClearTerminal: options.onClearTerminal,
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

  /** Returns the real fitted grid size once the container has been measured, or `null` before first fit. */
  getFittedSize(): { cols: number; rows: number } | null {
    if (this.disposed || this.lastEmittedSize === null) return null
    const cols = this.terminal.cols
    const rows = this.terminal.rows
    if (cols <= 0 || rows <= 0) return null
    return { cols, rows }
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

    const viewportEl =
      typeof container.querySelector === 'function'
        ? (container.querySelector('.xterm-viewport') as HTMLElement | null)
        : null
    this.viewportEl = viewportEl
    const handleUserScrollIntent = (): void => {
      if (this.disposed) return
      this.clearScrollGuard(true)
    }
    const handleScrollKeyIntent = (event: Event): void => {
      if (this.disposed) return
      const ke = event as KeyboardEvent
      if (
        ke.shiftKey &&
        (ke.key === 'PageUp' || ke.key === 'PageDown' || ke.key === 'Home' || ke.key === 'End')
      ) {
        this.clearScrollGuard(true)
      }
    }
    container.addEventListener('wheel', handleUserScrollIntent, { passive: true, capture: true })
    container.addEventListener('touchmove', handleUserScrollIntent, { passive: true, capture: true })
    container.addEventListener('keydown', handleScrollKeyIntent, { passive: true, capture: true })
    this.containerCleanups.push(() => {
      container.removeEventListener('wheel', handleUserScrollIntent, { capture: true })
      container.removeEventListener('touchmove', handleUserScrollIntent, { capture: true })
      container.removeEventListener('keydown', handleScrollKeyIntent, { capture: true })
    })
    if (viewportEl) {
      // xterm.js 5.5 suppresses `terminal.onScroll` on native `.xterm-viewport` scroll events
      // (`suppressScrollEvent: true` inside Viewport._handleScroll), so listen directly on the
      // viewport element to keep `scrolledUp` / scroll-to-bottom pill accurate during idle manual scrolling
      // and recover synchronously when a stale scrollTop=0 event fires before xterm's rAF refresh.
      const handleViewportScroll = (): void => {
        if (this.disposed || !this.active || this.suppressScrollSync) return
        if (this.enforceScrollGuardIfDrifted()) return
        this.syncScrollbackState(false)
      }
      viewportEl.addEventListener('pointerdown', handleUserScrollIntent, {
        passive: true,
        capture: true,
      })
      viewportEl.addEventListener('scroll', handleViewportScroll, { passive: true })
      this.containerCleanups.push(() => {
        viewportEl.removeEventListener('pointerdown', handleUserScrollIntent, { capture: true })
        viewportEl.removeEventListener('scroll', handleViewportScroll)
      })
    }

    // Capture-phase image paste listener: xterm.js calls `e.stopPropagation()` on its bubble-phase
    // `textarea` paste handler, so capture phase ensures screenshot/file image pastes are caught first.
    if (this.onPasteImagesCb !== undefined) {
      const handlePasteCapture = (event: Event): void => {
        if (this.disposed) return
        const clipboardEvent = event as ClipboardEvent
        const images = extractPastedImagesFromClipboardData(clipboardEvent.clipboardData)
        if (images.length === 0) return
        clipboardEvent.preventDefault()
        clipboardEvent.stopPropagation()
        this.onPasteImagesCb?.(images)
      }
      container.addEventListener('paste', handlePasteCapture, { capture: true })
      this.containerCleanups.push(() => {
        container.removeEventListener('paste', handlePasteCapture, { capture: true })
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
        if (this.disposed || !this.active) return
        const entry = entries[entries.length - 1]
        const { width, height } = this.readContainerSize(entry)
        if (width <= 0 || height <= 0) {
          this.viewportNeedsScrollSync = true
          return
        }
        if (this.viewportNeedsScrollSync) {
          this.viewportNeedsScrollSync = false
          this.syncViewportScroll()
        }
        if (this.fitFrozen) {
          this.frozenDirty = true
          return
        }

        // Mobile same-width height-only settle guard (matching tern MOBILE_HEIGHT_SETTLE_MS = 180):
        // holds intermediate keyboard animation frames so tmux never receives a transient row shrink.
        if (
          this.isMobileFn() &&
          this.lastContainerSize.width > 0 &&
          width === this.lastContainerSize.width &&
          height !== this.lastContainerSize.height
        ) {
          this.clearUnfreezeTimer()
          this.clearMobileHeightSettleTimer()
          this.mobileHeightSettleTimer = setTimeout(() => {
            this.mobileHeightSettleTimer = null
            if (this.disposed || !this.active) return
            if (this.fitFrozen) {
              this.frozenDirty = true
              return
            }
            this.fitIfVisible(false, true)
            this.refreshCanvas()
          }, this.mobileHeightSettleMs)
          return
        }

        this.clearUnfreezeTimer()
        this.clearMobileHeightSettleTimer()
        this.scheduleFit(false)
      })
      this.resizeObserver.observe(container)
    }

    // Calibrate once when web fonts finish loading so character metrics align cleanly.
    if (
      typeof document !== 'undefined' &&
      'fonts' in document &&
      document.fonts &&
      document.fonts.status !== 'loaded' &&
      typeof document.fonts.ready?.then === 'function'
    ) {
      void document.fonts.ready.then(() => {
        if (this.disposed || !this.active || this.fitFrozen) return
        this.fitIfVisible(true, false)
      })
    }

    if (this.active) {
      this.tryAttachWebgl()
      this.fitIfVisible(false, true)
    }
  }

  setActive(nextActive: boolean): void {
    if (this.disposed) return
    const wasActive = this.active
    this.active = nextActive
    if (!nextActive) {
      if (!wasActive) return
      this.viewportNeedsScrollSync = true
      if (!this.hydrationPending) {
        this.clearScrollGuard(false)
      } else {
        this.clearScrollGuardTimers()
      }
      this.cancelPendingFit()
      this.clearWebglRestoreTimer()
      return
    }
    this.tryAttachWebgl()
    if (!wasActive) {
      if (!this.lastScrolledUp) {
        this.scrollToBottom()
      }
      const { width, height } = this.readContainerSize()
      if (width > 0 && height > 0) {
        this.viewportNeedsScrollSync = false
        this.syncViewportScroll()
      } else {
        this.viewportNeedsScrollSync = true
      }
      this.refreshCanvas()
      if (!this.fitFrozen) {
        this.scheduleFitOnNextFrame(false)
      }
    }
  }

  /**
   * Re-syncs xterm's viewport scroll state when the browser tab/app returns from background
   * (`visibilitychange` -> `visible`) while this viewport stayed `active`: guards against
   * OS/browser tab suspension resetting `.xterm-viewport.scrollTop` to `0` without toggling
   * `<KeepAliveBoundary>`.
   */
  handleVisibilityRestore(): void {
    if (this.disposed || !this.active) return
    const { width, height } = this.readContainerSize()
    if (width <= 0 || height <= 0) {
      this.viewportNeedsScrollSync = true
      return
    }
    if (!this.lastScrolledUp && !this.isAtBottom()) {
      this.scrollToBottom()
    }
    const buf = this.terminal.buffer?.active
    if (buf && buf.baseY > 0) {
      this.viewportNeedsScrollSync = false
      this.syncViewportScroll()
    }
    this.refreshCanvas()
  }

  /** Signals that server hydration has reached `status: ready` so any saved scroll anchor restores and the guard releases after settle. */
  completeHydration(): void {
    if (this.disposed || !this.hydrationPending) return
    this.hydrationReadyReceived = true
    this.clearScrollGuardTimers()
    const runFinish = (): void => {
      if (this.disposed || !this.hydrationPending) return
      this.applyPendingHydrationAnchor()
      this.scheduleScrollGuardRelease()
    }
    if (typeof this.terminal.write === 'function' && this.terminal.write.length >= 2) {
      let called = false
      const done = (): void => {
        if (called) return
        called = true
        runFinish()
      }
      this.terminal.write('', done)
      return
    }
    runFinish()
  }

  private applyPendingHydrationAnchor(): void {
    const anchor = this.pendingHydrationAnchor
    if (anchor === null) {
      this.enforceScrollGuardIfDrifted()
      return
    }
    this.pendingHydrationAnchor = null
    const buf = this.terminal.buffer?.active
    const targetLine = buf ? resolveHydrationScrollAnchorLine(buf, anchor) : null
    if (buf && targetLine !== null && targetLine < buf.baseY) {
      this.armScrollGuard({ kind: 'line', line: targetLine }, false)
      this.suppressScrollSync = true
      try {
        if (typeof this.terminal.scrollToLine === 'function') {
          this.terminal.scrollToLine(targetLine)
        } else if (typeof this.terminal.scrollLines === 'function') {
          this.terminal.scrollLines(targetLine - buf.viewportY)
        }
        const vp = this.viewportEl
        if (vp && buf.baseY > 0) {
          const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight)
          if (maxScroll > 0) {
            vp.scrollTop = Math.round((targetLine / buf.baseY) * maxScroll)
          }
        }
      } catch {
        /* ignore in headless DOM */
      } finally {
        this.suppressScrollSync = false
      }
      const addedLines = Math.max(0, buf.baseY - anchor.baseY)
      const nextNewLines = anchor.previousNewLines + addedLines
      const changed = !this.lastScrolledUp || this.scrollbackNewLines !== nextNewLines
      this.lastScrollBaseY = buf.baseY
      this.lastScrolledUp = true
      this.scrollbackNewLines = nextNewLines
      this.emitScrollPositionIfChanged()
      if (changed) {
        this.onScrollbackStateChangeCb?.({ scrolledUp: true, newLines: nextNewLines })
      }
      return
    }
    this.lastScrollBaseY = buf?.baseY ?? 0
    const changed = this.lastScrolledUp || this.scrollbackNewLines !== 0
    this.lastScrolledUp = false
    this.scrollbackNewLines = 0
    this.emitScrollPositionIfChanged()
    if (changed) {
      this.onScrollbackStateChangeCb?.({ scrolledUp: false, newLines: 0 })
    }
    this.enforceScrollGuardIfDrifted()
  }

  /**
   * Forces xterm.js `Viewport._innerRefresh()` after waking from `display: none` or background
   * visibility using strictly public APIs (zero `_core` access):
   * - Browsers reset `.xterm-viewport.scrollTop` to `0` under `display: none` while xterm keeps
   *   `ydisp` and `_lastScrollTop`, making `scrollToBottom()` a no-op (`scrollLines(0)`) and
   *   causing a pre-rAF `scroll` event (which runs before `requestAnimationFrame` in the HTML
   *   event loop) or first user scroll to yank `ydisp` back to page 1 (`viewportY = 0`).
   * - Background output while hidden runs `Viewport._innerRefresh()` with `offsetHeight === 0`,
   *   shrinking `.xterm-scroll-area.style.height` by an entire viewport height (`0 - canvas.height`),
   *   which clamps manual downward scrolling one full screen above the bottom.
   * Pre-restores `.xterm-viewport.scrollTop` synchronously when scroll height is ready, arms a
   * short scroll guard across xterm's `_innerRefresh()` rAF (cancelled immediately on any user
   * scroll gesture), and performs a symmetric ±1-line `scrollLines` round-trip so xterm misses
   * its `_lastScrollTop` cache and repaints the full scroll area on the next visible frame.
   */
  private syncViewportScroll(): void {
    if (this.disposed || !this.active) return
    if (typeof this.terminal.scrollLines !== 'function') return
    const buf = this.terminal.buffer?.active
    if (!buf || buf.baseY <= 0) return
    const target: { kind: 'bottom' } | { kind: 'line'; line: number } =
      (this.hydrationPending && this.pendingHydrationAnchor === null) || !this.lastScrolledUp
        ? { kind: 'bottom' }
        : { kind: 'line', line: buf.viewportY }
    this.armScrollGuard(target, !this.hydrationPending)
    const vp = this.viewportEl
    if (vp && vp.scrollTop === 0 && buf.viewportY > 0) {
      const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight)
      if (maxScroll > 0) {
        vp.scrollTop =
          target.kind === 'bottom'
            ? maxScroll
            : Math.round((target.line / buf.baseY) * maxScroll)
      }
    }
    this.suppressScrollSync = true
    try {
      if (buf.viewportY > 0) {
        this.terminal.scrollLines(-1)
        this.terminal.scrollLines(1)
      } else {
        this.terminal.scrollLines(1)
        this.terminal.scrollLines(-1)
      }
    } catch {
      /* ignore in headless DOM */
    } finally {
      this.suppressScrollSync = false
    }
  }

  private clearScrollGuardTimers(): void {
    if (this.scrollGuardRaf1 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.scrollGuardRaf1)
      this.scrollGuardRaf1 = null
    }
    if (this.scrollGuardRaf2 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.scrollGuardRaf2)
      this.scrollGuardRaf2 = null
    }
    if (this.scrollGuardTimer !== null) {
      clearTimeout(this.scrollGuardTimer)
      this.scrollGuardTimer = null
    }
  }

  private clearScrollGuard(clearHydration: boolean): void {
    this.clearScrollGuardTimers()
    this.pendingScrollGuard = null
    if (clearHydration) {
      this.hydrationPending = false
      this.hydrationReadyReceived = false
      this.pendingHydrationAnchor = null
    }
  }

  private armScrollGuard(
    target: { kind: 'bottom' } | { kind: 'line'; line: number },
    scheduleRelease: boolean,
  ): void {
    this.clearScrollGuardTimers()
    this.pendingScrollGuard = target
    if (scheduleRelease) {
      this.scheduleScrollGuardRelease()
    }
  }

  private scheduleScrollGuardRelease(): void {
    this.clearScrollGuardTimers()
    const finalize = (): void => {
      if (this.disposed) return
      if (this.pendingHydrationAnchor !== null) {
        this.applyPendingHydrationAnchor()
      } else {
        this.enforceScrollGuardIfDrifted()
      }
      this.pendingScrollGuard = null
      this.hydrationPending = false
      this.hydrationReadyReceived = false
    }
    if (typeof requestAnimationFrame === 'function') {
      this.scrollGuardRaf1 = requestAnimationFrame(() => {
        this.scrollGuardRaf1 = null
        if (this.disposed) return
        this.enforceScrollGuardIfDrifted()
        this.scrollGuardRaf2 = requestAnimationFrame(() => {
          this.scrollGuardRaf2 = null
          finalize()
        })
      })
    } else {
      this.scrollGuardTimer = setTimeout(() => {
        this.scrollGuardTimer = null
        finalize()
      }, 32)
    }
  }

  private enforceScrollGuardIfDrifted(): boolean {
    const guard = this.pendingScrollGuard
    if (!guard || this.disposed) return false
    const buf = this.terminal.buffer?.active
    if (!buf || buf.type === 'alternate' || buf.baseY <= 0) return false
    const desiredLine =
      guard.kind === 'bottom' ? buf.baseY : Math.max(0, Math.min(buf.baseY, guard.line))
    if (buf.viewportY === desiredLine) return false
    // During server hydration, any non-user scroll drift is a Viewport.reset() scroll-clamp artifact.
    // During wake resync, recover from browser scrollTop=0 jumps (viewportY === 0) or any non-user
    // drift when real DOM scroll layout is present.
    const hasRealScrollLayout = (this.viewportEl?.scrollHeight ?? 0) > 0
    if (!this.hydrationPending && !hasRealScrollLayout && buf.viewportY !== 0) {
      return false
    }
    this.suppressScrollSync = true
    try {
      if (guard.kind === 'bottom') {
        this.terminal.scrollToBottom()
      } else if (typeof this.terminal.scrollToLine === 'function') {
        this.terminal.scrollToLine(desiredLine)
      } else if (typeof this.terminal.scrollLines === 'function') {
        this.terminal.scrollLines(desiredLine - buf.viewportY)
      }
    } catch {
      /* ignore in headless DOM */
    } finally {
      this.suppressScrollSync = false
    }
    return true
  }

  /**
   * Freezes `FitAddon.fit()` and `onResize` emissions while mobile soft keyboard or bottom
   * panel is open so remote `tmux` rows are never shrunk; on unfreeze, waits for mobile
   * height stabilization (`MOBILE_HEIGHT_SETTLE_MS`) and repaints the canvas cleanly.
   */
  setFitFrozen(frozen: boolean): void {
    if (this.disposed || this.fitFrozen === frozen) return
    this.fitFrozen = frozen
    if (frozen) {
      if (
        this.resizeTimer !== null ||
        this.rafId !== null ||
        this.mobileHeightSettleTimer !== null
      ) {
        this.frozenDirty = true
      }
      this.cancelPendingFit()
      return
    }
    if (!this.active) return

    const force = this.frozenForce
    this.frozenDirty = false
    this.frozenForce = false
    this.refreshCanvas()

    if (this.isMobileFn()) {
      this.clearUnfreezeTimer()
      this.unfreezeTimer = setTimeout(() => {
        this.unfreezeTimer = null
        if (this.disposed || !this.active || this.fitFrozen) return
        this.fitIfVisible(force, true)
        this.refreshCanvas()
      }, this.mobileHeightSettleMs)
    } else {
      this.scheduleFit(force)
    }
  }

  setTheme(mode: 'light' | 'dark', atlasBucket: string | number = this.leaseId): void {
    if (this.disposed) return
    this.terminal.options.theme = buildXtermTheme(mode, atlasBucket)
    this.terminal.options.minimumContrastRatio =
      mode === 'light' ? LIGHT_MODE_MINIMUM_CONTRAST_RATIO : 1
    this.clearTextureAtlas()
    this.refreshCanvas()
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

  /** Repaints all visible rows through xterm's public `refresh(0, rows - 1)` API. */
  refreshCanvas(): void {
    if (this.disposed) return
    const rows = this.terminal.rows
    if (rows > 0 && typeof this.terminal.refresh === 'function') {
      try {
        this.terminal.refresh(0, rows - 1)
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
    this.fitIfVisible(true, true)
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
    // Preserve scrolled-up reading position across silent reconnect hydrations (e.g. mobile
    // screen lock/unlock) via content-based line anchoring; keep an existing pending anchor
    // intact if a second reset arrives before the first snapshot finishes hydrating.
    if (frame.alternateOn) {
      this.pendingHydrationAnchor = null
    } else if (this.pendingHydrationAnchor === null) {
      this.pendingHydrationAnchor = captureHydrationScrollAnchor(
        this.terminal,
        this.scrollbackNewLines,
      )
    }
    // Guard against xterm.js 5.5 Viewport.reset() shrinking `.xterm-scroll-area` two frames later,
    // which clamps `scrollTop` to 0 and queues an unignored DOM `scroll` event that otherwise yanks
    // `ydisp` back to page 1 right after hydration snapshot bytes arrive.
    this.hydrationPending = true
    this.hydrationReadyReceived = false
    this.armScrollGuard({ kind: 'bottom' }, false)
    this.suppressScrollSync = true
    try {
      this.terminal.reset()
    } finally {
      this.suppressScrollSync = false
    }
    this.lastScrollBaseY = 0
    if (this.pendingHydrationAnchor === null && (this.lastScrolledUp || this.scrollbackNewLines !== 0)) {
      this.lastScrolledUp = false
      this.scrollbackNewLines = 0
      this.onScrollbackStateChangeCb?.({ scrolledUp: false, newLines: 0 })
    }
    // Pre-snapshot dimension guard: when container hasn't yet reported a valid fitted size,
    // match server cols/rows before snapshot bytes arrive so lines never soft-wrap prematurely.
    if (
      !this.fitFrozen &&
      this.lastEmittedSize === null &&
      Number.isFinite(frame.cols) &&
      Number.isFinite(frame.rows) &&
      frame.cols > 0 &&
      frame.rows > 0
    ) {
      const targetCols = Math.floor(frame.cols)
      const targetRows = Math.floor(frame.rows)
      if (
        (this.terminal.cols !== targetCols || this.terminal.rows !== targetRows) &&
        typeof this.terminal.resize === 'function'
      ) {
        this.terminal.resize(targetCols, targetRows)
      }
    }
    // Keep cursor at (1, 1) before snapshot bytes arrive; moving to frame.cursorY beforehand
    // would push `cursorY` blank lines into scrollback above line 1. Final cursor position is
    // restored by the server at the end of the snapshot payload.
    const seq =
      (frame.alternateOn ? '\x1b[?1049h\x1b[H' : '\x1b[H') +
      (frame.cursorVisible ? '\x1b[?25h' : '\x1b[?25l')
    this.terminal.write(seq)
  }

  fitIfVisible(forceEmit = false, immediateReport = false): boolean {
    if (this.disposed || !this.active || !this.container) return false
    if (this.fitFrozen) {
      this.frozenDirty = true
      if (forceEmit) this.frozenForce = true
      return false
    }
    const { width, height } = this.readContainerSize()
    if (width <= 0 || height <= 0) return false

    const sizeChanged =
      this.lastContainerSize.width !== width || this.lastContainerSize.height !== height
    const isUninitializedDefault =
      this.lastEmittedSize === null || (this.terminal.cols === 80 && this.terminal.rows === 24)
    if (!forceEmit && !isUninitializedDefault && !sizeChanged) {
      return false
    }

    try {
      this.fitAddon.fit()
    } catch {
      return false
    }
    const cols = this.terminal.cols
    const rows = this.terminal.rows
    if (cols <= 0 || rows <= 0) return false

    this.lastContainerSize = { width, height }
    return this.reportDimensionsIfChanged(cols, rows, forceEmit, immediateReport)
  }

  scheduleFit(forceEmit = false): void {
    if (this.disposed || !this.active) return
    if (this.fitFrozen) {
      this.frozenDirty = true
      if (forceEmit) this.frozenForce = true
      return
    }
    this.scheduleFitOnNextFrame(forceEmit)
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

  private handleLinkActivate(event: MouseEvent | undefined, text: string): void {
    if (this.disposed || !text) return
    if (typeof this.terminal.hasSelection === 'function' && this.terminal.hasSelection()) {
      return
    }
    if (this.isMobileFn()) {
      if (this.onMobileLinkTapCb) {
        this.onMobileLinkTapCb(text)
        return
      }
    } else if (event && !event.ctrlKey && !event.metaKey) {
      return
    }
    openSafeExternalUrl(text)
  }

  private emitScrollPositionIfChanged(): void {
    if (this.disposed || !this.onScrollPositionChangeCb) return
    const atBottom = this.isAtBottom()
    if (atBottom !== this.lastIsAtBottom) {
      this.lastIsAtBottom = atBottom
      this.onScrollPositionChangeCb(atBottom)
    }
  }

  private syncScrollbackState(trackNewLines: boolean): void {
    if (this.disposed) return
    const buf = this.terminal.buffer?.active
    if (!buf) return
    const inHistory =
      (buf.type === undefined || buf.type === 'normal') &&
      buf.baseY > 0 &&
      buf.viewportY < buf.baseY

    if (!inHistory) {
      this.lastScrollBaseY = buf.baseY
      const changed = this.lastScrolledUp || this.scrollbackNewLines !== 0
      this.lastScrolledUp = false
      this.scrollbackNewLines = 0
      this.emitScrollPositionIfChanged()
      if (changed) {
        this.onScrollbackStateChangeCb?.({ scrolledUp: false, newLines: 0 })
      }
      return
    }

    const deltaLines = trackNewLines ? Math.max(0, buf.baseY - this.lastScrollBaseY) : 0
    this.lastScrollBaseY = buf.baseY
    const nextLines = this.lastScrolledUp ? this.scrollbackNewLines + deltaLines : deltaLines
    const changed = !this.lastScrolledUp || this.scrollbackNewLines !== nextLines
    this.lastScrolledUp = true
    this.scrollbackNewLines = nextLines
    this.emitScrollPositionIfChanged()
    if (changed) {
      this.onScrollbackStateChangeCb?.({ scrolledUp: true, newLines: nextLines })
    }
  }

  scrollToBottom(): void {
    if (this.disposed) return
    this.pendingHydrationAnchor = null
    if (this.pendingScrollGuard && this.pendingScrollGuard.kind === 'line') {
      this.pendingScrollGuard = this.hydrationPending ? { kind: 'bottom' } : null
    }
    try {
      this.terminal.scrollToBottom()
      const buf = this.terminal.buffer?.active
      this.lastScrollBaseY = buf?.baseY ?? this.lastScrollBaseY
      const changed = this.lastScrolledUp || this.scrollbackNewLines !== 0
      this.lastScrolledUp = false
      this.scrollbackNewLines = 0
      this.emitScrollPositionIfChanged()
      if (changed) {
        this.onScrollbackStateChangeCb?.({ scrolledUp: false, newLines: 0 })
      }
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

  /**
   * Reads cursor & attached TUI dropdown metrics strictly through public xterm.js & DOM APIs
   * (ZERO private `_core` access).
   */
  getMobilePanMetrics(): MobilePanTermMetrics | null {
    if (this.disposed) return null
    const rows = this.terminal.rows
    if (!rows || rows <= 0) return null
    const active = this.terminal.buffer?.active
    const cursorY = active?.cursorY ?? 0
    const baseY = active?.baseY ?? 0
    const viewportY = active?.viewportY ?? baseY
    const contentBottomRow =
      typeof active?.getLine === 'function'
        ? findAttachedContentBottomRow(rows, cursorY, (row) =>
            Boolean(active.getLine(baseY + row)?.translateToString(true).trim().length),
          )
        : undefined
    let cellHeight: number | undefined
    const firstRowEl = this.container?.querySelector('.xterm-rows > div') as HTMLElement | null
    if (firstRowEl && typeof firstRowEl.getBoundingClientRect === 'function') {
      const measured = firstRowEl.getBoundingClientRect().height
      if (Number.isFinite(measured) && measured > 0) {
        cellHeight = measured
      }
    }
    const isScrolledUpInNormalBuffer = Boolean(
      active && active.type === 'normal' && baseY > 0 && viewportY < baseY,
    )
    return {
      rows,
      cursorY,
      ...(cellHeight !== undefined ? { cellHeight } : {}),
      ...(contentBottomRow !== undefined ? { contentBottomRow } : {}),
      isScrolledUpInNormalBuffer,
    }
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
    this.clearScrollGuard(true)
    this.cancelPendingFit()
    this.clearRemoteReportTimer()
    this.clearWebglRestoreTimer()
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
    this.viewportEl = null
    this.container = null
  }

  private readContainerSize(entry?: ResizeObserverEntry): { width: number; height: number } {
    const container = this.container
    if (!container) return { width: 0, height: 0 }
    if (container.clientWidth > 0 && container.clientHeight > 0) {
      return {
        width: Math.round(container.clientWidth),
        height: Math.round(container.clientHeight),
      }
    }
    if (entry?.contentRect && (entry.contentRect.width > 0 || entry.contentRect.height > 0)) {
      return {
        width: Math.round(entry.contentRect.width),
        height: Math.round(entry.contentRect.height),
      }
    }
    const rect = container.getBoundingClientRect()
    return {
      width: Math.round(rect?.width ?? 0),
      height: Math.round(rect?.height ?? 0),
    }
  }

  private reportDimensionsIfChanged(
    cols: number,
    rows: number,
    forceEmit: boolean,
    immediateReport: boolean,
  ): boolean {
    if (
      !forceEmit &&
      this.lastEmittedSize?.cols === cols &&
      this.lastEmittedSize?.rows === rows
    ) {
      return false
    }

    if (immediateReport || forceEmit || this.lastEmittedSize === null) {
      this.clearRemoteReportTimer()
      this.lastEmittedSize = { cols, rows }
      this.onResizeCb?.(cols, rows)
      return true
    }

    this.clearRemoteReportTimer()
    this.remoteReportTimer = setTimeout(() => {
      this.remoteReportTimer = null
      if (this.disposed || !this.active || this.fitFrozen) return
      const curCols = this.terminal.cols
      const curRows = this.terminal.rows
      if (curCols <= 0 || curRows <= 0) return
      if (this.lastEmittedSize?.cols === curCols && this.lastEmittedSize?.rows === curRows) {
        return
      }
      this.lastEmittedSize = { cols: curCols, rows: curRows }
      this.onResizeCb?.(curCols, curRows)
    }, this.remoteReportDebounceMs)
    return true
  }

  private scheduleFitOnNextFrame(forceEmit: boolean): void {
    if (this.disposed || !this.active || this.fitFrozen) return
    if (typeof requestAnimationFrame === 'function') {
      if (this.rafId !== null) cancelAnimationFrame(this.rafId)
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null
        this.fitIfVisible(forceEmit, false)
      })
    } else {
      if (this.resizeTimer !== null) {
        clearTimeout(this.resizeTimer)
      }
      this.resizeTimer = setTimeout(() => {
        this.resizeTimer = null
        this.fitIfVisible(forceEmit, false)
      }, 0)
    }
  }

  private clearMobileHeightSettleTimer(): void {
    if (this.mobileHeightSettleTimer !== null) {
      clearTimeout(this.mobileHeightSettleTimer)
      this.mobileHeightSettleTimer = null
    }
  }

  private clearUnfreezeTimer(): void {
    if (this.unfreezeTimer !== null) {
      clearTimeout(this.unfreezeTimer)
      this.unfreezeTimer = null
    }
  }

  private clearRemoteReportTimer(): void {
    if (this.remoteReportTimer !== null) {
      clearTimeout(this.remoteReportTimer)
      this.remoteReportTimer = null
    }
  }

  private clearWebglRestoreTimer(): void {
    if (this.webglRestoreTimer !== null) {
      clearTimeout(this.webglRestoreTimer)
      this.webglRestoreTimer = null
    }
  }

  private cancelPendingFit(): void {
    if (this.resizeTimer !== null) {
      clearTimeout(this.resizeTimer)
      this.resizeTimer = null
    }
    this.clearMobileHeightSettleTimer()
    this.clearUnfreezeTimer()
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
  }

  private tryAttachWebgl(): void {
    if (this.disposed || !this.active || !this.container) return
    if (this.webglAddon !== null) {
      acquireWebglLease(this.leaseId, () => {
        this.detachWebglInternal()
      })
      return
    }
    acquireWebglLease(this.leaseId, () => {
      this.detachWebglInternal()
    })
    try {
      const addon = new this.WebglAddonCtor()
      addon.onContextLoss(() => {
        this.detachWebgl()
        this.clearTextureAtlas()
        if (!this.disposed && this.active) {
          this.clearWebglRestoreTimer()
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
