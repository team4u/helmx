import './register-happy-dom.js'
import assert from 'node:assert/strict'
import { renderToStaticMarkup, renderToString } from 'react-dom/server'
import { formatLocationHash, parseLocationHash } from '../../src/lib/url-hash-model.js'
import type { ResolvedTarget } from '../../src/lib/types.js'
import * as React from 'react'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { actClick, actType, mustQuery } from './dom-harness.js'
import { HostStoreProviders, mountStoreRoot } from './host-store.js'
import { stubStoreActions, makeTestStore, type TestStoreOverrides } from './store.js'

export interface MountedCenterHandle {
  readonly host: HTMLDivElement
  readonly container: HTMLDivElement
  readonly store: HelmxExternalStore
  rerender: (element: React.ReactElement) => Promise<void>
  unmount: () => Promise<void>
}

export async function mountWithTestStore(
  element: React.ReactElement,
  overrides: TestStoreOverrides = {},
): Promise<MountedCenterHandle> {
  const store = makeTestStore(overrides)
  try {
    const mounted = await mountStoreRoot(store, element)
    return {
      ...mounted, store,
      unmount: async () => {
        try { mounted.unmount() } finally { store.dispose() }
      },
    }
  } catch (err) {
    store.dispose()
    throw err
  }
}

export async function withTestStore<T>(
  element: React.ReactElement,
  overrides: TestStoreOverrides,
  run: (mounted: MountedCenterHandle) => T | Promise<T>,
): Promise<T> {
  const mounted = await mountWithTestStore(element, overrides)
  try { return await run(mounted) } finally { await mounted.unmount() }
}

export async function clickCategoryTab(container: ParentNode, labelMatch: string | RegExp): Promise<HTMLElement> {
  const tab = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) => {
    const text = el.textContent ?? ''
    return typeof labelMatch === 'string' ? text.includes(labelMatch) : labelMatch.test(text)
  })
  if (tab === undefined) throw new Error(`Category tab matching ${String(labelMatch)} not found`)
  await actClick(tab)
  return tab
}

export async function fillToolbarSearch(container: ParentNode, value: string): Promise<HTMLInputElement> {
  const input = mustQuery<HTMLInputElement>(container, '.search-box-toolbar input, .search-box input')
  await actType(input, value)
  return input
}

export const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

export function assertHas(text: string, patterns: readonly (string | RegExp)[]) {
  for (const pattern of patterns) {
    if (typeof pattern === 'string') assert.ok(text.includes(pattern), `missing: ${pattern}`)
    else assert.match(text, pattern)
  }
}

export function renderHtml(element: React.ReactElement, overrides?: TestStoreOverrides, asString = false) {
  const store = makeTestStore(overrides)
  try {
    const render = asString ? renderToString : renderToStaticMarkup
    return render(React.createElement(HostStoreProviders, { value: store }, element))
  } finally { store.dispose() }
}

export function traceCenterNavigation(store: HelmxExternalStore, primary?: ResolvedTarget) {
  const calls: Array<{ target: unknown; opts: unknown }> = []
  const open = store.actions.openTarget
  stubStoreActions(store, { openTarget: (target, opts) => { calls.push({ target, opts }); open(target, opts) } })
  return {
    open,
    expectTarget(target: ResolvedTarget) {
      assert.deepEqual(calls.at(-1), { target, opts: primary ? { split: true } : undefined })
      const { primaryTarget, rightTarget } = store.zustand.getState().locationTargets
      assert.deepEqual([primaryTarget, rightTarget], [primary ?? target, primary ? target : null])
      const location = { primaryTarget, rightFrame: rightTarget, activeModal: null }
      assert.deepEqual(parseLocationHash(formatLocationHash(location)), location)
    },
  }
}
