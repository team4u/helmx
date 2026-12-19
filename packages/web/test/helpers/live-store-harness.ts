import * as React from 'react'
import type { HelmxStoreValue } from '../../src/lib/types.js'
import { mountDomRoot, type MountedDomRoot } from './dom-harness.js'

interface LiveStoreOptions {
  children?: React.ReactNode
  onRender?: (store: HelmxStoreValue) => void
}

type MountedLiveStore = Pick<MountedDomRoot, 'host' | 'unmount'> & { store: () => HelmxStoreValue }

export async function mountLiveStore({ children, onRender }: LiveStoreOptions = {}): Promise<MountedLiveStore> {
  const [{ HelmxStoreProvider }, { useHelmxStore }] = await Promise.all([
    import('../../src/lib/HelmxStoreProvider.js'),
    import('../../src/lib/store-context.js'),
  ])
  let current: HelmxStoreValue | undefined
  function Probe() {
    current = useHelmxStore()
    onRender?.(current)
    return null
  }
  const mounted = await mountDomRoot(React.createElement(HelmxStoreProvider, null, React.createElement(Probe), children))
  return {
    host: mounted.host,
    unmount: mounted.unmount,
    store() {
      if (!current) throw new Error('Test store provider did not render')
      return current
    },
  }
}

export async function withLiveStore<T>(run: (mounted: MountedLiveStore) => T | Promise<T>, options?: LiveStoreOptions): Promise<T> {
  const mounted = await mountLiveStore(options)
  try {
    return await run(mounted)
  } finally {
    mounted.unmount()
  }
}
