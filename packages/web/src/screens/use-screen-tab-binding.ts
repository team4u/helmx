import { useMemo } from 'react'
import { useIsomorphicLayoutEffect, type ScreenBeforeTabCloseHandler, type ScreenTabMetaUpdate } from '@helmx/ui'
import { useHelmxExternalStore } from '../lib/store-context.js'
import type { FocusedPanel } from '../lib/types.js'

/** Bind above Activity so a hidden editor keeps its metadata and close guard. */
export function useScreenTabBinding(panel: FocusedPanel, key: string) {
  const store = useHelmxExternalStore()
  const binding = useMemo(() => {
    let live = false
    let meta: ScreenTabMetaUpdate | null = null
    let guard: ScreenBeforeTabCloseHandler | null = null
    const setMeta = (value: ScreenTabMetaUpdate | null) => store?.setWorkspaceTabDynamicMeta(key, value, panel)
    const setGuard = (value: ScreenBeforeTabCloseHandler | null) => store?.registerWorkspaceTabCloseGuard(key, value, panel)
    return {
      onTabMetaChange(value: ScreenTabMetaUpdate) {
        if (!live) return
        meta = value
        setMeta(value)
      },
      setBeforeTabClose(value: ScreenBeforeTabCloseHandler | null) {
        if (!live) return
        guard = value
        setGuard(value)
      },
      mount() {
        live = true
        if (meta !== null) setMeta(meta)
        if (guard !== null) setGuard(guard)
        return () => {
          live = false
          setMeta(null)
          setGuard(null)
        }
      },
    }
  }, [store, panel, key])
  useIsomorphicLayoutEffect(binding.mount, [binding])
  return binding
}
