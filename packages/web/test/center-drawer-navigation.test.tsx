import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { ensureHappyDom, resetHappyDom } from './helpers/dom-harness.js'
import { HelmxExternalStoreContext, makeTestStore, stubStoreActions, type TestStoreOverrides } from './helpers/store.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')

import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import {
  useCenterDrawerNavigation, useCenterTarget,
  type CenterDrawerNavigation, type CenterTargetKind, type UseCenterDrawerNavigationOptions,
} from '../src/ui/use-center-drawer-navigation.js'

interface Item { id: string }
const ITEMS: Item[] = [{ id: 'a' }, { id: 'b' }]
type NavOptions<K extends CenterTargetKind, T extends Item> = UseCenterDrawerNavigationOptions<K, T>

let mounted: { unmount: () => void } | null = null

function mountNodes(options: Partial<NavOptions<'nodes', Item>> = {}, overrides: TestStoreOverrides = {}) {
  const fullOpts: NavOptions<'nodes', Item> = {
    kind: 'nodes', isSplit: false, items: ITEMS,
    readSelectedId: (t) => t.nodeId,
    buildTarget: (nodeId) => ({ kind: 'nodes', ...(nodeId !== undefined ? { nodeId } : {}) }),
    ...options,
  }
  const store = makeTestStore(overrides)
  const calls: Array<{ target: unknown; opts: unknown }> = []
  const realOpen = store.actions.openTarget
  stubStoreActions(store, { openTarget: (target, opts) => { calls.push({ target, opts }); realOpen(target, opts) } })

  let nav: CenterDrawerNavigation<'nodes', Item> | null = null
  let probedTarget: ResolvedTarget | null = null
  const Probe = (): null => {
    probedTarget = useCenterTarget(fullOpts.kind, fullOpts.isSplit)
    nav = useCenterDrawerNavigation(fullOpts)
    return null
  }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => { root.render(React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe))) })
  const h = {
    store: store as HelmxExternalStore,
    nav: () => nav!,
    probedTarget: () => probedTarget,
    calls: () => calls,
    unmount: () => { act(() => root.unmount()); host.remove() },
  }
  mounted = h
  return h
}

afterEach(() => { mounted?.unmount(); mounted = null; resetHappyDom() })

test('useCenterDrawerNavigation: primary target resolution, unknown/foreign target handling, and cross-center navigate', () => {
  const h = mountNodes({}, { primaryTarget: { kind: 'nodes', nodeId: 'b' } })
  assert.deepEqual(h.probedTarget(), { kind: 'nodes', nodeId: 'b' })
  assert.deepEqual(h.nav().target, { kind: 'nodes', nodeId: 'b' })
  assert.deepEqual([h.nav().selectedId, h.nav().selectedItem, h.nav().isCreating, h.nav().isDrawerOpen], ['b', ITEMS[1], false, true])

  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'nodes', nodeId: 'missing' }))
  assert.deepEqual([h.nav().selectedId, h.nav().selectedItem, h.nav().isDrawerOpen], ['missing', null, false])

  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'profiles', profileId: 'x' }))
  assert.deepEqual([h.probedTarget(), h.nav().target, h.nav().selectedId, h.nav().isDrawerOpen], [null, null, undefined, false])

  act(() => h.nav().navigate({ kind: 'skills', skillId: 'git-commit' }, { history: 'push' }))
  assert.deepEqual(h.calls().at(-1), { target: { kind: 'skills', skillId: 'git-commit' }, opts: { history: 'push' } })
  assert.deepEqual(h.store.zustand.getState().locationTargets.primaryTarget, { kind: 'skills', skillId: 'git-commit' })
  assert.equal(h.nav().target, null)
})

test('useCenterDrawerNavigation: split pane targets rightTarget with split: true, and createId controls creation state', () => {
  const split = mountNodes({ isSplit: true }, { primaryTarget: { kind: 'nodes', nodeId: 'c' }, rightTarget: { kind: 'nodes', nodeId: 'b' } })
  assert.deepEqual(split.nav().target, { kind: 'nodes', nodeId: 'b' })
  assert.deepEqual([split.nav().selectedItem, split.nav().isDrawerOpen], [ITEMS[1], true])

  act(() => split.nav().select('a'))
  assert.deepEqual(split.calls().at(-1), { target: { kind: 'nodes', nodeId: 'a' }, opts: { split: true } })
  assert.deepEqual(split.store.zustand.getState().locationTargets.rightTarget, { kind: 'nodes', nodeId: 'a' })
  assert.deepEqual(split.store.zustand.getState().locationTargets.primaryTarget, { kind: 'nodes', nodeId: 'c' })

  act(() => split.nav().navigate({ kind: 'nodes' }, { history: 'replace' }))
  assert.deepEqual(split.calls().at(-1), { target: { kind: 'nodes' }, opts: { split: true, history: 'replace' } })
  assert.equal(split.nav().isDrawerOpen, false)

  const before = split.calls().length
  act(() => split.nav().openCreate())
  assert.equal(split.calls().length, before)

  act(() => split.store.actions.openTarget({ kind: 'conversation', conversationId: 7 }, { split: true }))
  assert.deepEqual([split.nav().target, split.nav().isDrawerOpen], [null, false])
  split.unmount()

  const creating = mountNodes({ createId: 'new' }, { primaryTarget: { kind: 'nodes', nodeId: 'new' } })
  assert.deepEqual([creating.nav().selectedId, creating.nav().selectedItem, creating.nav().isCreating, creating.nav().isDrawerOpen], ['new', null, true, true])
  act(() => creating.nav().close())
  assert.deepEqual(creating.calls().at(-1), { target: { kind: 'nodes' }, opts: undefined })
  assert.equal(creating.nav().isDrawerOpen, false)
  act(() => creating.nav().openCreate())
  assert.deepEqual(creating.calls().at(-1), { target: { kind: 'nodes', nodeId: 'new' }, opts: undefined })
  assert.equal(creating.nav().isCreating, true)
  creating.unmount()

  const plain = mountNodes({}, { primaryTarget: { kind: 'nodes', nodeId: 'new' } })
  assert.deepEqual([plain.nav().isCreating, plain.nav().isDrawerOpen], [false, false])
})
