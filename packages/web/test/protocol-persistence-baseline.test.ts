/**
 * Locks URL-hash deep-link wire syntax and `UiStateStore` storage key / `conv:<id>` eviction
 * contracts before SP-5 migrates `@helmx/web` state management to Zustand.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { UI_STATE_STORAGE_PREFIX, UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import {
  formatLocationHash,
  isSameLocationState,
  parseLocationHash,
} from '../src/lib/url-hash-model.js'

function createMemoryStorage(): UiStateStorageLike & { dumpKeys: () => string[] } {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
    dumpKeys: () => [...map.keys()].sort(),
  }
}

describe('URL Hash deep-link wire contract baseline', () => {
  const CANONICAL_HASHES = [
    '#/c/42',
    '#/a/assistant',
    '#/overview',
    '#/views/builtin:notes/notes?sp.path=inbox%2Ftodo.md&sp.vault=default',
    '#/settings/profiles',
    '#/settings/profiles/assistant',
    '#/settings/profiles/templates',
    '#/settings/models',
    '#/settings/models/defaults',
    '#/settings/skills',
    '#/settings/nodes',
    '#/settings/plugins',
    '#/c/7?right=c%2F8',
  ]

  for (const rawHash of CANONICAL_HASHES) {
    test(`round-trips canonical hash ${rawHash}`, () => {
      const parsed = parseLocationHash(rawHash)
      const formatted = formatLocationHash(parsed)
      const reparsed = parseLocationHash(formatted)
      assert.ok(isSameLocationState(parsed, reparsed), `round-trip drift: ${rawHash} -> ${formatted}`)
      assert.equal(formatted, rawHash)
    })
  }
})

describe('UiStateStore storage key & conv:<id> GC baseline', () => {
  test('preserves helmx:state:v1:<owner>:<key>[@<scope>] format, hybrid read order, and evictScope("conv:<id>")', () => {
    assert.equal(UI_STATE_STORAGE_PREFIX, 'helmx:state:v1:')
    const session = createMemoryStorage()
    const local = createMemoryStorage()
    const store = new UiStateStore({ sessionStorage: session, localStorage: local, autoBindUnload: false })

    store.set({ owner: 'host', key: 'tabs' }, ['c:1'], { tier: 'hybrid' })
    store.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:42' }, 'hello', { tier: 'local' })
    store.set({ owner: 'builtin:plan', key: 'open', scopeKey: 'conv:42' }, true, { tier: 'session' })
    store.set({ owner: 'composer', key: 'draft', scopeKey: 'conv:99' }, 'keep', { tier: 'local' })

    assert.deepEqual(local.dumpKeys(), [
      'helmx:state:v1:composer:draft@conv%3A42',
      'helmx:state:v1:composer:draft@conv%3A99',
      'helmx:state:v1:host:tabs',
    ])
    assert.deepEqual(session.dumpKeys(), [
      'helmx:state:v1:builtin%3Aplan:open@conv%3A42',
      'helmx:state:v1:host:tabs',
    ])

    // Deleting conversation 42 evicts conv:42 across both storages while keeping conv:99 and unscoped state
    store.evictScope('conv:42')
    assert.deepEqual(local.dumpKeys(), [
      'helmx:state:v1:composer:draft@conv%3A99',
      'helmx:state:v1:host:tabs',
    ])
    assert.deepEqual(session.dumpKeys(), ['helmx:state:v1:host:tabs'])
  })
})
