/**
 * Client-side authenticated Vault attachment cache, relative `assets/` path
 * resolution, Markdown attachment-link extraction/removal, and download/upload helpers.
 */
export interface UploadedVaultAsset {
  path: string; name: string; mime: string; inlineSafe: boolean; size: number; sha256: string; modifiedAt: number
  relativePath?: string; markdownLink?: string
}
export interface NoteAssetLink { assetPath: string; name: string; rawHref: string; isImage: boolean }
export interface AcquiredAssetBlob { url: string; mime: string; release: () => void }
export type PluginRouteFetcher = (path: string, init?: RequestInit) => Promise<Response>
export interface VaultAssetBlobCacheOptions {
  maxIdleEntries?: number; createObjectURL?: (blob: Blob) => string; revokeObjectURL?: (url: string) => void
}

const DEFAULT_MAX_IDLE_ENTRIES = 32
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const MARKDOWN_EXT_RE = /\.md$/i
const INLINE_LINK_RE = /(!)?\[(?:\\.|[^\]\\])*\]\((<[^>\n]+>|(?:[^()\n\\]|\\.|(?:\([^()\n]*\)))+)\)/g
const REF_DEF_FULL_LINE_RE = /^[ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*(<[^>\n]+>|[^\s]+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/
const REF_DEF_SCAN_RE = /^[ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*(<[^>\n]+>|[^\s]+)/gm
const HTML_TAG_ATTR_RE = /<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>/gi
const HTML_CONTAINER_RE = /<(a|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>[\s\S]*?<\/\1>/gi

const hasControlChar = (v: string): boolean => /[\x00-\x1f\x7f]/.test(v)

export function resolveRelativeAssetPath(
  currentNotePath: string,
  rawHref: string,
  options: { allowAnyVaultFolder?: boolean } = {},
): string | null {
  const trimmed = rawHref.trim()
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('/') || URI_SCHEME_RE.test(trimmed)) return null
  const cleanHref = trimmed.split('#')[0]!.split('?')[0]!
  if (!cleanHref) return null
  let decoded: string
  try { decoded = decodeURIComponent(cleanHref) } catch { return null }
  if (!decoded || decoded.startsWith('/') || decoded.includes('\\') || hasControlChar(decoded)) return null

  const resolved = currentNotePath.split('/').slice(0, -1)
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') { if (resolved.length === 0) return null; resolved.pop(); continue }
    if (seg.startsWith('.')) return null
    resolved.push(seg)
  }
  if (resolved.length === 0) return null
  if (!options.allowAnyVaultFolder && (resolved.length < 2 || resolved[0] !== 'assets')) return null
  const finalPath = resolved.join('/')
  return MARKDOWN_EXT_RE.test(finalPath) ? null : finalPath
}

function stripDestTitle(rawTarget: string): string {
  const trimmed = rawTarget.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('<')) {
    const closeIdx = trimmed.indexOf('>')
    if (closeIdx > 1) return trimmed.slice(1, closeIdx).trim()
  }
  const spaceIdx = trimmed.search(/\s/)
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
}

interface FenceState { char: '`' | '~' | null; len: number }
function stepCodeFence(line: string, fence: FenceState): boolean {
  const trimmed = line.replace(/^[ \t]*(?:>[ \t]?)*/, '')
  if (fence.char !== null) {
    if (new RegExp(`^[ \\t]{0,3}${fence.char}{${fence.len},}[ \\t]*$`).test(trimmed)) { fence.char = null; fence.len = 0 }
    return true
  }
  const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(trimmed)
  if (open && (open[1]![0] === '~' || !(open[2] ?? '').includes('`'))) {
    fence.char = open[1]![0] as '`' | '~'
    fence.len = open[1]!.length
    return true
  }
  return false
}

export function extractNoteAssetLinks(currentNotePath: string, markdown: string): NoteAssetLink[] {
  if (!currentNotePath || !markdown) return []
  const fence: FenceState = { char: null, len: 0 }
  const cleaned = markdown.split('\n').map((l) => (stepCodeFence(l, fence) ? '' : l.replace(/(`+)([^\n]*?)\1/g, ''))).join('\n')
  const hits: Array<{ index: number; link: NoteAssetLink }> = []
  const pushHit = (index: number, rawTarget: string, isImage: boolean): void => {
    if (!rawTarget) return
    const assetPath = resolveRelativeAssetPath(currentNotePath, rawTarget)
    if (assetPath) hits.push({ index, link: { assetPath, name: assetPath.split('/').at(-1) ?? assetPath, rawHref: rawTarget, isImage } })
  }
  for (const m of cleaned.matchAll(INLINE_LINK_RE)) pushHit(m.index, stripDestTitle(m[2] ?? ''), m[1] === '!')
  for (const m of cleaned.matchAll(REF_DEF_SCAN_RE)) pushHit(m.index, stripDestTitle(m[1] ?? ''), false)
  for (const m of cleaned.matchAll(HTML_TAG_ATTR_RE)) pushHit(m.index, (m[1] ?? m[2] ?? m[3] ?? '').trim(), m[0].toLowerCase().startsWith('<img'))

  hits.sort((a, b) => a.index - b.index)
  const seen = new Set<string>()
  return hits.filter((h) => !seen.has(h.link.assetPath) && (seen.add(h.link.assetPath), true)).map((h) => h.link)
}

export const extractAllNoteAssetPaths = (currentNotePath: string, markdown: string): string[] =>
  extractNoteAssetLinks(currentNotePath, markdown).map((item) => item.assetPath)

function stripTargetAssetFromPlainSegment(segment: string, currentNotePath: string, targetAssetPath: string) {
  const ranges: Array<{ start: number; end: number }> = []
  const addRange = (start: number, end: number, checkCover = false): void => {
    if (!checkCover || !ranges.some((r) => start >= r.start && end <= r.end)) ranges.push({ start, end })
  }
  for (const m of segment.matchAll(INLINE_LINK_RE)) {
    if (resolveRelativeAssetPath(currentNotePath, stripDestTitle(m[2] ?? '')) === targetAssetPath) addRange(m.index, m.index + m[0].length)
  }
  for (const m of segment.matchAll(HTML_CONTAINER_RE)) {
    if (resolveRelativeAssetPath(currentNotePath, (m[2] ?? m[3] ?? m[4] ?? '').trim()) === targetAssetPath) addRange(m.index, m.index + m[0].length)
  }
  for (const m of segment.matchAll(HTML_TAG_ATTR_RE)) {
    if (resolveRelativeAssetPath(currentNotePath, (m[1] ?? m[2] ?? m[3] ?? '').trim()) === targetAssetPath) addRange(m.index, m.index + m[0].length, true)
  }
  if (ranges.length === 0) return { text: segment, removedCount: 0 }
  ranges.sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = 0
  let removedCount = 0
  for (const r of ranges) {
    if (r.start < cursor) continue
    out += segment.slice(cursor, r.start)
    cursor = r.end
    removedCount += 1
    if (out.endsWith(' ') && segment[cursor] === ' ') out = out.slice(0, -1)
  }
  return { text: out + segment.slice(cursor), removedCount }
}

function stripTargetAssetFromNonCodeLine(line: string, currentNotePath: string, targetAssetPath: string) {
  let out = ''
  let cursor = 0
  let removedCount = 0
  for (const m of line.matchAll(/(`+)([^\n]*?)\1/g)) {
    if (m.index > cursor) {
      const plain = stripTargetAssetFromPlainSegment(line.slice(cursor, m.index), currentNotePath, targetAssetPath)
      out += plain.text; removedCount += plain.removedCount
    }
    out += m[0]
    cursor = m.index + m[0].length
  }
  if (cursor < line.length) {
    const plain = stripTargetAssetFromPlainSegment(line.slice(cursor), currentNotePath, targetAssetPath)
    out += plain.text; removedCount += plain.removedCount
  }
  return { line: out, removedCount }
}

export function removeAssetReferencesFromMarkdown(
  currentNotePath: string,
  markdown: string,
  targetAssetPath: string,
): { markdown: string; removedCount: number } {
  if (!currentNotePath || !markdown || !targetAssetPath) return { markdown, removedCount: 0 }
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n'
  const hasTrailingNewline = markdown.endsWith('\n')
  const outputLines: Array<{ text: string; removedHere: boolean }> = []
  const fence: FenceState = { char: null, len: 0 }
  let totalRemoved = 0

  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    if (stepCodeFence(line, fence)) { outputLines.push({ text: line, removedHere: false }); continue }
    const refMatch = REF_DEF_FULL_LINE_RE.exec(line)
    if (refMatch && resolveRelativeAssetPath(currentNotePath, stripDestTitle(refMatch[1] ?? '')) === targetAssetPath) {
      totalRemoved += 1; outputLines.push({ text: '', removedHere: true }); continue
    }
    const stripped = stripTargetAssetFromNonCodeLine(line, currentNotePath, targetAssetPath)
    if (stripped.removedCount > 0) {
      totalRemoved += stripped.removedCount
      outputLines.push(stripped.line.trim() === '' ? { text: '', removedHere: true } : { text: stripped.line.trimEnd(), removedHere: false })
    } else {
      outputLines.push({ text: line, removedHere: false })
    }
  }
  if (totalRemoved === 0) return { markdown, removedCount: 0 }

  const kept: string[] = []
  let justDropped = false
  for (const entry of outputLines) {
    if (entry.removedHere) { justDropped = true; continue }
    if (justDropped && entry.text.trim() === '' && (kept.length === 0 || kept.at(-1)?.trim() === '')) continue
    justDropped = false
    kept.push(entry.text)
  }
  while (kept.length > 0 && kept.at(-1)?.trim() === '' && outputLines.at(-1)?.removedHere) kept.pop()
  let next = kept.join(eol)
  if (hasTrailingNewline && next && !next.endsWith(eol)) next += eol
  return { markdown: next, removedCount: totalRemoved }
}

const isPreviewableImageContentType = (ct: string | null): boolean => {
  const base = ct?.split(';')[0]?.trim().toLowerCase() ?? ''
  return base.startsWith('image/') && !base.includes('svg')
}
const isNonDefaultVault = (vaultId: string | undefined): vaultId is string =>
  vaultId !== undefined && vaultId !== '' && vaultId !== 'default'
const buildAssetCacheKey = (assetPath: string, vaultId?: string): string =>
  isNonDefaultVault(vaultId) ? `${vaultId}\u0000${assetPath}` : assetPath
const buildAssetRouteUrl = (assetPath: string, opts: { vaultId?: string; download?: boolean } = {}): string => {
  const parts = [`path=${encodeURIComponent(assetPath)}`]
  if (isNonDefaultVault(opts.vaultId)) parts.push(`vault=${encodeURIComponent(opts.vaultId)}`)
  if (opts.download) parts.push('download=1')
  return `/assets?${parts.join('&')}`
}

interface CacheEntry { cacheKey: string; assetPath: string; url: string; mime: string; refCount: number; lastReleasedSeq: number; generation: number }
interface InflightFetch { controller: AbortController; waiters: number; promise: Promise<CacheEntry | null> }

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

  retain(assetPath: string, vaultId?: string): boolean {
    const entry = this.entries.get(buildAssetCacheKey(assetPath, vaultId))
    if (!entry) return false
    entry.refCount += 1
    return true
  }

  release(assetPath: string, vaultId?: string): void {
    this.releaseByCacheKey(buildAssetCacheKey(assetPath, vaultId))
  }

  async acquire(assetPath: string, signal?: AbortSignal, vaultId?: string): Promise<AcquiredAssetBlob | null> {
    if (signal?.aborted) return null
    const epoch = this.generation
    const cacheKey = buildAssetCacheKey(assetPath, vaultId)
    const existing = this.entries.get(cacheKey)
    if (existing) return this.checkoutEntry(existing)

    let flight = this.inflight.get(cacheKey)
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController()
      let created: InflightFetch | undefined
      const promise = this.loadEntry(cacheKey, assetPath, vaultId, controller.signal, epoch).finally(() => {
        if (created && this.inflight.get(cacheKey) === created) this.inflight.delete(cacheKey)
      })
      flight = created = { controller, waiters: 0, promise }
      this.inflight.set(cacheKey, flight)
    }

    flight.waiters += 1
    const activeFlight = flight
    let detached = false
    const detach = (): void => {
      if (detached) return
      detached = true
      activeFlight.waiters -= 1
      if (activeFlight.waiters <= 0) {
        if (this.inflight.get(cacheKey) === activeFlight) this.inflight.delete(cacheKey)
        activeFlight.controller.abort()
      }
    }
    if (signal) {
      if (signal.aborted) { detach(); return null }
      signal.addEventListener('abort', detach, { once: true })
    }
    try {
      const loaded = await activeFlight.promise
      if (this.generation !== epoch || signal?.aborted || !loaded) {
        if (loaded && loaded.generation === this.generation && loaded.refCount === 0) this.evictIdleIfNeeded()
        return null
      }
      return this.checkoutEntry(loaded)
    } catch {
      return null
    } finally {
      signal?.removeEventListener('abort', detach)
      if (!detached) { detached = true; activeFlight.waiters -= 1 }
    }
  }

  disposeAll(): void {
    this.generation += 1
    for (const f of this.inflight.values()) f.controller.abort()
    this.inflight.clear()
    for (const e of this.entries.values()) this.safeRevoke(e.url)
    this.entries.clear()
  }

  evict(assetPath: string, vaultId?: string): void {
    const key = buildAssetCacheKey(assetPath, vaultId)
    const f = this.inflight.get(key)
    if (f) { this.inflight.delete(key); f.controller.abort() }
    const e = this.entries.get(key)
    if (e) { this.entries.delete(key); this.safeRevoke(e.url) }
  }

  get size(): number { return this.entries.size }
  private safeRevoke(url: string): void { try { this.revokeUrl(url) } catch {} }

  private checkoutEntry(entry: CacheEntry): AcquiredAssetBlob {
    entry.refCount += 1
    const gen = entry.generation
    let released = false
    return {
      url: entry.url, mime: entry.mime,
      release: () => { if (!released) { released = true; if (this.generation === gen) this.releaseByCacheKey(entry.cacheKey) } },
    }
  }

  private releaseByCacheKey(cacheKey: string): void {
    const entry = this.entries.get(cacheKey)
    if (!entry) return
    if (entry.refCount > 0) entry.refCount -= 1
    if (entry.refCount === 0) { entry.lastReleasedSeq = ++this.releaseSeq; this.evictIdleIfNeeded() }
  }

  private async loadEntry(cacheKey: string, assetPath: string, vaultId: string | undefined, signal: AbortSignal, epoch: number): Promise<CacheEntry | null> {
    if (this.generation !== epoch || signal.aborted) return null
    const res = await this.fetchRoute(buildAssetRouteUrl(assetPath, { vaultId }), { method: 'GET', signal })
    if (!res.ok || this.generation !== epoch || signal.aborted) return null
    const ct = res.headers.get('content-type')
    if ((res.headers.get('content-disposition') ?? '').toLowerCase().startsWith('attachment') || !isPreviewableImageContentType(ct)) return null
    const blob = await res.blob()
    if (this.generation !== epoch || signal.aborted) return null
    const url = this.createUrl(blob)
    if (this.generation !== epoch || signal.aborted) { this.safeRevoke(url); return null }
    const entry: CacheEntry = {
      cacheKey, assetPath, url, mime: ct?.split(';')[0]?.trim().toLowerCase() || blob.type || 'image/png',
      refCount: 0, lastReleasedSeq: ++this.releaseSeq, generation: epoch,
    }
    this.entries.set(cacheKey, entry)
    return entry
  }

  private evictIdleIfNeeded(): void {
    if (this.entries.size <= this.maxIdleEntries) return
    const idle = [...this.entries.values()].filter((e) => e.refCount <= 0).sort((a, b) => a.lastReleasedSeq - b.lastReleasedSeq)
    for (const v of idle.slice(0, Math.max(0, idle.length - this.maxIdleEntries))) {
      this.entries.delete(v.cacheKey)
      this.safeRevoke(v.url)
    }
  }
}

async function throwRouteError(res: Response): Promise<never> {
  let detail = `HTTP ${res.status}`
  try {
    const msg = ((await res.json()) as { error?: { message?: string } })?.error?.message
    if (typeof msg === 'string' && msg) detail = msg
  } catch {}
  throw new Error(detail)
}

export async function downloadVaultAsset(fetchRoute: PluginRouteFetcher, assetPath: string, fallbackFilename?: string, vaultId?: string): Promise<void> {
  const res = await fetchRoute(buildAssetRouteUrl(assetPath, { vaultId, download: true }), { method: 'GET' })
  if (!res.ok) await throwRouteError(res)
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const doc = typeof document !== 'undefined' ? document : null
  if (!doc) { URL.revokeObjectURL(url); return }
  const anchor = doc.createElement('a')
  anchor.href = url; anchor.download = fallbackFilename || assetPath.split('/').at(-1) || 'attachment'
  anchor.rel = 'noopener noreferrer'; anchor.style.display = 'none'
  doc.body.appendChild(anchor)
  try { anchor.click() } finally {
    anchor.remove()
    setTimeout(() => { try { URL.revokeObjectURL(url) } catch {} }, 0)
  }
}

export async function uploadVaultAssetFile(fetchRoute: PluginRouteFetcher, file: File, notePath?: string, vaultId?: string): Promise<UploadedVaultAsset> {
  const params = new URLSearchParams({ name: file.name?.trim() || 'pasted-image.png' })
  if (notePath?.trim()) params.set('notePath', notePath)
  if (isNonDefaultVault(vaultId)) params.set('vault', vaultId)
  const res = await fetchRoute(`/assets?${params.toString()}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file })
  if (!res.ok) await throwRouteError(res)
  return (await res.json()) as UploadedVaultAsset
}
