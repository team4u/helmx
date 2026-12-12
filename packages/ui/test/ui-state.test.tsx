import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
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
import { actClick, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

interface MockStorageController extends UiStateStorageLike {
  readonly data: Map<string, string>
  setCalls: number
}

function createMockStorage(withEnumeration = false): MockStorageController {
  const data = new Map<string, string>()
  const base: MockStorageController = {
    data,
    setCalls: 0,
    getItem: (k) => (data.has(k) ? (data.get(k) ?? null) : null),
    setItem: (k, v) => { base.setCalls += 1; data.set(k, String(v)) },
    removeItem: (k) => { data.delete(k) },
  }
  if (withEnumeration) {
    Object.defineProperty(base, 'length', { enumerable: true, get: () => data.size })
    base.key = (i: number) => [...data.keys()][i] ?? null
  }
  return base
}

const makeStore = (
  local: UiStateStorageLike | null,
  session: UiStateStorageLike | null = null,
  autoBindUnload = false,
) =>
  new UiStateStore({ sessionStorage: session, localStorage: local, autoBindUnload })

const encodeEnvelope = (v: unknown, t = Date.now()): string => JSON.stringify({ v, t })

function decodeEnvelope(raw: string | null): { v: unknown; t: number } | null {
  if (raw === null) return null
  const parsed = JSON.parse(raw) as { v: unknown; t: number }
  assert.ok(typeof parsed.t === 'number' && Number.isFinite(parsed.t))
  return parsed
}

function assertNoIndexKey(storage: MockStorageController): void {
  assert.equal(storage.getItem(`${UI_STATE_STORAGE_PREFIX}__index__`), null)
  for (const key of storage.data.keys()) assert.ok(!key.includes('__index__'))
}

const waitMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const P = UI_STATE_STORAGE_PREFIX

test('UiStateStore: supports session, local, and hybrid tiers with multi-tab isolation and zero __index__ key', () => {
  const sessionA = createMockStorage(true)
  const sessionB = createMockStorage(true)
  const sessionC = createMockStorage(true)
  const sharedLocal = createMockStorage(true)
  const tabA = makeStore(sharedLocal, sessionA)
  const tabB = makeStore(sharedLocal, sessionB)

  try {
    const addrS = { owner: 'host', key: 'only-session' }
    const addrL = { owner: 'host', key: 'only-local' }
    const addrH = { owner: 'host', key: 'workspace-pane' }

    tabA.set(addrS, 's1', { tier: 'session' })
    tabA.set(addrL, 'l1', { tier: 'local' })
    tabA.set(addrH, { ratio: 0.42 }, { tier: 'hybrid' })

    assertNoIndexKey(sessionA)
    assertNoIndexKey(sharedLocal)
    assert.equal(sessionA.data.size, 2)
    assert.equal(sharedLocal.data.size, 2)
    assert.equal(decodeEnvelope(sessionA.getItem(`${P}host:only-session`))?.v, 's1')
    assert.equal(sharedLocal.getItem(`${P}host:only-session`), null)
    assert.equal(sessionA.getItem(`${P}host:only-local`), null)
    assert.equal(decodeEnvelope(sharedLocal.getItem(`${P}host:only-local`))?.v, 'l1')
    assert.deepEqual(decodeEnvelope(sessionA.getItem(`${P}host:workspace-pane`))?.v, { ratio: 0.42 })
    assert.deepEqual(decodeEnvelope(sharedLocal.getItem(`${P}host:workspace-pane`))?.v, { ratio: 0.42 })

    assert.equal(tabB.has(addrS, { tier: 'session' }), false)
    assert.equal(tabB.get(addrS, 'fallback', { tier: 'session' }), 'fallback')
    assert.equal(tabB.has(addrL, { tier: 'local' }), true)
    assert.equal(tabB.get(addrL, 'fallback', { tier: 'local' }), 'l1')
    assert.equal(tabB.has(addrH, { tier: 'hybrid' }), true)
    const r1 = tabB.get(addrH, { ratio: 0.5 }, { tier: 'hybrid' })
    const r2 = tabB.get(addrH, { ratio: 0.5 }, { tier: 'hybrid' })
    assert.deepEqual(r1, { ratio: 0.42 })
    assert.ok(r1 === r2)

    tabB.set(addrH, { ratio: 0.6 }, { tier: 'hybrid' })
    assertNoIndexKey(sessionB)
    assertNoIndexKey(sharedLocal)
    assert.deepEqual(decodeEnvelope(sessionB.getItem(`${P}host:workspace-pane`))?.v, { ratio: 0.6 })
    assert.deepEqual(decodeEnvelope(sharedLocal.getItem(`${P}host:workspace-pane`))?.v, { ratio: 0.6 })

    assert.deepEqual(makeStore(sharedLocal, sessionA).get(addrH, { ratio: 0.5 }, { tier: 'hybrid' }), { ratio: 0.42 })
    assert.deepEqual(makeStore(sharedLocal, sessionC).get(addrH, { ratio: 0.5 }, { tier: 'hybrid' }), { ratio: 0.6 })
  } finally {
    tabA.dispose()
    tabB.dispose()
  }
})

test('UiStateStore: Object.is short-circuit, tier upgrades, debounced flush, quota retries', async () => {
  const session = createMockStorage()
  const local = createMockStorage()
  const store = makeStore(local, session)
  const addr = { owner: 'host', key: 'prefs' }
  let listenerCalls = 0
  let serializeCalls = 0
  const unsub = store.subscribe(addr, () => { listenerCalls += 1 })

  try {
    const valueObj = { dense: true }
    const serialize = (v: { dense: boolean }) => {
      serializeCalls += 1
      return v
    }

    store.set(addr, valueObj, { tier: 'local', serialize })
    assert.deepEqual([local.setCalls, session.setCalls, serializeCalls, listenerCalls], [1, 0, 1, 1])

    store.set(addr, valueObj, { tier: 'local', serialize })
    assert.deepEqual([local.setCalls, serializeCalls, listenerCalls], [1, 1, 1])

    const strAddr = { owner: 'host', key: 'mode' }
    let strL = 0
    store.subscribe(strAddr, () => { strL += 1 })
    const beforeStr = local.setCalls
    store.set(strAddr, 'split', { tier: 'local' })
    store.set(strAddr, 'split', { tier: 'local' })
    assert.equal(local.setCalls, beforeStr + 1)
    assert.equal(strL, 1)

    store.set(addr, valueObj, { tier: 'hybrid', serialize })
    assert.deepEqual([session.setCalls, serializeCalls, listenerCalls], [1, 2, 2])

    const [lAfter, sAfter] = [local.setCalls, session.setCalls]
    for (const tier of ['hybrid', 'session', 'local'] as const) store.set(addr, valueObj, { tier, serialize })
    assert.deepEqual([local.setCalls, session.setCalls, serializeCalls, listenerCalls], [lAfter, sAfter, 2, 2])

    const debAddr = { owner: 'host', key: 'debounced-same' }
    let debL = 0
    store.subscribe(debAddr, () => { debL += 1 })
    const beforeDeb = local.setCalls
    store.set(debAddr, 'abc', { tier: 'local', debounceMs: 80 })
    store.set(debAddr, 'abc', { tier: 'local', debounceMs: 80 })
    assert.equal(debL, 1)
    assert.equal(local.setCalls, beforeDeb)

    store.set(debAddr, 'abc', { tier: 'local', debounceMs: 0 })
    assert.equal(local.setCalls, beforeDeb + 1)
    await waitMs(100)
    assert.equal(local.setCalls, beforeDeb + 1)

    let failQuota = true
    let attempts = 0
    const flakyBack = createMockStorage()
    const flakyStore = makeStore({
      getItem: (k) => flakyBack.getItem(k),
      setItem: (k, v) => {
        attempts += 1
        if (failQuota) throw new Error('QuotaExceededError')
        flakyBack.setItem(k, v)
      },
      removeItem: (k) => flakyBack.removeItem(k),
    })
    const retryAddr = { owner: 'host', key: 'retry-key' }
    flakyStore.set(retryAddr, 'same-val', { tier: 'local' })
    assert.equal(attempts, 1)
    assert.equal(flakyBack.getItem(`${P}host:retry-key`), null)

    failQuota = false
    flakyStore.set(retryAddr, 'same-val', { tier: 'local' })
    assert.equal(attempts, 2)
    assert.equal(decodeEnvelope(flakyBack.getItem(`${P}host:retry-key`))?.v, 'same-val')

    flakyStore.set(retryAddr, 'same-val', { tier: 'local' })
    assert.equal(attempts, 2)
  } finally {
    unsub()
    store.dispose()
  }
})

test('UiStateStore: guards corrupt JSON, bad envelopes, parse throw, serialize, throwing storage', () => {
  const session = createMockStorage()
  const local = createMockStorage()
  session.setItem(`${P}host:corrupt`, '{not-json')
  local.setItem(`${P}host:corrupt`, encodeEnvelope('recovered'))
  local.setItem(`${P}host:raw-no-envelope`, '"plain-string"')
  local.setItem(`${P}host:wrong-shape`, encodeEnvelope({ count: 'NaN' }))
  local.setItem(`${P}host:tags`, encodeEnvelope(['a', 'b', 123]))

  const store = makeStore(local, session)
  assert.equal(store.has({ owner: 'host', key: 'corrupt' }, { tier: 'session' }), false)
  assert.equal(store.has({ owner: 'host', key: 'corrupt' }, { tier: 'hybrid' }), true)
  assert.equal(store.get({ owner: 'host', key: 'corrupt' }, 'default', { tier: 'hybrid' }), 'recovered')
  assert.equal(store.has({ owner: 'host', key: 'raw-no-envelope' }, { tier: 'local' }), false)
  assert.equal(store.get({ owner: 'host', key: 'raw-no-envelope' }, 'fallback', { tier: 'local' }), 'fallback')

  const parseNum = (raw: unknown) => (typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined)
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

  const parseTags = (raw: unknown) =>
    Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : undefined
  const t1 = store.get({ owner: 'host', key: 'tags' }, [], { tier: 'local', parse: parseTags })
  const t2 = store.get({ owner: 'host', key: 'tags' }, [], { tier: 'local', parse: parseTags })
  assert.deepEqual(t1, ['a', 'b'])
  assert.ok(t1 === t2)

  const setAddr = { owner: 'host', key: 'selected-ids' }
  store.set(setAddr, new Set(['x', 'y']), { tier: 'local', serialize: (v) => [...v] })
  const restored = makeStore(local).get(setAddr, new Set<string>(), {
    tier: 'local',
    parse: (raw) => (Array.isArray(raw) && raw.every((x) => typeof x === 'string') ? new Set(raw) : undefined),
  })
  assert.deepEqual([...restored], ['x', 'y'])

  let shouldThrow = false
  const flakyStore = makeStore({
    getItem: (k) => local.getItem(k),
    setItem: (k, v) => { if (shouldThrow) throw new Error('QuotaExceededError'); local.setItem(k, v) },
    removeItem: (k) => local.removeItem(k),
  })
  const qAddr = { owner: 'host', key: 'quota-test' }
  flakyStore.set(qAddr, 'old', { tier: 'local' })
  assert.equal(decodeEnvelope(local.getItem(`${P}host:quota-test`))?.v, 'old')
  shouldThrow = true
  flakyStore.set(qAddr, 'new-in-memory', { tier: 'local' })
  assert.equal(flakyStore.get(qAddr, 'def', { tier: 'local' }), 'new-in-memory')
  assert.equal(local.getItem(`${P}host:quota-test`), null)
})

test('UiStateStore: debounce coalescing, anti-zombie clear(), flushAll, pagehide/vis, dispose', async () => {
  const local = createMockStorage()
  const store = makeStore(local, null, true)
  try {
    const draftAddr = { owner: 'host', key: 'draft', scopeKey: 'conv:1' }
    const storageKey = `${P}host:draft@conv%3A1`

    store.set(draftAddr, 'h', { tier: 'local', debounceMs: 80 })
    store.set(draftAddr, 'hello', { tier: 'local', debounceMs: 80 })
    assert.equal(store.get(draftAddr, '', { tier: 'local' }), 'hello')
    assert.equal(local.getItem(storageKey), null)

    store.clear(draftAddr, { tier: 'local' })
    assert.equal(store.get(draftAddr, '', { tier: 'local' }), '')
    assert.equal(local.getItem(storageKey), null)
    await waitMs(130)
    assert.equal(local.getItem(storageKey), null)
    assert.equal(store.get(draftAddr, '', { tier: 'local' }), '')

    store.set(draftAddr, 'stale-debounced', { tier: 'local', debounceMs: 60 })
    store.set(draftAddr, 'fresh-sync', { tier: 'local', debounceMs: 0 })
    assert.equal(decodeEnvelope(local.getItem(storageKey))?.v, 'fresh-sync')
    await waitMs(100)
    assert.equal(decodeEnvelope(local.getItem(storageKey))?.v, 'fresh-sync')

    store.set({ owner: 'host', key: 'flush-key' }, 'pending-flush', { tier: 'local', debounceMs: 5_000 })
    assert.equal(local.getItem(`${P}host:flush-key`), null)
    store.flushAll()
    assert.equal(decodeEnvelope(local.getItem(`${P}host:flush-key`))?.v, 'pending-flush')

    store.set({ owner: 'host', key: 'pagehide-key' }, 'saved-on-pagehide', { tier: 'local', debounceMs: 5_000 })
    window.dispatchEvent(new Event('pagehide'))
    assert.equal(decodeEnvelope(local.getItem(`${P}host:pagehide-key`))?.v, 'saved-on-pagehide')

    store.set({ owner: 'host', key: 'vis-key' }, 'saved-on-hidden', { tier: 'local', debounceMs: 5_000 })
    const origVis = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    try { document.dispatchEvent(new Event('visibilitychange')) } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis)
      else delete (document as unknown as Record<string, unknown>)['visibilityState']
    }
    assert.equal(decodeEnvelope(local.getItem(`${P}host:vis-key`))?.v, 'saved-on-hidden')

    store.set({ owner: 'host', key: 'dispose-key' }, 'saved-on-dispose', { tier: 'local', debounceMs: 5_000 })
    store.dispose()
    assert.equal(decodeEnvelope(local.getItem(`${P}host:dispose-key`))?.v, 'saved-on-dispose')
    assertNoIndexKey(local)
  } finally {
    store.dispose()
  }
})

test('UiStateStore: 32 KiB UTF-8 byte cap, maxScopes LRU eviction, and evictScope/evictOwner/clearAll', async () => {
  assert.equal(DEFAULT_UI_STATE_MAX_BYTES, 32 * 1024)
  assert.equal(DEFAULT_UI_STATE_MAX_SCOPES, 30)

  // 1. Byte cap
  const localCap = createMockStorage()
  const capStore = makeStore(localCap)
  const capAddr = { owner: 'host', key: 'editor-draft' }
  const capKey = `${P}host:editor-draft`
  capStore.set(capAddr, 'small-initial', { tier: 'local' })
  assert.equal(decodeEnvelope(localCap.getItem(capKey))?.v, 'small-initial')
  capStore.set(capAddr, 'pending-small', { tier: 'local', debounceMs: 60 })

  const huge = 'a'.repeat(DEFAULT_UI_STATE_MAX_BYTES + 1)
  capStore.set(capAddr, huge, { tier: 'local' })
  assert.equal(capStore.get(capAddr, '', { tier: 'local' }), huge)
  assert.equal(capStore.has(capAddr, { tier: 'local' }), true)
  assert.equal(localCap.getItem(capKey), null)
  await waitMs(100)
  assert.equal(localCap.getItem(capKey), null)
  assert.equal(makeStore(localCap).get(capAddr, 'empty', { tier: 'local' }), 'empty')

  const cjkVal = '汉'.repeat(10)
  const cjkBytes = new TextEncoder().encode(JSON.stringify({ v: cjkVal, t: Date.now() })).byteLength
  capStore.set({ owner: 'host', key: 'cjk' }, cjkVal, { tier: 'local', maxBytes: cjkBytes + 2 })
  assert.equal(decodeEnvelope(localCap.getItem(`${P}host:cjk`))?.v, cjkVal)
  capStore.set({ owner: 'host', key: 'cjk' }, `${cjkVal}字`, { tier: 'local', maxBytes: cjkBytes + 2 })
  assert.equal(localCap.getItem(`${P}host:cjk`), null)
  assert.equal(capStore.get({ owner: 'host', key: 'cjk' }, '', { tier: 'local' }), `${cjkVal}字`)

  // 2. maxScopes LRU across reload & minimal storage
  const enumLocal = createMockStorage(true)
  const lruStore = makeStore(enumLocal)
  let evictHits = 0
  const unsub = lruStore.subscribe({ owner: 'host', key: 'draft', scopeKey: 'c2' }, () => { evictHits += 1 })
  try {
    for (const [s, v] of [['c1', 'v1'], ['c2', 'v2'], ['c3', 'v3'], ['c1', 'v1-touched'], ['c4', 'v4']] as const) {
      lruStore.set({ owner: 'host', key: 'draft', scopeKey: s }, v, { tier: 'local', maxScopes: 3 })
    }
    assertNoIndexKey(enumLocal)
    assert.equal(lruStore.has({ owner: 'host', key: 'draft', scopeKey: 'c2' }, { tier: 'local' }), false)
    assert.equal(enumLocal.getItem(`${P}host:draft@c2`), null)
    assert.equal(lruStore.get({ owner: 'host', key: 'draft', scopeKey: 'c1' }, '', { tier: 'local' }), 'v1-touched')
    assert.equal(lruStore.get({ owner: 'host', key: 'draft', scopeKey: 'c3' }, '', { tier: 'local' }), 'v3')
    assert.equal(lruStore.get({ owner: 'host', key: 'draft', scopeKey: 'c4' }, '', { tier: 'local' }), 'v4')
    assert.ok(evictHits >= 2)

    const reloaded = makeStore(enumLocal)
    reloaded.set({ owner: 'host', key: 'draft', scopeKey: 'c5' }, 'v5', { tier: 'local', maxScopes: 3 })
    assertNoIndexKey(enumLocal)
    assert.equal(reloaded.has({ owner: 'host', key: 'draft', scopeKey: 'c3' }, { tier: 'local' }), false)
    assert.equal(enumLocal.getItem(`${P}host:draft@c3`), null)
    assert.equal(reloaded.get({ owner: 'host', key: 'draft', scopeKey: 'c1' }, '', { tier: 'local' }), 'v1-touched')
    assert.equal(reloaded.get({ owner: 'host', key: 'draft', scopeKey: 'c4' }, '', { tier: 'local' }), 'v4')
    assert.equal(reloaded.get({ owner: 'host', key: 'draft', scopeKey: 'c5' }, '', { tier: 'local' }), 'v5')

    const minLocal = createMockStorage(false)
    const minStore = makeStore(minLocal)
    for (const [s, v] of [['m1', '1'], ['m2', '2'], ['m1', '1b'], ['m3', '3']] as const) {
      minStore.set({ owner: 'host', key: 'draft', scopeKey: s }, v, { tier: 'local', maxScopes: 2 })
    }
    assertNoIndexKey(minLocal)
    assert.equal(minLocal.getItem(`${P}host:draft@m2`), null)
    assert.equal(minStore.get({ owner: 'host', key: 'draft', scopeKey: 'm1' }, '', { tier: 'local' }), '1b')
    assert.equal(minStore.get({ owner: 'host', key: 'draft', scopeKey: 'm3' }, '', { tier: 'local' }), '3')
  } finally {
    unsub()
    lruStore.dispose()
  }

  // 3. evictScope, evictOwner, clearAll
  const minS = createMockStorage(false)
  const minL = createMockStorage(false)
  minL.setItem('unrelated-app-key', 'keep-me')
  const store = makeStore(minL, minS)
  let scopeHits = 0
  let ownerHits = 0
  let survivorHits = 0
  store.subscribe({ owner: 'plugin:alpha', key: 'draft', scopeKey: 'conv:1' }, () => { scopeHits += 1 })
  store.subscribe({ owner: 'plugin:alpha', key: 'prefs' }, () => { ownerHits += 1 })
  store.subscribe({ owner: 'host', key: 'theme' }, () => { survivorHits += 1 })

  store.set({ owner: 'host', key: 'draft', scopeKey: 'conv:1' }, 'h-c1', { tier: 'hybrid' })
  store.set({ owner: 'plugin:alpha', key: 'draft', scopeKey: 'conv:1' }, 'a-c1', { tier: 'session' })
  store.set(
    { owner: 'plugin:beta', key: 'draft', scopeKey: 'conv:1' },
    'b-c1-debounced',
    { tier: 'local', debounceMs: 80 },
  )
  store.set({ owner: 'host', key: 'draft', scopeKey: 'conv:2' }, 'h-c2', { tier: 'local' })
  store.set({ owner: 'plugin:alpha', key: 'prefs' }, { compact: true }, { tier: 'local' })
  store.set({ owner: 'plugin:alpha:sub', key: 'prefs' }, { compact: false }, { tier: 'local' })
  store.set({ owner: 'host', key: 'theme' }, 'dark', { tier: 'local' })
  assertNoIndexKey(minS)
  assertNoIndexKey(minL)

  const beforeScope = scopeHits
  store.evictScope('conv:1')
  assert.ok(scopeHits > beforeScope)
  await waitMs(120)
  assert.equal(store.has({ owner: 'host', key: 'draft', scopeKey: 'conv:1' }, { tier: 'hybrid' }), false)
  assert.equal(store.has({ owner: 'plugin:alpha', key: 'draft', scopeKey: 'conv:1' }, { tier: 'session' }), false)
  assert.equal(store.has({ owner: 'plugin:beta', key: 'draft', scopeKey: 'conv:1' }, { tier: 'local' }), false)
  assert.equal(minS.getItem(`${P}host:draft@conv%3A1`), null)
  assert.equal(minL.getItem(`${P}host:draft@conv%3A1`), null)
  assert.equal(minL.getItem(`${P}plugin%3Abeta:draft@conv%3A1`), null)
  assert.equal(store.get({ owner: 'host', key: 'draft', scopeKey: 'conv:2' }, '', { tier: 'local' }), 'h-c2')
  assert.deepEqual(
    store.get({ owner: 'plugin:alpha', key: 'prefs' }, { compact: false }, { tier: 'local' }),
    { compact: true },
  )

  const beforeOwner = ownerHits
  store.evictOwner('plugin:alpha')
  assert.ok(ownerHits > beforeOwner)
  assert.equal(store.has({ owner: 'plugin:alpha', key: 'prefs' }, { tier: 'local' }), false)
  assert.deepEqual(
    store.get({ owner: 'plugin:alpha:sub', key: 'prefs' }, { compact: true }, { tier: 'local' }),
    { compact: false },
  )

  const eLocal = createMockStorage(true)
  eLocal.setItem(`${P}orphan:legacy`, encodeEnvelope('stale'))
  eLocal.setItem('external-key', 'untouched')
  const eStore = makeStore(eLocal)
  let eFired = 0
  eStore.subscribe({ owner: 'host', key: 'k' }, () => { eFired += 1 })
  eStore.set({ owner: 'host', key: 'k' }, 'v', { tier: 'local' })
  const eBefore = eFired
  eStore.clearAll()
  assert.ok(eFired > eBefore)
  assert.equal(eLocal.getItem(`${P}orphan:legacy`), null)
  assert.equal(eLocal.getItem(`${P}host:k`), null)
  assert.equal(eLocal.getItem('external-key'), 'untouched')
  assert.equal(eLocal.data.size, 1)

  const survBefore = survivorHits
  store.clearAll()
  assert.ok(survivorHits > survBefore)
  assert.equal(minL.getItem('unrelated-app-key'), 'keep-me')
  assert.equal(minL.data.size, 1)
})

test('UiStateScope lockOwner enforces plugin sandbox and UiScope fallback derives plugin owner', async () => {
  const store = makeStore(createMockStorage())
  let lockedScope: ReturnType<typeof useUiStateScope> | null = null
  let derivedScope: ReturnType<typeof useUiStateScope> | null = null
  let defaultScope: ReturnType<typeof useUiStateScope> | null = null

  function SpoofingPluginChild() {
    lockedScope = useUiStateScope()
    const [val, setVal] = usePersistedState('secret', 'init', { owner: 'host', tier: 'local' })
    return <button id="spoof-btn" type="button" onClick={() => setVal('written-by-plugin')}>{val}</button>
  }
  const DerivedChild = () => {
    derivedScope = useUiStateScope()
    return null
  }
  const DefaultChild = () => {
    defaultScope = useUiStateScope()
    return null
  }

  try {
    await withMountedRoot(
      <UiStateProvider store={store}>
        <DefaultChild />
        <UiScope scopeId="builtin:kanban"><DerivedChild /></UiScope>
        <UiStateScope owner="plugin:demo" lockOwner>
          <UiStateScope owner="host" lockOwner={false} scopeKey="board:7"><SpoofingPluginChild /></UiStateScope>
        </UiStateScope>
      </UiStateProvider>,
      async () => {
        assert.deepEqual(defaultScope, { owner: 'host', ownerLocked: false })
        assert.deepEqual(derivedScope, { owner: 'plugin:builtin:kanban', ownerLocked: false })
        assert.deepEqual(lockedScope, { owner: 'plugin:demo', scopeKey: 'board:7', ownerLocked: true })

        const btn = document.getElementById('spoof-btn')!
        await actClick(btn)
        assert.equal(btn.textContent, 'written-by-plugin')
        assert.equal(
          store.get({ owner: 'plugin:demo', key: 'secret', scopeKey: 'board:7' }, '', { tier: 'local' }),
          'written-by-plugin',
        )
        assert.equal(store.has({ owner: 'host', key: 'secret', scopeKey: 'board:7' }, { tier: 'local' }), false)
        assert.equal(store.has({ owner: 'host', key: 'secret' }, { tier: 'local' }), false)
      },
    )
  } finally {
    store.dispose()
  }
})

test('usePersistedState: multi-component sync, functional updater, scopeKey switch, clear, SSR', async () => {
  const local = createMockStorage()
  const store = makeStore(local)

  function CounterWriter({ scopeKey }: { scopeKey: string }) {
    const [count, setCount, clearCount] = usePersistedState('counter', 0, {
      scopeKey, tier: 'local', parse: (raw) => (typeof raw === 'number' ? raw : undefined),
    })
    return (
      <div>
        <span id="writer-val">{String(count)}</span>
        <button
          id="inc-twice"
          type="button"
          onClick={() => {
            setCount((p) => p + 1)
            setCount((p) => p + 1)
          }}
        >
          +2
        </button>
        <button id="clear-btn" type="button" onClick={() => clearCount()}>clear</button>
      </div>
    )
  }
  function CounterReader({ scopeKey }: { scopeKey: string }) {
    const [count] = usePersistedState('counter', 0, {
      scopeKey, tier: 'local', parse: (raw) => (typeof raw === 'number' ? raw : undefined),
    })
    const [cfg] = usePersistedState('inline-obj', { open: true }, { tier: 'local' })
    return <span id="reader-val">{`${count}:${cfg.open}`}</span>
  }
  function ProviderlessWidget({ scopeKey }: { scopeKey: string }) {
    const [text, setText, clearText] = usePersistedState('draft', () => `init-${scopeKey}`, { scopeKey })
    return (
      <div>
        <span id="fallback-val">{text}</span>
        <button id="fallback-set" type="button" onClick={() => setText((p) => `${p}!`)}>edit</button>
        <button id="fallback-clear" type="button" onClick={() => clearText()}>reset</button>
      </div>
    )
  }

  const pair = (scopeKey: string) => (
    <UiStateProvider store={store}>
      <CounterWriter scopeKey={scopeKey} />
      <CounterReader scopeKey={scopeKey} />
    </UiStateProvider>
  )

  try {
    await withMountedRoot(pair('s1'), async ({ rerender }) => {
      assert.equal(document.getElementById('writer-val')?.textContent, '0')
      assert.equal(document.getElementById('reader-val')?.textContent, '0:true')

      await actClick(document.getElementById('inc-twice'))
      assert.equal(document.getElementById('writer-val')?.textContent, '2')
      assert.equal(document.getElementById('reader-val')?.textContent, '2:true')

      await rerender(pair('s2'))
      assert.equal(document.getElementById('writer-val')?.textContent, '0')
      assert.equal(document.getElementById('reader-val')?.textContent, '0:true')

      await rerender(pair('s1'))
      assert.equal(document.getElementById('writer-val')?.textContent, '2')
      await actClick(document.getElementById('clear-btn'))
      assert.equal(document.getElementById('writer-val')?.textContent, '0')
      assert.equal(document.getElementById('reader-val')?.textContent, '0:true')
      assert.equal(local.getItem(`${P}host:counter@s1`), null)

      await rerender(<ProviderlessWidget scopeKey="a" />)
      assert.equal(document.getElementById('fallback-val')?.textContent, 'init-a')
      await actClick(document.getElementById('fallback-set'))
      assert.equal(document.getElementById('fallback-val')?.textContent, 'init-a!')

      await rerender(<ProviderlessWidget scopeKey="b" />)
      assert.equal(document.getElementById('fallback-val')?.textContent, 'init-b')
      await actClick(document.getElementById('fallback-set'))
      assert.equal(document.getElementById('fallback-val')?.textContent, 'init-b!')
      await actClick(document.getElementById('fallback-clear'))
      assert.equal(document.getElementById('fallback-val')?.textContent, 'init-b')
    })

    assert.ok(renderToString(<ProviderlessWidget scopeKey="ssr" />).includes('init-ssr'))
    const ssrStore = makeStore(null)
    ssrStore.set({ owner: 'host', key: 'counter', scopeKey: 'ssr' }, 42, { tier: 'local' })
    const ssrHtml = renderToString(
      <UiStateProvider store={ssrStore}>
        <CounterReader scopeKey="ssr" />
      </UiStateProvider>,
    )
    assert.ok(ssrHtml.includes('42:true'))
  } finally {
    store.dispose()
  }
})

test('ScreenSection collapsible persists open state, isolates unpersisted, handles corrupt values', async () => {
  const session = createMockStorage()
  const local = createMockStorage()
  const store = makeStore(local, session)
  const sectionsTree = (s: UiStateStore) => (
    <UiStateProvider store={s}>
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
    </UiStateProvider>
  )

  try {
    await withMountedRoot(sectionsTree(store), async ({ rerender }) => {
      assert.ok(document.getElementById('advanced-body') !== null && document.getElementById('session-body') === null)
      const toggles = [...document.querySelectorAll<HTMLButtonElement>('.screen-section-toggle')]
      assert.equal(toggles.length, 2)
      await actClick(toggles[0])
      await actClick(toggles[1])
      assert.ok(document.getElementById('advanced-body') === null && document.getElementById('session-body') !== null)
      assert.equal(decodeEnvelope(local.getItem(`${P}plugin%3Ademo:section.advanced@panel%3A1`))?.v, false)
      assert.equal(decodeEnvelope(session.getItem(`${P}plugin%3Ademo:section.session@panel%3A1`))?.v, true)
      assert.equal(local.getItem(`${P}plugin%3Ademo:section.session@panel%3A1`), null)
      assertNoIndexKey(session)
      assertNoIndexKey(local)

      await rerender(sectionsTree(makeStore(local, session)))
      assert.ok(document.getElementById('advanced-body') === null && document.getElementById('session-body') !== null)

      local.setItem(`${P}host:section.corrupt`, encodeEnvelope('not-a-bool'))
      await rerender(
        <UiStateProvider store={makeStore(local)}>
          <ScreenSection title="Corrupt" collapsible defaultOpen={false} persistKey="section.corrupt">
            <div id="corrupt-body">Body</div>
          </ScreenSection>
        </UiStateProvider>,
      )
      assert.ok(document.getElementById('corrupt-body') === null)

      const ctrlStore = makeStore(createMockStorage())
      await rerender(
        <UiStateProvider store={ctrlStore}>
          <ScreenSection title="Controlled" collapsible open persistKey="section.controlled">
            <div id="controlled-body">Body</div>
          </ScreenSection>
        </UiStateProvider>,
      )
      await actClick(document.querySelector('.screen-section-toggle'))
      assert.equal(ctrlStore.has({ owner: 'host', key: 'section.controlled' }, { tier: 'local' }), false)

      const scopeStore = makeStore(createMockStorage())
      const scopedTree = (scopeKey: string) => (
        <UiStateProvider store={scopeStore}>
          <UiStateScope scopeKey={scopeKey}>
            <ScreenSection title="Ephemeral" collapsible defaultOpen>
              <div id="ephemeral-body">Ephemeral Body</div>
            </ScreenSection>
            <ScreenSection title="Scoped Persisted" collapsible defaultOpen persistKey="section.scoped">
              <div id="scoped-persisted-body">Scoped Body</div>
            </ScreenSection>
          </UiStateScope>
        </UiStateProvider>
      )
      await rerender(scopedTree('conv:1'))
      const sToggles = [...document.querySelectorAll<HTMLButtonElement>('.screen-section-toggle')]
      await actClick(sToggles[0])
      await actClick(sToggles[1])
      assert.ok(document.getElementById('ephemeral-body') === null)
      assert.ok(document.getElementById('scoped-persisted-body') === null)

      await rerender(scopedTree('conv:2'))
      assert.ok(document.getElementById('ephemeral-body') === null)
      assert.ok(document.getElementById('scoped-persisted-body') !== null)
    })

    const ssrSectionHtml = renderToString(
      <ScreenSection title="SSR Section" collapsible defaultOpen persistKey="section.ssr">
        <div>SSR Body</div>
      </ScreenSection>,
    )
    assert.ok(ssrSectionHtml.includes('SSR Body'))
  } finally {
    store.dispose()
  }
})

test('UI_SHARED_EXPORTS registers plugin-facing persistence symbols and keeps store/provider/context host-only', () => {
  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('usePersistedState') && shared.includes('UiStateScope'))
  for (const hostOnly of [
    'UI_STATE_STORAGE_PREFIX', 'DEFAULT_UI_STATE_MAX_BYTES', 'DEFAULT_UI_STATE_MAX_SCOPES',
    'UiStateStore',
    'UiStateProvider',
    'UiStateStoreContext',
    'UiStateScopeContext',
    'useUiStateStore',
    'useUiStateScope',
  ]) {
    assert.equal(shared.includes(hostOnly), false)
  }
})
