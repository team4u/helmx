import './register-happy-dom.js'
import * as React from 'react'
import { act } from 'react'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { mustQuery, typeIntoControl } from './dom-harness.js'
import { mountStoreRoot } from './host-store.js'
import { makeTestStore, type TestStoreOverrides } from './store.js'

export interface MountedCenterHandle {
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
  const mounted = await mountStoreRoot(store, element)
  return {
    container: mounted.container,
    store,
    rerender: mounted.rerender,
    unmount: async () => {
      mounted.unmount()
      store.dispose()
    },
  }
}

export async function clickCategoryTab(container: ParentNode, labelMatch: string | RegExp): Promise<HTMLElement> {
  const tab = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) => {
    const text = el.textContent ?? ''
    return typeof labelMatch === 'string' ? text.includes(labelMatch) : labelMatch.test(text)
  })
  if (tab === undefined) throw new Error(`Category tab matching ${String(labelMatch)} not found`)
  await act(async () => { tab.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
  return tab
}

export async function fillToolbarSearch(container: ParentNode, value: string): Promise<HTMLInputElement> {
  const input = mustQuery<HTMLInputElement>(container, '.search-box-toolbar input, .search-box input')
  await act(async () => { typeIntoControl(input, value) })
  return input
}
