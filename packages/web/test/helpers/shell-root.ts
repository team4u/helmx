import { UiStateStore, type UiStateStorageLike } from '@helmx/ui'
import { makeTestStore, type TestStoreOverrides } from './store.js'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { createMemoryStorage, mountDomRoot, type MountedDomRoot } from './dom-harness.js'
import { mountStoreRoot } from './host-store.js'

/** Replace the mounted tree between interactions, keeping the store alive across remounts. */
export function createShellRoot() {
  let root: MountedDomRoot | undefined
  let activeStore: HelmxExternalStore | undefined
  function unmount() {
    root?.unmount()
    root = undefined
  }
  function dispose() {
    unmount()
    activeStore?.dispose()
    activeStore = undefined
  }
  async function mount(element: React.ReactElement, store?: HelmxExternalStore, tooltip = false) {
    if (activeStore === store) unmount()
    else dispose()
    activeStore = store
    root = await (store ? mountStoreRoot(store, element, { tooltip }) : mountDomRoot(element))
    return root
  }
  const render = async (store: HelmxExternalStore, element: React.ReactElement, tooltip = false) =>
    (await mount(element, store, tooltip)).host
  return { mount, render, unmount, dispose }
}

/** A refresh shares both storage tiers. A cold start keeps only localStorage. */
export function createPersistenceHarness() {
  const uiStores: UiStateStore[] = []
  const stores: HelmxExternalStore[] = []
  const root = createShellRoot()
  function makeUiStore(localStorage: UiStateStorageLike = createMemoryStorage(), sessionStorage: UiStateStorageLike = createMemoryStorage()) {
    const store = new UiStateStore({ localStorage, sessionStorage, autoBindUnload: false })
    uiStores.push(store)
    return store
  }
  function makeAppStore(overrides: TestStoreOverrides = {}) {
    const store = makeTestStore({ locale: 'en', ...overrides })
    stores.push(store)
    return store
  }
  function cleanup() {
    root.unmount()
    while (stores.length) stores.pop()!.dispose()
    while (uiStores.length) uiStores.pop()!.dispose()
  }
  return { mountTracked: root.mount, makeUiStore, makeAppStore, cleanup }
}
