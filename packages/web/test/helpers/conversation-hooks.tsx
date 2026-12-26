import { Activity } from 'react'
import { UiStateProvider } from '@helmx/ui'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'
import { mountDomRoot, type MountedDomRoot } from './dom-harness.js'
import { HelmxExternalStoreContext } from './store.js'

/** 每个测试文件持有自己的挂载集合。允许在异步操作途中主动卸载，再于重挂后检查恢复结果。 */
export function conversationHooks() {
  const roots: MountedDomRoot[] = []
  async function mountHook<T>(store: HelmxExternalStore, useHook: () => T, options?: { uiState: boolean }) {
    let latest: T
    function Probe() {
      latest = useHook()
      return null
    }
    const tree = (mode: 'hidden' | 'visible' = 'visible') => (
      <HelmxExternalStoreContext.Provider value={store}>
        <Activity mode={mode}>{options?.uiState ? <UiStateProvider store={store.uiState}><Probe /></UiStateProvider> : <Probe />}</Activity>
      </HelmxExternalStoreContext.Provider>
    )
    const root = await mountDomRoot(tree())
    roots.push(root)
    return {
      store, host: root.host, api: () => latest, notices: () => store.getNotices(),
      hide: () => root.rerender(tree('hidden')),
      rerender: () => root.rerender(tree()),
      unmount: root.unmount,
    }
  }
  function unmountHooks() {
    for (const root of roots.splice(0)) root.unmount()
  }
  return { mountHook, unmountHooks }
}
