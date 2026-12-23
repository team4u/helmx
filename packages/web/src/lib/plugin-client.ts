/**
 * 插件 client.tsx 模块加载器：Bearer fetch + Blob/data URL 动态 import、
 * contentHash 内存缓存、共享 Chunk 拓扑加载桥与单 `<style data-helmx-plugin-css>` 托管。
 */
import type { ComponentType } from 'react'
import { PLUGIN_CLIENT_CSS_EXPORT, type PluginSummary } from '@helmx/protocol/browser'
import { captureAuthTokenSnapshot, notifyUnauthorizedResponse } from './api.js'
import { isPluginSummaryActive } from './live-state.js'

export interface LoadedClientModule {
  module: Record<string, unknown>
  contentHash: string
}

interface CacheEntry {
  pluginId: string
  moduleRef: string
  contentHash: string
  namespaced: Promise<Record<string, unknown>>
  resolved?: Record<string, unknown>
}

interface InflightLoad {
  pluginId: string
  moduleRef: string
  expectedHash: string | undefined
  moduleEpoch: number
  promise: Promise<LoadedClientModule>
}

export class PluginClientError extends Error {
  readonly code: string
  readonly status: number
  constructor(code: string, message: string, status: number) {
    super(message)
    this.name = 'PluginClientError'
    this.code = code
    this.status = status
  }
}

const cache = new Map<string, CacheEntry>()
const inflightLoads = new Map<string, InflightLoad>()
const pluginEpochs = new Map<string, number>()
const moduleEpochs = new Map<string, number>()
const invalidationListeners = new Set<() => void>()
const chunkPromiseCache = new Map<string, Promise<Record<string, unknown>>>()
const chunkTextFetchCache = new Map<string, Promise<string>>()
const pluginLoadedHashes = new Map<string, Set<string>>()
const blobEsmSupportByFactory = new WeakMap<object, Promise<boolean>>()
let cacheEpoch = 0
let sharedLucideModule: Record<string, unknown> | undefined
let sharedLucidePromise: Promise<Record<string, unknown>> | undefined

const cacheKey = (pluginId: string, moduleRef: string): string => JSON.stringify([pluginId, moduleRef])
const pluginStyleKey = (pluginId: string, moduleRef: string): string => `${pluginId}::${moduleRef}`
const bumpEpoch = (map: Map<string, number>, key: string): void => { map.set(key, (map.get(key) ?? 0) + 1) }
const chunkShare = (): Record<string, unknown> | undefined =>
  (globalThis as Record<string, unknown>).__helmx_chunk_share as Record<string, unknown> | undefined
const notifyCacheInvalidated = (): void => { for (const l of [...invalidationListeners]) l() }
const invalidatedError = (pluginId: string, label = 'client module'): PluginClientError =>
  new PluginClientError('client_module_invalidated', `Plugin ${pluginId} ${label} has been invalidated; reload required`, 0)

export const getPluginClientCacheRevision = (pluginId: string): string => `${cacheEpoch}:${pluginEpochs.get(pluginId) ?? 0}`
export function subscribePluginClientCacheInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener)
  return () => { invalidationListeners.delete(listener) }
}

function trackPluginHash(pluginId: string, hash: string): void {
  let set = pluginLoadedHashes.get(pluginId)
  if (!set) { set = new Set(); pluginLoadedHashes.set(pluginId, set) }
  set.add(hash)
}

function removePluginStyleSheets(pluginId: string | undefined): void {
  if (typeof document === 'undefined') return
  for (const node of [...document.querySelectorAll('style[data-helmx-plugin-css-plugin]')]) {
    if (pluginId === undefined || node.getAttribute('data-helmx-plugin-css-plugin') === pluginId) node.remove()
  }
}

function findPluginStyleNode(key: string): HTMLStyleElement | null {
  for (const node of document.querySelectorAll<HTMLStyleElement>('style[data-helmx-plugin-css]')) {
    if (node.getAttribute('data-helmx-plugin-css') === key) return node
  }
  return null
}

function applyPluginClientCss(pluginId: string, moduleRef: string, contentHash: string, ns: Record<string, unknown>): void {
  const css = Object.hasOwn(ns, PLUGIN_CLIENT_CSS_EXPORT) ? ns[PLUGIN_CLIENT_CSS_EXPORT] : ''
  if (typeof css !== 'string') {
    throw new PluginClientError(
      'client_module_css_invalid',
      `Plugin ${pluginId} reserved export ${PLUGIN_CLIENT_CSS_EXPORT} of module ${moduleRef} must be a string (got ${typeof css}); refusing to load its styles`,
      0,
    )
  }
  if (typeof document === 'undefined') return
  const key = pluginStyleKey(pluginId, moduleRef)
  const existing = findPluginStyleNode(key)
  if (css === '') { existing?.remove(); return }
  if (!existing) {
    const style = document.createElement('style')
    style.setAttribute('data-helmx-plugin-css', key)
    style.setAttribute('data-helmx-plugin-css-plugin', pluginId)
    style.setAttribute('data-helmx-plugin-css-hash', contentHash)
    style.textContent = css
    document.head.appendChild(style)
    return
  }
  if (existing.getAttribute('data-helmx-plugin-css-hash') === contentHash && existing.textContent === css) return
  existing.setAttribute('data-helmx-plugin-css-hash', contentHash)
  existing.textContent = css
}

function pruneChunkCaches(shouldDrop: (key: string) => boolean): void {
  for (const map of [chunkPromiseCache, chunkTextFetchCache] as const) {
    for (const k of [...map.keys()]) if (shouldDrop(k)) map.delete(k)
  }
  const share = chunkShare()
  if (share) for (const k of Object.keys(share)) if (shouldDrop(k)) delete share[k]
}

function evictModuleArtifacts(pluginId: string, moduleRef: string): void {
  const key = cacheKey(pluginId, moduleRef)
  cache.delete(key)
  if (inflightLoads.delete(key)) bumpEpoch(moduleEpochs, key)
  pruneChunkCaches((k) => k.startsWith(`${pluginId}\0${moduleRef}\0`))
  if (typeof document !== 'undefined') findPluginStyleNode(pluginStyleKey(pluginId, moduleRef))?.remove()
}

export function evictPluginClientCache(pluginId: string): void {
  bumpEpoch(pluginEpochs, pluginId)
  for (const [key, entry] of [...cache]) if (entry.pluginId === pluginId) { cache.delete(key); bumpEpoch(moduleEpochs, key) }
  for (const [key, inflight] of [...inflightLoads]) if (inflight.pluginId === pluginId) { inflightLoads.delete(key); bumpEpoch(moduleEpochs, key) }
  const prefix = `${pluginId}\0`
  const hashes = pluginLoadedHashes.get(pluginId)
  for (const map of [chunkPromiseCache, chunkTextFetchCache] as const) {
    for (const k of [...map.keys()]) if (k.startsWith(prefix)) map.delete(k)
  }
  const share = chunkShare()
  if (hashes && share) {
    for (const k of Object.keys(share)) if (k.startsWith(prefix) && hashes.has(k.split('\0')[2] ?? '')) delete share[k]
  }
  pluginLoadedHashes.delete(pluginId)
  removePluginStyleSheets(pluginId)
  notifyCacheInvalidated()
}

export function reconcilePluginClientCache(nextPlugins: readonly PluginSummary[]): number {
  const nextById = new Map(nextPlugins.map((p) => [p.id, p]))
  const isModuleValid = (pluginId: string, moduleRef: string, hash: string | undefined): boolean => {
    const p = nextById.get(pluginId)
    const expected = p && isPluginSummaryActive(p) ? p.clientHashes?.[moduleRef] : undefined
    return Boolean(expected) && hash === expected
  }
  const evictedKeys = new Set<string>()
  const evictedPlugins = new Set<string>()

  for (const [key, entry] of [...cache]) {
    if (!isModuleValid(entry.pluginId, entry.moduleRef, entry.contentHash)) {
      cache.delete(key)
      pruneChunkCaches((k) => k.startsWith(`${entry.pluginId}\0${entry.moduleRef}\0${entry.contentHash}\0`))
      if (typeof document !== 'undefined') findPluginStyleNode(pluginStyleKey(entry.pluginId, entry.moduleRef))?.remove()
      evictedKeys.add(key); evictedPlugins.add(entry.pluginId)
    }
  }
  for (const [key, inflight] of [...inflightLoads]) {
    if (!isModuleValid(inflight.pluginId, inflight.moduleRef, inflight.expectedHash)) {
      inflightLoads.delete(key); bumpEpoch(moduleEpochs, key)
      evictedKeys.add(key); evictedPlugins.add(inflight.pluginId)
    }
  }
  if (typeof document !== 'undefined') {
    for (const node of [...document.querySelectorAll('style[data-helmx-plugin-css-plugin]')]) {
      const pluginId = node.getAttribute('data-helmx-plugin-css-plugin') ?? ''
      const styleAttr = node.getAttribute('data-helmx-plugin-css') ?? ''
      const moduleRef = styleAttr.startsWith(`${pluginId}::`) ? styleAttr.slice(pluginId.length + 2) : undefined
      const valid = moduleRef !== undefined
        ? isModuleValid(pluginId, moduleRef, node.getAttribute('data-helmx-plugin-css-hash') ?? undefined)
        : (() => { const p = nextById.get(pluginId); return p !== undefined && isPluginSummaryActive(p) })()
      if (!valid) {
        node.remove()
        evictedKeys.add(moduleRef !== undefined ? cacheKey(pluginId, moduleRef) : styleAttr || pluginId)
        evictedPlugins.add(pluginId)
      }
    }
  }
  pruneChunkCaches((k) => { const [pid = '', ref = '', hash = ''] = k.split('\0'); return !isModuleValid(pid, ref, hash) })
  for (const [pluginId, hashes] of [...pluginLoadedHashes]) {
    const plugin = nextById.get(pluginId)
    if (!plugin || !isPluginSummaryActive(plugin)) { pluginLoadedHashes.delete(pluginId); continue }
    const valid = new Set(Object.values(plugin.clientHashes ?? {}))
    for (const h of [...hashes]) if (!valid.has(h)) hashes.delete(h)
    if (hashes.size === 0) pluginLoadedHashes.delete(pluginId)
  }
  for (const id of evictedPlugins) bumpEpoch(pluginEpochs, id)
  if (evictedKeys.size > 0) notifyCacheInvalidated()
  return evictedKeys.size
}

export function resetPluginClientCache(): void {
  cacheEpoch++
  pluginEpochs.clear(); moduleEpochs.clear(); cache.clear(); inflightLoads.clear()
  chunkPromiseCache.clear(); chunkTextFetchCache.clear(); pluginLoadedHashes.clear()
  const share = chunkShare()
  if (share) for (const k of Object.keys(share)) delete share[k]
  removePluginStyleSheets(undefined)
  notifyCacheInvalidated()
}

async function ensureSharedLucideReact(): Promise<void> {
  const g = globalThis as Record<string, unknown>
  if (g.__helmx_shared_lucide_react !== undefined) return
  if (sharedLucideModule !== undefined) { g.__helmx_shared_lucide_react = sharedLucideModule; return }
  sharedLucidePromise ??= import('lucide-react').then(
    (mod) => (sharedLucideModule = mod as unknown as Record<string, unknown>),
    (err) => { sharedLucidePromise = undefined; throw err },
  )
  g.__helmx_shared_lucide_react = await sharedLucidePromise
}

function evaluateViaDataUrl(code: string): Promise<Record<string, unknown>> {
  const b64 = typeof Buffer !== 'undefined' ? Buffer.from(code, 'utf8').toString('base64') : btoa(unescape(encodeURIComponent(code)))
  return import(/* @vite-ignore */ `data:text/javascript;base64,${b64}`) as Promise<Record<string, unknown>>
}

function supportsBlobEsmImport(createObjectURL: typeof URL.createObjectURL): Promise<boolean> {
  const cached = blobEsmSupportByFactory.get(createObjectURL)
  if (cached) return cached
  const probe = (async (): Promise<boolean> => {
    let url: string | undefined
    try {
      url = createObjectURL(new Blob(['export {}'], { type: 'text/javascript' }))
      await import(/* @vite-ignore */ url)
      return true
    } catch (err: unknown) {
      if ((err as { code?: unknown })?.code === 'ERR_UNSUPPORTED_ESM_URL_SCHEME') return false
      blobEsmSupportByFactory.delete(createObjectURL)
      return true
    } finally {
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  })()
  blobEsmSupportByFactory.set(createObjectURL, probe)
  return probe
}

async function evaluateModuleCode(code: string): Promise<Record<string, unknown>> {
  if (code.includes('__helmx_shared_lucide_react')) await ensureSharedLucideReact()
  if (typeof window === 'undefined' || typeof URL.createObjectURL !== 'function') return evaluateViaDataUrl(code)
  const createObjectURL = URL.createObjectURL
  const blobUrl = createObjectURL(new Blob([code], { type: 'text/javascript' }))
  if (blobUrl.startsWith('blob:')) {
    let supported: boolean
    try { supported = await supportsBlobEsmImport(createObjectURL) } catch (err) { URL.revokeObjectURL(blobUrl); throw err }
    if (!supported) { URL.revokeObjectURL(blobUrl); return evaluateViaDataUrl(code) }
  }
  try { return (await import(/* @vite-ignore */ blobUrl)) as Record<string, unknown> } finally { URL.revokeObjectURL(blobUrl) }
}

async function readErrorBody(res: Response): Promise<{ code?: string; message: string }> {
  let code: string | undefined
  let message = `HTTP ${res.status}`
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } }
    if (body?.error?.code) code = body.error.code
    if (body?.error?.message) message = body.error.message
  } catch { /* non-JSON */ }
  return { code, message }
}

async function fetchChunkText(pluginId: string, moduleRef: string, contentHash: string, chunkName: string): Promise<string> {
  const nodeLookup = (globalThis as Record<string, unknown>).__helmx_node_chunk_lookup as
    | ((pluginId: string, moduleRef: string, contentHash: string, chunkName: string) => string | undefined)
    | undefined
  const localText = typeof nodeLookup === 'function' ? nodeLookup(pluginId, moduleRef, contentHash, chunkName) : undefined
  if (localText !== undefined) return localText

  const auth = captureAuthTokenSnapshot()
  const url = `/api/plugins/${encodeURIComponent(pluginId)}/client.mjs?module=${encodeURIComponent(moduleRef)}&chunk=${encodeURIComponent(chunkName)}&hash=${encodeURIComponent(contentHash)}`
  let res: Response
  try {
    res = await fetch(url, { headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {} })
  } catch (err) {
    const fallback = typeof nodeLookup === 'function' ? nodeLookup(pluginId, moduleRef, contentHash, chunkName) : undefined
    if (fallback !== undefined) return fallback
    throw new PluginClientError('client_chunk_fetch_failed', `Failed to load plugin ${pluginId} chunk ${chunkName}: ${err instanceof Error ? err.message : String(err)}`, 0)
  }
  if (!res.ok) {
    notifyUnauthorizedResponse(res, undefined, auth)
    const { message } = await readErrorBody(res)
    throw new PluginClientError('client_chunk_http_error', `Plugin ${pluginId} chunk ${chunkName}: ${message}`, res.status)
  }
  return res.text()
}

function getChunkTextDeduped(pluginId: string, moduleRef: string, contentHash: string, chunkName: string): Promise<string> {
  const key = `${pluginId}\0${moduleRef}\0${contentHash}\0${chunkName}`
  const pending = chunkTextFetchCache.get(key)
  if (pending) return pending
  const run = fetchChunkText(pluginId, moduleRef, contentHash, chunkName)
  run.then(() => {}, () => { if (chunkTextFetchCache.get(key) === run) chunkTextFetchCache.delete(key) })
  chunkTextFetchCache.set(key, run)
  return run
}

function evaluateChunk(pluginId: string, moduleRef: string, contentHash: string, chunkName: string, code: string): Promise<Record<string, unknown>> {
  const key = `${pluginId}\0${moduleRef}\0${contentHash}\0${chunkName}`
  const pending = chunkPromiseCache.get(key)
  if (pending) return pending
  trackPluginHash(pluginId, contentHash)
  const run = evaluateModuleCode(code).catch((err: unknown) => {
    if (chunkPromiseCache.get(key) === run) chunkPromiseCache.delete(key)
    throw err
  })
  chunkPromiseCache.set(key, run)
  return run
}

;(globalThis as Record<string, unknown>).__helmx_import_chunk = async (
  pluginId: string,
  moduleRef: string,
  contentHash: string,
  chunkName: string,
  preloads: string[] = [],
): Promise<Record<string, unknown>> => {
  const generation = getPluginClientCacheRevision(pluginId)
  const ordered = [...new Set(preloads.filter((name) => name !== chunkName))]
  const fetches = ordered.map((name) => getChunkTextDeduped(pluginId, moduleRef, contentHash, name))
  const target = getChunkTextDeduped(pluginId, moduleRef, contentHash, chunkName)
  const evaluate = async (name: string, fetched: Promise<string>): Promise<Record<string, unknown>> => {
    const code = await fetched
    if (generation !== getPluginClientCacheRevision(pluginId)) throw invalidatedError(pluginId, `chunk ${name}`)
    return evaluateChunk(pluginId, moduleRef, contentHash, name, code)
  }
  for (const [index, name] of ordered.entries()) await evaluate(name, fetches[index]!)
  return evaluate(chunkName, target)
}

async function fetchModuleText(pluginId: string, moduleRef: string, expectedHash?: string): Promise<{ code: string; contentHash: string }> {
  const auth = captureAuthTokenSnapshot()
  const url = `/api/plugins/${encodeURIComponent(pluginId)}/client.mjs?module=${encodeURIComponent(moduleRef)}${expectedHash !== undefined ? `&hash=${encodeURIComponent(expectedHash)}` : ''}`
  let res: Response
  try {
    res = await fetch(url, { headers: auth.token ? { Authorization: `Bearer ${auth.token}` } : {} })
  } catch (err) {
    throw new PluginClientError('client_module_fetch_failed', `Failed to load plugin ${pluginId} client module ${moduleRef}: ${err instanceof Error ? err.message : String(err)}`, 0)
  }
  if (!res.ok) {
    notifyUnauthorizedResponse(res, undefined, auth)
    const { code, message } = await readErrorBody(res)
    const errCode = res.status === 409 || code === 'client_module_stale' ? (code ?? 'client_module_stale') : 'client_module_http_error'
    throw new PluginClientError(errCode, `Plugin ${pluginId} client module ${moduleRef}: ${message}`, res.status)
  }
  const contentHash = res.headers.get('x-helmx-client-hash') ?? ''
  if (expectedHash !== undefined && contentHash !== expectedHash) {
    throw new PluginClientError('client_module_stale', `Plugin ${pluginId} client module ${moduleRef} hash mismatch (expected ${expectedHash}, got ${contentHash || 'none'})`, 409)
  }
  return { code: await res.text(), contentHash }
}

// Sandboxed clients fetch through the host so the isolated document never receives credentials.
;(globalThis as Record<string, unknown>).__helmx_read_client_asset = async (
  pluginId: string, moduleRef: string, asset?: { hash: string; chunk: string },
): Promise<{ code: string; contentHash: string }> => {
  const generation = getPluginClientCacheRevision(pluginId)
  const result = asset === undefined
    ? await fetchModuleText(pluginId, moduleRef)
    : { code: await getChunkTextDeduped(pluginId, moduleRef, asset.hash, asset.chunk), contentHash: asset.hash }
  if (generation !== getPluginClientCacheRevision(pluginId)) throw invalidatedError(pluginId)
  return result
}

export function loadPluginClientModule(pluginId: string, moduleRef: string, expectedHash?: string): Promise<LoadedClientModule> {
  const key = cacheKey(pluginId, moduleRef)
  const targetHash = expectedHash || undefined
  const epoch = cacheEpoch
  const pluginEpoch = pluginEpochs.get(pluginId)

  if (targetHash !== undefined) {
    const cached = cache.get(key)
    if (cached && cached.contentHash === targetHash) {
      if (cached.resolved !== undefined) return Promise.resolve({ module: cached.resolved, contentHash: cached.contentHash })
      return cached.namespaced.then((module) => {
        if (epoch !== cacheEpoch || pluginEpoch !== pluginEpochs.get(pluginId) || cache.get(key) !== cached) throw invalidatedError(pluginId)
        return { module, contentHash: cached.contentHash }
      })
    }
  }

  const existing = inflightLoads.get(key)
  if (existing) {
    if (existing.expectedHash === targetHash) {
      return existing.promise.then((res) => {
        if (epoch !== cacheEpoch || pluginEpoch !== pluginEpochs.get(pluginId) || existing.moduleEpoch !== (moduleEpochs.get(key) ?? 0)) throw invalidatedError(pluginId)
        return res
      })
    }
    bumpEpoch(moduleEpochs, key)
    inflightLoads.delete(key)
  }

  const myModuleEpoch = moduleEpochs.get(key) ?? 0
  const isCurrent = (): boolean => epoch === cacheEpoch && pluginEpoch === pluginEpochs.get(pluginId) && myModuleEpoch === (moduleEpochs.get(key) ?? 0)
  const assertCurrent = (): void => { if (!isCurrent()) throw invalidatedError(pluginId) }

  let loadPromise!: Promise<LoadedClientModule>
  loadPromise = (async (): Promise<LoadedClientModule> => {
    try {
      const { code, contentHash } = await fetchModuleText(pluginId, moduleRef, targetHash)
      assertCurrent()
      const cached = cache.get(key)
      if (cached && cached.contentHash === contentHash) {
        const module = cached.resolved ?? (await cached.namespaced)
        assertCurrent()
        return { module, contentHash }
      }
      trackPluginHash(pluginId, contentHash)
      const imported = evaluateModuleCode(code).catch((err) => {
        throw new PluginClientError('client_module_import_failed', `Failed to import plugin ${pluginId} client module ${moduleRef}: ${err instanceof Error ? err.message : String(err)}`, 0)
      })
      const entry: CacheEntry = { pluginId, moduleRef, contentHash, namespaced: imported }
      entry.namespaced = imported.then((ns) => {
        if (!isCurrent() || cache.get(key) !== entry) throw invalidatedError(pluginId)
        applyPluginClientCss(pluginId, moduleRef, contentHash, ns)
        entry.resolved = ns
        return ns
      }).catch((err: unknown) => {
        if (cache.get(key) === entry) cache.delete(key)
        throw err
      })
      cache.set(key, entry)
      const module = await entry.namespaced
      assertCurrent()
      return { module, contentHash }
    } catch (err: unknown) {
      if (isCurrent() && err instanceof PluginClientError && (err.status === 409 || err.code === 'client_module_stale')) {
        evictModuleArtifacts(pluginId, moduleRef)
      }
      throw err
    } finally {
      if (inflightLoads.get(key)?.promise === loadPromise) inflightLoads.delete(key)
    }
  })()

  inflightLoads.set(key, { pluginId, moduleRef, expectedHash: targetHash, moduleEpoch: myModuleEpoch, promise: loadPromise })
  return loadPromise
}

export function getCachedClientComponent(pluginId: string, moduleRef: string, exportName: string, expectedHash?: string): ComponentType<Record<string, unknown>> | undefined {
  const cached = cache.get(cacheKey(pluginId, moduleRef))
  if (!cached || (expectedHash && cached.contentHash !== expectedHash)) return undefined
  const mod = cached.resolved
  return mod && typeof mod[exportName] === 'function' ? (mod[exportName] as ComponentType<Record<string, unknown>>) : undefined
}

export function seedPluginClientModule(pluginId: string, moduleRef: string, ns: Record<string, unknown>, contentHash = 'seeded'): void {
  applyPluginClientCss(pluginId, moduleRef, contentHash, ns)
  cache.set(cacheKey(pluginId, moduleRef), { pluginId, moduleRef, contentHash, namespaced: Promise.resolve(ns), resolved: ns })
}

export function requireClientExport(pluginId: string, moduleRef: string, exportName: string, module: Record<string, unknown>): unknown {
  if (!Object.hasOwn(module, exportName)) {
    const available = Object.keys(module).filter((k) => k !== 'default' && k !== '__esModule' && k !== PLUGIN_CLIENT_CSS_EXPORT)
    throw new PluginClientError(
      'client_export_missing',
      `Plugin ${pluginId} module ${moduleRef} has no export ${exportName}${available.length > 0 ? ` (available: ${available.join(', ')})` : ' (module has no exports)'}`,
      0,
    )
  }
  return module[exportName]
}
