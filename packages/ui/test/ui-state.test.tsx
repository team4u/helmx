import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { UI_SHARED_EXPORTS } from '@helmx/protocol'
import {
  DEFAULT_UI_STATE_MAX_BYTES, DEFAULT_UI_STATE_MAX_SCOPES, ScreenSection, UI_STATE_STORAGE_PREFIX,
  UiScope, UiStateProvider, UiStateScope, UiStateStore, usePersistedState, useReadingPosition, useUiStateScope,
  type UiStateStorageLike,
} from '../src/index.js'
import { actClick, createMemoryStorage, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { stubResizeObserver } from '@helmx/test-kit/dom'

afterEach(() => resetHappyDom())

interface MockStorage extends UiStateStorageLike { readonly data: Map<string, string>; setCalls: number }
function mockStorage(withEnum = false): MockStorage {
  const mem = createMemoryStorage()
  const base: MockStorage = { data: mem.data, setCalls: 0, getItem: (k) => mem.getItem(k), setItem: (k, v) => { base.setCalls += 1; mem.setItem(k, v) }, removeItem: (k) => mem.removeItem(k) }
  if (withEnum) { Object.defineProperty(base, 'length', { enumerable: true, get: () => mem.length }); base.key = (i) => mem.key(i) }
  return base
}
const makeStore = (local: UiStateStorageLike | null, session: UiStateStorageLike | null = null, autoBindUnload = false) =>
  new UiStateStore({ sessionStorage: session, localStorage: local, autoBindUnload })
const enc = (v: unknown, t = Date.now()) => JSON.stringify({ v, t })
const dec = (raw: string | null) => { if (raw === null) return null; const p = JSON.parse(raw) as { v: unknown; t: number }; assert.ok(typeof p.t === 'number' && Number.isFinite(p.t)); return p.v }
const noIdx = (...ss: MockStorage[]) => ss.forEach((s) => { assert.equal(s.getItem(`${P}__index__`), null); for (const k of s.data.keys()) assert.ok(!k.includes('__index__')) })
const waitMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const P = UI_STATE_STORAGE_PREFIX
const a = (key: string, scopeKey?: string, owner = 'host') => (scopeKey ? { owner, key, scopeKey } : { owner, key })
const [L, S, H] = [{ tier: 'local' }, { tier: 'session' }, { tier: 'hybrid' }] as const

test('UiStateStore: tiers, multi-tab isolation, Object.is short-circuit, upgrades, debounced flush, quota retry', async () => {
  const [sA, sB, sC, local] = [mockStorage(true), mockStorage(true), mockStorage(true), mockStorage(true)]
  const [tabA, tabB] = [makeStore(local, sA), makeStore(local, sB)]
  try {
    const [addrS, addrL, addrH] = [a('only-session'), a('only-local'), a('workspace-pane')]
    tabA.set(addrS, 's1', S); tabA.set(addrL, 'l1', L); tabA.set(addrH, { ratio: 0.42 }, H)
    noIdx(sA, local); assert.deepEqual([sA.data.size, local.data.size], [2, 2])
    assert.deepEqual([dec(sA.getItem(`${P}host:only-session`)), local.getItem(`${P}host:only-session`), sA.getItem(`${P}host:only-local`), dec(local.getItem(`${P}host:only-local`))], ['s1', null, null, 'l1'])
    assert.deepEqual([dec(sA.getItem(`${P}host:workspace-pane`)), dec(local.getItem(`${P}host:workspace-pane`))], [{ ratio: 0.42 }, { ratio: 0.42 }])
    assert.deepEqual([tabB.has(addrS, S), tabB.get(addrS, 'fb', S), tabB.has(addrL, L), tabB.get(addrL, 'fb', L), tabB.has(addrH, H)], [false, 'fb', true, 'l1', true])
    const [r1, r2] = [tabB.get(addrH, { ratio: 0.5 }, H), tabB.get(addrH, { ratio: 0.5 }, H)]
    assert.deepEqual(r1, { ratio: 0.42 }); assert.ok(r1 === r2)
    tabB.set(addrH, { ratio: 0.6 }, H); noIdx(sB, local)
    assert.deepEqual([dec(sB.getItem(`${P}host:workspace-pane`)), dec(local.getItem(`${P}host:workspace-pane`))], [{ ratio: 0.6 }, { ratio: 0.6 }])
    assert.deepEqual([makeStore(local, sA).get(addrH, { ratio: 0.5 }, H), makeStore(local, sC).get(addrH, { ratio: 0.5 }, H)], [{ ratio: 0.42 }, { ratio: 0.6 }])
  } finally { tabA.dispose(); tabB.dispose() }

  const [sess, loc] = [mockStorage(), mockStorage()]
  const store = makeStore(loc, sess)
  const addr = a('prefs')
  let [lCalls, serCalls, strL, debL] = [0, 0, 0, 0]
  const unsub = store.subscribe(addr, () => { lCalls += 1 })
  try {
    const val = { dense: true }
    const serialize = (v: { dense: boolean }) => { serCalls += 1; return v }
    store.set(addr, val, { ...L, serialize }); assert.deepEqual([loc.setCalls, sess.setCalls, serCalls, lCalls], [1, 0, 1, 1])
    store.set(addr, val, { ...L, serialize }); assert.deepEqual([loc.setCalls, serCalls, lCalls], [1, 1, 1])
    const strAddr = a('mode'); store.subscribe(strAddr, () => { strL += 1 })
    const bStr = loc.setCalls; store.set(strAddr, 'split', L); store.set(strAddr, 'split', L); assert.deepEqual([loc.setCalls, strL], [bStr + 1, 1])

    store.set(addr, val, { ...H, serialize }); assert.deepEqual([sess.setCalls, serCalls, lCalls], [1, 2, 2])
    const [lAfter, sAfter] = [loc.setCalls, sess.setCalls]
    for (const tier of ['hybrid', 'session', 'local'] as const) store.set(addr, val, { tier, serialize })
    assert.deepEqual([loc.setCalls, sess.setCalls, serCalls, lCalls], [lAfter, sAfter, 2, 2])

    const debAddr = a('debounced-same'); store.subscribe(debAddr, () => { debL += 1 })
    const bDeb = loc.setCalls
    store.set(debAddr, 'abc', { ...L, debounceMs: 80 }); store.set(debAddr, 'abc', { ...L, debounceMs: 80 })
    assert.deepEqual([debL, loc.setCalls], [1, bDeb])
    store.set(debAddr, 'abc', { ...L, debounceMs: 0 }); assert.equal(loc.setCalls, bDeb + 1)
    await waitMs(100); assert.equal(loc.setCalls, bDeb + 1)

    let [failQuota, attempts] = [true, 0]
    const back = mockStorage()
    const flaky = makeStore({ getItem: (k) => back.getItem(k), removeItem: (k) => back.removeItem(k), setItem: (k, v) => { attempts += 1; if (failQuota) throw new Error('QuotaExceededError'); back.setItem(k, v) } })
    const rAddr = a('retry-key')
    flaky.set(rAddr, 'same-val', L); assert.deepEqual([attempts, back.getItem(`${P}host:retry-key`)], [1, null])
    failQuota = false; flaky.set(rAddr, 'same-val', L); assert.deepEqual([attempts, dec(back.getItem(`${P}host:retry-key`))], [2, 'same-val'])
    flaky.set(rAddr, 'same-val', L); assert.equal(attempts, 2)
  } finally { unsub(); store.dispose() }
})

test('UiStateStore: corrupt/parse/serialize/quota guards, debounce/anti-zombie clear, flushAll, pagehide/vis/dispose', async () => {
  const [sess, loc] = [mockStorage(), mockStorage()]
  sess.setItem(`${P}host:corrupt`, '{not-json'); loc.setItem(`${P}host:corrupt`, enc('recovered'))
  loc.setItem(`${P}host:raw-no-envelope`, '"plain-string"'); loc.setItem(`${P}host:wrong-shape`, enc({ count: 'NaN' })); loc.setItem(`${P}host:tags`, enc(['a', 'b', 123]))
  const gStore = makeStore(loc, sess)
  assert.deepEqual([gStore.has(a('corrupt'), S), gStore.has(a('corrupt'), H), gStore.get(a('corrupt'), 'def', H), gStore.has(a('raw-no-envelope'), L), gStore.get(a('raw-no-envelope'), 'fb', L)], [false, true, 'recovered', false, 'fb'])

  const parseNum = (raw: unknown) => (typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined)
  assert.deepEqual([gStore.has(a('wrong-shape'), { ...L, parse: parseNum }), gStore.get(a('wrong-shape'), 7, { ...L, parse: parseNum }), gStore.get(a('wrong-shape'), 9, { ...L, parse: () => { throw new Error('boom') } })], [false, 7, 9])
  const parseTags = (raw: unknown) => (Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : undefined)
  const [t1, t2] = [gStore.get(a('tags'), [], { ...L, parse: parseTags }), gStore.get(a('tags'), [], { ...L, parse: parseTags })]
  assert.deepEqual(t1, ['a', 'b']); assert.ok(t1 === t2)

  gStore.set(a('selected-ids'), new Set(['x', 'y']), { ...L, serialize: (v) => [...v] })
  assert.deepEqual([...makeStore(loc).get(a('selected-ids'), new Set<string>(), { ...L, parse: (r) => (Array.isArray(r) && r.every((x) => typeof x === 'string') ? new Set(r) : undefined) })], ['x', 'y'])

  let shouldThrow = false
  const fStore = makeStore({ getItem: (k) => loc.getItem(k), removeItem: (k) => loc.removeItem(k), setItem: (k, v) => { if (shouldThrow) throw new Error('QuotaExceededError'); loc.setItem(k, v) } })
  fStore.set(a('quota-test'), 'old', L); assert.equal(dec(loc.getItem(`${P}host:quota-test`)), 'old')
  shouldThrow = true; fStore.set(a('quota-test'), 'new-in-memory', L)
  assert.deepEqual([fStore.get(a('quota-test'), 'def', L), loc.getItem(`${P}host:quota-test`)], ['new-in-memory', null])

  const dLoc = mockStorage()
  const dStore = makeStore(dLoc, null, true)
  try {
    const [draft, sk] = [a('draft', 'conv:1'), `${P}host:draft@conv%3A1`]
    dStore.set(draft, 'h', { ...L, debounceMs: 80 }); dStore.set(draft, 'hello', { ...L, debounceMs: 80 })
    assert.deepEqual([dStore.get(draft, '', L), dLoc.getItem(sk)], ['hello', null])
    dStore.clear(draft, L); assert.deepEqual([dStore.get(draft, '', L), dLoc.getItem(sk)], ['', null])
    await waitMs(130); assert.deepEqual([dLoc.getItem(sk), dStore.get(draft, '', L)], [null, ''])

    dStore.set(draft, 'stale', { ...L, debounceMs: 60 }); dStore.set(draft, 'fresh-sync', { ...L, debounceMs: 0 })
    assert.equal(dec(dLoc.getItem(sk)), 'fresh-sync'); await waitMs(100); assert.equal(dec(dLoc.getItem(sk)), 'fresh-sync')

    dStore.set(a('flush-key'), 'pending-flush', { ...L, debounceMs: 5_000 }); assert.equal(dLoc.getItem(`${P}host:flush-key`), null)
    dStore.flushAll(); assert.equal(dec(dLoc.getItem(`${P}host:flush-key`)), 'pending-flush')

    dStore.set(a('pagehide-key'), 'saved-on-pagehide', { ...L, debounceMs: 5_000 })
    window.dispatchEvent(new Event('pagehide')); assert.equal(dec(dLoc.getItem(`${P}host:pagehide-key`)), 'saved-on-pagehide')

    dStore.set(a('vis-key'), 'saved-on-hidden', { ...L, debounceMs: 5_000 })
    const origVis = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    try { document.dispatchEvent(new Event('visibilitychange')) } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis)
      else delete (document as unknown as Record<string, unknown>)['visibilityState']
    }
    assert.equal(dec(dLoc.getItem(`${P}host:vis-key`)), 'saved-on-hidden')
    dStore.set(a('dispose-key'), 'saved-on-dispose', { ...L, debounceMs: 5_000 })
    dStore.dispose(); assert.equal(dec(dLoc.getItem(`${P}host:dispose-key`)), 'saved-on-dispose'); noIdx(dLoc)
  } finally { dStore.dispose() }
})

test('UiStateStore: 32 KiB UTF-8 byte cap, maxScopes LRU eviction, and evictScope/evictOwner/clearAll', async () => {
  assert.deepEqual([DEFAULT_UI_STATE_MAX_BYTES, DEFAULT_UI_STATE_MAX_SCOPES], [32 * 1024, 30])
  const [capLoc, capAddr] = [mockStorage(), a('editor-draft')]
  const capStore = makeStore(capLoc)
  capStore.set(capAddr, 'small-initial', L); assert.equal(dec(capLoc.getItem(`${P}host:editor-draft`)), 'small-initial')
  capStore.set(capAddr, 'pending-small', { ...L, debounceMs: 60 })
  const huge = 'a'.repeat(DEFAULT_UI_STATE_MAX_BYTES + 1)
  capStore.set(capAddr, huge, L)
  assert.deepEqual([capStore.get(capAddr, '', L), capStore.has(capAddr, L), capLoc.getItem(`${P}host:editor-draft`)], [huge, true, null])
  await waitMs(100); assert.deepEqual([capLoc.getItem(`${P}host:editor-draft`), makeStore(capLoc).get(capAddr, 'empty', L)], [null, 'empty'])

  const cjk = '汉'.repeat(10)
  const cjkBytes = new TextEncoder().encode(JSON.stringify({ v: cjk, t: Date.now() })).byteLength
  capStore.set(a('cjk'), cjk, { ...L, maxBytes: cjkBytes + 2 }); assert.equal(dec(capLoc.getItem(`${P}host:cjk`)), cjk)
  capStore.set(a('cjk'), `${cjk}字`, { ...L, maxBytes: cjkBytes + 2 })
  assert.deepEqual([capLoc.getItem(`${P}host:cjk`), capStore.get(a('cjk'), '', L)], [null, `${cjk}字`])

  const enumLoc = mockStorage(true)
  const lruStore = makeStore(enumLoc)
  let evictHits = 0
  const unsub = lruStore.subscribe(a('draft', 'c2'), () => { evictHits += 1 })
  try {
    for (const [s, v] of [['c1', 'v1'], ['c2', 'v2'], ['c3', 'v3'], ['c1', 'v1-touched'], ['c4', 'v4']] as const) lruStore.set(a('draft', s), v, { ...L, maxScopes: 3 })
    noIdx(enumLoc); assert.ok(evictHits >= 2 && !lruStore.has(a('draft', 'c2'), L) && enumLoc.getItem(`${P}host:draft@c2`) === null)
    assert.deepEqual(['c1', 'c3', 'c4'].map((s) => lruStore.get(a('draft', s), '', L)), ['v1-touched', 'v3', 'v4'])

    const reloaded = makeStore(enumLoc)
    reloaded.set(a('draft', 'c5'), 'v5', { ...L, maxScopes: 3 }); noIdx(enumLoc)
    assert.ok(!reloaded.has(a('draft', 'c3'), L) && enumLoc.getItem(`${P}host:draft@c3`) === null)
    assert.deepEqual(['c1', 'c4', 'c5'].map((s) => reloaded.get(a('draft', s), '', L)), ['v1-touched', 'v4', 'v5'])

    const minLoc = mockStorage(false)
    const minStore = makeStore(minLoc)
    for (const [s, v] of [['m1', '1'], ['m2', '2'], ['m1', '1b'], ['m3', '3']] as const) minStore.set(a('draft', s), v, { ...L, maxScopes: 2 })
    noIdx(minLoc); assert.deepEqual([minLoc.getItem(`${P}host:draft@m2`), minStore.get(a('draft', 'm1'), '', L), minStore.get(a('draft', 'm3'), '', L)], [null, '1b', '3'])
  } finally { unsub(); lruStore.dispose() }

  const [minS, minL] = [mockStorage(false), mockStorage(false)]
  minL.setItem('unrelated-app-key', 'keep-me')
  const store = makeStore(minL, minS)
  let [scopeHits, ownerHits, survHits] = [0, 0, 0]
  store.subscribe(a('draft', 'conv:1', 'plugin:alpha'), () => { scopeHits += 1 })
  store.subscribe(a('prefs', undefined, 'plugin:alpha'), () => { ownerHits += 1 })
  store.subscribe(a('theme'), () => { survHits += 1 })
  store.set(a('draft', 'conv:1'), 'h-c1', H); store.set(a('draft', 'conv:1', 'plugin:alpha'), 'a-c1', S)
  store.set(a('draft', 'conv:1', 'plugin:beta'), 'b-c1-debounced', { ...L, debounceMs: 80 })
  store.set(a('draft', 'conv:2'), 'h-c2', L); store.set(a('prefs', undefined, 'plugin:alpha'), { compact: true }, L)
  store.set(a('prefs', undefined, 'plugin:alpha:sub'), { compact: false }, L); store.set(a('theme'), 'dark', L)
  noIdx(minS, minL)

  const bScope = scopeHits; store.evictScope('conv:1'); assert.ok(scopeHits > bScope); await waitMs(120)
  assert.deepEqual([store.has(a('draft', 'conv:1'), H), store.has(a('draft', 'conv:1', 'plugin:alpha'), S), store.has(a('draft', 'conv:1', 'plugin:beta'), L), minS.getItem(`${P}host:draft@conv%3A1`), minL.getItem(`${P}host:draft@conv%3A1`), minL.getItem(`${P}plugin%3Abeta:draft@conv%3A1`)], [false, false, false, null, null, null])
  assert.deepEqual([store.get(a('draft', 'conv:2'), '', L), store.get(a('prefs', undefined, 'plugin:alpha'), { compact: false }, L)], ['h-c2', { compact: true }])

  const bOwner = ownerHits; store.evictOwner('plugin:alpha')
  assert.ok(ownerHits > bOwner && !store.has(a('prefs', undefined, 'plugin:alpha'), L))
  assert.deepEqual(store.get(a('prefs', undefined, 'plugin:alpha:sub'), { compact: true }, L), { compact: false })

  const eLocal = mockStorage(true); eLocal.setItem(`${P}orphan:legacy`, enc('stale')); eLocal.setItem('external-key', 'untouched')
  const eStore = makeStore(eLocal); let eFired = 0; eStore.subscribe(a('k'), () => { eFired += 1 })
  eStore.set(a('k'), 'v', L); const eBefore = eFired; eStore.clearAll()
  assert.ok(eFired > eBefore && eLocal.getItem(`${P}orphan:legacy`) === null && eLocal.getItem(`${P}host:k`) === null && eLocal.getItem('external-key') === 'untouched' && eLocal.data.size === 1)
  const sBefore = survHits; store.clearAll(); assert.ok(survHits > sBefore && minL.getItem('unrelated-app-key') === 'keep-me' && minL.data.size === 1)
})

test('UiStateScope sandbox, usePersistedState sync/fallback/SSR, ScreenSection persistence, and UI_SHARED_EXPORTS', async () => {
  const scopeStore = makeStore(mockStorage())
  let [lockedScope, derivedScope, defaultScope]: Array<ReturnType<typeof useUiStateScope> | null> = [null, null, null]
  function SpoofChild() {
    lockedScope = useUiStateScope()
    const [val, setVal] = usePersistedState('secret', 'init', { owner: 'host', tier: 'local' })
    return <button id="spoof-btn" type="button" onClick={() => setVal('written-by-plugin')}>{val}</button>
  }
  const [Derived, Default] = [() => { derivedScope = useUiStateScope(); return null }, () => { defaultScope = useUiStateScope(); return null }]
  try {
    await withMountedRoot(
      <UiStateProvider store={scopeStore}><Default /><UiScope scopeId="builtin:kanban"><Derived /></UiScope>
        <UiStateScope owner="plugin:demo" lockOwner><UiStateScope owner="host" lockOwner={false} scopeKey="board:7"><SpoofChild /></UiStateScope></UiStateScope>
      </UiStateProvider>,
      async () => {
        assert.deepEqual([defaultScope, derivedScope, lockedScope], [{ owner: 'host', ownerLocked: false }, { owner: 'plugin:builtin:kanban', ownerLocked: false }, { owner: 'plugin:demo', scopeKey: 'board:7', ownerLocked: true }])
        await actClick(document.getElementById('spoof-btn'))
        assert.deepEqual([document.getElementById('spoof-btn')?.textContent, scopeStore.get(a('secret', 'board:7', 'plugin:demo'), '', L)], ['written-by-plugin', 'written-by-plugin'])
        assert.ok(!scopeStore.has(a('secret', 'board:7'), L) && !scopeStore.has(a('secret'), L))
      },
    )
  } finally { scopeStore.dispose() }

  const [local, parseNum] = [mockStorage(), (raw: unknown) => (typeof raw === 'number' ? raw : undefined)]
  const store = makeStore(local)
  const CounterWriter = ({ scopeKey }: { scopeKey: string }) => {
    const [c, setC, clr] = usePersistedState('counter', 0, { scopeKey, tier: 'local', parse: parseNum })
    return <div><span id="w-val">{String(c)}</span><button id="inc2" type="button" onClick={() => { setC((p) => p + 1); setC((p) => p + 1) }}>+2</button><button id="clr" type="button" onClick={() => clr()}>c</button></div>
  }
  const CounterReader = ({ scopeKey }: { scopeKey: string }) => {
    const [c] = usePersistedState('counter', 0, { scopeKey, tier: 'local', parse: parseNum })
    const [cfg] = usePersistedState('inline-obj', { open: true }, L)
    return <span id="r-val">{`${c}:${cfg.open}`}</span>
  }
  const Providerless = ({ scopeKey }: { scopeKey: string }) => {
    const [t, setT, clr] = usePersistedState('draft', () => `init-${scopeKey}`, { scopeKey })
    return <div><span id="fb-val">{t}</span><button id="fb-set" type="button" onClick={() => setT((p) => `${p}!`)}>e</button><button id="fb-clr" type="button" onClick={() => clr()}>r</button></div>
  }
  const pair = (scopeKey: string) => <UiStateProvider store={store}><CounterWriter scopeKey={scopeKey} /><CounterReader scopeKey={scopeKey} /></UiStateProvider>
  const txt = (id: string) => document.getElementById(id)?.textContent
  try {
    await withMountedRoot(pair('s1'), async ({ rerender }) => {
      assert.deepEqual([txt('w-val'), txt('r-val')], ['0', '0:true'])
      await actClick(document.getElementById('inc2')); assert.deepEqual([txt('w-val'), txt('r-val')], ['2', '2:true'])
      await rerender(pair('s2')); assert.deepEqual([txt('w-val'), txt('r-val')], ['0', '0:true'])
      await rerender(pair('s1')); assert.equal(txt('w-val'), '2')
      await actClick(document.getElementById('clr')); assert.deepEqual([txt('w-val'), txt('r-val'), local.getItem(`${P}host:counter@s1`)], ['0', '0:true', null])
      await rerender(<Providerless scopeKey="a" />); assert.equal(txt('fb-val'), 'init-a')
      await actClick(document.getElementById('fb-set')); assert.equal(txt('fb-val'), 'init-a!')
      await rerender(<Providerless scopeKey="b" />); assert.equal(txt('fb-val'), 'init-b')
      await actClick(document.getElementById('fb-set')); assert.equal(txt('fb-val'), 'init-b!')
      await actClick(document.getElementById('fb-clr')); assert.equal(txt('fb-val'), 'init-b')
    })
    assert.ok(renderToString(<Providerless scopeKey="ssr" />).includes('init-ssr'))
    const ssrStore = makeStore(null); ssrStore.set(a('counter', 'ssr'), 42, L)
    assert.ok(renderToString(<UiStateProvider store={ssrStore}><CounterReader scopeKey="ssr" /></UiStateProvider>).includes('42:true'))
  } finally { store.dispose() }

  const [secSess, secLoc] = [mockStorage(), mockStorage()]
  const secStore = makeStore(secLoc, secSess)
  const sectionsTree = (s: UiStateStore) => (
    <UiStateProvider store={s}><UiStateScope owner="plugin:demo" lockOwner scopeKey="panel:1">
      <ScreenSection title="Advanced" collapsible defaultOpen persistKey="section.advanced"><div id="adv-body">Secret</div></ScreenSection>
      <ScreenSection title="Session" collapsible defaultOpen={false} persistKey="section.session" persistTier="session"><div id="sess-body">Tab</div></ScreenSection>
    </UiStateScope></UiStateProvider>
  )
  try {
    await withMountedRoot(sectionsTree(secStore), async ({ rerender }) => {
      assert.ok(document.getElementById('adv-body') !== null && document.getElementById('sess-body') === null)
      const toggles = [...document.querySelectorAll<HTMLButtonElement>('.screen-section-toggle')]
      assert.equal(toggles.length, 2); await actClick(toggles[0]); await actClick(toggles[1])
      assert.ok(document.getElementById('adv-body') === null && document.getElementById('sess-body') !== null)
      assert.deepEqual([dec(secLoc.getItem(`${P}plugin%3Ademo:section.advanced@panel%3A1`)), dec(secSess.getItem(`${P}plugin%3Ademo:section.session@panel%3A1`)), secLoc.getItem(`${P}plugin%3Ademo:section.session@panel%3A1`)], [false, true, null])
      noIdx(secSess, secLoc)
      await rerender(sectionsTree(makeStore(secLoc, secSess)))
      assert.ok(document.getElementById('adv-body') === null && document.getElementById('sess-body') !== null)

      secLoc.setItem(`${P}host:section.corrupt`, enc('not-a-bool'))
      await rerender(<UiStateProvider store={makeStore(secLoc)}><ScreenSection title="Corrupt" collapsible defaultOpen={false} persistKey="section.corrupt"><div id="corrupt-body">Body</div></ScreenSection></UiStateProvider>)
      assert.ok(document.getElementById('corrupt-body') === null)

      const ctrlStore = makeStore(mockStorage())
      await rerender(<UiStateProvider store={ctrlStore}><ScreenSection title="Controlled" collapsible open persistKey="section.controlled"><div id="ctrl-body">Body</div></ScreenSection></UiStateProvider>)
      await actClick(document.querySelector('.screen-section-toggle')); assert.equal(ctrlStore.has(a('section.controlled'), L), false)

      const scStore = makeStore(mockStorage())
      const scopedTree = (scopeKey: string) => (
        <UiStateProvider store={scStore}><UiStateScope scopeKey={scopeKey}>
          <ScreenSection title="Ephemeral" collapsible defaultOpen><div id="eph-body">E</div></ScreenSection>
          <ScreenSection title="Scoped" collapsible defaultOpen persistKey="section.scoped"><div id="sc-body">S</div></ScreenSection>
        </UiStateScope></UiStateProvider>
      )
      await rerender(scopedTree('conv:1'))
      const sToggles = [...document.querySelectorAll<HTMLButtonElement>('.screen-section-toggle')]
      await actClick(sToggles[0]); await actClick(sToggles[1]); assert.ok(!document.getElementById('eph-body') && !document.getElementById('sc-body'))
      await rerender(scopedTree('conv:2')); assert.ok(!document.getElementById('eph-body') && document.getElementById('sc-body') !== null)
    })
    assert.ok(renderToString(<ScreenSection title="SSR" collapsible defaultOpen persistKey="section.ssr"><div>SSR Body</div></ScreenSection>).includes('SSR Body'))
  } finally { secStore.dispose() }

  const shared = UI_SHARED_EXPORTS as readonly string[]
  assert.ok(shared.includes('usePersistedState') && shared.includes('UiStateScope'))
  for (const hostOnly of ['UI_STATE_STORAGE_PREFIX', 'DEFAULT_UI_STATE_MAX_BYTES', 'DEFAULT_UI_STATE_MAX_SCOPES', 'UiStateStore', 'UiStateProvider', 'UiStateStoreContext', 'UiStateScopeContext', 'useUiStateStore', 'useUiStateScope']) {
    assert.equal(shared.includes(hostOnly), false)
  }
})


test('reading position waits for content and yields to user input or a loaded view', async () => {
  const store = makeStore(mockStorage(true))
  const key = a('reading-position', 'conv:42')
  store.set(key, 380)
  const restored: number[] = []
  function Reader({ ready, skipRestore }: { ready: boolean; skipRestore?: boolean }) {
    const scroller = React.useRef<HTMLDivElement>(null)
    const { pending } = useReadingPosition({
      scopeKey: 'conv:42', scroller, active: true, ready, skipRestore,
      parse: (raw) => typeof raw === 'number' ? raw : undefined,
      capture: (el) => el.scrollTop,
      restore: (el, position) => { el.scrollTop = position; restored.push(position) },
    })
    return <div data-pending={pending ?? undefined} ref={(el) => {
      scroller.current = el
      if (el) Object.defineProperty(el, 'clientHeight', { configurable: true, value: 240 })
    }} />
  }
  await withMountedRoot(<UiStateProvider store={store}><Reader ready={false} /></UiStateProvider>, async ({ host, root }) => {
    const viewport = host.firstElementChild as HTMLElement
    assert.equal(viewport.getAttribute('data-pending'), '380')
    await React.act(() => { viewport.dispatchEvent(new WheelEvent('wheel')) })
    assert.ok(root)
    await React.act(() => { root.render(<UiStateProvider store={store}><Reader ready /></UiStateProvider>) })
    assert.deepEqual(restored, [])
    assert.equal(store.get(key, null), 380)
    await React.act(() => {
      viewport.scrollTop = 102
      viewport.dispatchEvent(new Event('scroll'))
      window.dispatchEvent(new Event('pagehide'))
    })
    assert.equal(store.get(key, null), 102)
  })
  await withMountedRoot(<UiStateProvider store={store}><Reader ready /></UiStateProvider>, ({ host }) => {
    assert.equal((host.firstElementChild as HTMLElement).scrollTop, 102)
    assert.deepEqual(restored, [102])
  })
  await withMountedRoot(<UiStateProvider store={store}><Reader ready skipRestore /></UiStateProvider>, () => {
    assert.deepEqual(restored, [102])
  })
  store.dispose()
})

test('reading positions recover after a zero-height mount, yield during resize and flush to a same-commit replacement', async (t) => {
  const store = makeStore(mockStorage(true))
  const observer = stubResizeObserver()
  t.onTestFinished(() => { observer.restore(); store.dispose() })
  const scopeKey = 'conv:42/document'
  const key = a('reading-position', scopeKey)
  store.set(key, 120)
  let width = 600
  let height = 0
  function Reader() {
    const scroller = React.useRef<HTMLDivElement>(null)
    useReadingPosition({
      scopeKey, scroller, active: true, ready: true, maintain: { content: scroller },
      parse: (raw) => typeof raw === 'number' ? raw : undefined,
      capture: (el) => el.scrollTop,
      restore: (el, position) => { el.scrollTop = position },
    })
    return <div ref={(el) => {
      scroller.current = el
      if (el) Object.defineProperties(el, {
        clientHeight: { configurable: true, get: () => height },
        clientWidth: { configurable: true, get: () => width },
      })
    }} />
  }
  const view = (instance: number) => <UiStateProvider store={store}><Reader key={instance} /></UiStateProvider>
  await withMountedRoot(view(1), async ({ host, root }) => {
    assert.ok(root)
    const element = host.firstElementChild as HTMLElement
    assert.equal(element.scrollTop, 0)
    await React.act(() => { height = 400; observer.triggerEl(element) })
    assert.equal(element.scrollTop, 120)
    await React.act(() => {
      element.scrollTop = 430
      element.dispatchEvent(new Event('scroll'))
      width = 380
      element.dispatchEvent(new WheelEvent('wheel'))
      element.scrollTop = 510
      element.dispatchEvent(new Event('scroll'))
      observer.triggerEl(element)
    })
    assert.equal(element.scrollTop, 510)
    await React.act(() => {
      element.scrollTop = 700
      element.dispatchEvent(new Event('scroll'))
      root.render(view(2))
    })
    assert.ok(host.firstElementChild !== element)
    assert.equal((host.firstElementChild as HTMLElement).scrollTop, 700)
    await React.act(() => {
      store.set(a('reading-position', 'conv:420/document'), 300)
      store.evictScope('conv:42', { descendants: true })
    })
    assert.equal(store.get(key, null), null)
    assert.equal(store.get(a('reading-position', 'conv:420/document'), null), 300)
  })
})
