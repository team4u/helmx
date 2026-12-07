/**
 * Pure TypeScript clipboard suite, OSC 52/9/777/99 decoders, smart keyboard handler,
 * multi-line soft-wrapped URL extractor, and xterm `ILinkProvider` for `builtin:terminal`.
 * Zero React exports (Fast Refresh safe) and zero private xterm `_core` access.
 */
import type { IBufferRange, ILink, ILinkProvider, Terminal } from '@xterm/xterm'

export const COPY_ON_SELECT_DRAG_THRESHOLD_PX = 4
export const OSC52_MAX_BYTES = 1024 * 1024 // 1 MiB safety cap
export const MAX_TERMINAL_IMAGE_PASTE_BYTES = 15 * 1024 * 1024 // 15 MiB

const SUPPORTED_PASTE_IMAGE_MIME_TO_EXT: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

const SUPPORTED_PASTE_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i
const SAFE_UNQUOTED_POSIX_PATH_RE = /^[A-Za-z0-9_./:@%+,-]+$/
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:\\/

// ---------------------------------------------------------------------------
// Image Paste / Drag-and-Drop Helpers & Shell-Safe Path Formatting
// ---------------------------------------------------------------------------

/** Returns true for supported raster image files (PNG/JPEG/GIF/WebP); rejects SVG and non-images. */
export function isSupportedPasteImageFile(file: Pick<File, 'type'> & { name?: string }): boolean {
  const mime = (file.type ?? '').trim().toLowerCase()
  if (mime.length > 0) {
    return Object.prototype.hasOwnProperty.call(SUPPORTED_PASTE_IMAGE_MIME_TO_EXT, mime)
  }
  const name = typeof file.name === 'string' ? file.name.trim() : ''
  return name.length > 0 && SUPPORTED_PASTE_IMAGE_EXT_RE.test(name)
}

function isPlainTextOnlyImageFilenames(plainText: string, files: readonly File[]): boolean {
  const trimmed = plainText.trim()
  if (trimmed.length === 0) return true
  if (files.length === 0) return false
  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length !== files.length) return false
  return files.every((file, idx) => {
    const name = file.name?.trim() ?? ''
    if (name.length === 0) return false
    const line = lines[idx]!
    return line === name || line.endsWith(`/${name}`) || line.endsWith(`\\${name}`)
  })
}

function collectSupportedImageFiles(
  data: DataTransfer | null | undefined,
): File[] {
  if (!data) return []
  const result: File[] = []
  const seen = new Set<string>()
  const pushUnique = (file: File | null | undefined): void => {
    if (!file || !isSupportedPasteImageFile(file)) return
    const key = `${file.name}::${file.size}::${file.type}::${file.lastModified}`
    if (seen.has(key)) return
    seen.add(key)
    result.push(file)
  }

  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i += 1) {
      const item = data.items[i]
      if (item && item.kind === 'file') {
        pushUnique(item.getAsFile())
      }
    }
  }
  if (result.length === 0 && data.files && data.files.length > 0) {
    for (let i = 0; i < data.files.length; i += 1) {
      pushUnique(data.files[i])
    }
  }
  return result
}

/**
 * Extracts pasted raster images from a browser `ClipboardEvent.clipboardData` while preventing
 * rich-text false positives (e.g., Excel / WPS / Numbers copying table cells alongside a preview
 * `image/png`): whenever substantive `text/plain` is present and isn't merely the copied image
 * filename(s), text paste wins and this returns `[]`.
 */
export function extractPastedImagesFromClipboardData(
  data: DataTransfer | null | undefined,
): File[] {
  if (!data) return []
  const files = collectSupportedImageFiles(data)
  if (files.length === 0) return []
  let plainText = ''
  try {
    plainText = typeof data.getData === 'function' ? data.getData('text/plain') : ''
  } catch {
    plainText = ''
  }
  if (plainText.trim().length > 0 && !isPlainTextOnlyImageFilenames(plainText, files)) {
    return []
  }
  return files
}

/** Extracts dropped raster image files from a `DragEvent.dataTransfer`. */
export function extractDroppedImageFiles(data: DataTransfer | null | undefined): File[] {
  return collectSupportedImageFiles(data)
}

/** Lightweight synchronous check during `dragenter`/`dragover` to decide whether to show drop feedback. */
export function dataTransferHasImageDrag(data: DataTransfer | null | undefined): boolean {
  if (!data) return false
  if (data.items && data.items.length > 0) {
    for (let i = 0; i < data.items.length; i += 1) {
      const item = data.items[i]
      if (!item || item.kind !== 'file') continue
      const mime = (item.type ?? '').trim().toLowerCase()
      if (mime === '' || Object.prototype.hasOwnProperty.call(SUPPORTED_PASTE_IMAGE_MIME_TO_EXT, mime)) {
        return true
      }
    }
    return false
  }
  if (data.types) {
    for (let i = 0; i < data.types.length; i += 1) {
      if (data.types[i] === 'Files') return true
    }
  }
  return false
}

/** Quotes a path only when it contains whitespace or shell metacharacters. */
export function formatPastedImagePath(absPath: string): string {
  const trimmed = absPath.trim()
  if (trimmed.length === 0) return ''
  if (WINDOWS_ABS_PATH_RE.test(trimmed)) {
    if (!/[\s"'&|<>^%`$;()]/.test(trimmed)) return trimmed
    return `"${trimmed.replace(/"/g, '\\"')}"`
  }
  if (SAFE_UNQUOTED_POSIX_PATH_RE.test(trimmed)) {
    return trimmed
  }
  return `'${trimmed.replace(/'/g, "'\\''")}'`
}

/** Formats one or more pasted image paths separated by spaces with a trailing space to prevent glueing. */
export function formatPastedImagePathsForTerminal(paths: readonly string[]): string {
  const formatted = paths.map((p) => formatPastedImagePath(p)).filter((p) => p.length > 0)
  if (formatted.length === 0) return ''
  return `${formatted.join(' ')} `
}

export interface UploadedTerminalPasteImage {
  path: string
  filename: string
  mime: string
  size: number
  restricted: boolean
}

export async function uploadTerminalPasteImage(
  fetchRoute: (path: string, init?: RequestInit) => Promise<Response>,
  terminalId: string,
  file: File,
  signal?: AbortSignal,
): Promise<UploadedTerminalPasteImage> {
  if (file.size > MAX_TERMINAL_IMAGE_PASTE_BYTES) {
    throw new Error('image_too_large')
  }
  const routePath = `/terminals/${encodeURIComponent(terminalId)}/paste-image`
  const res = await fetchRoute(routePath, {
    method: 'POST',
    headers: {
      'content-type': file.type || 'application/octet-stream',
    },
    body: file,
    ...(signal !== undefined ? { signal } : {}),
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const payload = (await res.json()) as { error?: { message?: unknown; code?: unknown }; message?: unknown }
      const msg =
        typeof payload?.error?.message === 'string'
          ? payload.error.message
          : typeof payload?.message === 'string'
            ? payload.message
            : ''
      if (msg.length > 0) detail = msg
    } catch {
      // Fall back to HTTP status string.
    }
    throw new Error(detail)
  }
  const data = (await res.json()) as Partial<UploadedTerminalPasteImage>
  if (typeof data.path !== 'string' || data.path.trim().length === 0) {
    throw new Error('Server returned an invalid image path')
  }
  return {
    path: data.path,
    filename: typeof data.filename === 'string' ? data.filename : file.name || 'image.png',
    mime: typeof data.mime === 'string' ? data.mime : file.type || 'image/png',
    size: typeof data.size === 'number' ? data.size : file.size,
    restricted: data.restricted === true,
  }
}

// ---------------------------------------------------------------------------
// Universal Clipboard Helpers (with HTTP LAN focus-preserving fallback)
// ---------------------------------------------------------------------------

/**
 * Copies text via `navigator.clipboard.writeText` when in a secure context, falling back
 * to an offscreen `<textarea>` + `document.execCommand('copy')` while saving and restoring
 * `document.activeElement` so the terminal helper textarea never loses keyboard focus.
 */
export async function copyTextPreservingFocus(text: string): Promise<boolean> {
  if (!text) return false

  const isSecure = typeof window === 'undefined' ? true : window.isSecureContext !== false
  if (
    isSecure &&
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Fall through to execCommand fallback
    }
  }

  if (typeof document === 'undefined' || !document.body) return false

  const previousActive = document.activeElement as HTMLElement | null
  const textArea = document.createElement('textarea')
  textArea.value = text
  textArea.setAttribute('readonly', '')
  textArea.style.position = 'fixed'
  textArea.style.top = '-9999px'
  textArea.style.left = '-9999px'
  textArea.style.opacity = '0'

  let ok = false
  try {
    document.body.appendChild(textArea)
    textArea.focus()
    textArea.select()
    ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
  } catch {
    ok = false
  } finally {
    if (textArea.parentNode) {
      textArea.parentNode.removeChild(textArea)
    }
    if (previousActive && previousActive.isConnected && typeof previousActive.focus === 'function') {
      try {
        previousActive.focus({ preventScroll: true })
      } catch {
        try {
          previousActive.focus()
        } catch {
          /* ignore */
        }
      }
    }
  }

  return ok
}

export type ClipboardReadResult =
  | { text: string }
  | { error: 'insecure' | 'denied' | 'empty' }

export type ClipboardContentResult =
  | { kind: 'images'; files: File[] }
  | { kind: 'text'; text: string }
  | { kind: 'error'; error: 'insecure' | 'denied' | 'empty' }

export async function readClipboardText(): Promise<ClipboardReadResult> {
  if (
    typeof navigator === 'undefined' ||
    typeof window === 'undefined' ||
    !navigator.clipboard ||
    typeof navigator.clipboard.readText !== 'function' ||
    window.isSecureContext === false
  ) {
    return { error: 'insecure' }
  }
  try {
    const text = await navigator.clipboard.readText()
    return text.length > 0 ? { text } : { error: 'empty' }
  } catch {
    return { error: 'denied' }
  }
}

/**
 * Reads clipboard content in a secure context with image support (`navigator.clipboard.read()`):
 * prefers substantive `text/plain` over companion preview images (same rich-text guard as native
 * `paste`), returns raster `File[]` when the clipboard holds screenshot/image data, and gracefully
 * falls back to `readClipboardText()` when `clipboard.read()` is unavailable or restricted.
 */
export async function readClipboardContent(): Promise<ClipboardContentResult> {
  if (
    typeof navigator === 'undefined' ||
    typeof window === 'undefined' ||
    !navigator.clipboard ||
    window.isSecureContext === false
  ) {
    return { kind: 'error', error: 'insecure' }
  }

  if (typeof navigator.clipboard.read === 'function') {
    try {
      const items = await navigator.clipboard.read()
      const textParts: string[] = []
      const imageFiles: File[] = []
      let idx = 0
      for (const item of items) {
        const types = Array.isArray(item.types) ? item.types : []
        if (types.includes('text/plain')) {
          const textBlob = await item.getType('text/plain')
          const rawText = await textBlob.text()
          if (rawText.length > 0) textParts.push(rawText)
        }
        const imageMime = types.find((type) =>
          Object.prototype.hasOwnProperty.call(SUPPORTED_PASTE_IMAGE_MIME_TO_EXT, type.toLowerCase()),
        )
        if (imageMime !== undefined) {
          const normalizedMime = imageMime.toLowerCase()
          const ext = SUPPORTED_PASTE_IMAGE_MIME_TO_EXT[normalizedMime] ?? 'png'
          const blob = await item.getType(imageMime)
          const file =
            typeof File === 'function'
              ? new File([blob], `clipboard-${idx + 1}.${ext}`, { type: normalizedMime })
              : (Object.assign(blob, {
                  name: `clipboard-${idx + 1}.${ext}`,
                  lastModified: Date.now(),
                }) as File)
          imageFiles.push(file)
          idx += 1
        }
      }
      const joinedText = textParts.join('\n')
      if (joinedText.length > 0 && (imageFiles.length === 0 || !isPlainTextOnlyImageFilenames(joinedText, imageFiles))) {
        return { kind: 'text', text: joinedText }
      }
      if (imageFiles.length > 0) {
        return { kind: 'images', files: imageFiles }
      }
      return { kind: 'error', error: 'empty' }
    } catch {
      // Some browsers restrict `clipboard.read()` while allowing `readText()`; fall through below.
    }
  }

  const fallback = await readClipboardText()
  if ('text' in fallback) {
    return { kind: 'text', text: fallback.text }
  }
  return { kind: 'error', error: fallback.error }
}

// ---------------------------------------------------------------------------
// OSC 52 Write-Only Decoder (1 MiB cap, rejects '?' read queries)
// ---------------------------------------------------------------------------

export function decodeOsc52Payload(data: string): string | null {
  const sepIdx = data.indexOf(';')
  if (sepIdx < 0) return null
  const payload = data.slice(sepIdx + 1).trim()
  if (payload === '' || payload === '?') return null

  const clean = payload.replace(/\s+/g, '')
  if (clean.length === 0) return null
  // Fast upper-bound byte estimate before decoding
  const estimatedBytes = Math.floor((clean.length * 3) / 4)
  if (estimatedBytes > OSC52_MAX_BYTES + 4) return null

  try {
    let bytes: Uint8Array
    if (typeof atob === 'function') {
      const binary = atob(clean)
      if (binary.length > OSC52_MAX_BYTES) return null
      bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i)
      }
    } else {
      const buf = Buffer.from(clean, 'base64')
      if (buf.byteLength > OSC52_MAX_BYTES) return null
      bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    if (bytes.byteLength === 0 || bytes.byteLength > OSC52_MAX_BYTES) return null
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// OSC 9 / 777 / 99 Notification Parsers & Rate-Limited Dispatcher
// ---------------------------------------------------------------------------

export interface TerminalNotificationPayload {
  title: string
  body: string
}

export function parseOsc9Notification(
  data: string,
  defaultTitle: string,
): TerminalNotificationPayload | null {
  const trimmed = data.trim()
  if (trimmed === '' || /^4(?:;|$)/.test(trimmed)) return null // Ignore OSC 9;4 progress bars
  const colonIdx = trimmed.indexOf(': ')
  if (colonIdx > 0) {
    const title = trimmed.slice(0, colonIdx).trim()
    const body = trimmed.slice(colonIdx + 2).trim()
    if (title !== '' && body !== '') return { title, body }
  }
  return { title: defaultTitle, body: trimmed }
}

export function parseOsc777Notification(
  data: string,
  defaultTitle: string,
): TerminalNotificationPayload | null {
  const trimmed = data.trim()
  if (trimmed === '') return null
  const parts = trimmed.split(';')
  if (parts[0] === 'notify') {
    const title = parts[1]?.trim() || defaultTitle
    const body = parts.slice(2).join(';').trim()
    return { title, body }
  }
  if (parts.length >= 2) {
    const title = parts[0]?.trim() || defaultTitle
    const body = parts.slice(1).join(';').trim()
    return { title, body }
  }
  return { title: defaultTitle, body: trimmed }
}

export function parseOsc99Notification(
  data: string,
  defaultTitle: string,
): TerminalNotificationPayload | null {
  const trimmed = data.trim()
  if (trimmed === '') return null
  const sepIdx = data.indexOf(';')
  if (sepIdx < 0) {
    return { title: defaultTitle, body: trimmed }
  }
  const metaPart = data.slice(0, sepIdx)
  const body = data.slice(sepIdx + 1).trim()
  let title = defaultTitle
  for (const item of metaPart.split(':')) {
    if (item.startsWith('t=')) {
      const raw = item.slice(2)
      try {
        title = decodeURIComponent(raw) || defaultTitle
      } catch {
        title = raw || defaultTitle
      }
    }
  }
  if (body === '' && title === defaultTitle) return null
  return { title, body }
}

const NOTIFY_RATE_LIMIT_MS = 1000
const NOTIFY_DEDUP_MS = 3000
let lastNotifiedAt = 0
const recentNotifiedKeys = new Map<string, number>()

export function isDesktopNotificationSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    window.isSecureContext !== false
  )
}

export function dispatchDesktopNotification(options: {
  enabled: boolean
  terminalTitle: string
  title: string
  body: string
  isForegroundFocused: boolean
  onSelect?: () => void
}): boolean {
  if (!options.enabled || options.isForegroundFocused) return false
  if (!isDesktopNotificationSupported()) return false
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false

  const now = Date.now()
  const key = `${options.terminalTitle}:::${options.title}:::${options.body}`
  if (recentNotifiedKeys.size > 50) {
    for (const [k, ts] of recentNotifiedKeys.entries()) {
      if (now - ts > NOTIFY_DEDUP_MS) recentNotifiedKeys.delete(k)
    }
  }
  const prev = recentNotifiedKeys.get(key)
  if (prev !== undefined && now - prev < NOTIFY_DEDUP_MS) return false
  if (now - lastNotifiedAt < NOTIFY_RATE_LIMIT_MS) return false

  recentNotifiedKeys.set(key, now)
  lastNotifiedAt = now

  try {
    const n = new Notification(`[${options.terminalTitle}] ${options.title}`, {
      body: options.body,
      tag: key,
    })
    n.onclick = () => {
      if (typeof window !== 'undefined') window.focus()
      options.onSelect?.()
      n.close()
    }
    return true
  } catch {
    return false
  }
}

export function resetNotificationThrottleForTest(): void {
  lastNotifiedAt = 0
  recentNotifiedKeys.clear()
}

// ---------------------------------------------------------------------------
// Copy-on-Select (>4px drag or double/triple click) & Headless Right-Click Copy
// ---------------------------------------------------------------------------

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

  let downX = 0
  let downY = 0
  let pointerDown = false
  let lastClickTime = 0
  let lastClickX = 0
  let lastClickY = 0
  let clickStreak = 0
  let lastAutoCopied = ''

  const onPointerDown = (e: MouseEvent): void => {
    if ('pointerType' in e && (e as PointerEvent).pointerType === 'touch') return
    if (e.button !== 0) return
    pointerDown = true
    downX = e.clientX
    downY = e.clientY

    const now = Date.now()
    const nearPrev = Math.hypot(e.clientX - lastClickX, e.clientY - lastClickY) <= 6
    if (now - lastClickTime <= 450 && nearPrev) {
      clickStreak += 1
    } else {
      clickStreak = 1
    }
    lastClickTime = now
    lastClickX = e.clientX
    lastClickY = e.clientY

    const term = getTerminal()
    if (term && !term.hasSelection()) {
      lastAutoCopied = ''
    }
  }

  const onPointerUp = (e: MouseEvent): void => {
    if ('pointerType' in e && (e as PointerEvent).pointerType === 'touch') return
    if (!pointerDown || e.button !== 0) return
    pointerDown = false
    if (!isEnabled()) return

    const moved = Math.hypot(e.clientX - downX, e.clientY - downY)
    const isMultiClick = (typeof e.detail === 'number' && e.detail >= 2) || clickStreak >= 2
    if (moved <= COPY_ON_SELECT_DRAG_THRESHOLD_PX && !isMultiClick) return

    const term = getTerminal()
    if (!term || typeof term.getSelection !== 'function') return
    const selection = term.getSelection()
    if (!selection || selection === lastAutoCopied) return

    lastAutoCopied = selection
    void copyFn(selection).then((ok) => {
      if (ok) onCopied?.(selection)
    })
  }

  const downEvent = typeof PointerEvent !== 'undefined' ? 'pointerdown' : 'mousedown'
  const upEvent = typeof PointerEvent !== 'undefined' ? 'pointerup' : 'mouseup'

  container.addEventListener(downEvent, onPointerDown as EventListener)
  container.addEventListener(upEvent, onPointerUp as EventListener)

  return () => {
    container.removeEventListener(downEvent, onPointerDown as EventListener)
    container.removeEventListener(upEvent, onPointerUp as EventListener)
  }
}

export interface CanvasRightClickCopyOptions {
  container: HTMLElement
  getTerminal: () => Terminal | null
  onCopied?: (text: string) => void
  copyImpl?: (text: string) => Promise<boolean>
}

/**
 * Headless right-click behavior strictly inside the xterm canvas:
 * - When text is selected: preventDefault, copy selection, and clear selection (ZERO custom menu).
 * - When nothing is selected: leave native browser context menu / paste completely intact.
 */
export function attachCanvasRightClickCopy(options: CanvasRightClickCopyOptions): () => void {
  const { container, getTerminal, onCopied } = options
  const copyFn = options.copyImpl ?? copyTextPreservingFocus

  const onContextMenu = (e: MouseEvent): void => {
    const term = getTerminal()
    if (!term || typeof term.hasSelection !== 'function' || !term.hasSelection()) {
      return
    }
    const selection = term.getSelection()
    if (!selection) return
    e.preventDefault()
    term.clearSelection()
    void copyFn(selection).then((ok) => {
      if (ok) onCopied?.(selection)
    })
  }

  container.addEventListener('contextmenu', onContextMenu)
  return () => {
    container.removeEventListener('contextmenu', onContextMenu)
  }
}

// ---------------------------------------------------------------------------
// Smart Terminal Key Event Handler (xterm `attachCustomKeyEventHandler`)
// ---------------------------------------------------------------------------

export type TerminalZoomDirection = 'in' | 'out' | 'reset'

/** Returns true on macOS/iPadOS where `Cmd` (`metaKey`) is completely separate from POSIX `Ctrl`. */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = (navigator.platform ?? '').toLowerCase()
  const ua = (navigator.userAgent ?? '').toLowerCase()
  return platform.includes('mac') || ua.includes('macintosh') || ua.includes('mac os x')
}

export function formatTerminalShortcut(
  macChord: string,
  nonMacChord: string,
  isMac: boolean = isMacPlatform(),
): string {
  return isMac ? macChord : nonMacChord
}

export interface TerminalKeyHandlerOptions {
  getTerminal: () => Terminal | null
  isMac?: boolean
  onCopied?: (text: string) => void
  onPaste?: (text: string) => void
  onPasteImages?: (files: File[]) => void
  onPasteError?: (reason: 'insecure' | 'denied' | 'empty') => void
  onAgentCtrlVInsecureHint?: () => void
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

export function createTerminalKeyEventHandler(
  options: TerminalKeyHandlerOptions,
): (event: KeyboardEvent) => boolean {
  const copyFn = options.copyImpl ?? copyTextPreservingFocus
  const readFn = options.readClipboardImpl ?? readClipboardText
  const readContentFn = options.readClipboardContentImpl ?? readClipboardContent
  const resolveIsMac = (): boolean => options.isMac ?? isMacPlatform()

  return (e: KeyboardEvent): boolean => {
    if (e.type !== 'keydown') return true

    const lowerKey = e.key.toLowerCase()
    const isMac = resolveIsMac()
    const mod = e.ctrlKey || e.metaKey
    // On macOS, Cmd (metaKey) is separate from POSIX Ctrl, so Ctrl+F / Ctrl+K / Ctrl+- ALWAYS go to PTY.
    // On Linux/Windows, require Ctrl+Shift for search/zoom/panels so raw Ctrl+F / Ctrl+- / Ctrl+K reach PTY.
    const isUiPrimary = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
    const isUiShiftChord = isUiPrimary && e.shiftKey && !e.altKey

    // 1. Host global command pass-throughs (never leak into PTY):
    //    - macOS Cmd+K -> Host Omnibox (Ctrl+K stays in PTY for readline kill-line!)
    //    - Mod+Alt+T -> New Terminal command
    //    - Mod+Shift+A -> Jump to Next Attention Terminal command
    if (isMac && isUiPrimary && !e.shiftKey && !e.altKey && lowerKey === 'k') {
      return false
    }
    if (isUiPrimary && e.altKey && !e.shiftKey && lowerKey === 't') {
      return false
    }
    if (isUiShiftChord && lowerKey === 'a') {
      return false
    }

    // 2. In-terminal Search: Cmd+F / Cmd+Shift+F on macOS, Ctrl+Shift+F on Linux/Windows
    if (
      options.onOpenSearch !== undefined &&
      !e.altKey &&
      lowerKey === 'f' &&
      ((isMac && isUiPrimary) || (!isMac && isUiShiftChord))
    ) {
      e.preventDefault()
      e.stopPropagation()
      options.onOpenSearch()
      return false
    }

    // 3. Font zoom: Cmd+= / Cmd+- / Cmd+0 on macOS; Ctrl+Shift+= / Ctrl+Shift+- / Ctrl+Shift+0 on Linux/Windows
    if (
      options.onZoom !== undefined &&
      !e.altKey &&
      ((isMac && isUiPrimary) || (!isMac && isUiShiftChord))
    ) {
      if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        e.stopPropagation()
        options.onZoom('in')
        return false
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        e.stopPropagation()
        options.onZoom('out')
        return false
      }
      if (e.key === '0' || e.code === 'Digit0') {
        e.preventDefault()
        e.stopPropagation()
        options.onZoom('reset')
        return false
      }
    }

    // 4. Terminal workspace UI chords (Shift+primary, zero browser/PTY conflicts):
    //    - Cmd/Ctrl+Shift+E -> Toggle Quick Input SendBox
    //    - Cmd/Ctrl+Shift+M -> Open Desktop Shortcut Macro palette
    //    - Cmd/Ctrl+Shift+L -> Authoritative tmux clear screen & scrollback
    if (isUiShiftChord && lowerKey === 'e' && options.onToggleSendBox !== undefined) {
      e.preventDefault()
      e.stopPropagation()
      options.onToggleSendBox()
      return false
    }
    if (isUiShiftChord && lowerKey === 'm' && options.onOpenShortcuts !== undefined) {
      e.preventDefault()
      e.stopPropagation()
      options.onOpenShortcuts()
      return false
    }
    if (isUiShiftChord && lowerKey === 'l' && options.onClearTerminal !== undefined) {
      e.preventDefault()
      e.stopPropagation()
      options.onClearTerminal()
      return false
    }

    const term = options.getTerminal()

    // 5. Explicit Copy (Ctrl/Cmd+Shift+C)
    if (mod && e.shiftKey && !e.altKey && lowerKey === 'c') {
      e.preventDefault()
      if (term && term.hasSelection()) {
        const selection = term.getSelection()
        if (selection) {
          term.clearSelection()
          void copyFn(selection).then((ok) => {
            if (ok) options.onCopied?.(selection)
          })
        }
      }
      return false
    }

    // 6. Explicit Paste (Ctrl/Cmd+Shift+V): supports images + text when `onPasteImages` is wired
    if (mod && e.shiftKey && !e.altKey && lowerKey === 'v') {
      e.preventDefault()
      if (options.onPasteImages !== undefined && options.readClipboardImpl === undefined) {
        void readContentFn().then((res) => {
          if (res.kind === 'images') {
            options.onPasteImages?.(res.files)
          } else if (res.kind === 'text') {
            if (options.onPaste) {
              options.onPaste(res.text)
            } else {
              term?.paste(res.text)
            }
          } else {
            options.onPasteError?.(res.error)
          }
        })
      } else {
        void readFn().then((res) => {
          if ('text' in res) {
            if (options.onPaste) {
              options.onPaste(res.text)
            } else {
              term?.paste(res.text)
            }
          } else {
            options.onPasteError?.(res.error)
          }
        })
      }
      return false
    }

    // 7. Smart Ctrl/Cmd+C: copy if selection exists; otherwise let SIGINT (\x03) pass through
    if (mod && !e.shiftKey && !e.altKey && lowerKey === 'c') {
      if (term && term.hasSelection()) {
        const selection = term.getSelection()
        if (selection) {
          e.preventDefault()
          term.clearSelection()
          void copyFn(selection).then((ok) => {
            if (ok) options.onCopied?.(selection)
          })
          return false
        }
      }
    }

    // 8. Agent CLI Ctrl+V image/text paste routing (preserves raw `\x16` in `shell` for vim/readline):
    //    - On Windows/Linux: return `false` WITHOUT `preventDefault()` so xterm skips `\x16` and the
    //      browser natively fires `paste` (works even over plain HTTP LAN with zero permission prompt).
    //    - On macOS: `Ctrl+V` never triggers browser `paste`, so read clipboard via Clipboard API
    //      (or prompt to use Cmd+V / drag-and-drop on insecure HTTP LAN).
    if (
      options.onPasteImages !== undefined &&
      options.isAgentTerminal?.() === true &&
      e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !e.altKey &&
      lowerKey === 'v'
    ) {
      if (!isMac) {
        return false
      }
      e.preventDefault()
      void readContentFn().then((res) => {
        if (res.kind === 'images') {
          options.onPasteImages?.(res.files)
        } else if (res.kind === 'text') {
          if (options.onPaste) {
            options.onPaste(res.text)
          } else {
            term?.paste(res.text)
          }
        } else if (res.error === 'insecure') {
          if (options.onAgentCtrlVInsecureHint) {
            options.onAgentCtrlVInsecureHint()
          } else {
            options.onPasteError?.('insecure')
          }
        } else if (res.error === 'denied') {
          options.onPasteError?.('denied')
        }
      })
      return false
    }

    return true
  }
}

// ---------------------------------------------------------------------------
// Multi-Line Soft-Wrapped URL Extractor & Custom xterm `ILinkProvider`
// ---------------------------------------------------------------------------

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

const CJK_PUNCTUATION =
  '\\u3000-\\u303f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65\\u2018-\\u201f\\u2026'
const TRAILING_PUNCT_RE = new RegExp(`[.,;:!?~^|\\\\<>"'\`${CJK_PUNCTUATION}]$`)
const URL_SCAN_RE = /(?:https?|wss?):\/\/[^\s"'<>`]+/gi
const VALID_URL_CONT_RE = /^[a-zA-Z0-9\-._~:/?#[\]@!$&'()*+,;%={}|^\\]+$/

const SHELL_PROMPT_RES: readonly RegExp[] = [
  /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+[:~/#$%>]/,
  /^(?:bash|zsh|sh|fish|ash|dash)(?:-[\d.]+)?[$#%>]$/i,
  /^\[[^\]]+@[^\]]+\][$#%>]?$/,
  /^[~/]?[$#%>]+$/,
]

export function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '0.0.0.0' || lower === '::1' || lower === '[::1]'
}

export function stripUrlWrappingAndPunctuation(rawUrl: string): string {
  let cleaned = rawUrl.trim()
  while (cleaned.length > 0 && /^[<>"'`([{]/.test(cleaned)) {
    cleaned = cleaned.slice(1)
  }

  while (cleaned.length > 0) {
    if (TRAILING_PUNCT_RE.test(cleaned)) {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    const last = cleaned[cleaned.length - 1]
    if (last === ')' && countChar(cleaned, ')') > countChar(cleaned, '(')) {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    if (last === ']' && countChar(cleaned, ']') > countChar(cleaned, '[')) {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    if (last === '}' && countChar(cleaned, '}') > countChar(cleaned, '{')) {
      cleaned = cleaned.slice(0, -1)
      continue
    }
    break
  }

  return cleaned
}

function countChar(str: string, ch: string): number {
  let n = 0
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ch) n += 1
  }
  return n
}

function parseValidatedTerminalUrl(raw: string, lineIndex: number): ExtractedTerminalUrl | null {
  const cleaned = stripUrlWrappingAndPunctuation(raw)
  if (!cleaned) return null
  try {
    const parsed = new URL(cleaned)
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'ws:' &&
      parsed.protocol !== 'wss:'
    ) {
      return null
    }
    if (!parsed.hostname) return null
    const isLocalhost = isLocalhostHostname(parsed.hostname)
    let port: number | undefined
    if (parsed.port !== '') {
      const n = Number(parsed.port)
      if (Number.isSafeInteger(n) && n >= 1 && n <= 65535) port = n
    } else if (isLocalhost) {
      port = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80
    }
    return {
      url: cleaned,
      protocol: parsed.protocol,
      host: parsed.host,
      hostname: parsed.hostname,
      path: `${parsed.pathname}${parsed.search}${parsed.hash}`,
      lineIndex,
      isLocalhost,
      ...(port !== undefined ? { port } : {}),
    }
  } catch {
    return null
  }
}

function isHardWrappedUrlContinuation(trimmed: string, prevUrl: string): boolean {
  if (trimmed === '' || /^(?:https?|wss?):\/\//i.test(trimmed)) return false
  if (SHELL_PROMPT_RES.some((re) => re.test(trimmed))) return false
  if (/^[=&?/#%]/.test(trimmed)) return true
  if (!/\s/.test(trimmed)) {
    if (/[:$#>]$/.test(trimmed) && !/[=&?/%]/.test(trimmed)) return false
    return VALID_URL_CONT_RE.test(trimmed)
  }
  const firstToken = trimmed.split(/\s+/)[0] ?? ''
  if (/^[=&?/#%]/.test(firstToken)) return true
  const stripped = stripUrlWrappingAndPunctuation(firstToken)
  if (stripped === '') return false
  if (/^[a-zA-Z0-9_\-.~%]+=/.test(stripped) && VALID_URL_CONT_RE.test(stripped)) return true
  const prevLast = prevUrl.trim().slice(-1)
  if (/[?&=/#%_~-]/.test(prevLast) && VALID_URL_CONT_RE.test(stripped)) return true
  return false
}

export function extractTerminalUrlsFromLogicalLines(
  logicalLines: ReadonlyArray<{ text: string; startRow: number }>,
): ExtractedTerminalUrl[] {
  const byUrl = new Map<string, ExtractedTerminalUrl>()

  const commit = (raw: string, lineIndex: number): void => {
    const parsed = parseValidatedTerminalUrl(raw, lineIndex)
    if (!parsed) return
    // Re-insert so newer occurrences overwrite older ones and move to newest position
    byUrl.delete(parsed.url)
    byUrl.set(parsed.url, parsed)
  }

  let inUrl = false
  let currentUrl = ''
  let currentStartRow = 0

  const scanLine = (lineText: string, row: number): void => {
    URL_SCAN_RE.lastIndex = 0
    const matches = Array.from(lineText.matchAll(URL_SCAN_RE))
    for (let i = 0; i < matches.length; i += 1) {
      const m = matches[i]!
      const matchStr = m[0]
      const matchIdx = m.index ?? 0
      const isLast = i === matches.length - 1
      const after = lineText.slice(matchIdx + matchStr.length).trim()
      const endsWithTerminator = /[.,;:!?)]}$/.test(matchStr)
      if (isLast && after.length === 0 && !endsWithTerminator) {
        inUrl = true
        currentUrl = matchStr
        currentStartRow = row
      } else {
        commit(matchStr, row)
      }
    }
  }

  for (const item of logicalLines) {
    const trimmed = item.text.trim()
    if (inUrl) {
      if (trimmed === '') {
        commit(currentUrl, currentStartRow)
        inUrl = false
        currentUrl = ''
        continue
      }
      if (isHardWrappedUrlContinuation(trimmed, currentUrl)) {
        if (!/\s/.test(trimmed)) {
          currentUrl += trimmed
          continue
        }
        const firstToken = trimmed.split(/\s+/)[0] ?? ''
        currentUrl += firstToken
        commit(currentUrl, currentStartRow)
        inUrl = false
        currentUrl = ''
        const rest = trimmed.slice(firstToken.length).trim()
        if (rest !== '') scanLine(rest, item.startRow)
        continue
      }
      commit(currentUrl, currentStartRow)
      inUrl = false
      currentUrl = ''
    }
    scanLine(item.text, item.startRow)
  }

  if (inUrl && currentUrl !== '') {
    commit(currentUrl, currentStartRow)
  }

  // Return newest-first
  return Array.from(byUrl.values()).reverse()
}

/**
 * Walks an xterm.js active buffer stitching soft-wrapped lines (`line.isWrapped`),
 * trimming trailing punctuation, deduplicating newest-first, and tagging localhost URLs with port.
 */
export function extractTerminalUrls(
  term: Pick<Terminal, 'buffer'> | null | undefined,
  maxLines = 4000,
): ExtractedTerminalUrl[] {
  const buf = term?.buffer?.active
  if (!buf) return []

  const total = buf.length
  const start = Math.max(0, total - maxLines)
  const logicalLines: Array<{ text: string; startRow: number }> = []

  let currentText = ''
  let currentStartRow = start
  let hasLine = false

  for (let i = start; i < total; i += 1) {
    const line = buf.getLine(i)
    if (!line) continue
    const text = line.translateToString(true)
    if (line.isWrapped && hasLine) {
      currentText += text
    } else {
      if (hasLine) {
        logicalLines.push({ text: currentText, startRow: currentStartRow })
      }
      currentText = text
      currentStartRow = i
      hasLine = true
    }
  }
  if (hasLine) {
    logicalLines.push({ text: currentText, startRow: currentStartRow })
  }

  return extractTerminalUrlsFromLogicalLines(logicalLines)
}

export function openSafeExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (typeof window === 'undefined' || typeof window.open !== 'function') return false
    window.open(parsed.toString(), '_blank', 'noopener,noreferrer')
    return true
  } catch {
    return false
  }
}

/**
 * Custom xterm `ILinkProvider` supporting soft-wrapped multi-line URLs:
 * - Clickable with Ctrl/Cmd+Click (`event.ctrlKey || event.metaKey`)
 * - Hover underline decoration
 * - Suppressed while an active text selection exists in the terminal
 */
export function createWrappedUrlLinkProvider(
  term: Terminal,
  options?: { onOpenUrl?: (url: string) => void },
): ILinkProvider {
  const openUrl = options?.onOpenUrl ?? ((url: string) => void openSafeExternalUrl(url))

  return {
    provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
      const buf = term.buffer?.active
      if (!buf) {
        callback(undefined)
        return
      }

      const row0 = bufferLineNumber - 1
      if (row0 < 0 || row0 >= buf.length) {
        callback(undefined)
        return
      }

      // Walk backward to the start of the wrapped logical line
      let startRow = row0
      while (startRow > 0 && buf.getLine(startRow)?.isWrapped) {
        startRow -= 1
      }

      // Walk forward to the end of the wrapped logical line
      let endRow = row0
      while (endRow + 1 < buf.length && buf.getLine(endRow + 1)?.isWrapped) {
        endRow += 1
      }

      // Stitch physical rows while tracking each row's exact character span
      const segments: Array<{ row1Based: number; startOffset: number; length: number }> = []
      let combined = ''
      for (let r = startRow; r <= endRow; r += 1) {
        const line = buf.getLine(r)
        if (!line) continue
        const trimRight = r === endRow
        const piece = line.translateToString(trimRight)
        segments.push({
          row1Based: r + 1,
          startOffset: combined.length,
          length: piece.length,
        })
        combined += piece
      }

      if (combined === '') {
        callback(undefined)
        return
      }

      const offsetToBufferPos = (charOffset: number): { x: number; y: number } => {
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!
          const segEnd = seg.startOffset + seg.length
          if (charOffset < segEnd || i === segments.length - 1) {
            return {
              x: Math.max(1, charOffset - seg.startOffset + 1),
              y: seg.row1Based,
            }
          }
        }
        return { x: 1, y: bufferLineNumber }
      }

      URL_SCAN_RE.lastIndex = 0
      const links: ILink[] = []
      let match: RegExpExecArray | null
      while ((match = URL_SCAN_RE.exec(combined)) !== null) {
        const raw = match[0]
        const cleaned = stripUrlWrappingAndPunctuation(raw)
        if (!cleaned) continue
        const parsed = parseValidatedTerminalUrl(cleaned, startRow)
        if (!parsed) continue

        const leadingTrim = raw.indexOf(cleaned)
        const startOffset = match.index + (leadingTrim >= 0 ? leadingTrim : 0)
        const endOffset = startOffset + cleaned.length - 1
        const startPos = offsetToBufferPos(startOffset)
        const endPos = offsetToBufferPos(endOffset)

        // Only emit links that intersect the requested bufferLineNumber
        if (bufferLineNumber < startPos.y || bufferLineNumber > endPos.y) continue

        const range: IBufferRange = {
          start: startPos,
          end: endPos,
        }

        links.push({
          range,
          text: parsed.url,
          decorations: {
            pointerCursor: true,
            underline: true,
          },
          activate: (event: MouseEvent, text: string) => {
            if (typeof term.hasSelection === 'function' && term.hasSelection()) {
              return
            }
            if (!event.ctrlKey && !event.metaKey) {
              return
            }
            openUrl(text)
          },
        })
      }

      callback(links.length > 0 ? links : undefined)
    },
  }
}
