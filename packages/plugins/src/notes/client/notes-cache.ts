/**
 * Module-scoped shared SWR cache for `builtin:notes` (`NotesLibraryScreen`),
 * stored on `globalThis` via `Symbol.for(...)` so multi-doc tabs share vaults & index in 0ms.
 */
import type { NotesIndexResult, NotesVaultsResult } from '../contracts.js'
import type { PluginClientContext } from '@helmx/protocol/browser'
import type { NoteViewportSnapshot } from './viewport-anchor.ts'
import {
  isNodeOfflineError,
  vaultActionParam,
  type NoteReadResult,
  type NotesVaultInfo,
} from './models.ts'

export interface CachedVaultIndexEntry {
  readonly revision?: number
  readonly data?: NotesIndexResult
  readonly error?: string
  readonly nodeOffline: boolean
  readonly metaRev: number | null
  readonly stale: boolean
}

export interface CachedVaultsSnapshot {
  readonly vaults: NotesVaultInfo[] | null
  readonly loaded: boolean
  readonly metaRev: number | null
  readonly sourcesKey: string
  readonly stale: boolean
}

interface DocumentSeed {
  note: NoteReadResult
  editing?: boolean
  draftContent?: string
  initialFocus?: 'title' | 'body' | null
  viewportSnapshot?: NoteViewportSnapshot | null
}

const emptyCatalog = (): CachedVaultsSnapshot => ({
  vaults: null, loaded: false, metaRev: null, sourcesKey: '', stale: true,
})

interface NotesSharedCacheStore {
  catalog: CachedVaultsSnapshot
  vaultsInFlight?: Promise<NotesVaultInfo[] | null>
  indexByVault: Map<string, CachedVaultIndexEntry>
  indexInFlightByVault: Map<string, { metaRev?: number; request: Promise<CachedVaultIndexEntry> }>
  pendingSeedByTabKey: Map<string, DocumentSeed>
  lastMetaRev: number | null
  listeners: Set<() => void>
  version: number
}

const NOTES_SHARED_CACHE_KEY = Symbol.for('helmx:builtin:notes:shared-cache')

function getStore(): NotesSharedCacheStore {
  const g = globalThis as Record<PropertyKey, unknown>
  return (g[NOTES_SHARED_CACHE_KEY] ??= {
    catalog: emptyCatalog(), indexByVault: new Map(), indexInFlightByVault: new Map(),
    pendingSeedByTabKey: new Map(), lastMetaRev: null, listeners: new Set(), version: 0,
  } satisfies NotesSharedCacheStore) as NotesSharedCacheStore
}

function emit(store: NotesSharedCacheStore): void {
  store.version += 1
  for (const listener of [...store.listeners]) { try { listener() } catch {} }
}

export function subscribeNotesCache(listener: () => void): () => void {
  const store = getStore()
  store.listeners.add(listener)
  return () => { store.listeners.delete(listener) }
}

export const getNotesCacheVersion = (): number => getStore().version
export const getCachedVaultIndex = (vaultId: string): CachedVaultIndexEntry | undefined => getStore().indexByVault.get(vaultId)
export const getCachedVaultsSnapshot = (): CachedVaultsSnapshot => ({ ...getStore().catalog })

export async function ensureNotesVaults(
  ctx: PluginClientContext,
  { metaRev, sourcesKey, force }: { metaRev?: number; sourcesKey?: string; force?: boolean } = {},
): Promise<NotesVaultInfo[] | null> {
  const store = getStore()
  const { catalog } = store
  if (!force && (sourcesKey === undefined || catalog.sourcesKey === sourcesKey)) {
    if (catalog.loaded && !catalog.stale && (metaRev === undefined || catalog.metaRev === metaRev)) return catalog.vaults
    if (store.vaultsInFlight) return store.vaultsInFlight
  }

  // The promise itself is the generation token. A superseded request can neither
  // publish nor clear a replacement, even if that replacement has already finished.
  const load = async () => {
    try {
      const res = await ctx.callAction('vaults', {}) as Partial<NotesVaultsResult> | undefined
      if (store.vaultsInFlight === request && Array.isArray(res?.vaults) && res.vaults.length) {
        store.catalog = {
          vaults: res.vaults, loaded: true, stale: false,
          metaRev: metaRev ?? catalog.metaRev, sourcesKey: sourcesKey ?? catalog.sourcesKey,
        }
        emit(store)
      }
    } catch { /* Retain the last catalog until the next successful refresh. */ }
    return store.catalog.vaults
  }
  const request = load()
  store.vaultsInFlight = request
  try { return await request } finally {
    if (store.vaultsInFlight === request) delete store.vaultsInFlight
  }
}

export async function ensureNotesVaultIndex(
  ctx: PluginClientContext,
  vaultId: string,
  options: { metaRev?: number; force?: boolean; live?: boolean } = {},
): Promise<CachedVaultIndexEntry> {
  const store = getStore()
  const { metaRev, force = false } = options
  const existing = store.indexByVault.get(vaultId)
  if (!force && existing?.data !== undefined && !existing.stale && (metaRev === undefined || existing.metaRev === metaRev)) return existing
  if (!force) {
    const inFlight = store.indexInFlightByVault.get(vaultId)
    if (inFlight && (metaRev === undefined || inFlight.metaRev === metaRev)) return inFlight.request
  }

  const { indexByVault, indexInFlightByVault } = store
  // A synchronous client error must also settle after the in-flight entry is registered.
  let response: Promise<unknown>
  try { response = ctx.callAction('index', { ...vaultActionParam(vaultId), ...(options.live ? { live: true } : {}) }) }
  catch (err) { response = Promise.reject(err) }
  const load = async (): Promise<CachedVaultIndexEntry> => {
    let next: CachedVaultIndexEntry
    try {
      const data = await response as NotesIndexResult
      next = { data, revision: store.version + 1, error: undefined, nodeOffline: false, metaRev: metaRev ?? null, stale: false }
    } catch (err) {
      const prev = indexByVault.get(vaultId)
      next = {
        ...(prev?.data !== undefined ? { data: prev.data, revision: prev.revision } : {}),
        error: err instanceof Error ? err.message : String(err),
        nodeOffline: isNodeOfflineError(err), metaRev: metaRev ?? prev?.metaRev ?? null, stale: true,
      }
    }
    if (indexInFlightByVault.get(vaultId)?.request !== request) return next.stale ? next : indexByVault.get(vaultId) ?? next
    indexInFlightByVault.delete(vaultId)
    indexByVault.set(vaultId, next)
    emit(store)
    return next
  }
  const request = load()
  indexInFlightByVault.set(vaultId, { metaRev, request })
  return request
}

export function invalidateNotesCacheForMetaRev(metaRev: number): boolean {
  const store = getStore()
  if (store.lastMetaRev === null) { store.lastMetaRev = metaRev; return false }
  if (metaRev === store.lastMetaRev) return false
  store.lastMetaRev = metaRev
  store.catalog = { ...store.catalog, stale: true }
  invalidateNotesVaultIndex()
  return true
}

export function invalidateNotesVaultIndex(vaultId?: string): void {
  const store = getStore()
  const ids = vaultId !== undefined ? [vaultId] : [...store.indexByVault.keys()]
  for (const id of ids) {
    const entry = store.indexByVault.get(id)
    if (entry && !entry.stale) store.indexByVault.set(id, { ...entry, stale: true })
  }
}

export function clearNotesVaultIndexOfflineState(vaultId: string): void {
  const store = getStore()
  const entry = store.indexByVault.get(vaultId)
  if (!entry || (!entry.nodeOffline && entry.error === undefined)) return
  store.indexByVault.set(vaultId, { ...entry, nodeOffline: false, error: undefined, stale: true })
  emit(store)
}

export function seedNotesDocument(key: string, seed: DocumentSeed): void {
  getStore().pendingSeedByTabKey.set(key, seed)
}

export function takeNotesDocumentSeed(key: string): DocumentSeed | undefined {
  const { pendingSeedByTabKey } = getStore()
  const seed = pendingSeedByTabKey.get(key)
  pendingSeedByTabKey.delete(key)
  return seed
}

export function resetNotesCacheForTests(): void {
  const s = getStore()
  s.catalog = emptyCatalog()
  delete s.vaultsInFlight
  s.indexByVault.clear()
  s.indexInFlightByVault.clear()
  s.pendingSeedByTabKey.clear(); s.lastMetaRev = null
  emit(s)
}
