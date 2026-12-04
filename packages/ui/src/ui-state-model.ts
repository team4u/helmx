/**
 * Universal client UI state persistence model (`UiStateStore`).
 *
 * Pure TypeScript with zero React or DOM globals at module load (SSR and Node
 * unit-test safe). Supports three persistence tiers:
 * - `'session'`: per-tab `sessionStorage` only;
 * - `'local'`: cross-tab `localStorage` only (default);
 * - `'hybrid'`: writes to both `sessionStorage` and `localStorage`, reads
 *   `sessionStorage` first and falls back to `localStorage` so independent tabs
 *   diverge cleanly while brand-new tabs inherit the latest workspace state.
 *
 * Entries are stored individually as compact `{ "v": <payload>, "t": <ts> }`
 * JSON envelopes with zero global index key (no write amplification or cross-tab
 * index contention). Scope LRU eviction, `evictScope`, `evictOwner`, and
 * `clearAll` scan native `storage.key(i)` combined with an in-memory `knownKeys`
 * set (for minimal mock storages without `.key()`).
 */

export const UI_STATE_STORAGE_PREFIX = 'helmx:state:v1:'
export const DEFAULT_UI_STATE_MAX_BYTES = 32 * 1024
export const DEFAULT_UI_STATE_MAX_SCOPES = 30

export type UiStateTier = 'session' | 'local' | 'hybrid'

export type UiStateStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> & {
  readonly length?: number
  key?: (index: number) => string | null
}

export interface UiStateAddress {
  owner: string
  key: string
  scopeKey?: string
}

export interface UiStateReadWriteOptions<T = unknown> {
  tier?: UiStateTier
  parse?: (raw: unknown) => T | undefined
  serialize?: (value: T) => unknown
  debounceMs?: number
  maxBytes?: number
  maxScopes?: number
}

export interface UiStateStoreOptions {
  sessionStorage?: UiStateStorageLike | null
  localStorage?: UiStateStorageLike | null
  keyPrefix?: string
  autoBindUnload?: boolean
}

interface NormalizedAddress {
  readonly owner: string
  readonly key: string
  readonly scopeKey: string | undefined
  readonly baseKey: string
  readonly canonicalKey: string
}

interface CacheEntry {
  value: unknown
  readonly addr: NormalizedAddress
  ts: number
  persistedTiers: number
}

interface PendingWrite {
  timer: ReturnType<typeof setTimeout>
  readonly addr: NormalizedAddress
  readonly entry: CacheEntry
  readonly json: string
  readonly tier: UiStateTier
}

interface StoredEnvelope {
  readonly v: unknown
  readonly t: number
}

const DEFAULT_TIER: UiStateTier = 'local'
const TIER_MASK_NONE = 0
const TIER_MASK_SESSION = 1
const TIER_MASK_LOCAL = 2
const TIER_MASK_HYBRID = TIER_MASK_SESSION | TIER_MASK_LOCAL

let cachedTextEncoder: TextEncoder | undefined
let lastMonotonicTs = 0

function nextMonotonicTimestamp(): number {
  const next = Math.max(Date.now(), lastMonotonicTs + 1)
  lastMonotonicTs = next
  return next
}

function tierToMask(tier: UiStateTier): number {
  if (tier === 'session') return TIER_MASK_SESSION
  if (tier === 'local') return TIER_MASK_LOCAL
  return TIER_MASK_HYBRID
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    cachedTextEncoder ??= new TextEncoder()
    return cachedTextEncoder.encode(text).byteLength
  }
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

function normalizeScopeKey(scopeKey: string | undefined): string | undefined {
  return scopeKey !== undefined && scopeKey.length > 0 ? scopeKey : undefined
}

function buildBaseKey(prefix: string, owner: string, key: string): string {
  return `${prefix}${encodeURIComponent(owner)}:${encodeURIComponent(key)}`
}

function normalizeAddress(prefix: string, addr: UiStateAddress): NormalizedAddress {
  const scopeKey = normalizeScopeKey(addr.scopeKey)
  const baseKey = buildBaseKey(prefix, addr.owner, addr.key)
  const canonicalKey = scopeKey !== undefined ? `${baseKey}@${encodeURIComponent(scopeKey)}` : baseKey
  return {
    owner: addr.owner,
    key: addr.key,
    scopeKey,
    baseKey,
    canonicalKey,
  }
}

function parseCanonicalKey(prefix: string, rawKey: string): NormalizedAddress | null {
  if (!rawKey.startsWith(prefix)) return null
  const body = rawKey.slice(prefix.length)
  if (body.length === 0) return null
  const colonIdx = body.indexOf(':')
  if (colonIdx === -1) return null
  const encOwner = body.slice(0, colonIdx)
  const rest = body.slice(colonIdx + 1)
  const atIdx = rest.indexOf('@')
  try {
    const owner = decodeURIComponent(encOwner)
    if (atIdx === -1) {
      const key = decodeURIComponent(rest)
      return normalizeAddress(prefix, { owner, key })
    }
    const encKey = rest.slice(0, atIdx)
    const encScope = rest.slice(atIdx + 1)
    if (encScope.length === 0) return null
    const key = decodeURIComponent(encKey)
    const scopeKey = decodeURIComponent(encScope)
    return normalizeAddress(prefix, { owner, key, scopeKey })
  } catch {
    return null
  }
}

function parseStoredEnvelope(raw: string): StoredEnvelope | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    return null
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return null
  }
  const record = decoded as Record<string, unknown>
  if (!Object.hasOwn(record, 'v')) return null
  const t = record['t']
  if (typeof t !== 'number' || !Number.isFinite(t)) return null
  return { v: record['v'], t }
}

function resolveDefaultStorage(kind: 'sessionStorage' | 'localStorage'): UiStateStorageLike | null {
  if (typeof window === 'undefined') return null
  try {
    const candidate = window[kind]
    if (
      candidate === null ||
      candidate === undefined ||
      typeof candidate.getItem !== 'function' ||
      typeof candidate.setItem !== 'function' ||
      typeof candidate.removeItem !== 'function'
    ) {
      return null
    }
    return candidate
  } catch {
    return null
  }
}

function safeGetItem(storage: UiStateStorageLike | null, key: string): string | null {
  if (storage === null) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function safeSetItem(storage: UiStateStorageLike | null, key: string, value: string): boolean {
  if (storage === null) return false
  try {
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

function safeRemoveItem(storage: UiStateStorageLike | null, key: string): void {
  if (storage === null) return
  try {
    storage.removeItem(key)
  } catch {
    // Storage may throw in restricted/private environments; ignore on cleanup.
  }
}

function scanStorageKeysWithPrefix(storage: UiStateStorageLike | null, prefix: string): string[] {
  if (storage === null || typeof storage.key !== 'function') return []
  const matched: string[] = []
  try {
    const len = typeof storage.length === 'number' ? storage.length : 0
    for (let i = 0; i < len; i++) {
      const key = storage.key(i)
      if (typeof key === 'string' && key.startsWith(prefix)) {
        matched.push(key)
      }
    }
  } catch {
    return matched
  }
  return matched
}

export class UiStateStore {
  private readonly sessionStorage: UiStateStorageLike | null
  private readonly localStorage: UiStateStorageLike | null
  private readonly keyPrefix: string
  private readonly cache = new Map<string, CacheEntry>()
  private readonly knownKeys = new Set<string>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly pendingWrites = new Map<string, PendingWrite>()
  private unbindUnload: (() => void) | null = null

  constructor(options: UiStateStoreOptions = {}) {
    this.sessionStorage =
      options.sessionStorage === undefined
        ? resolveDefaultStorage('sessionStorage')
        : options.sessionStorage
    this.localStorage =
      options.localStorage === undefined
        ? resolveDefaultStorage('localStorage')
        : options.localStorage
    this.keyPrefix = options.keyPrefix ?? UI_STATE_STORAGE_PREFIX

    if (options.autoBindUnload !== false) {
      this.bindUnloadListeners()
    }
  }

  get<T>(addr: UiStateAddress, initialValue: T, options?: UiStateReadWriteOptions<T>): T {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    const cached = this.cache.get(normalized.canonicalKey)
    if (cached !== undefined) {
      return cached.value as T
    }

    const tier = options?.tier ?? DEFAULT_TIER
    for (const { storage, mask } of this.resolveReadStorages(tier)) {
      const raw = safeGetItem(storage, normalized.canonicalKey)
      if (raw === null) continue
      const parsed = this.parseRawEnvelope(raw, options?.parse)
      if (!parsed.ok) continue
      this.knownKeys.add(normalized.canonicalKey)
      this.cache.set(normalized.canonicalKey, {
        value: parsed.value,
        addr: normalized,
        ts: parsed.ts,
        persistedTiers: mask,
      })
      return parsed.value
    }

    return initialValue
  }

  has<T = unknown>(addr: UiStateAddress, options?: UiStateReadWriteOptions<T>): boolean {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    if (this.cache.has(normalized.canonicalKey)) return true

    const tier = options?.tier ?? DEFAULT_TIER
    for (const { storage } of this.resolveReadStorages(tier)) {
      const raw = safeGetItem(storage, normalized.canonicalKey)
      if (raw === null) continue
      const parsed = this.parseRawEnvelope(raw, options?.parse)
      if (parsed.ok) return true
    }

    return false
  }

  set<T>(addr: UiStateAddress, value: T, options?: UiStateReadWriteOptions<T>): void {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    const tier = options?.tier ?? DEFAULT_TIER
    const requestedMask = tierToMask(tier)
    const maxBytes = options?.maxBytes ?? DEFAULT_UI_STATE_MAX_BYTES
    const maxScopes = options?.maxScopes ?? DEFAULT_UI_STATE_MAX_SCOPES
    const debounceMs = options?.debounceMs ?? 0

    // Idempotency short-circuit: skip serialization, storage I/O, debounce churn,
    // and listener notifications when the exact cached value already covers the tier.
    const existing = this.cache.get(normalized.canonicalKey)
    const sameValue = existing !== undefined && Object.is(existing.value, value)
    if (sameValue) {
      const alreadyPersisted = (existing.persistedTiers & requestedMask) === requestedMask
      const pending = this.pendingWrites.get(normalized.canonicalKey)
      const coveredByPending =
        debounceMs > 0 &&
        pending !== undefined &&
        ((existing.persistedTiers | tierToMask(pending.tier)) & requestedMask) === requestedMask
      if (alreadyPersisted || coveredByPending) {
        return
      }
    }

    const ts = nextMonotonicTimestamp()
    const entry: CacheEntry = {
      value,
      addr: normalized,
      ts,
      persistedTiers: sameValue ? existing.persistedTiers : TIER_MASK_NONE,
    }
    this.cache.set(normalized.canonicalKey, entry)
    this.knownKeys.add(normalized.canonicalKey)

    // Cancel any previously scheduled debounced write for this key so stale payloads never win.
    this.cancelPendingWrite(normalized.canonicalKey)

    const encoded = this.serializeEnvelope(value, ts, options?.serialize)
    if (encoded === null || utf8ByteLength(encoded) > maxBytes) {
      // Keep oversized/unserializable value in memory only and remove stale storage entries
      // so reloads never resurrect outdated disk state or trip Web Storage quotas.
      entry.persistedTiers &= ~requestedMask
      this.removeFromTiers(normalized, tier)
    } else if (debounceMs > 0) {
      const timer = setTimeout(() => {
        this.pendingWrites.delete(normalized.canonicalKey)
        const writtenMask = this.writeToTiers(normalized, encoded, tier)
        if (this.cache.get(normalized.canonicalKey) === entry) {
          entry.persistedTiers |= writtenMask
        }
      }, debounceMs)
      this.pendingWrites.set(normalized.canonicalKey, {
        timer,
        addr: normalized,
        entry,
        json: encoded,
        tier,
      })
    } else {
      entry.persistedTiers |= this.writeToTiers(normalized, encoded, tier)
    }

    const evictedKeys =
      normalized.scopeKey !== undefined ? this.evictOverflowScopes(normalized, maxScopes) : []

    this.notifyKey(normalized.canonicalKey)
    for (const evictedKey of evictedKeys) {
      this.notifyKey(evictedKey)
    }
  }

  clear<T = unknown>(addr: UiStateAddress, options?: UiStateReadWriteOptions<T>): void {
    const normalized = normalizeAddress(this.keyPrefix, addr)

    // Synchronously cancel any pending debounced write BEFORE deleting (anti-zombie guarantee).
    this.cancelPendingWrite(normalized.canonicalKey)
    this.cache.delete(normalized.canonicalKey)

    if (options?.tier === undefined || options.tier === 'hybrid') {
      this.knownKeys.delete(normalized.canonicalKey)
      for (const storage of this.resolveAllStorages()) {
        safeRemoveItem(storage, normalized.canonicalKey)
      }
    } else {
      this.removeFromTiers(normalized, options.tier)
      if (this.resolveAllStorages().length <= 1) {
        this.knownKeys.delete(normalized.canonicalKey)
      }
    }

    this.notifyKey(normalized.canonicalKey)
  }

  subscribe(addr: UiStateAddress, listener: () => void): () => void {
    const normalized = normalizeAddress(this.keyPrefix, addr)
    let set = this.listeners.get(normalized.canonicalKey)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(normalized.canonicalKey, set)
    }
    set.add(listener)
    return () => {
      const current = this.listeners.get(normalized.canonicalKey)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) {
        this.listeners.delete(normalized.canonicalKey)
      }
    }
  }

  flushAll(): void {
    if (this.pendingWrites.size === 0) return
    const snapshot = [...this.pendingWrites.entries()]
    this.pendingWrites.clear()
    for (const [, pending] of snapshot) {
      clearTimeout(pending.timer)
      const writtenMask = this.writeToTiers(pending.addr, pending.json, pending.tier)
      if (this.cache.get(pending.addr.canonicalKey) === pending.entry) {
        pending.entry.persistedTiers |= writtenMask
      }
    }
  }

  evictScope(scopeKey: string): void {
    const normalizedScope = normalizeScopeKey(scopeKey)
    if (normalizedScope === undefined) return

    const candidates = this.collectAllCandidateKeys(this.keyPrefix)
    for (const key of this.listeners.keys()) {
      candidates.add(key)
    }

    const affectedKeys: string[] = []
    const storages = this.resolveAllStorages()
    for (const key of candidates) {
      const parsed = parseCanonicalKey(this.keyPrefix, key)
      if (parsed?.scopeKey !== normalizedScope) continue
      affectedKeys.push(key)
      this.cancelPendingWrite(key)
      this.cache.delete(key)
      this.knownKeys.delete(key)
      for (const storage of storages) {
        safeRemoveItem(storage, key)
      }
    }

    for (const key of affectedKeys) {
      this.notifyKey(key)
    }
  }

  evictOwner(owner: string): void {
    const ownerBasePrefix = `${this.keyPrefix}${encodeURIComponent(owner)}:`
    const candidates = this.collectAllCandidateKeys(ownerBasePrefix)
    for (const key of this.listeners.keys()) {
      if (key.startsWith(ownerBasePrefix)) {
        candidates.add(key)
      }
    }

    const affectedKeys: string[] = []
    const storages = this.resolveAllStorages()
    for (const key of candidates) {
      affectedKeys.push(key)
      this.cancelPendingWrite(key)
      this.cache.delete(key)
      this.knownKeys.delete(key)
      for (const storage of storages) {
        safeRemoveItem(storage, key)
      }
    }

    for (const key of affectedKeys) {
      this.notifyKey(key)
    }
  }

  clearAll(): void {
    for (const pending of this.pendingWrites.values()) {
      clearTimeout(pending.timer)
    }
    this.pendingWrites.clear()

    const toRemove = this.collectAllCandidateKeys(this.keyPrefix)
    this.cache.clear()
    this.knownKeys.clear()

    for (const storage of this.resolveAllStorages()) {
      for (const key of toRemove) {
        safeRemoveItem(storage, key)
      }
    }

    const listenerKeys = [...this.listeners.keys()]
    for (const key of listenerKeys) {
      this.notifyKey(key)
    }
  }

  dispose(): void {
    this.flushAll()
    for (const pending of this.pendingWrites.values()) {
      clearTimeout(pending.timer)
    }
    this.pendingWrites.clear()
    if (this.unbindUnload !== null) {
      this.unbindUnload()
      this.unbindUnload = null
    }
  }

  private bindUnloadListeners(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    const onPageHide = (): void => {
      this.flushAll()
    }
    window.addEventListener('pagehide', onPageHide)

    const hasDocument =
      typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    const onVisibilityChange = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.flushAll()
      }
    }
    if (hasDocument) {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    this.unbindUnload = () => {
      window.removeEventListener('pagehide', onPageHide)
      if (hasDocument && typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }

  private resolveReadStorages(
    tier: UiStateTier,
  ): Array<{ storage: UiStateStorageLike; mask: number }> {
    const out: Array<{ storage: UiStateStorageLike; mask: number }> = []
    if ((tier === 'session' || tier === 'hybrid') && this.sessionStorage !== null) {
      out.push({ storage: this.sessionStorage, mask: TIER_MASK_SESSION })
    }
    if (
      (tier === 'local' || tier === 'hybrid') &&
      this.localStorage !== null &&
      this.localStorage !== this.sessionStorage
    ) {
      out.push({ storage: this.localStorage, mask: TIER_MASK_LOCAL })
    }
    return out
  }

  private resolveAllStorages(): UiStateStorageLike[] {
    const out: UiStateStorageLike[] = []
    if (this.sessionStorage !== null) out.push(this.sessionStorage)
    if (this.localStorage !== null && this.localStorage !== this.sessionStorage) {
      out.push(this.localStorage)
    }
    return out
  }

  private collectAllCandidateKeys(prefix: string): Set<string> {
    const keys = new Set<string>()
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) keys.add(key)
    }
    for (const key of this.pendingWrites.keys()) {
      if (key.startsWith(prefix)) keys.add(key)
    }
    for (const key of this.knownKeys) {
      if (key.startsWith(prefix)) keys.add(key)
    }
    for (const storage of this.resolveAllStorages()) {
      for (const key of scanStorageKeysWithPrefix(storage, prefix)) {
        keys.add(key)
      }
    }
    return keys
  }

  private parseRawEnvelope<T>(
    raw: string,
    parse?: (raw: unknown) => T | undefined,
  ): { ok: true; value: T; ts: number } | { ok: false } {
    const envelope = parseStoredEnvelope(raw)
    if (envelope === null) return { ok: false }
    if (parse === undefined) {
      return { ok: true, value: envelope.v as T, ts: envelope.t }
    }
    try {
      const validated = parse(envelope.v)
      if (validated === undefined) return { ok: false }
      return { ok: true, value: validated, ts: envelope.t }
    } catch {
      return { ok: false }
    }
  }

  private serializeEnvelope<T>(
    value: T,
    ts: number,
    serialize?: (value: T) => unknown,
  ): string | null {
    try {
      const payload = serialize !== undefined ? serialize(value) : value
      if (payload === undefined) return null
      const json = JSON.stringify({ v: payload, t: ts })
      return typeof json === 'string' ? json : null
    } catch {
      return null
    }
  }

  private cancelPendingWrite(canonicalKey: string): void {
    const pending = this.pendingWrites.get(canonicalKey)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    this.pendingWrites.delete(canonicalKey)
  }

  private writeToTiers(addr: NormalizedAddress, json: string, tier: UiStateTier): number {
    let succeededMask = TIER_MASK_NONE
    const writeSession = tier === 'session' || tier === 'hybrid'
    const writeLocal = tier === 'local' || tier === 'hybrid'

    if (writeSession) {
      if (this.sessionStorage === null) {
        succeededMask |= TIER_MASK_SESSION
      } else if (safeSetItem(this.sessionStorage, addr.canonicalKey, json)) {
        succeededMask |= TIER_MASK_SESSION
      } else {
        // Remove stale copy on quota failure so a reload never resurrects old state.
        safeRemoveItem(this.sessionStorage, addr.canonicalKey)
      }
    }

    if (writeLocal) {
      if (this.localStorage === null) {
        succeededMask |= TIER_MASK_LOCAL
      } else if (this.localStorage === this.sessionStorage) {
        if ((succeededMask & TIER_MASK_SESSION) !== 0) {
          succeededMask |= TIER_MASK_LOCAL
        }
      } else if (safeSetItem(this.localStorage, addr.canonicalKey, json)) {
        succeededMask |= TIER_MASK_LOCAL
      } else {
        safeRemoveItem(this.localStorage, addr.canonicalKey)
      }
    }

    return succeededMask
  }

  private removeFromTiers(addr: NormalizedAddress, tier: UiStateTier): void {
    if ((tier === 'session' || tier === 'hybrid') && this.sessionStorage !== null) {
      safeRemoveItem(this.sessionStorage, addr.canonicalKey)
    }
    if (
      (tier === 'local' || tier === 'hybrid') &&
      this.localStorage !== null &&
      this.localStorage !== this.sessionStorage
    ) {
      safeRemoveItem(this.localStorage, addr.canonicalKey)
    }
  }

  private evictOverflowScopes(addr: NormalizedAddress, maxScopes: number): string[] {
    const limit = Math.max(1, Math.floor(maxScopes))
    const scopePrefix = `${addr.baseKey}@`
    const candidates = this.collectAllCandidateKeys(scopePrefix)
    candidates.add(addr.canonicalKey)

    if (candidates.size <= limit) return []

    const storages = this.resolveAllStorages()
    const liveOthers: Array<{ key: string; ts: number }> = []
    for (const key of candidates) {
      if (key === addr.canonicalKey) continue
      const cached = this.cache.get(key)
      if (cached !== undefined) {
        liveOthers.push({ key, ts: cached.ts })
        continue
      }
      let found = false
      let latestTs = 0
      for (const storage of storages) {
        const raw = safeGetItem(storage, key)
        if (raw === null) continue
        found = true
        const envelope = parseStoredEnvelope(raw)
        if (envelope !== null && envelope.t > latestTs) {
          latestTs = envelope.t
        }
      }
      if (found) {
        liveOthers.push({ key, ts: latestTs })
      } else {
        this.knownKeys.delete(key)
      }
    }

    const overflow = liveOthers.length + 1 - limit
    if (overflow <= 0) return []

    liveOthers.sort((a, b) => a.ts - b.ts)
    const evictedKeys: string[] = []
    for (let i = 0; i < overflow; i++) {
      const victim = liveOthers[i]
      if (victim === undefined) break
      this.cancelPendingWrite(victim.key)
      this.cache.delete(victim.key)
      this.knownKeys.delete(victim.key)
      for (const storage of storages) {
        safeRemoveItem(storage, victim.key)
      }
      evictedKeys.push(victim.key)
    }
    return evictedKeys
  }

  private notifyKey(canonicalKey: string): void {
    const set = this.listeners.get(canonicalKey)
    if (set === undefined || set.size === 0) return
    for (const listener of [...set]) {
      listener()
    }
  }
}
