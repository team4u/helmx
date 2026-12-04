/**
 * Universal client UI state persistence (`UiStateStore`, `<UiStateProvider>`,
 * `<UiStateScope>`, `usePersistedState`) and `<ScreenSection persistKey>` tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  DEFAULT_UI_STATE_MAX_BYTES,
  DEFAULT_UI_STATE_MAX_SCOPES,
  ScreenSection,
  UI_STATE_STORAGE_PREFIX,
  UiScope,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  usePersistedState,
  useUiStateScope,
  type UiStateStorageLike,
} from '../src/index.js'
import { resetHappyDom } from './helpers/dom-harness.js'

const e = React.createElement

interface MockStorageController extends UiStateStorageLike {
  readonly data: Map<string, string>
  setCalls: number
}

function createMockStorage(options?: { withEnumeration?: boolean }): MockStorageController {
  const data = new Map<string, string>()
  const base: MockStorageController = {
    data,
    setCalls: 0,
    getItem(key: string): string | null {
      return data.has(key) ? (data.get(key) ?? null) : null
    },
    setItem(key: string, value: string): void {
      base.setCalls += 1
      data.set(key, String(value))
    },
    removeItem(key: string): void {
      data.delete(key)
    },
  }
  if (options?.withEnumeration === true) {
    Object.defineProperty(base, 'length', {
      enumerable: true,
      get: () => data.size,
    })
    base.key = (index: number): string | null => {
      const keys = [...data.keys()]
      return index >= 0 && index < keys.length ? (keys[index] ?? null) : null
    }
  }
  return base
}

function encodeEnvelope(v: unknown, t = Date.now()): string {
  return JSON.stringify({ v, t })
}

function decodeEnvelope(raw: string | null): { v: unknown; t: number } | null {
  if (raw === null) return null
  const parsed = JSON.parse(raw) as { v: unknown; t: number }
  assert.equal(typeof parsed.t, 'number')
  assert.ok(Number.isFinite(parsed.t))
  return parsed
}

function assertNoIndexKey(storage: MockStorageController): void {
  assert.equal(
    storage.getItem(`${UI_STATE_STORAGE_PREFIX}__index__`),
    null,
    'UiStateStore must never write a global __index__ key',
  )
  for (const key of storage.data.keys()) {
    assert.ok(!key.includes('__index__'), `unexpected index key written: ${key}`)
  }
}

async function waitMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

afterEach(() => {
  resetHappyDom()
}, { timeout: 60_000 })

// ---------------------------------------------------------------------------
// 1. UiStateStore tiers, envelope storage (zero __index__), multi-tab hybrid
// ---------------------------------------------------------------------------

test('UiStateStore: supports session, local, and hybrid tiers with multi-tab isolation + localStorage fallback and zero __index__ key', { timeout: 60_000 }, () => {
  const sessionA = createMockStorage({ withEnumeration: true })
  const sessionB = createMockStorage({ withEnumeration: true })
  const sessionC = createMockStorage({ withEnumeration: true })
  const sharedLocal = createMockStorage({ withEnumeration: true })

  const tabA = new UiStateStore({
    sessionStorage: sessionA,
    localStorage: sharedLocal,
    autoBindUnload: false,
  })
  const tabB = new UiStateStore({
    sessionStorage: sessionB,
    localStorage: sharedLocal,
    autoBindUnload: false,
  })

  try {
    const addrSession = { owner: 'host', key: 'only-session' }
    const addrLocal = { owner: 'host', key: 'only-local' }
    const addrHybrid = { owner: 'host', key: 'workspace-pane' }

    tabA.set(addrSession, 's1', { tier: 'session' })
    tabA.set(addrLocal, 'l1', { tier: 'local' })
    tabA.set(addrHybrid, { ratio: 0.42 }, { tier: 'hybrid' })

    // Zero global __index__ key and compact { v, t } envelope format
    assertNoIndexKey(sessionA)
    assertNoIndexKey(sharedLocal)
    assert.equal(sessionA.data.size, 2, 'only the 2 session/hybrid entries exist in sessionA')
    assert.equal(sharedLocal.data.size, 2, 'only the 2 local/hybrid entries exist in sharedLocal')

    assert.equal(decodeEnvelope(sessionA.getItem(`${UI_STATE_STORAGE_PREFIX}host:only-session`))?.v, 's1')
    assert.equal(sharedLocal.getItem(`${UI_STATE_STORAGE_PREFIX}host:only-session`), null)
    assert.equal(sessionA.getItem(`${UI_STATE_STORAGE_PREFIX}host:only-local`), null)
    assert.equal(decodeEnvelope(sharedLocal.getItem(`${UI_STATE_STORAGE_PREFIX}host:only-local`))?.v, 'l1')
    assert.deepEqual(decodeEnvelope(sessionA.getItem(`${UI_STATE_STORAGE_PREFIX}host:workspace-pane`))?.v, { ratio: 0.42 })
    assert.deepEqual(decodeEnvelope(sharedLocal.getItem(`${UI_STATE_STORAGE_PREFIX}host:workspace-pane`))?.v, { ratio: 0.42 })

    // Tab B: does not see Tab A's session-only state, sees local, inherits hybrid via local fallback
    assert.equal(tabB.has(addrSession, { tier: 'session' }), false)
    assert.equal(tabB.get(addrSession, 'fallback', { tier: 'session' }), 'fallback')
    assert.equal(tabB.has(addrLocal, { tier: 'local' }), true)
    assert.equal(tabB.get(addrLocal, 'fallback', { tier: 'local' }), 'l1')
    assert.equal(tabB.has(addrHybrid, { tier: 'hybrid' }), true)
    const tabBRead1 = tabB.get(addrHybrid, { ratio: 0.5 }, { tier: 'hybrid' })
    const tabBRead2 = tabB.get(addrHybrid, { ratio: 0.5 }, { tier: 'hybrid' })
    assert.deepEqual(tabBRead1, { ratio: 0.42 })
    assert.ok(tabBRead1 === tabBRead2, 'cached hybrid read must be referentially stable')

    // Tab B diverges on hybrid; writes to sessionB + sharedLocal
    tabB.set(addrHybrid, { ratio: 0.6 }, { tier: 'hybrid' })
    assertNoIndexKey(sessionB)
    assertNoIndexKey(sharedLocal)
    assert.deepEqual(decodeEnvelope(sessionB.getItem(`${UI_STATE_STORAGE_PREFIX}host:workspace-pane`))?.v, { ratio: 0.6 })
    assert.deepEqual(decodeEnvelope(sharedLocal.getItem(`${UI_STATE_STORAGE_PREFIX}host:workspace-pane`))?.v, { ratio: 0.6 })

    // Tab A reloads (fresh UiStateStore with sessionA + sharedLocal) -> keeps Tab A's own session value
    const tabAReloaded = new UiStateStore({
      sessionStorage: sessionA,
      localStorage: sharedLocal,
      autoBindUnload: false,
    })
    assert.deepEqual(tabAReloaded.get(addrHybrid, { ratio: 0.5 }, { tier: 'hybrid' }), { ratio: 0.42 })

    // Fresh Tab C (empty sessionC + sharedLocal) -> inherits Tab B's latest sharedLocal value
    const tabC = new UiStateStore({
      sessionStorage: sessionC,
      localStorage: sharedLocal,
      autoBindUnload: false,
    })
    assert.deepEqual(tabC.get(addrHybrid, { ratio: 0.5 }, { tier: 'hybrid' }), { ratio: 0.6 })
  } finally {
    tabA.dispose()
    tabB.dispose()
  }
})

// ---------------------------------------------------------------------------
// 2. Object.is idempotency short-circuit & tier coverage tracking
// ---------------------------------------------------------------------------

test('UiStateStore: set() short-circuits on Object.is when tier is already covered, while upgrading tiers and retrying failures', { timeout: 60_000 }, async () => {
  const session = createMockStorage()
  const local = createMockStorage()
  const store = new UiStateStore({
    sessionStorage: session,
    localStorage: local,
    autoBindUnload: false,
  })

  try {
    const addr = { owner: 'host', key: 'prefs' }
    let listenerCalls = 0
    let serializeCalls = 0
    const unsub = store.subscribe(addr, () => {
      listenerCalls += 1
    })

    try {
      const valueObj = { dense: true }
      const serialize = (v: { dense: boolean }) => {
        serializeCalls += 1
        return v
      }

      // First set writes once and notifies once
      store.set(addr, valueObj, { tier: 'local', serialize })
      assert.equal(local.setCalls, 1)
      assert.equal(session.setCalls, 0)
      assert.equal(serializeCalls, 1)
      assert.equal(listenerCalls, 1)

      // Exact same reference on same tier -> complete short-circuit
      store.set(addr, valueObj, { tier: 'local', serialize })
      assert.equal(local.setCalls, 1, 'no extra setItem on idempotent set')
      assert.equal(serializeCalls, 1, 'no extra serialize on idempotent set')
      assert.equal(listenerCalls, 1, 'no extra listener notification on idempotent set')

      // Primitive NaN / -0 / same string short-circuit via Object.is
      const strAddr = { owner: 'host', key: 'mode' }
      let strListeners = 0
      store.subscribe(strAddr, () => {
        strListeners += 1
      })
      const beforeLocalSets = local.setCalls
      store.set(strAddr, 'split', { tier: 'local' })
      store.set(strAddr, 'split', { tier: 'local' })
      assert.equal(local.setCalls, beforeLocalSets + 1)
      assert.equal(strListeners, 1)

      // Upgrading from local -> hybrid with the same object reference DOES persist to session
      store.set(addr, valueObj, { tier: 'hybrid', serialize })
      assert.equal(session.setCalls, 1, 'tier upgrade to hybrid writes sessionStorage')
      assert.equal(serializeCalls, 2)
      assert.equal(listenerCalls, 2)

      // Subsequent hybrid / session / local calls with same reference short-circuit
      const setsAfterHybridLocal = local.setCalls
      const setsAfterHybridSession = session.setCalls
      store.set(addr, valueObj, { tier: 'hybrid', serialize })
      store.set(addr, valueObj, { tier: 'session', serialize })
      store.set(addr, valueObj, { tier: 'local', serialize })
      assert.equal(local.setCalls, setsAfterHybridLocal)
      assert.equal(session.setCalls, setsAfterHybridSession)
      assert.equal(serializeCalls, 2)
      assert.equal(listenerCalls, 2)

      // Debounced idempotency: repeated debounced set with same value short-circuits,
      // while explicit debounceMs: 0 flushes synchronously
      const debouncedAddr = { owner: 'host', key: 'debounced-same' }
      let debouncedListeners = 0
      store.subscribe(debouncedAddr, () => {
        debouncedListeners += 1
      })
      const localSetsBeforeDeb = local.setCalls
      store.set(debouncedAddr, 'abc', { tier: 'local', debounceMs: 80 })
      store.set(debouncedAddr, 'abc', { tier: 'local', debounceMs: 80 })
      assert.equal(debouncedListeners, 1, 'duplicate debounced set short-circuits')
      assert.equal(local.setCalls, localSetsBeforeDeb, 'still pending before timer')

      // Explicit sync write (debounceMs: 0) with same value flushes immediately
      store.set(debouncedAddr, 'abc', { tier: 'local', debounceMs: 0 })
      assert.equal(local.setCalls, localSetsBeforeDeb + 1, 'sync set flushes pending debounced value immediately')
      await waitMs(100)
      assert.equal(local.setCalls, localSetsBeforeDeb + 1, 'old debounce timer was cancelled')

      // Failed quota write is NOT marked persisted, so retrying same value succeeds once quota frees
      let failQuota = true
      let flakySetAttempts = 0
      const flakyBackend = createMockStorage()
      const flakyStorage: UiStateStorageLike = {
        getItem: (k) => flakyBackend.getItem(k),
        setItem: (k, v) => {
          flakySetAttempts += 1
          if (failQuota) throw new Error('QuotaExceededError')
          flakyBackend.setItem(k, v)
        },
        removeItem: (k) => flakyBackend.removeItem(k),
      }
      const flakyStore = new UiStateStore({
        sessionStorage: null,
        localStorage: flakyStorage,
        autoBindUnload: false,
      })
      const retryAddr = { owner: 'host', key: 'retry-key' }
      flakyStore.set(retryAddr, 'same-val', { tier: 'local' })
      assert.equal(flakySetAttempts, 1)
      assert.equal(flakyBackend.getItem(`${UI_STATE_STORAGE_PREFIX}host:retry-key`), null)

      failQuota = false
      flakyStore.set(retryAddr, 'same-val', { tier: 'local' })
      assert.equal(flakySetAttempts, 2, 'retry after failed quota write must not short-circuit')
      assert.equal(decodeEnvelope(flakyBackend.getItem(`${UI_STATE_STORAGE_PREFIX}host:retry-key`))?.v, 'same-val')

      // Once persisted successfully, third call short-circuits
      flakyStore.set(retryAddr, 'same-val', { tier: 'local' })
      assert.equal(flakySetAttempts, 2)
    } finally {
      unsub()
    }
  } finally {
    store.dispose()
  }
})

// ---------------------------------------------------------------------------
// 3. Corrupt JSON, malformed envelopes, parse/serialize & throwing storages
// ---------------------------------------------------------------------------

test('UiStateStore: guards corrupt JSON, malformed envelopes, parse rejection/throw, custom serialize, and throwing storages', { timeout: 60_000 }, () => {
  const session = createMockStorage()
  const local = createMockStorage()
  session.setItem(`${UI_STATE_STORAGE_PREFIX}host:corrupt`, '{not-json')
  local.setItem(`${UI_STATE_STORAGE_PREFIX}host:corrupt`, encodeEnvelope('recovered'))
  local.setItem(`${UI_STATE_STORAGE_PREFIX}host:raw-no-envelope`, '"plain-string"')
  local.setItem(`${UI_STATE_STORAGE_PREFIX}host:wrong-shape`, encodeEnvelope({ count: 'NaN' }))
  local.setItem(`${UI_STATE_STORAGE_PREFIX}host:tags`, encodeEnvelope(['a', 'b', 123]))

  const store = new UiStateStore({
    sessionStorage: session,
    localStorage: local,
    autoBindUnload: false,
  })

  // Hybrid falls back to valid localStorage when sessionStorage holds corrupt JSON
  assert.equal(store.has({ owner: 'host', key: 'corrupt' }, { tier: 'session' }), false)
  assert.equal(store.has({ owner: 'host', key: 'corrupt' }, { tier: 'hybrid' }), true)
  assert.equal(store.get({ owner: 'host', key: 'corrupt' }, 'default', { tier: 'hybrid' }), 'recovered')

  // Non-envelope raw JSON is rejected cleanly
  assert.equal(store.has({ owner: 'host', key: 'raw-no-envelope' }, { tier: 'local' }), false)
  assert.equal(store.get({ owner: 'host', key: 'raw-no-envelope' }, 'fallback', { tier: 'local' }), 'fallback')

  // parse rejection & throwing parse fall back cleanly to initialValue
  const parseNum = (raw: unknown): number | undefined =>
    typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined
  assert.equal(store.has({ owner: 'host', key: 'wrong-shape' }, { tier: 'local', parse: parseNum }), false)
  assert.equal(store.get({ owner: 'host', key: 'wrong-shape' }, 7, { tier: 'local', parse: parseNum }), 7)
  assert.equal(
    store.get({ owner: 'host', key: 'wrong-shape' }, 9, {
      tier: 'local',
      parse: () => {
        throw new Error('boom')
      },
    }),
    9,
  )

  // Normalized parse output is cached for referential stability
  const parseTags = (raw: unknown): string[] | undefined =>
    Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : undefined
  const tags1 = store.get({ owner: 'host', key: 'tags' }, [], { tier: 'local', parse: parseTags })
  const tags2 = store.get({ owner: 'host', key: 'tags' }, [], { tier: 'local', parse: parseTags })
  assert.deepEqual(tags1, ['a', 'b'])
  assert.ok(tags1 === tags2, 'parsed array value must remain referentially stable')

  // Custom serialize + parse roundtrip across store reload
  const setAddr = { owner: 'host', key: 'selected-ids' }
  store.set(setAddr, new Set(['x', 'y']), {
    tier: 'local',
    serialize: (val) => [...val],
  })
  const reloaded = new UiStateStore({
    sessionStorage: null,
    localStorage: local,
    autoBindUnload: false,
  })
  const restored = reloaded.get(setAddr, new Set<string>(), {
    tier: 'local',
    parse: (raw) =>
      Array.isArray(raw) && raw.every((x) => typeof x === 'string') ? new Set(raw) : undefined,
  })
  assert.deepEqual([...restored], ['x', 'y'])

  // Throwing / QuotaExceededError storage degrades cleanly to memory and clears stale disk copy
  let shouldThrowOnSet = false
  const flakyStorage: UiStateStorageLike = {
    getItem: (k) => local.getItem(k),
    setItem: (k, v) => {
      if (shouldThrowOnSet) throw new Error('QuotaExceededError')
      local.setItem(k, v)
    },
    removeItem: (k) => local.removeItem(k),
  }
  const flakyStore = new UiStateStore({
    sessionStorage: null,
    localStorage: flakyStorage,
    autoBindUnload: false,
  })
  const qAddr = { owner: 'host', key: 'quota-test' }
  flakyStore.set(qAddr, 'old', { tier: 'local' })
  assert.equal(decodeEnvelope(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:quota-test`))?.v, 'old')

  shouldThrowOnSet = true
  flakyStore.set(qAddr, 'new-in-memory', { tier: 'local' })
  assert.equal(flakyStore.get(qAddr, 'def', { tier: 'local' }), 'new-in-memory')
  assert.equal(
    local.getItem(`${UI_STATE_STORAGE_PREFIX}host:quota-test`),
    null,
    'failed quota write removes stale disk entry',
  )
})

// ---------------------------------------------------------------------------
// 4. Debounce, anti-zombie clear(), flushAll(), pagehide & visibilitychange
// ---------------------------------------------------------------------------

test('UiStateStore: debounced writes coalesce, synchronous clear() prevents zombie writes, and flushAll/unload flush immediately', { timeout: 60_000 }, async () => {
  const local = createMockStorage()
  const store = new UiStateStore({
    sessionStorage: null,
    localStorage: local,
    autoBindUnload: true,
  })

  try {
    const draftAddr = { owner: 'host', key: 'draft', scopeKey: 'conv:1' }
    const storageKey = `${UI_STATE_STORAGE_PREFIX}host:draft@conv%3A1`

    // Debounced writes update memory immediately but defer storage write
    store.set(draftAddr, 'h', { tier: 'local', debounceMs: 80 })
    store.set(draftAddr, 'hello', { tier: 'local', debounceMs: 80 })
    assert.equal(store.get(draftAddr, '', { tier: 'local' }), 'hello')
    assert.equal(local.getItem(storageKey), null)

    // Anti-zombie: clear() cancels pending debounce timer synchronously
    store.clear(draftAddr, { tier: 'local' })
    assert.equal(store.get(draftAddr, '', { tier: 'local' }), '')
    assert.equal(local.getItem(storageKey), null)

    await waitMs(130)
    assert.equal(local.getItem(storageKey), null, 'cancelled debounce timer must never write after clear()')
    assert.equal(store.get(draftAddr, '', { tier: 'local' }), '')

    // Synchronous set cancels pending debounce so older debounced value cannot win
    store.set(draftAddr, 'stale-debounced', { tier: 'local', debounceMs: 60 })
    store.set(draftAddr, 'fresh-sync', { tier: 'local', debounceMs: 0 })
    assert.equal(decodeEnvelope(local.getItem(storageKey))?.v, 'fresh-sync')
    await waitMs(100)
    assert.equal(decodeEnvelope(local.getItem(storageKey))?.v, 'fresh-sync')

    // flushAll() synchronously flushes pending debounced writes
    const flushAddr = { owner: 'host', key: 'flush-key' }
    store.set(flushAddr, 'pending-flush', { tier: 'local', debounceMs: 5_000 })
    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:flush-key`), null)
    store.flushAll()
    assert.equal(decodeEnvelope(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:flush-key`))?.v, 'pending-flush')

    // pagehide flushes pending debounced writes
    const pagehideAddr = { owner: 'host', key: 'pagehide-key' }
    store.set(pagehideAddr, 'saved-on-pagehide', { tier: 'local', debounceMs: 5_000 })
    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:pagehide-key`), null)
    window.dispatchEvent(new Event('pagehide'))
    assert.equal(decodeEnvelope(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:pagehide-key`))?.v, 'saved-on-pagehide')

    // visibilitychange -> hidden flushes pending debounced writes
    const visAddr = { owner: 'host', key: 'vis-key' }
    store.set(visAddr, 'saved-on-hidden', { tier: 'local', debounceMs: 5_000 })
    const originalVisibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    try {
      document.dispatchEvent(new Event('visibilitychange'))
    } finally {
      if (originalVisibility !== undefined) {
        Object.defineProperty(document, 'visibilityState', originalVisibility)
      } else {
        delete (document as unknown as Record<string, unknown>)['visibilityState']
      }
    }
    assert.equal(decodeEnvelope(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:vis-key`))?.v, 'saved-on-hidden')

    // dispose() flushes remaining writes and unbinds unload listeners
    const disposeAddr = { owner: 'host', key: 'dispose-key' }
    store.set(disposeAddr, 'saved-on-dispose', { tier: 'local', debounceMs: 5_000 })
    store.dispose()
    assert.equal(decodeEnvelope(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:dispose-key`))?.v, 'saved-on-dispose')
    assertNoIndexKey(local)
  } finally {
    store.dispose()
  }
})

// ---------------------------------------------------------------------------
// 5. 32 KiB UTF-8 byte cap, maxScopes LRU eviction, evictScope / evictOwner / clearAll
// ---------------------------------------------------------------------------

test('UiStateStore: enforces 32 KiB UTF-8 byte cap on final envelope (keeps in memory, cancels pending write, deletes stale storage)', { timeout: 60_000 }, async () => {
  const local = createMockStorage()
  const store = new UiStateStore({
    sessionStorage: null,
    localStorage: local,
    autoBindUnload: false,
  })
  const addr = { owner: 'host', key: 'editor-draft' }
  const storageKey = `${UI_STATE_STORAGE_PREFIX}host:editor-draft`

  assert.equal(DEFAULT_UI_STATE_MAX_BYTES, 32 * 1024)

  // Seed small value on disk and queue a pending debounced write
  store.set(addr, 'small-initial', { tier: 'local' })
  assert.equal(decodeEnvelope(local.getItem(storageKey))?.v, 'small-initial')
  store.set(addr, 'pending-small', { tier: 'local', debounceMs: 60 })

  // Exceed 32 KiB default cap
  const huge = 'a'.repeat(DEFAULT_UI_STATE_MAX_BYTES + 1)
  store.set(addr, huge, { tier: 'local' })
  assert.equal(store.get(addr, '', { tier: 'local' }), huge, 'oversized payload stays in memory')
  assert.equal(store.has(addr, { tier: 'local' }), true)
  assert.equal(local.getItem(storageKey), null, 'stale storage entry removed immediately')

  // Pending write was cancelled so stale value cannot return later
  await waitMs(100)
  assert.equal(local.getItem(storageKey), null)

  // Reloading into a new store does not resurrect stale disk data
  const reloaded = new UiStateStore({
    sessionStorage: null,
    localStorage: local,
    autoBindUnload: false,
  })
  assert.equal(reloaded.get(addr, 'empty', { tier: 'local' }), 'empty')

  // Multi-byte UTF-8 envelope length cap: `{"v":"<10 CJK chars>","t":<13 digits>}` = 56 bytes
  const cjkAddr = { owner: 'host', key: 'cjk' }
  const cjkVal = '汉'.repeat(10)
  const expectedSmallEnvelopeBytes = new TextEncoder().encode(
    JSON.stringify({ v: cjkVal, t: Date.now() }),
  ).byteLength
  store.set(cjkAddr, cjkVal, { tier: 'local', maxBytes: expectedSmallEnvelopeBytes + 2 })
  assert.equal(decodeEnvelope(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:cjk`))?.v, cjkVal)

  // Adding 1 more CJK char (+3 UTF-8 bytes) exceeds envelope maxBytes -> memory only & disk cleared
  store.set(cjkAddr, `${cjkVal}字`, { tier: 'local', maxBytes: expectedSmallEnvelopeBytes + 2 })
  assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:cjk`), null)
  assert.equal(store.get(cjkAddr, '', { tier: 'local' }), `${cjkVal}字`)
})

test('UiStateStore: maxScopes LRU eviction sorts by monotonic envelope timestamp across reloads and on minimal storage', { timeout: 60_000 }, () => {
  assert.equal(DEFAULT_UI_STATE_MAX_SCOPES, 30)

  // A. Standard enumerable storage (survives reloads via .key(i) + envelope `t`)
  const local = createMockStorage({ withEnumeration: true })
  const store = new UiStateStore({
    sessionStorage: null,
    localStorage: local,
    autoBindUnload: false,
  })

  let evictedNotifications = 0
  const unsubC2 = store.subscribe({ owner: 'host', key: 'draft', scopeKey: 'c2' }, () => {
    evictedNotifications += 1
  })

  try {
    store.set({ owner: 'host', key: 'draft', scopeKey: 'c1' }, 'v1', { tier: 'local', maxScopes: 3 })
    store.set({ owner: 'host', key: 'draft', scopeKey: 'c2' }, 'v2', { tier: 'local', maxScopes: 3 })
    store.set({ owner: 'host', key: 'draft', scopeKey: 'c3' }, 'v3', { tier: 'local', maxScopes: 3 })
    // Touch c1 with updated value so c2 becomes the least recently used scope
    store.set({ owner: 'host', key: 'draft', scopeKey: 'c1' }, 'v1-touched', { tier: 'local', maxScopes: 3 })

    // Adding c4 must evict c2 (oldest `t`), keeping c3, c1, c4
    store.set({ owner: 'host', key: 'draft', scopeKey: 'c4' }, 'v4', { tier: 'local', maxScopes: 3 })

    assertNoIndexKey(local)
    assert.equal(store.has({ owner: 'host', key: 'draft', scopeKey: 'c2' }, { tier: 'local' }), false)
    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:draft@c2`), null)
    assert.equal(store.get({ owner: 'host', key: 'draft', scopeKey: 'c1' }, '', { tier: 'local' }), 'v1-touched')
    assert.equal(store.get({ owner: 'host', key: 'draft', scopeKey: 'c3' }, '', { tier: 'local' }), 'v3')
    assert.equal(store.get({ owner: 'host', key: 'draft', scopeKey: 'c4' }, '', { tier: 'local' }), 'v4')
    assert.ok(evictedNotifications >= 2, 'eviction notifies subscribed listener')

    // Fresh store instance (simulating reload) reads envelope `t` via .key(i) -> adding c5 evicts c3
    const reloaded = new UiStateStore({
      sessionStorage: null,
      localStorage: local,
      autoBindUnload: false,
    })
    reloaded.set({ owner: 'host', key: 'draft', scopeKey: 'c5' }, 'v5', { tier: 'local', maxScopes: 3 })
    assertNoIndexKey(local)
    assert.equal(reloaded.has({ owner: 'host', key: 'draft', scopeKey: 'c3' }, { tier: 'local' }), false)
    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:draft@c3`), null)
    assert.equal(reloaded.get({ owner: 'host', key: 'draft', scopeKey: 'c1' }, '', { tier: 'local' }), 'v1-touched')
    assert.equal(reloaded.get({ owner: 'host', key: 'draft', scopeKey: 'c4' }, '', { tier: 'local' }), 'v4')
    assert.equal(reloaded.get({ owner: 'host', key: 'draft', scopeKey: 'c5' }, '', { tier: 'local' }), 'v5')

    // B. Minimal storage without .key() still enforces in-session LRU via knownKeys
    const minimalLocal = createMockStorage({ withEnumeration: false })
    const minStore = new UiStateStore({
      sessionStorage: null,
      localStorage: minimalLocal,
      autoBindUnload: false,
    })
    minStore.set({ owner: 'host', key: 'draft', scopeKey: 'm1' }, '1', { tier: 'local', maxScopes: 2 })
    minStore.set({ owner: 'host', key: 'draft', scopeKey: 'm2' }, '2', { tier: 'local', maxScopes: 2 })
    minStore.set({ owner: 'host', key: 'draft', scopeKey: 'm1' }, '1b', { tier: 'local', maxScopes: 2 })
    minStore.set({ owner: 'host', key: 'draft', scopeKey: 'm3' }, '3', { tier: 'local', maxScopes: 2 })
    assertNoIndexKey(minimalLocal)
    assert.equal(minimalLocal.getItem(`${UI_STATE_STORAGE_PREFIX}host:draft@m2`), null)
    assert.equal(minStore.get({ owner: 'host', key: 'draft', scopeKey: 'm1' }, '', { tier: 'local' }), '1b')
    assert.equal(minStore.get({ owner: 'host', key: 'draft', scopeKey: 'm3' }, '', { tier: 'local' }), '3')
  } finally {
    unsubC2()
    store.dispose()
  }
})

test('UiStateStore: evictScope, evictOwner, and clearAll purge across owners/tiers on both minimal and enumerable storages', { timeout: 60_000 }, async () => {
  // Minimal storage without .key()
  const minSession = createMockStorage({ withEnumeration: false })
  const minLocal = createMockStorage({ withEnumeration: false })
  minLocal.setItem('unrelated-app-key', 'keep-me')

  const store = new UiStateStore({
    sessionStorage: minSession,
    localStorage: minLocal,
    autoBindUnload: false,
  })

  let scopeHits = 0
  let ownerHits = 0
  let survivorHits = 0
  store.subscribe({ owner: 'plugin:alpha', key: 'draft', scopeKey: 'conv:1' }, () => {
    scopeHits += 1
  })
  store.subscribe({ owner: 'plugin:alpha', key: 'prefs' }, () => {
    ownerHits += 1
  })
  store.subscribe({ owner: 'host', key: 'theme' }, () => {
    survivorHits += 1
  })

  store.set({ owner: 'host', key: 'draft', scopeKey: 'conv:1' }, 'h-c1', { tier: 'hybrid' })
  store.set({ owner: 'plugin:alpha', key: 'draft', scopeKey: 'conv:1' }, 'a-c1', { tier: 'session' })
  store.set({ owner: 'plugin:beta', key: 'draft', scopeKey: 'conv:1' }, 'b-c1-debounced', { tier: 'local', debounceMs: 80 })
  store.set({ owner: 'host', key: 'draft', scopeKey: 'conv:2' }, 'h-c2', { tier: 'local' })
  store.set({ owner: 'plugin:alpha', key: 'prefs' }, { compact: true }, { tier: 'local' })
  store.set({ owner: 'plugin:alpha:sub', key: 'prefs' }, { compact: false }, { tier: 'local' })
  store.set({ owner: 'host', key: 'theme' }, 'dark', { tier: 'local' })

  assertNoIndexKey(minSession)
  assertNoIndexKey(minLocal)

  const beforeScopeHits = scopeHits
  store.evictScope('conv:1')
  assert.ok(scopeHits > beforeScopeHits, 'evictScope notifies affected listeners')

  // Wait past debounce window to prove evicted debounced timer was cancelled
  await waitMs(120)
  assert.equal(store.has({ owner: 'host', key: 'draft', scopeKey: 'conv:1' }, { tier: 'hybrid' }), false)
  assert.equal(store.has({ owner: 'plugin:alpha', key: 'draft', scopeKey: 'conv:1' }, { tier: 'session' }), false)
  assert.equal(store.has({ owner: 'plugin:beta', key: 'draft', scopeKey: 'conv:1' }, { tier: 'local' }), false)
  assert.equal(minSession.getItem(`${UI_STATE_STORAGE_PREFIX}host:draft@conv%3A1`), null)
  assert.equal(minLocal.getItem(`${UI_STATE_STORAGE_PREFIX}host:draft@conv%3A1`), null)
  assert.equal(minLocal.getItem(`${UI_STATE_STORAGE_PREFIX}plugin%3Abeta:draft@conv%3A1`), null)
  // Other scopes and unscoped entries survive
  assert.equal(store.get({ owner: 'host', key: 'draft', scopeKey: 'conv:2' }, '', { tier: 'local' }), 'h-c2')
  assert.deepEqual(store.get({ owner: 'plugin:alpha', key: 'prefs' }, { compact: false }, { tier: 'local' }), { compact: true })

  // evictOwner deletes exact owner only (must not collide with plugin:alpha:sub)
  const beforeOwnerHits = ownerHits
  store.evictOwner('plugin:alpha')
  assert.ok(ownerHits > beforeOwnerHits, 'evictOwner notifies affected listeners')
  assert.equal(store.has({ owner: 'plugin:alpha', key: 'prefs' }, { tier: 'local' }), false)
  assert.deepEqual(
    store.get({ owner: 'plugin:alpha:sub', key: 'prefs' }, { compact: true }, { tier: 'local' }),
    { compact: false },
  )

  // clearAll removes everything under prefix (including unindexed legacy keys on enumerable storage)
  const enumLocal = createMockStorage({ withEnumeration: true })
  enumLocal.setItem(`${UI_STATE_STORAGE_PREFIX}orphan:legacy`, encodeEnvelope('stale'))
  enumLocal.setItem('external-key', 'untouched')
  const enumStore = new UiStateStore({
    sessionStorage: null,
    localStorage: enumLocal,
    autoBindUnload: false,
  })
  let enumListenerFired = 0
  enumStore.subscribe({ owner: 'host', key: 'k' }, () => {
    enumListenerFired += 1
  })
  enumStore.set({ owner: 'host', key: 'k' }, 'v', { tier: 'local' })
  const hitsBeforeClear = enumListenerFired
  enumStore.clearAll()
  assert.ok(enumListenerFired > hitsBeforeClear)
  assert.equal(enumLocal.getItem(`${UI_STATE_STORAGE_PREFIX}orphan:legacy`), null)
  assert.equal(enumLocal.getItem(`${UI_STATE_STORAGE_PREFIX}host:k`), null)
  assert.equal(enumLocal.getItem('external-key'), 'untouched')
  assert.equal(enumLocal.data.size, 1)

  const survivorBeforeClear = survivorHits
  store.clearAll()
  assert.ok(survivorHits > survivorBeforeClear)
  assert.equal(minLocal.getItem('unrelated-app-key'), 'keep-me')
  assert.equal(minLocal.data.size, 1, 'only unrelated key remains after clearAll')
})

// ---------------------------------------------------------------------------
// 6. React <UiStateProvider>, <UiStateScope lockOwner>, and usePersistedState
// ---------------------------------------------------------------------------

test('UiStateScope lockOwner enforces one-way plugin sandbox and UiScope fallback derives plugin owner', { timeout: 60_000 }, async () => {
  const local = createMockStorage()
  const store = new UiStateStore({
    sessionStorage: null,
    localStorage: local,
    autoBindUnload: false,
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  let observedLockedScope: ReturnType<typeof useUiStateScope> | null = null
  let observedDerivedScope: ReturnType<typeof useUiStateScope> | null = null
  let observedDefaultScope: ReturnType<typeof useUiStateScope> | null = null

  function SpoofingPluginChild() {
    observedLockedScope = useUiStateScope()
    // Maliciously attempt to write into `host` namespace
    const [val, setVal] = usePersistedState('secret', 'init', { owner: 'host', tier: 'local' })
    return e(
      'button',
      { id: 'spoof-btn', type: 'button', onClick: () => setVal('written-by-plugin') },
      val,
    )
  }

  function UiScopeDerivedChild() {
    observedDerivedScope = useUiStateScope()
    return null
  }

  function DefaultHostChild() {
    observedDefaultScope = useUiStateScope()
    return null
  }

  try {
    await act(async () => {
      root.render(
        <UiStateProvider store={store}>
          <DefaultHostChild />
          <UiScope scopeId="builtin:kanban">
            <UiScopeDerivedChild />
          </UiScope>
          <UiStateScope owner="plugin:demo" lockOwner>
            <UiStateScope owner="host" lockOwner={false} scopeKey="board:7">
              <SpoofingPluginChild />
            </UiStateScope>
          </UiStateScope>
        </UiStateProvider>,
      )
    })

    assert.deepEqual(observedDefaultScope, { owner: 'host', ownerLocked: false })
    assert.deepEqual(observedDerivedScope, { owner: 'plugin:builtin:kanban', ownerLocked: false })
    assert.deepEqual(observedLockedScope, {
      owner: 'plugin:demo',
      scopeKey: 'board:7',
      ownerLocked: true,
    })

    const btn = document.getElementById('spoof-btn') as HTMLButtonElement | null
    assert.ok(btn !== null)
    await act(async () => {
      btn.click()
    })

    assert.equal(btn.textContent, 'written-by-plugin')
    // Must be persisted under locked plugin owner + narrowed scopeKey, NEVER host
    assert.equal(
      store.get({ owner: 'plugin:demo', key: 'secret', scopeKey: 'board:7' }, '', { tier: 'local' }),
      'written-by-plugin',
    )
    assert.equal(store.has({ owner: 'host', key: 'secret', scopeKey: 'board:7' }, { tier: 'local' }), false)
    assert.equal(store.has({ owner: 'host', key: 'secret' }, { tier: 'local' }), false)
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    store.dispose()
  }
})

test('usePersistedState: multi-component sync, functional updater batching, scopeKey switch, clear, provider-less fallback, and SSR', { timeout: 60_000 }, async () => {
  const local = createMockStorage()
  const store = new UiStateStore({
    sessionStorage: null,
    localStorage: local,
    autoBindUnload: false,
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  function CounterWriter({ scopeKey }: { scopeKey: string }) {
    const [count, setCount, clearCount] = usePersistedState('counter', 0, {
      scopeKey,
      tier: 'local',
      parse: (raw) => (typeof raw === 'number' ? raw : undefined),
    })
    return e(
      'div',
      null,
      e('span', { id: 'writer-val' }, String(count)),
      e(
        'button',
        {
          id: 'inc-twice',
          type: 'button',
          onClick: () => {
            setCount((prev) => prev + 1)
            setCount((prev) => prev + 1)
          },
        },
        '+2',
      ),
      e('button', { id: 'clear-btn', type: 'button', onClick: () => clearCount() }, 'clear'),
    )
  }

  function CounterReader({ scopeKey }: { scopeKey: string }) {
    // Also exercise inline object default + inline parse stability
    const [count] = usePersistedState('counter', 0, {
      scopeKey,
      tier: 'local',
      parse: (raw) => (typeof raw === 'number' ? raw : undefined),
    })
    const [cfg] = usePersistedState('inline-obj', { open: true }, { tier: 'local' })
    return e('span', { id: 'reader-val' }, `${count}:${cfg.open}`)
  }

  function ProviderlessWidget({ scopeKey }: { scopeKey: string }) {
    const [text, setText, clearText] = usePersistedState('draft', () => `init-${scopeKey}`, {
      scopeKey,
    })
    return e(
      'div',
      null,
      e('span', { id: 'fallback-val' }, text),
      e('button', { id: 'fallback-set', type: 'button', onClick: () => setText((p) => `${p}!`) }, 'edit'),
      e('button', { id: 'fallback-clear', type: 'button', onClick: () => clearText() }, 'reset'),
    )
  }

  try {
    // 1. Persisted mode with two components synced + functional updater + scopeKey switch + clear
    await act(async () => {
      root.render(
        <UiStateProvider store={store}>
          <CounterWriter scopeKey="s1" />
          <CounterReader scopeKey="s1" />
        </UiStateProvider>,
      )
    })

    assert.equal(document.getElementById('writer-val')?.textContent, '0')
    assert.equal(document.getElementById('reader-val')?.textContent, '0:true')

    await act(async () => {
      ;(document.getElementById('inc-twice') as HTMLButtonElement).click()
    })
    assert.equal(document.getElementById('writer-val')?.textContent, '2')
    assert.equal(document.getElementById('reader-val')?.textContent, '2:true')

    // Switch scopeKey from s1 to s2 -> synchronous clean switch (0, no leak of 2)
    await act(async () => {
      root.render(
        <UiStateProvider store={store}>
          <CounterWriter scopeKey="s2" />
          <CounterReader scopeKey="s2" />
        </UiStateProvider>,
      )
    })
    assert.equal(document.getElementById('writer-val')?.textContent, '0')
    assert.equal(document.getElementById('reader-val')?.textContent, '0:true')

    // Switch back to s1 -> persisted value 2 returns immediately; clear resets to 0
    await act(async () => {
      root.render(
        <UiStateProvider store={store}>
          <CounterWriter scopeKey="s1" />
          <CounterReader scopeKey="s1" />
        </UiStateProvider>,
      )
    })
    assert.equal(document.getElementById('writer-val')?.textContent, '2')
    await act(async () => {
      ;(document.getElementById('clear-btn') as HTMLButtonElement).click()
    })
    assert.equal(document.getElementById('writer-val')?.textContent, '0')
    assert.equal(document.getElementById('reader-val')?.textContent, '0:true')
    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}host:counter@s1`), null)

    // 2. Provider-less fallback mode behaves like useState and resets cleanly on scopeKey switch
    await act(async () => {
      root.render(<ProviderlessWidget scopeKey="a" />)
    })
    assert.equal(document.getElementById('fallback-val')?.textContent, 'init-a')
    await act(async () => {
      ;(document.getElementById('fallback-set') as HTMLButtonElement).click()
    })
    assert.equal(document.getElementById('fallback-val')?.textContent, 'init-a!')

    await act(async () => {
      root.render(<ProviderlessWidget scopeKey="b" />)
    })
    assert.equal(document.getElementById('fallback-val')?.textContent, 'init-b')
    await act(async () => {
      ;(document.getElementById('fallback-set') as HTMLButtonElement).click()
    })
    assert.equal(document.getElementById('fallback-val')?.textContent, 'init-b!')
    await act(async () => {
      ;(document.getElementById('fallback-clear') as HTMLButtonElement).click()
    })
    assert.equal(document.getElementById('fallback-val')?.textContent, 'init-b')

    // 3. SSR renderToString works cleanly both without and with UiStateProvider
    const ssrNoProvider = renderToString(<ProviderlessWidget scopeKey="ssr" />)
    assert.ok(ssrNoProvider.includes('init-ssr'))

    const ssrStore = new UiStateStore({
      sessionStorage: null,
      localStorage: null,
      autoBindUnload: false,
    })
    ssrStore.set({ owner: 'host', key: 'counter', scopeKey: 'ssr' }, 42, { tier: 'local' })
    const ssrWithProvider = renderToString(
      <UiStateProvider store={ssrStore}>
        <CounterReader scopeKey="ssr" />
      </UiStateProvider>,
    )
    assert.ok(ssrWithProvider.includes('42:true'))
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    store.dispose()
  }
})

// ---------------------------------------------------------------------------
// 7. <ScreenSection collapsible persistKey="..."> & UI_SHARED_EXPORTS contract
// ---------------------------------------------------------------------------

test('ScreenSection collapsible persists open state with persistKey/persistTier, isolates unpersisted sections, and ignores corrupt values', { timeout: 60_000 }, async () => {
  const session = createMockStorage()
  const local = createMockStorage()
  const store = new UiStateStore({
    sessionStorage: session,
    localStorage: local,
    autoBindUnload: false,
  })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    // 1. Mount collapsible ScreenSection with persistKey (default local tier)
    await act(async () => {
      root.render(
        <UiStateProvider store={store}>
          <UiStateScope owner="plugin:demo" lockOwner scopeKey="panel:1">
            <ScreenSection title="Advanced" collapsible defaultOpen persistKey="section.advanced">
              <div id="advanced-body">Secret controls</div>
            </ScreenSection>
            <ScreenSection
              title="Session Section"
              collapsible
              defaultOpen={false}
              persistKey="section.session"
              persistTier="session"
            >
              <div id="session-body">Per-tab controls</div>
            </ScreenSection>
          </UiStateScope>
        </UiStateProvider>,
      )
    })

    assert.ok(document.getElementById('advanced-body') !== null)
    assert.ok(document.getElementById('session-body') === null)

    const toggles = Array.from(document.querySelectorAll<HTMLButtonElement>('.screen-section-toggle'))
    assert.equal(toggles.length, 2)

    // Collapse first section (local) and expand second section (session)
    await act(async () => {
      toggles[0]!.click()
      toggles[1]!.click()
    })

    assert.ok(document.getElementById('advanced-body') === null)
    assert.ok(document.getElementById('session-body') !== null)
    assert.equal(
      decodeEnvelope(local.getItem(`${UI_STATE_STORAGE_PREFIX}plugin%3Ademo:section.advanced@panel%3A1`))?.v,
      false,
    )
    assert.equal(
      decodeEnvelope(session.getItem(`${UI_STATE_STORAGE_PREFIX}plugin%3Ademo:section.session@panel%3A1`))?.v,
      true,
    )
    assert.equal(local.getItem(`${UI_STATE_STORAGE_PREFIX}plugin%3Ademo:section.session@panel%3A1`), null)
    assertNoIndexKey(session)
    assertNoIndexKey(local)

    // Remount with a fresh UiStateStore -> persisted states are restored
    const reloadedStore = new UiStateStore({
      sessionStorage: session,
      localStorage: local,
      autoBindUnload: false,
    })
    await act(async () => {
      root.render(
        <UiStateProvider store={reloadedStore}>
          <UiStateScope owner="plugin:demo" lockOwner scopeKey="panel:1">
            <ScreenSection title="Advanced" collapsible defaultOpen persistKey="section.advanced">
              <div id="advanced-body">Secret controls</div>
            </ScreenSection>
            <ScreenSection
              title="Session Section"
              collapsible
              defaultOpen={false}
              persistKey="section.session"
              persistTier="session"
            >
              <div id="session-body">Per-tab controls</div>
            </ScreenSection>
          </UiStateScope>
        </UiStateProvider>,
      )
    })
    assert.ok(document.getElementById('advanced-body') === null, 'collapsed state persisted across reload')
    assert.ok(document.getElementById('session-body') !== null, 'expanded session state persisted across reload')

    // Corrupt non-boolean storage value falls back cleanly to defaultOpen
    local.setItem(`${UI_STATE_STORAGE_PREFIX}host:section.corrupt`, encodeEnvelope('not-a-bool'))
    const corruptStore = new UiStateStore({
      sessionStorage: null,
      localStorage: local,
      autoBindUnload: false,
    })
    await act(async () => {
      root.render(
        <UiStateProvider store={corruptStore}>
          <ScreenSection title="Corrupt" collapsible defaultOpen={false} persistKey="section.corrupt">
            <div id="corrupt-body">Body</div>
          </ScreenSection>
        </UiStateProvider>,
      )
    })
    assert.ok(document.getElementById('corrupt-body') === null, 'corrupt value falls back to defaultOpen=false')

    // Controlled ScreenSection with persistKey does not touch store
    const ctrlStore = new UiStateStore({
      sessionStorage: null,
      localStorage: createMockStorage(),
      autoBindUnload: false,
    })
    await act(async () => {
      root.render(
        <UiStateProvider store={ctrlStore}>
          <ScreenSection title="Controlled" collapsible open={true} persistKey="section.controlled">
            <div id="controlled-body">Body</div>
          </ScreenSection>
        </UiStateProvider>,
      )
    })
    const ctrlToggle = document.querySelector<HTMLButtonElement>('.screen-section-toggle')!
    await act(async () => {
      ctrlToggle.click()
    })
    assert.equal(ctrlStore.has({ owner: 'host', key: 'section.controlled' }, { tier: 'local' }), false)

    // Unpersisted collapsible ScreenSection stays isolated when ancestor UiStateScope scopeKey switches
    const scopeSwitchStore = new UiStateStore({
      sessionStorage: null,
      localStorage: createMockStorage(),
      autoBindUnload: false,
    })
    await act(async () => {
      root.render(
        <UiStateProvider store={scopeSwitchStore}>
          <UiStateScope scopeKey="conv:1">
            <ScreenSection title="Ephemeral" collapsible defaultOpen>
              <div id="ephemeral-body">Ephemeral Body</div>
            </ScreenSection>
            <ScreenSection title="Scoped Persisted" collapsible defaultOpen persistKey="section.scoped">
              <div id="scoped-persisted-body">Scoped Body</div>
            </ScreenSection>
          </UiStateScope>
        </UiStateProvider>,
      )
    })
    const scopeToggles = Array.from(document.querySelectorAll<HTMLButtonElement>('.screen-section-toggle'))
    assert.equal(scopeToggles.length, 2)
    await act(async () => {
      scopeToggles[0]!.click()
      scopeToggles[1]!.click()
    })
    assert.ok(document.getElementById('ephemeral-body') === null)
    assert.ok(document.getElementById('scoped-persisted-body') === null)

    await act(async () => {
      root.render(
        <UiStateProvider store={scopeSwitchStore}>
          <UiStateScope scopeKey="conv:2">
            <ScreenSection title="Ephemeral" collapsible defaultOpen>
              <div id="ephemeral-body">Ephemeral Body</div>
            </ScreenSection>
            <ScreenSection title="Scoped Persisted" collapsible defaultOpen persistKey="section.scoped">
              <div id="scoped-persisted-body">Scoped Body</div>
            </ScreenSection>
          </UiStateScope>
        </UiStateProvider>,
      )
    })
    assert.ok(
      document.getElementById('ephemeral-body') === null,
      'unpersisted collapsible ScreenSection must not reset when enclosing UiStateScope changes',
    )
    assert.ok(
      document.getElementById('scoped-persisted-body') !== null,
      'persisted collapsible ScreenSection switches cleanly to new scopeKey default',
    )

    // SSR safe without UiStateProvider
    const ssrHtml = renderToString(
      <ScreenSection title="SSR Section" collapsible defaultOpen persistKey="section.ssr">
        <div>SSR Body</div>
      </ScreenSection>,
    )
    assert.ok(ssrHtml.includes('SSR Body'))
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    store.dispose()
  }
})

test('UI_SHARED_EXPORTS registers plugin-facing persistence symbols and keeps store/provider/context host-only', { timeout: 60_000 }, () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('usePersistedState'), 'UI_SHARED_EXPORTS must include usePersistedState')
  assert.ok(shared.includes('UiStateScope'), 'UI_SHARED_EXPORTS must include UiStateScope')
  for (const hostOnly of [
    'UI_STATE_STORAGE_PREFIX',
    'DEFAULT_UI_STATE_MAX_BYTES',
    'DEFAULT_UI_STATE_MAX_SCOPES',
    'UiStateStore',
    'UiStateProvider',
    'UiStateStoreContext',
    'UiStateScopeContext',
    'useUiStateStore',
    'useUiStateScope',
  ]) {
    assert.equal(shared.includes(hostOnly), false, `UI_SHARED_EXPORTS must keep ${hostOnly} host-only`)
  }
})
