/**
 * Client-side authenticated Vault attachment cache, relative `assets/` path
 * resolution, Markdown attachment-link extraction/removal, and download/upload helpers.
 */
import { resolveRelativeAssetPath } from '../asset-refs.js'
import { advanceCodeFence, mapProse, INLINE_LINK_RE, stripMarkdownDestinationTitle, type MarkdownFence } from '../text-primitives.js'

import type { WriteVaultAssetResult } from '../assets.js'

export { extractAllNoteAssetPaths, extractNoteAssetReferences, resolveRelativeAssetPath } from '../asset-refs.js'

export interface UploadedVaultAsset extends Omit<WriteVaultAssetResult, 'existsOnDisk' | 'referencedBy'> {}
export interface AcquiredAssetBlob { url: string; mime: string; release: () => void }
export type PluginRouteFetcher = (path: string, init?: RequestInit) => Promise<Response>
export interface VaultAssetBlobCacheOptions {
  maxIdleEntries?: number; createObjectURL?: (blob: Blob) => string; revokeObjectURL?: (url: string) => void
}

const DEFAULT_MAX_IDLE_ENTRIES = 32
const REF_DEF_FULL_LINE_RE = /^[ \t]{0,3}\[(?:\\.|[^\]\\\n])+\]:[ \t]*(<[^>\n]+>|[^\s]+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/
const HTML_TAG_ATTR_RE = /<(?:img|a|source|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>/gi
const HTML_CONTAINER_RE = /<(a|video|audio)\b[^>]*?\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>[\s\S]*?<\/\1>/gi

function stripTargetAssetFromPlainSegment(segment: string, currentNotePath: string, targetAssetPath: string) {
  const ranges: Array<{ start: number; end: number }> = []
  const addRange = (start: number, end: number, checkCover = false): void => {
    if (!checkCover || !ranges.some((r) => start >= r.start && end <= r.end)) ranges.push({ start, end })
  }
  for (const m of segment.matchAll(INLINE_LINK_RE)) {
    if (resolveRelativeAssetPath(currentNotePath, stripMarkdownDestinationTitle(m[2] ?? '')) === targetAssetPath) addRange(m.index, m.index + m[0].length)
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

export function removeAssetReferencesFromMarkdown(currentNotePath: string, markdown: string, targetAssetPath: string) {
  if (!currentNotePath || !markdown || !targetAssetPath) return { markdown, removedCount: 0 }
  const eol = markdown.includes('\r\n') ? '\r\n' : '\n'
  const kept: string[] = []
  let fence: MarkdownFence | null = null
  let removedCount = 0
  let justDropped = false
  let removedLast = false
  for (let line of markdown.split(/\r?\n/)) {
    const wasFenced = fence !== null
    fence = advanceCodeFence(line, fence)
    const before = removedCount
    if (!wasFenced && !fence) {
      const ref = REF_DEF_FULL_LINE_RE.exec(line)
      if (ref && resolveRelativeAssetPath(currentNotePath, stripMarkdownDestinationTitle(ref[1]!)) === targetAssetPath) {
        removedCount++
        line = ''
      } else line = mapProse(line, segment => {
        const result = stripTargetAssetFromPlainSegment(segment, currentNotePath, targetAssetPath)
        removedCount += result.removedCount
        return result.text
      })
    }
    removedLast = removedCount !== before && !line.trim()
    if (removedLast) { justDropped = true; continue }
    if (justDropped && !line.trim() && !kept.at(-1)?.trim()) continue
    justDropped = false
    kept.push(before === removedCount ? line : line.trimEnd())
  }
  if (!removedCount) return { markdown, removedCount }
  while (removedLast && kept.length && !kept.at(-1)?.trim()) kept.pop()
  let next = kept.join(eol)
  if (markdown.endsWith('\n') && next && !next.endsWith(eol)) next += eol
  return { markdown: next, removedCount }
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

interface CacheEntry {
  key: string
  controller: AbortController
  refs: number
  loading?: Promise<void>
  image?: { url: string; mime: string }
}

export class VaultAssetBlobCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly idle = new Set<CacheEntry>()
  private readonly maxIdleEntries: number

  constructor(private readonly fetchRoute: PluginRouteFetcher, private readonly options: VaultAssetBlobCacheOptions = {}) {
    this.maxIdleEntries = Math.max(0, options.maxIdleEntries ?? DEFAULT_MAX_IDLE_ENTRIES)
  }

  get size(): number { return [...this.entries.values()].filter(entry => entry.image).length }

  retain(assetPath: string, vaultId?: string): boolean {
    const entry = this.entries.get(buildAssetCacheKey(assetPath, vaultId))
    if (!entry?.image) return false
    this.idle.delete(entry)
    entry.refs++
    return true
  }

  release(assetPath: string, vaultId?: string): void {
    const entry = this.entries.get(buildAssetCacheKey(assetPath, vaultId))
    if (entry?.image) this.drop(entry)
  }

  // Each waiter owns one reference from the start of the fetch until abort or release.
  async acquire(assetPath: string, signal?: AbortSignal, vaultId?: string): Promise<AcquiredAssetBlob | null> {
    if (signal?.aborted) return null
    const key = buildAssetCacheKey(assetPath, vaultId)
    const entry = this.entries.get(key) ?? this.start(key, buildAssetRouteUrl(assetPath, { vaultId }))
    this.idle.delete(entry)
    entry.refs++
    let released = false
    const release = () => {
      if (!released) this.drop(entry)
      released = true
    }
    if (entry.loading) {
      signal?.addEventListener('abort', release, { once: true })
      await entry.loading
      signal?.removeEventListener('abort', release)
    }
    if (signal?.aborted || !entry.image || this.entries.get(key) !== entry) {
      release()
      return null
    }
    return { ...entry.image, release }
  }

  private start(key: string, route: string): CacheEntry {
    const entry: CacheEntry = { key, controller: new AbortController(), refs: 0 }
    this.entries.set(key, entry)
    const { signal } = entry.controller
    const load = async () => {
      const res = await this.fetchRoute(route, { method: 'GET', signal })
      const ct = res.headers.get('content-type')
      if (!res.ok || signal.aborted || !isPreviewableImageContentType(ct) || res.headers.get('content-disposition')?.toLowerCase().startsWith('attachment')) return
      const blob = await res.blob()
      if (signal.aborted) return
      const url = this.options.createObjectURL?.(blob) ?? URL.createObjectURL(blob)
      if (signal.aborted) this.revoke(url)
      else entry.image = { url, mime: ct!.split(';')[0]!.trim().toLowerCase() }
    }
    entry.loading = load().catch(() => {}).finally(() => {
      entry.loading = undefined
      if (!entry.image) this.remove(entry)
    })
    return entry
  }

  private drop(entry: CacheEntry) {
    if (this.entries.get(entry.key) !== entry || !entry.refs || --entry.refs) return
    if (!entry.image) return this.remove(entry)
    this.idle.add(entry)
    if (this.idle.size > this.maxIdleEntries) this.remove(this.idle.values().next().value!)
  }

  private revoke(url: string) {
    try { (this.options.revokeObjectURL ?? URL.revokeObjectURL)(url) } catch {}
  }

  private remove(entry: CacheEntry) {
    if (this.entries.get(entry.key) !== entry) return
    this.entries.delete(entry.key)
    this.idle.delete(entry)
    if (entry.image) this.revoke(entry.image.url)
    else entry.controller.abort()
  }

  disposeAll(): void {
    for (const entry of this.entries.values()) this.remove(entry)
  }

  evict(assetPath: string, vaultId?: string): void {
    const entry = this.entries.get(buildAssetCacheKey(assetPath, vaultId))
    if (entry) this.remove(entry)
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
