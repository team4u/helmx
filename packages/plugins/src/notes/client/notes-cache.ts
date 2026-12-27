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
  type NoteTabSession,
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

// Transfer drafts to a replacement frame without carrying over its writer, timers or view identity.
export interface DocumentSeed extends Partial<Pick<NoteTabSession, 'draftContent' | 'draftTitle' | 'titleError' | 'saveError' | 'saveConflict'>> {
  note: NoteReadResult
  editing?: boolean
  initialFocus?: 'title' | 'body' | null
  viewportSnapshot?: NoteViewportSnapshot | null
}

const emptyCatalog = (): CachedVaultsSnapshot => ({
  vaults: null, loaded: false, metaRev: null, sourcesKey: '', stale: true,
})

type LoadOptions = { metaRev?: number; force?: boolean; sourcesKey?: string }
interface Resource<T> {
  value?: T
  pending?: LoadOptions & { request: Promise<T> }
}

// Keep one slot per resource. An invalidation detaches pending work as well as expiring its value.
const key = Symbol.for('helmx:builtin:notes:shared-cache')
function createStore() {
  return {
    catalog: { value: emptyCatalog() } as Resource<CachedVaultsSnapshot>,
    indexes: new Map<string, Resource<CachedVaultIndexEntry>>(),
    pendingSeedByTabKey: new Map<string, DocumentSeed>(), lastMetaRev: null as number | null,
    listeners: new Set<() => void>(), version: 0,
  }
}
const store = ((globalThis as Record<PropertyKey, unknown>)[key] ??= createStore()) as ReturnType<typeof createStore>

function emit(): void {
  store.version++
  for (const listener of [...store.listeners]) { try { listener() } catch {} }
}

export function subscribeNotesCache(listener: () => void): () => void {
  store.listeners.add(listener)
  return () => { store.listeners.delete(listener) }
}

export const getNotesCacheVersion = () => store.version
export const getCachedVaultIndex = (vaultId: string) => store.indexes.get(vaultId)?.value
export const getCachedVaultsSnapshot = () => store.catalog.value!

function ensure<T extends CachedVaultsSnapshot | CachedVaultIndexEntry>(
  slot: Resource<T>, options: LoadOptions, load: () => Promise<T>,
): Promise<T> {
  const { metaRev, sourcesKey, force } = options
  const matches = (entry: { metaRev?: number | null; sourcesKey?: string }) =>
    (metaRev === undefined || entry.metaRev === metaRev) && (sourcesKey === undefined || entry.sourcesKey === sourcesKey)
  if (!force && slot.value && !slot.value.stale && matches(slot.value)) return Promise.resolve(slot.value)
  if (!force && slot.pending && matches(slot.pending)) return slot.pending.request
  // The promise itself is the generation token. A synchronous client error also settles after registration.
  const request: Promise<T> = load().then(next => {
    if (slot.pending?.request !== request) return next.stale ? next : slot.value ?? next
    slot.pending = undefined
    if (next !== slot.value) {
      slot.value = next
      emit()
    }
    return next
  })
  slot.pending = { metaRev, sourcesKey, request }
  return request
}

export async function ensureNotesVaults(ctx: PluginClientContext, options: LoadOptions = {}) {
  const result = await ensure(store.catalog, options, async () => {
    const catalog = getCachedVaultsSnapshot()
    try {
      const res = await ctx.callAction('vaults', {}) as NotesVaultsResult
      if (Array.isArray(res?.vaults) && res.vaults.length) return {
        vaults: res.vaults, loaded: true, stale: false,
        metaRev: options.metaRev ?? catalog.metaRev, sourcesKey: options.sourcesKey ?? catalog.sourcesKey,
      }
    } catch { /* Retain the last catalog until the next successful refresh. */ }
    return catalog
  })
  return result.vaults
}

export function ensureNotesVaultIndex(ctx: PluginClientContext, vaultId: string, options: LoadOptions & { live?: boolean } = {}) {
  const slot = store.indexes.get(vaultId) ?? {}
  store.indexes.set(vaultId, slot)
  const { metaRev, live } = options
  return ensure<CachedVaultIndexEntry>(slot, options, async () => {
    try {
      const data = await ctx.callAction('index', { ...vaultActionParam(vaultId), ...(live && { live }) }) as NotesIndexResult
      return { data, revision: store.version + 1, nodeOffline: false, metaRev: metaRev ?? null, stale: false }
    } catch (err) {
      return {
        ...slot.value, error: err instanceof Error ? err.message : String(err),
        nodeOffline: isNodeOfflineError(err), metaRev: metaRev ?? slot.value?.metaRev ?? null, stale: true,
      }
    }
  })
}

function invalidate<T extends CachedVaultIndexEntry | CachedVaultsSnapshot>(slot: Resource<T>, exceptRev?: number) {
  if (exceptRev === undefined || slot.pending?.metaRev !== exceptRev) slot.pending = undefined
  if (slot.value && slot.value.metaRev !== exceptRev) slot.value = { ...slot.value, stale: true }
}

export function invalidateNotesCacheForMetaRev(metaRev: number): boolean {
  const previous = store.lastMetaRev
  store.lastMetaRev = metaRev
  if (previous === null || previous === metaRev) return false
  invalidate(store.catalog, metaRev)
  for (const slot of store.indexes.values()) invalidate(slot, metaRev)
  return true
}

export function invalidateNotesVaultIndex(vaultId?: string): void {
  if (vaultId === undefined) for (const slot of store.indexes.values()) invalidate(slot)
  else {
    const slot = store.indexes.get(vaultId)
    if (slot) invalidate(slot)
  }
}

export function clearNotesVaultIndexOfflineState(vaultId: string): void {
  const slot = store.indexes.get(vaultId)
  if (!slot?.value || (!slot.value.nodeOffline && slot.value.error === undefined)) return
  slot.value = { ...slot.value, nodeOffline: false, error: undefined, stale: true }
  emit()
}

export function seedNotesDocument(key: string, seed: DocumentSeed): void {
  if (!seed.editing && store.pendingSeedByTabKey.get(key)?.editing) return
  store.pendingSeedByTabKey.set(key, seed)
}

export function takeNotesDocumentSeed(key: string, acceptEdit = true): DocumentSeed | undefined {
  const { pendingSeedByTabKey } = store
  const seed = pendingSeedByTabKey.get(key)
  if (seed?.editing && !acceptEdit) return
  pendingSeedByTabKey.delete(key)
  return seed
}

export function resetNotesCacheForTests(): void {
  invalidateNotesVaultIndex()
  store.indexes.clear()
  store.catalog.pending = undefined
  store.catalog.value = emptyCatalog()
  store.pendingSeedByTabKey.clear()
  store.lastMetaRev = null
  emit()
}
