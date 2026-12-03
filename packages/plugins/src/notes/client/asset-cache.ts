/**
 * Client-side authenticated Vault attachment cache, relative `assets/` path
 * resolution, Markdown attachment-link extraction, and authenticated download
 * helper for `builtin:notes`.
 *
 * Security & lifecycle invariants:
 * - Strict `assets/`-only boundary: paths outside `assets/`, hidden segments,
 *   traversals, backslashes, NUL/control characters, URI schemes, and `.md`
 *   files always resolve to `null`.
 * - Ref-counted `blob:` URL cache (`retain` / `release`) with bounded idle LRU
 *   eviction (default max 32 idle entries) + `disposeAll()` on screen unmount:
 *   prevents broken images across Read -> Edit switches while guaranteeing zero
 *   unrevoked Blob URL leaks.
 * - Pure TypeScript module (zero React/JSX, SSR-safe, Fast Refresh friendly).
 */

export interface UploadedVaultAsset {
  path: string
  name: string
  mime: string
  inlineSafe: boolean
  size: number
  sha256: string
  modifiedAt: number
  relativePath?: string
  markdownLink?: string
}

export interface NoteAssetLink {
  /** Normalized Vault-relative POSIX path strictly under `assets/`. */
  assetPath: string
  /** Display filename basename. */
  name: string
  /** Original Markdown href as written in the note. */
  rawHref: string
  /** Whether the reference was written with image syntax (`![...](...)`). */
  isImage: boolean
}

export interface AcquiredAssetBlob {
  url: string
  mime: string
  release: () => void
}

export type PluginRouteFetcher = (path: string, init?: RequestInit) => Promise<Response>

export interface VaultAssetBlobCacheOptions {
  maxIdleEntries?: number
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
}

const DEFAULT_MAX_IDLE_ENTRIES = 32
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const MARKDOWN_EXT_RE = /\.md$/i

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Resolve a Markdown link/image `href` relative to `currentNotePath` into a
 * normalized Vault-relative POSIX path strictly under `assets/` (non-`.md`),
 * or return `null` for external, escaping, hidden, `.md`, or non-`assets/` paths.
 */
export function resolveRelativeAssetPath(currentNotePath: string, rawHref: string): string | null {
  const trimmed = rawHref.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('/')) return null
  if (URI_SCHEME_RE.test(trimmed)) return null

  const cleanHref = trimmed.split('#')[0]!.split('?')[0]!
  if (cleanHref === '') return null

  let decoded: string
  try {
    decoded = decodeURIComponent(cleanHref)
  } catch {
    return null
  }

  if (
    decoded === '' ||
    decoded.startsWith('/') ||
    decoded.includes('\\') ||
    hasControlChar(decoded)
  ) {
    return null
  }

  const baseSegments = currentNotePath.split('/').slice(0, -1)
  const relSegments = decoded.split('/')
  const resolved: string[] = [...baseSegments]

  for (const seg of relSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    if (seg.startsWith('.')) return null
    resolved.push(seg)
  }

  if (resolved.length < 2) return null
  if (resolved[0] !== 'assets') return null

  const finalPath = resolved.join('/')
  if (MARKDOWN_EXT_RE.test(finalPath)) return null
  return finalPath
}

function stripMarkdownDestinationTitle(rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>')
    if (closeIdx > 1) return trimmed.slice(1, closeIdx).trim()
  }
  const spaceIdx = trimmed.search(/\s/)
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
}

/**
 * Strip fenced code blocks and inline code spans before scanning Markdown links
 * so code examples never trigger spurious entries in the reader Attachments strip.
 */
function stripCodeRegions(markdown: string): string {
  const lines = markdown.split('\n')
  const kept: string[] = []
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0

  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]*(?:>[ \t]?)*/, '')
    if (activeFenceChar !== null) {
      const closeRe =
        activeFenceChar === '`'
          ? new RegExp(`^[ \\t]{0,3}\`{${activeFenceLen},}[ \\t]*$`)
          : new RegExp(`^[ \\t]{0,3}~{${activeFenceLen},}[ \\t]*$`)
      if (closeRe.test(trimmed)) {
        activeFenceChar = null
        activeFenceLen = 0
      }
      continue
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed)
    if (openMatch !== null) {
      const marker = openMatch[1]!
      const rest = openMatch[2] ?? ''
      const char = marker[0] as '`' | '~'
      if (char === '~' || !rest.includes('`')) {
        activeFenceChar = char
        activeFenceLen = marker.length
        continue
      }
    }
    // Remove simple inline code spans on non-fenced lines.
    kept.push(line.replace(/`+[^`]*`+/g, ''))
  }
  return kept.join('\n')
}

/**
 * Extract unique Vault `assets/...` references from a Markdown note body,
 * preserving first-seen order for rendering the reader Attachments strip.
 */
export function extractNoteAssetLinks(currentNotePath: string, markdown: string): NoteAssetLink[] {
  if (currentNotePath === '' || markdown === '') return []
  const cleaned = stripCodeRegions(markdown)
  const links: NoteAssetLink[] = []
  const seen = new Set<string>()

  // Matches `[label](target)` and `![alt](target)`, allowing `<...>` or balanced single-level parens.
  const re = /(!)?\[(?:\\.|[^\]\\])*\]\((<[^>\n]+>|(?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(cleaned)) !== null) {
    const isImage = match[1] === '!'
    const rawTarget = stripMarkdownDestinationTitle(match[2] ?? '')
    if (rawTarget === '') continue
    const assetPath = resolveRelativeAssetPath(currentNotePath, rawTarget)
    if (assetPath === null || seen.has(assetPath)) continue
    seen.add(assetPath)
    const name = assetPath.split('/').at(-1) ?? assetPath
    links.push({
      assetPath,
      name,
      rawHref: rawTarget,
      isImage,
    })
  }
  return links
}

function isPreviewableImageContentType(rawContentType: string | null): boolean {
  if (rawContentType === null) return false
  const base = rawContentType.split(';')[0]?.trim().toLowerCase() ?? ''
  return base.startsWith('image/') && !base.includes('svg')
}

interface CacheEntry {
  assetPath: string
  url: string
  mime: string
  refCount: number
  lastReleasedSeq: number
  generation: number
}

interface InflightFetch {
  controller: AbortController
  waiters: number
  promise: Promise<CacheEntry | null>
}

export class VaultAssetBlobCache {
  private readonly fetchRoute: PluginRouteFetcher
  private readonly maxIdleEntries: number
  private readonly createUrl: (blob: Blob) => string
  private readonly revokeUrl: (url: string) => void
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, InflightFetch>()
  private releaseSeq = 0
  private generation = 0

  constructor(fetchRoute: PluginRouteFetcher, options: VaultAssetBlobCacheOptions = {}) {
    this.fetchRoute = fetchRoute
    this.maxIdleEntries = Math.max(0, options.maxIdleEntries ?? DEFAULT_MAX_IDLE_ENTRIES)
    this.createUrl = options.createObjectURL ?? ((blob) => URL.createObjectURL(blob))
    this.revokeUrl = options.revokeObjectURL ?? ((url) => URL.revokeObjectURL(url))
  }

  /** Increment ref-count on an already cached entry (returns false if absent). */
  retain(assetPath: string): boolean {
    const entry = this.entries.get(assetPath)
    if (entry === undefined) return false
    entry.refCount += 1
    return true
  }

  /** Decrement ref-count on a cached entry and run bounded idle LRU eviction. */
  release(assetPath: string): void {
    const entry = this.entries.get(assetPath)
    if (entry === undefined) return
    if (entry.refCount > 0) {
      entry.refCount -= 1
    }
    if (entry.refCount === 0) {
      this.releaseSeq += 1
      entry.lastReleasedSeq = this.releaseSeq
      this.evictIdleIfNeeded()
    }
  }

  /**
   * Acquire an authenticated preview `blob:` URL for an `assets/...` image.
   * Deduplicates concurrent fetches, tracks per-caller ref-count via an
   * idempotent `release()` handle, and rejects non-inline-safe responses.
   */
  async acquire(assetPath: string, signal?: AbortSignal): Promise<AcquiredAssetBlob | null> {
    if (signal?.aborted) return null
    const epoch = this.generation

    const existing = this.entries.get(assetPath)
    if (existing !== undefined) {
      return this.checkoutEntry(existing)
    }

    let flight = this.inflight.get(assetPath)
    if (flight === undefined || flight.controller.signal.aborted) {
      const controller = new AbortController()
      let createdFlight: InflightFetch | undefined
      const promise = this.loadEntry(assetPath, controller.signal, epoch).finally(() => {
        if (createdFlight !== undefined && this.inflight.get(assetPath) === createdFlight) {
          this.inflight.delete(assetPath)
        }
      })
      createdFlight = { controller, waiters: 0, promise }
      flight = createdFlight
      this.inflight.set(assetPath, flight)
    }

    flight.waiters += 1
    const activeFlight = flight

    let waiterDetached = false
    const detachWaiter = (): void => {
      if (waiterDetached) return
      waiterDetached = true
      activeFlight.waiters -= 1
      if (activeFlight.waiters <= 0) {
        if (this.inflight.get(assetPath) === activeFlight) {
          this.inflight.delete(assetPath)
        }
        activeFlight.controller.abort()
      }
    }

    if (signal !== undefined) {
      if (signal.aborted) {
        detachWaiter()
        return null
      }
      signal.addEventListener('abort', detachWaiter, { once: true })
    }

    try {
      const loaded = await activeFlight.promise
      if (this.generation !== epoch || signal?.aborted || loaded === null) {
        if (loaded !== null && loaded.generation === this.generation && loaded.refCount === 0) {
          this.evictIdleIfNeeded()
        }
        return null
      }
      return this.checkoutEntry(loaded)
    } catch {
      return null
    } finally {
      signal?.removeEventListener('abort', detachWaiter)
      if (!waiterDetached) {
        waiterDetached = true
        activeFlight.waiters -= 1
      }
    }
  }

  /**
   * Revoke all currently cached `blob:` URLs and abort any in-flight fetches.
   * Advances `generation` rather than permanently disabling future `acquire()` calls so a
   * `useMemo`-backed cache stays healthy across React `<StrictMode>` effect replay and
   * `<Activity>` hide -> show transitions.
   */
  disposeAll(): void {
    this.generation += 1
    for (const flight of this.inflight.values()) {
      flight.controller.abort()
    }
    this.inflight.clear()
    for (const entry of this.entries.values()) {
      try {
        this.revokeUrl(entry.url)
      } catch {
        // Ignore revoke errors during teardown.
      }
    }
    this.entries.clear()
  }

  /** Snapshot count of cached entries (for diagnostics & unit tests). */
  get size(): number {
    return this.entries.size
  }

  private checkoutEntry(entry: CacheEntry): AcquiredAssetBlob {
    entry.refCount += 1
    const entryGeneration = entry.generation
    let released = false
    return {
      url: entry.url,
      mime: entry.mime,
      release: () => {
        if (released) return
        released = true
        if (this.generation !== entryGeneration) return
        this.release(entry.assetPath)
      },
    }
  }

  private async loadEntry(
    assetPath: string,
    signal: AbortSignal,
    epoch: number,
  ): Promise<CacheEntry | null> {
    if (this.generation !== epoch || signal.aborted) return null
    const res = await this.fetchRoute(`/assets?path=${encodeURIComponent(assetPath)}`, {
      method: 'GET',
      signal,
    })
    if (!res.ok || this.generation !== epoch || signal.aborted) return null
    const rawContentType = res.headers.get('content-type')
    const disposition = res.headers.get('content-disposition') ?? ''
    if (disposition.toLowerCase().startsWith('attachment') || !isPreviewableImageContentType(rawContentType)) {
      return null
    }
    const blob = await res.blob()
    if (this.generation !== epoch || signal.aborted) return null
    const mime = rawContentType?.split(';')[0]?.trim().toLowerCase() || blob.type || 'image/png'
    const url = this.createUrl(blob)
    if (this.generation !== epoch || signal.aborted) {
      try {
        this.revokeUrl(url)
      } catch {
        // Ignore revoke errors during teardown.
      }
      return null
    }
    const entry: CacheEntry = {
      assetPath,
      url,
      mime,
      refCount: 0,
      lastReleasedSeq: ++this.releaseSeq,
      generation: epoch,
    }
    this.entries.set(assetPath, entry)
    return entry
  }

  private evictIdleIfNeeded(): void {
    if (this.entries.size <= this.maxIdleEntries) return
    const idle: CacheEntry[] = []
    for (const entry of this.entries.values()) {
      if (entry.refCount <= 0) idle.push(entry)
    }
    if (idle.length <= this.maxIdleEntries) return
    idle.sort((a, b) => a.lastReleasedSeq - b.lastReleasedSeq)
    const toEvict = idle.length - this.maxIdleEntries
    for (let i = 0; i < toEvict; i += 1) {
      const victim = idle[i]!
      this.entries.delete(victim.assetPath)
      try {
        this.revokeUrl(victim.url)
      } catch {
        // Ignore revoke errors during LRU eviction.
      }
    }
  }
}

/**
 * Trigger an authenticated browser download for a Vault attachment via
 * `GET /assets?path=...&download=1`, creating a temporary `<a download>` element
 * and revoking the temporary object URL after click dispatch.
 */
export async function downloadVaultAsset(
  fetchRoute: PluginRouteFetcher,
  assetPath: string,
  fallbackFilename?: string,
): Promise<void> {
  const res = await fetchRoute(`/assets?path=${encodeURIComponent(assetPath)}&download=1`, {
    method: 'GET',
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const payload = (await res.json()) as { error?: { message?: string } }
      if (typeof payload?.error?.message === 'string' && payload.error.message !== '') {
        detail = payload.error.message
      }
    } catch {
      // Non-JSON error body; keep status summary.
    }
    throw new Error(detail)
  }

  const blob = await res.blob()
  const filename = fallbackFilename || assetPath.split('/').at(-1) || 'attachment'
  const url = URL.createObjectURL(blob)
  const doc = typeof document !== 'undefined' ? document : null
  if (doc === null) {
    URL.revokeObjectURL(url)
    return
  }

  const anchor = doc.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener noreferrer'
  anchor.style.display = 'none'
  doc.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // Ignore revoke failure.
      }
    }, 0)
  }
}

/**
 * Upload a raw binary `File` to `POST /assets?name=...&notePath=...` as
 * `application/octet-stream` and return the parsed metadata JSON.
 */
export async function uploadVaultAssetFile(
  fetchRoute: PluginRouteFetcher,
  file: File,
  notePath?: string,
): Promise<UploadedVaultAsset> {
  const filename = file.name && file.name.trim() !== '' ? file.name : 'pasted-image.png'
  const params = new URLSearchParams({ name: filename })
  if (notePath !== undefined && notePath.trim() !== '') {
    params.set('notePath', notePath)
  }
  const res = await fetchRoute(`/assets?${params.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
  })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const payload = (await res.json()) as { error?: { message?: string } }
      if (typeof payload?.error?.message === 'string' && payload.error.message !== '') {
        detail = payload.error.message
      }
    } catch {
      // Keep HTTP status fallback.
    }
    throw new Error(detail)
  }
  return (await res.json()) as UploadedVaultAsset
}
