import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { actClick, buttonByText, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { HelmxExternalStoreContext, makeTestStore, stubStoreActions, type TestStoreOverrides } from './helpers/store.js'

import type { ResolvedTarget } from '../src/lib/types.js'
import {
  useCenterDialogNavigation, useCenterTarget,
  type CenterDialogNavigation, type CenterTargetKind, type UseCenterDialogNavigationOptions,
} from '../src/ui/use-center-dialog-navigation.js'

import { ProfileCenter } from '../src/profiles/ProfileCenter.js'
import { ModelCenter } from '../src/models/ModelCenter.js'
import { NodeCenter } from '../src/nodes/NodeCenter.js'
import { PluginCenter } from '../src/plugins/PluginCenter.js'
import { SkillCenter } from '../src/skills/SkillCenter.js'
import { withTestStore, clickCategoryTab, fillToolbarSearch } from './helpers/center-harness.js'

interface Item { id: string }
const ITEMS: Item[] = [{ id: 'a' }, { id: 'b' }]
type NavOptions<K extends CenterTargetKind, T extends Item> = UseCenterDialogNavigationOptions<K, T>

async function mountNodes(t: TestContext, options: Partial<NavOptions<'nodes', Item>> = {}, overrides: TestStoreOverrides = {}) {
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

  let nav: CenterDialogNavigation<'nodes', Item> | null = null
  let probedTarget: ResolvedTarget | null = null
  const Probe = (): null => {
    probedTarget = useCenterTarget(fullOpts.kind, fullOpts.isSplit)
    nav = useCenterDialogNavigation(fullOpts)
    return null
  }
  const mounted = await mountDomRoot(React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe)))
  t.onTestFinished(mounted.unmount)
  return { store, nav: () => nav!, probedTarget: () => probedTarget, calls, unmount: mounted.unmount }
}

test('useCenterDialogNavigation: primary target resolution, unknown/foreign target handling, and cross-center navigate', async (t) => {
  t.onTestFinished(resetHappyDom)
  const h = await mountNodes(t, {}, { primaryTarget: { kind: 'nodes', nodeId: 'b' } })
  assert.deepEqual(h.probedTarget(), { kind: 'nodes', nodeId: 'b' })
  assert.deepEqual(h.nav().target, { kind: 'nodes', nodeId: 'b' })
  assert.deepEqual([h.nav().selectedId, h.nav().selectedItem, h.nav().isCreating, h.nav().isDialogOpen], ['b', ITEMS[1], false, true])

  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'nodes', nodeId: 'missing' }))
  assert.deepEqual([h.nav().selectedId, h.nav().selectedItem, h.nav().isDialogOpen], ['missing', null, false])

  act(() => h.store.navActions.applyPrimaryTarget({ kind: 'profiles', profileId: 'x' }))
  assert.deepEqual([h.probedTarget(), h.nav().target, h.nav().selectedId, h.nav().isDialogOpen], [null, null, undefined, false])

  act(() => h.nav().navigate({ kind: 'skills', skillId: 'git-commit' }, { history: 'push' }))
  assert.deepEqual(h.calls.at(-1), { target: { kind: 'skills', skillId: 'git-commit' }, opts: { history: 'push' } })
  assert.deepEqual(h.store.zustand.getState().locationTargets.primaryTarget, { kind: 'skills', skillId: 'git-commit' })
  assert.equal(h.nav().target, null)
})

test('useCenterDialogNavigation: split pane targets rightTarget with split: true, and createId controls creation state', async (t) => {
  t.onTestFinished(resetHappyDom)
  const split = await mountNodes(t, { isSplit: true }, { primaryTarget: { kind: 'nodes', nodeId: 'c' }, rightTarget: { kind: 'nodes', nodeId: 'b' } })
  assert.deepEqual(split.nav().target, { kind: 'nodes', nodeId: 'b' })
  assert.deepEqual([split.nav().selectedItem, split.nav().isDialogOpen], [ITEMS[1], true])

  act(() => split.nav().select('a'))
  assert.deepEqual(split.calls.at(-1), { target: { kind: 'nodes', nodeId: 'a' }, opts: { split: true } })
  assert.deepEqual(split.store.zustand.getState().locationTargets.rightTarget, { kind: 'nodes', nodeId: 'a' })
  assert.deepEqual(split.store.zustand.getState().locationTargets.primaryTarget, { kind: 'nodes', nodeId: 'c' })

  act(() => split.nav().navigate({ kind: 'nodes' }, { history: 'replace' }))
  assert.deepEqual(split.calls.at(-1), { target: { kind: 'nodes' }, opts: { split: true, history: 'replace' } })
  assert.equal(split.nav().isDialogOpen, false)

  const before = split.calls.length
  act(() => split.nav().openCreate())
  assert.equal(split.calls.length, before)

  act(() => split.store.actions.openTarget({ kind: 'conversation', conversationId: 7 }, { split: true }))
  assert.deepEqual([split.nav().target, split.nav().isDialogOpen], [null, false])
  split.unmount()

  const creating = await mountNodes(t, { createId: 'new' }, { primaryTarget: { kind: 'nodes', nodeId: 'new' } })
  assert.deepEqual([creating.nav().selectedId, creating.nav().selectedItem, creating.nav().isCreating, creating.nav().isDialogOpen], ['new', null, true, true])
  act(() => creating.nav().close())
  assert.deepEqual(creating.calls.at(-1), { target: { kind: 'nodes' }, opts: undefined })
  assert.equal(creating.nav().isDialogOpen, false)
  act(() => creating.nav().openCreate())
  assert.deepEqual(creating.calls.at(-1), { target: { kind: 'nodes', nodeId: 'new' }, opts: undefined })
  assert.equal(creating.nav().isCreating, true)
  creating.unmount()

  const plain = await mountNodes(t, {}, { primaryTarget: { kind: 'nodes', nodeId: 'new' } })
  assert.deepEqual([plain.nav().isCreating, plain.nav().isDialogOpen], [false, false])
})

test.each([
  ['profiles', ProfileCenter, 'Custom'],
  ['models', ModelCenter, 'Configured'],
  ['nodes', NodeCenter, 'Remote'],
  ['plugins', PluginCenter, 'Disabled'],
  ['skills', SkillCenter, 'Workspace'],
] as const)('%s keeps filter and search separate per pane and resets both from the empty state', async (kind, Center, tab) => {
  const page = (split: boolean) => <Center isSplit={split} inlineDialog />
  await withTestStore(page(false), { primaryTarget: { kind } }, async ({ host, rerender }) => {
    const check = (label: string, query: string) => {
      assert.ok(host.querySelector('.tabs-pills [role="tab"][aria-selected="true"]')?.textContent?.includes(label), label)
      assert.equal(host.querySelector<HTMLInputElement>('.search-box-toolbar input')?.value, query)
    }
    await clickCategoryTab(host, tab)
    await fillToolbarSearch(host, 'no-match-721')
    await rerender(page(true))
    check('All', '')
    await rerender(page(false))
    check(tab, 'no-match-721')
    await actClick(buttonByText(host, kind === 'plugins' ? 'Reset search' : 'Reset filters'))
    check('All', '')
  })
})
