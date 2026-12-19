/**
 * Pure TypeScript clipboard suite, OSC 52 decoder, smart keyboard handler,
 * multi-line soft-wrapped URL extractor, and xterm `ILinkProvider` for `builtin:terminal`.
 * Zero React exports (Fast Refresh safe) and zero private xterm `_core` access.
 */
import { TERMINAL_SHORTCUTS } from '../shortcuts.js'
import { copyToClipboard, isImeComposingEvent } from '@helmx/ui'
import type { IBufferRange, ILink, ILinkProvider, Terminal } from '@xterm/xterm'

export const COPY_ON_SELECT_DRAG_THRESHOLD_PX = 4
export const OSC52_MAX_BYTES = 1024 * 1024 // 1 MiB safety cap
export const MAX_TERMINAL_ATTACHMENT_BYTES = 50 * 1024 * 1024 // 50 MiB

const CLIPBOARD_IMAGE_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
}
const SAFE_UNQUOTED_POSIX_PATH_RE = /^[\p{L}\p{N}_./:@%+,-]+$/u
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:\\/
const BRACKET_PAIRS: readonly [string, string][] = [['(', ')'], ['[', ']'], ['{', '}']]

interface WebkitEntry { readonly isDirectory?: boolean; readonly name?: string }

function getTransferEntry(item: DataTransferItem): WebkitEntry | null {
  const fn = (item as { webkitGetAsEntry?: () => WebkitEntry | null }).webkitGetAsEntry
  if (typeof fn !== 'function') return null
  try { return fn.call(item) } catch { return null }
}

function isPlainTextOnlyFilenames(plainText: string, files: readonly File[]): boolean {
  const trimmed = plainText.trim()
  if (!trimmed) return true
  if (files.length === 0) return false
  const lines = trimmed.split(/\r?\n/).map((raw) => {
    const s = raw.trim()
    if (!/^file:\/\//i.test(s)) return s
    try { return decodeURIComponent(s) } catch { return s }
  }).filter(Boolean)
  if (lines.length !== files.length) return false
  return files.every((file, idx) => {
    const name = file.name?.trim() ?? ''
    if (!name) return false
    const line = lines[idx]!
    return line === name || line.endsWith(`/${name}`) || line.endsWith(`\\${name}`)
  })
}

export interface ExtractedDroppedFiles {
  readonly files: File[]
  readonly skippedDirectories: string[]
}

function collectTransferFiles(data: DataTransfer | null | undefined): ExtractedDroppedFiles {
  if (!data) return { files: [], skippedDirectories: [] }
  const files: File[] = [], skippedDirectories: string[] = [], seen = new Set<string>()
  const pushUnique = (f: File | null | undefined): void => {
    if (!f) return
    const key = `${f.name}::${f.size}::${f.type}::${f.lastModified}`
    if (!seen.has(key)) { seen.add(key); files.push(f) }
  }
  let inspected = false
  if (data.items?.length) {
    for (let i = 0; i < data.items.length; i += 1) {
      const item = data.items[i]
      if (!item || item.kind !== 'file') continue
      inspected = true
      const entry = getTransferEntry(item)
      if (entry?.isDirectory === true) {
        skippedDirectories.push(typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : 'folder')
      } else {
        pushUnique(item.getAsFile())
      }
    }
  }
  if (!inspected && files.length === 0 && data.files) {
    for (let i = 0; i < data.files.length; i += 1) pushUnique(data.files[i])
  }
  return { files, skippedDirectories }
}

export function extractPastedFilesFromClipboardData(data: DataTransfer | null | undefined): File[] {
  if (!data) return []
  const { files } = collectTransferFiles(data)
  if (files.length === 0) return []
  let plainText = ''
  try { plainText = typeof data.getData === 'function' ? data.getData('text/plain') : '' } catch { plainText = '' }
  return plainText.trim() && !isPlainTextOnlyFilenames(plainText, files) ? [] : files
}

export function extractDroppedFiles(data: DataTransfer | null | undefined): ExtractedDroppedFiles {
  return collectTransferFiles(data)
}

export function dataTransferHasFileDrag(data: DataTransfer | null | undefined): boolean {
  if (!data) return false
  if (data.items?.length) {
    for (let i = 0; i < data.items.length; i += 1) if (data.items[i]?.kind === 'file') return true
    return false
  }
  if (data.types) {
    for (let i = 0; i < data.types.length; i += 1) if (data.types[i] === 'Files') return true
  }
  return false
}

export function formatAttachedPath(absPath: string): string {
  const trimmed = absPath.trim()
  if (!trimmed) return ''
  if (WINDOWS_ABS_PATH_RE.test(trimmed)) return /[\s"'&|<>^%`$;()!]/.test(trimmed) ? `"${trimmed.replace(/"/g, '\\"')}"` : trimmed
  return SAFE_UNQUOTED_POSIX_PATH_RE.test(trimmed) ? trimmed : `'${trimmed.replace(/'/g, "'\\''")}'`
}

export function formatAttachedPathsForTerminal(paths: readonly string[]): string {
  const formatted = paths.map(formatAttachedPath).filter(Boolean)
  return formatted.length > 0 ? `${formatted.join(' ')} ` : ''
}

export interface UploadedTerminalAttachment {
  path: string
  filename: string
  mime: string
  size: number
  restricted: boolean
}

export async function uploadTerminalAttachment(
  fetchRoute: (path: string, init?: RequestInit) => Promise<Response>,
  terminalId: string,
  file: File,
  signal?: AbortSignal,
): Promise<UploadedTerminalAttachment> {
  if (file.size > MAX_TERMINAL_ATTACHMENT_BYTES) throw new Error('attachment_too_large')
  const basePath = `/terminals/${encodeURIComponent(terminalId)}/attachments`
  const rawName = typeof file.name === 'string' ? file.name.trim() : ''
  const res = await fetchRoute(rawName ? `${basePath}?name=${encodeURIComponent(rawName)}` : basePath, {
    method: 'POST',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
    ...(signal !== undefined ? { signal } : {}),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const p = (await res.json()) as { error?: { message?: unknown; code?: unknown }; message?: unknown }
      if (p?.error?.code === 'terminal_attachment_too_large') throw new Error('attachment_too_large')
      const msg = typeof p?.error?.message === 'string' ? p.error.message : typeof p?.message === 'string' ? p.message : ''
      if (msg) detail = msg
    } catch (err) { if (err instanceof Error && err.message === 'attachment_too_large') throw err }
    throw new Error(detail)
  }
  const data = (await res.json()) as Partial<UploadedTerminalAttachment>
  if (typeof data.path !== 'string' || !data.path.trim()) throw new Error('Server returned an invalid attachment path')
  return {
    path: data.path,
    filename: typeof data.filename === 'string' ? data.filename : rawName || 'attachment.bin',
    mime: typeof data.mime === 'string' ? data.mime : file.type || 'application/octet-stream',
    size: typeof data.size === 'number' ? data.size : file.size,
    restricted: data.restricted === true,
  }
}

export async function copyTextPreservingFocus(text: string): Promise<boolean> {
  if (!text) return false
  const isSecure = typeof window === 'undefined' ? true : window.isSecureContext !== false
  const prevActive = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
  try {
    return await copyToClipboard(text, isSecure ? undefined : { navigator: undefined })
  } finally {
    if (prevActive?.isConnected && typeof prevActive.focus === 'function' && typeof document !== 'undefined' && document.activeElement !== prevActive) {
      try { prevActive.focus({ preventScroll: true }) } catch { try { prevActive.focus() } catch { /* ignore */ } }
    }
  }
}

export type ClipboardReadResult = { text: string } | { error: 'insecure' | 'denied' | 'empty' }
export type ClipboardContentResult =
  | { kind: 'files'; files: File[] }
  | { kind: 'text'; text: string }
  | { kind: 'error'; error: 'insecure' | 'denied' | 'empty' }

export async function readClipboardText(): Promise<ClipboardReadResult> {
  if (typeof navigator === 'undefined' || typeof window === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.readText !== 'function' || window.isSecureContext === false) {
    return { error: 'insecure' }
  }
  try {
    const text = await navigator.clipboard.readText()
    return text.length > 0 ? { text } : { error: 'empty' }
  } catch { return { error: 'denied' } }
}

export async function readClipboardContent(): Promise<ClipboardContentResult> {
  if (typeof navigator === 'undefined' || typeof window === 'undefined' || !navigator.clipboard || window.isSecureContext === false) {
    return { kind: 'error', error: 'insecure' }
  }
  if (typeof navigator.clipboard.read === 'function') {
    try {
      const items = await navigator.clipboard.read()
      const textParts: string[] = [], imageFiles: File[] = []
      for (const item of items) {
        const types = Array.isArray(item.types) ? item.types : []
        if (types.includes('text/plain')) {
          const rawText = await (await item.getType('text/plain')).text()
          if (rawText) textParts.push(rawText)
        }
        const imageMime = types.find((t) => Object.prototype.hasOwnProperty.call(CLIPBOARD_IMAGE_EXT, t.toLowerCase()))
        if (imageMime) {
          const mime = imageMime.toLowerCase(), ext = CLIPBOARD_IMAGE_EXT[mime] ?? 'png'
          const blob = await item.getType(imageMime), name = `clipboard-${imageFiles.length + 1}.${ext}`
          imageFiles.push(typeof File === 'function' ? new File([blob], name, { type: mime }) : (Object.assign(blob, { name, lastModified: Date.now() }) as File))
        }
      }
      const joined = textParts.join('\n')
      if (joined && (imageFiles.length === 0 || !isPlainTextOnlyFilenames(joined, imageFiles))) return { kind: 'text', text: joined }
      return imageFiles.length > 0 ? { kind: 'files', files: imageFiles } : { kind: 'error', error: 'empty' }
    } catch { /* fall through */ }
  }
  const fb = await readClipboardText()
  return 'text' in fb ? { kind: 'text', text: fb.text } : { kind: 'error', error: fb.error }
}

export function decodeOsc52Payload(data: string): string | null {
  const sep = data.indexOf(';')
  if (sep < 0) return null
  const payload = data.slice(sep + 1).trim()
  if (!payload || payload === '?') return null
  const clean = payload.replace(/\s+/g, '')
  if (!clean || Math.floor((clean.length * 3) / 4) > OSC52_MAX_BYTES + 4) return null
  try {
    let bytes: Uint8Array
    if (typeof atob === 'function') {
      const bin = atob(clean)
      if (bin.length > OSC52_MAX_BYTES) return null
      bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    } else {
      const buf = Buffer.from(clean, 'base64')
      if (buf.byteLength > OSC52_MAX_BYTES) return null
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    return bytes.byteLength > 0 && bytes.byteLength <= OSC52_MAX_BYTES ? new TextDecoder('utf-8', { fatal: false }).decode(bytes) : null
  } catch { return null }
}

export interface CopyOnSelectOptions {
  container: HTMLElement
  getTerminal: () => Terminal | null
  isEnabled: () => boolean
  onCopied?: (text: string) => void
  copyImpl?: (text: string) => Promise<boolean>
}

export function attachCopyOnSelect(options: CopyOnSelectOptions): () => void {
  const { container, getTerminal, isEnabled, onCopied } = options
  const copyFn = options.copyImpl ?? copyTextPreservingFocus
  let downX = 0, downY = 0, pointerDown = false, lastClickTime = 0, lastClickX = 0, lastClickY = 0, clickStreak = 0, lastAutoCopied = ''

  const onDown = (e: MouseEvent): void => {
    if (('pointerType' in e && (e as PointerEvent).pointerType === 'touch') || e.button !== 0) return
    pointerDown = true; downX = e.clientX; downY = e.clientY
    const now = Date.now()
    clickStreak = now - lastClickTime <= 450 && Math.hypot(e.clientX - lastClickX, e.clientY - lastClickY) <= 6 ? clickStreak + 1 : 1
    lastClickTime = now; lastClickX = e.clientX; lastClickY = e.clientY
    const term = getTerminal()
    if (term && !term.hasSelection()) lastAutoCopied = ''
  }

  const onUp = (e: MouseEvent): void => {
    if (('pointerType' in e && (e as PointerEvent).pointerType === 'touch') || !pointerDown || e.button !== 0) return
    pointerDown = false
    if (!isEnabled()) return
    const moved = Math.hypot(e.clientX - downX, e.clientY - downY)
    if (moved <= COPY_ON_SELECT_DRAG_THRESHOLD_PX && !((typeof e.detail === 'number' && e.detail >= 2) || clickStreak >= 2)) return
    const term = getTerminal()
    const sel = term && typeof term.getSelection === 'function' ? term.getSelection() : ''
    if (!sel || sel === lastAutoCopied) return
    lastAutoCopied = sel
    void copyFn(sel).then((ok) => { if (ok) onCopied?.(sel) })
  }

  const downEv = typeof PointerEvent !== 'undefined' ? 'pointerdown' : 'mousedown'
  const upEv = typeof PointerEvent !== 'undefined' ? 'pointerup' : 'mouseup'
  container.addEventListener(downEv, onDown as EventListener)
  container.addEventListener(upEv, onUp as EventListener)
  return () => { container.removeEventListener(downEv, onDown as EventListener); container.removeEventListener(upEv, onUp as EventListener) }
}

export interface CanvasRightClickCopyOptions {
  container: HTMLElement
  getTerminal: () => Terminal | null
  onCopied?: (text: string) => void
  copyImpl?: (text: string) => Promise<boolean>
}

export function attachCanvasRightClickCopy(options: CanvasRightClickCopyOptions): () => void {
  const { container, getTerminal, onCopied } = options
  const copyFn = options.copyImpl ?? copyTextPreservingFocus
  const onContextMenu = (e: MouseEvent): void => {
    const term = getTerminal()
    if (!term || typeof term.hasSelection !== 'function' || !term.hasSelection()) return
    const sel = term.getSelection()
    if (!sel) return
    e.preventDefault(); term.clearSelection()
    void copyFn(sel).then((ok) => { if (ok) onCopied?.(sel) })
  }
  container.addEventListener('contextmenu', onContextMenu)
  return () => container.removeEventListener('contextmenu', onContextMenu)
}

export type TerminalZoomDirection = 'in' | 'out' | 'reset'

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const p = (navigator.platform ?? '').toLowerCase(), ua = (navigator.userAgent ?? '').toLowerCase()
  return p.includes('mac') || ua.includes('macintosh') || ua.includes('mac os x')
}

export function formatTerminalShortcut(macChord: string, nonMacChord: string, isMac: boolean = isMacPlatform()): string {
  return isMac ? macChord : nonMacChord
}

export interface TerminalKeyHandlerOptions {
  getTerminal: () => Terminal | null
  isMac?: boolean
  onCopied?: (text: string) => void
  onPaste?: (text: string) => void
  onPasteFiles?: (files: File[]) => void
  onPasteError?: (reason: 'insecure' | 'denied' | 'empty') => void
  onAgentCtrlVInsecureHint?: () => void
  onAgentUndo?: () => void
  isAgentTerminal?: () => boolean
  onOpenSearch?: () => void
  onZoom?: (direction: TerminalZoomDirection) => void
  onToggleSendBox?: () => void
  onOpenShortcuts?: () => void
  onClearTerminal?: () => void
  copyImpl?: (text: string) => Promise<boolean>
  readClipboardImpl?: () => Promise<ClipboardReadResult>
  readClipboardContentImpl?: () => Promise<ClipboardContentResult>
}

const MAC_CMD_PASS = new Set(['k', 'b', 'j', 'i', '/', 'g', 'KeyK', 'KeyB', 'KeyJ', 'KeyI', 'Slash', 'KeyG'])
const ALT_PASS = new Set(['w', 'ArrowUp', 'ArrowDown', '[', ']', 'KeyW', 'BracketLeft', 'BracketRight'])
const ALT_SHIFT_PASS = new Set(['t', 'a', 'f', 'KeyT', 'KeyA', 'KeyF'])

const consumeKey = (e: KeyboardEvent, run: () => void): false => { e.preventDefault(); e.stopPropagation(); run(); return false }

export function createTerminalKeyEventHandler(options: TerminalKeyHandlerOptions): (event: KeyboardEvent) => boolean {
  const copyFn = options.copyImpl ?? copyTextPreservingFocus
  const readFn = options.readClipboardImpl ?? readClipboardText
  const readContentFn = options.readClipboardContentImpl ?? readClipboardContent
  const pasteText = (term: Terminal | null, text: string): void => { if (options.onPaste) options.onPaste(text); else term?.paste(text) }
  const dispatchClipboard = (term: Terminal | null, agentCtrlV: boolean): void => {
    void readContentFn().then((res) => {
      if (res.kind === 'files') options.onPasteFiles?.(res.files)
      else if (res.kind === 'text') pasteText(term, res.text)
      else if (agentCtrlV && res.error === 'insecure') (options.onAgentCtrlVInsecureHint ?? (() => options.onPasteError?.('insecure')))()
      else if (!agentCtrlV || res.error === 'denied') options.onPasteError?.(res.error)
    })
  }

  const commands = [
    [TERMINAL_SHORTCUTS['search-terminal'], options.onOpenSearch],
    [TERMINAL_SHORTCUTS['toggle-sendbox'], options.onToggleSendBox],
    [TERMINAL_SHORTCUTS['open-macros'], options.onOpenShortcuts],
    [TERMINAL_SHORTCUTS['clear-terminal'], options.onClearTerminal],
  ] as const

  return (e: KeyboardEvent): boolean => {
    if (e.type !== 'keydown' || isImeComposingEvent(e)) return true
    const lowerKey = e.key.toLowerCase(), isMac = options.isMac ?? isMacPlatform(), mod = e.ctrlKey || e.metaKey
    const isUiPrimary = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const isUiShift = isUiPrimary && e.shiftKey && !e.altKey

    if (!mod && !e.altKey && (e.key === 'F6' || e.code === 'F6')) return false
    if (isMac && isUiPrimary && !e.altKey) {
      if (!e.shiftKey && (MAC_CMD_PASS.has(lowerKey) || MAC_CMD_PASS.has(e.code))) return false
      if (e.shiftKey && (lowerKey === 'o' || e.code === 'KeyO')) return false
    }
    if (e.altKey && !mod) {
      if (!e.shiftKey && (ALT_PASS.has(lowerKey) || ALT_PASS.has(e.key) || ALT_PASS.has(e.code))) return false
      if (e.shiftKey && (ALT_SHIFT_PASS.has(lowerKey) || ALT_SHIFT_PASS.has(e.code))) return false
    }
    const matchesKey = (shortcut: string): boolean => {
      const key = shortcut.at(-1)!
      return lowerKey === key.toLowerCase() || e.code === `Key${key}`
    }
    if (isUiPrimary && e.altKey && !e.shiftKey && matchesKey(TERMINAL_SHORTCUTS['new-terminal'])) return false
    if (isUiShift && matchesKey(TERMINAL_SHORTCUTS['next-attention-terminal'])) return false

    const isUiViewport = !e.altKey && ((isMac && isUiPrimary) || (!isMac && isUiShift))
    if (isUiShift) {
      for (const [shortcut, run] of commands) {
        if (run && matchesKey(shortcut)) return consumeKey(e, run)
      }
    }
    if (isMac && isUiViewport && lowerKey === 'f' && options.onOpenSearch) return consumeKey(e, options.onOpenSearch)
    if (isUiViewport && options.onZoom) {
      const dir: TerminalZoomDirection | null = e.key === '=' || e.key === '+' ? 'in' : e.key === '-' || e.key === '_' ? 'out' : e.key === '0' || e.code === 'Digit0' ? 'reset' : null
      if (dir) return consumeKey(e, () => options.onZoom!(dir))
    }


    const term = options.getTerminal()
    if (mod && !e.altKey && lowerKey === 'c') {
      const sel = term?.hasSelection() ? term.getSelection() : ''
      if (e.shiftKey || sel) {
        e.preventDefault()
        if (sel && term) { term.clearSelection(); void copyFn(sel).then((ok) => { if (ok) options.onCopied?.(sel) }) }
        return false
      }
    }
    if (mod && e.shiftKey && !e.altKey && lowerKey === 'v') {
      e.preventDefault()
      if (options.onPasteFiles && !options.readClipboardImpl) dispatchClipboard(term, false)
      else void readFn().then((res) => { if ('text' in res) pasteText(term, res.text); else options.onPasteError?.(res.error) })
      return false
    }
    if (options.onPasteFiles && options.isAgentTerminal?.() && e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && lowerKey === 'v') {
      if (!isMac) return false
      e.preventDefault(); dispatchClipboard(term, true); return false
    }
    if (options.onAgentUndo && options.isAgentTerminal?.() && !e.shiftKey && !e.altKey && lowerKey === 'z' && ((e.ctrlKey && !e.metaKey) || (isMac && e.metaKey && !e.ctrlKey))) {
      return consumeKey(e, options.onAgentUndo)
    }
    return true
  }
}

export interface ExtractedTerminalUrl {
  url: string
  protocol: 'http:' | 'https:' | 'ws:' | 'wss:'
  host: string
  hostname: string
  path: string
  lineIndex: number
  isLocalhost: boolean
  port?: number
}

const TRAILING_PUNCT_RE = /[.,;:!?~^|\\<>"'`\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2018-\u201f\u2026]$/
const URL_SCAN_RE = /(?:https?|wss?):\/\/[^\s"'<>`]+/gi
const VALID_URL_CONT_RE = /^[a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;%={}|^\\]+$/
const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:'])
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]'])
const SHELL_PROMPT_RES: readonly RegExp[] = [
  /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+[:~/#$%>]/,
  /^(?:bash|zsh|sh|fish|ash|dash)(?:-[\d.]+)?[$#%>]$/i,
  /^\[[^\]]+@[^\]]+\][$#%>]?$/,
  /^[~/]?[$#%>]+$/,
]

export const isLocalhostHostname = (hostname: string): boolean => LOCALHOST_HOSTS.has(hostname.trim().toLowerCase())

function countChar(str: string, ch: string): number {
  let n = 0
  for (let i = 0; i < str.length; i += 1) if (str[i] === ch) n += 1
  return n
}

export function stripUrlWrappingAndPunctuation(rawUrl: string): string {
  let s = rawUrl.trim().replace(/^[<>"'`([{]+/, '')
  while (s.length > 0) {
    const last = s[s.length - 1]
    if (TRAILING_PUNCT_RE.test(s) || BRACKET_PAIRS.some(([o, c]) => last === c && countChar(s, c) > countChar(s, o))) {
      s = s.slice(0, -1)
    } else break
  }
  return s
}

function parseValidatedTerminalUrl(raw: string, lineIndex: number): ExtractedTerminalUrl | null {
  const cleaned = stripUrlWrappingAndPunctuation(raw)
  if (!cleaned) return null
  try {
    const p = new URL(cleaned)
    if (!SUPPORTED_PROTOCOLS.has(p.protocol) || !p.hostname) return null
    const isLocalhost = isLocalhostHostname(p.hostname)
    let port: number | undefined
    if (p.port !== '') {
      const n = Number(p.port)
      if (Number.isSafeInteger(n) && n >= 1 && n <= 65535) port = n
    } else if (isLocalhost) {
      port = p.protocol === 'https:' || p.protocol === 'wss:' ? 443 : 80
    }
    return {
      url: cleaned, protocol: p.protocol as ExtractedTerminalUrl['protocol'],
      host: p.host, hostname: p.hostname, path: `${p.pathname}${p.search}${p.hash}`,
      lineIndex, isLocalhost, ...(port !== undefined ? { port } : {}),
    }
  } catch { return null }
}

function isHardWrappedUrlContinuation(trimmed: string, prevUrl: string): boolean {
  if (!trimmed || /^(?:https?|wss?):\/\//i.test(trimmed) || SHELL_PROMPT_RES.some((re) => re.test(trimmed))) return false
  if (/^[=&?/#%]/.test(trimmed)) return true
  if (!/\s/.test(trimmed)) return !(/[:$#>]$/.test(trimmed) && !/[=&?/%]/.test(trimmed)) && VALID_URL_CONT_RE.test(trimmed)
  const first = trimmed.split(/\s+/)[0] ?? ''
  if (/^[=&?/#%]/.test(first)) return true
  const stripped = stripUrlWrappingAndPunctuation(first)
  return Boolean(stripped && VALID_URL_CONT_RE.test(stripped) && (/^[a-zA-Z0-9_\-.~%]+=/.test(stripped) || /[?&=/#%_~-]/.test(prevUrl.trim().slice(-1))))
}

export function extractTerminalUrlsFromLogicalLines(logicalLines: ReadonlyArray<{ text: string; startRow: number }>): ExtractedTerminalUrl[] {
  const byUrl = new Map<string, ExtractedTerminalUrl>()
  let inUrl = false, currentUrl = '', currentStartRow = 0
  const commit = (raw: string, lineIndex: number): void => {
    const parsed = parseValidatedTerminalUrl(raw, lineIndex)
    if (parsed) { byUrl.delete(parsed.url); byUrl.set(parsed.url, parsed) }
  }
  const flush = (): void => { commit(currentUrl, currentStartRow); inUrl = false; currentUrl = '' }
  const scanLine = (lineText: string, row: number): void => {
    URL_SCAN_RE.lastIndex = 0
    const matches = Array.from(lineText.matchAll(URL_SCAN_RE))
    matches.forEach((m, i) => {
      const str = m[0], after = lineText.slice((m.index ?? 0) + str.length).trim()
      if (i === matches.length - 1 && !after && !/[.,;:!?)]}$/.test(str)) { inUrl = true; currentUrl = str; currentStartRow = row }
      else commit(str, row)
    })
  }

  for (const item of logicalLines) {
    const trimmed = item.text.trim()
    if (inUrl) {
      if (!trimmed) { flush(); continue }
      if (isHardWrappedUrlContinuation(trimmed, currentUrl)) {
        if (!/\s/.test(trimmed)) { currentUrl += trimmed; continue }
        const first = trimmed.split(/\s+/)[0] ?? ''
        currentUrl += first; flush()
        const rest = trimmed.slice(first.length).trim()
        if (rest) scanLine(rest, item.startRow)
        continue
      }
      flush()
    }
    scanLine(item.text, item.startRow)
  }
  if (inUrl && currentUrl) commit(currentUrl, currentStartRow)
  return Array.from(byUrl.values()).reverse()
}

export function extractTerminalUrls(term: Pick<Terminal, 'buffer'> | null | undefined, maxLines = 4000): ExtractedTerminalUrl[] {
  const buf = term?.buffer?.active
  if (!buf) return []
  const logicalLines: Array<{ text: string; startRow: number }> = []
  for (let i = Math.max(0, buf.length - maxLines); i < buf.length; i += 1) {
    const line = buf.getLine(i)
    if (!line) continue
    const text = line.translateToString(true)
    if (line.isWrapped && logicalLines.length > 0) logicalLines[logicalLines.length - 1]!.text += text
    else logicalLines.push({ text, startRow: i })
  }
  return extractTerminalUrlsFromLogicalLines(logicalLines)
}

export function openSafeExternalUrl(url: string): boolean {
  try {
    const p = new URL(url)
    if ((p.protocol !== 'http:' && p.protocol !== 'https:') || typeof window === 'undefined' || typeof window.open !== 'function') return false
    window.open(p.toString(), '_blank', 'noopener,noreferrer')
    return true
  } catch { return false }
}

export function createWrappedUrlLinkProvider(term: Terminal, options?: { onOpenUrl?: (url: string) => void }): ILinkProvider {
  const openUrl = options?.onOpenUrl ?? ((url: string) => void openSafeExternalUrl(url))
  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const buf = term.buffer?.active, row0 = bufferLineNumber - 1
      if (!buf || row0 < 0 || row0 >= buf.length) { callback(undefined); return }
      let startRow = row0, endRow = row0
      while (startRow > 0 && buf.getLine(startRow)?.isWrapped) startRow -= 1
      while (endRow + 1 < buf.length && buf.getLine(endRow + 1)?.isWrapped) endRow += 1

      const segments: Array<{ row1Based: number; startOffset: number; length: number }> = []
      let combined = ''
      for (let r = startRow; r <= endRow; r += 1) {
        const line = buf.getLine(r)
        if (!line) continue
        const piece = line.translateToString(r === endRow)
        segments.push({ row1Based: r + 1, startOffset: combined.length, length: piece.length })
        combined += piece
      }
      if (!combined) { callback(undefined); return }

      const toPos = (offset: number): { x: number; y: number } => {
        for (let i = 0; i < segments.length; i += 1) {
          const s = segments[i]!
          if (offset < s.startOffset + s.length || i === segments.length - 1) return { x: Math.max(1, offset - s.startOffset + 1), y: s.row1Based }
        }
        return { x: 1, y: bufferLineNumber }
      }

      URL_SCAN_RE.lastIndex = 0
      const links: ILink[] = []
      let m: RegExpExecArray | null
      while ((m = URL_SCAN_RE.exec(combined)) !== null) {
        const cleaned = stripUrlWrappingAndPunctuation(m[0])
        const parsed = cleaned ? parseValidatedTerminalUrl(cleaned, startRow) : null
        if (!parsed) continue
        const startOffset = m.index + Math.max(0, m[0].indexOf(cleaned))
        const start = toPos(startOffset), end = toPos(startOffset + cleaned.length - 1)
        if (bufferLineNumber < start.y || bufferLineNumber > end.y) continue
        const range: IBufferRange = { start, end }
        links.push({
          range, text: parsed.url, decorations: { pointerCursor: true, underline: true },
          activate: (event: MouseEvent, text: string) => {
            if ((typeof term.hasSelection === 'function' && term.hasSelection()) || (!event.ctrlKey && !event.metaKey)) return
            openUrl(text)
          },
        })
      }
      callback(links.length > 0 ? links : undefined)
    },
  }
}
