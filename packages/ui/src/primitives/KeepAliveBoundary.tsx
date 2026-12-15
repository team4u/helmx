import { Activity, useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { KeepAliveBoundaryContext, useKeepAliveBoundary, useKeepAliveCleanup, type KeepAliveBoundaryHandle } from './keep-alive-context.js'

export interface KeepAliveBoundaryProps {
  active: boolean
  children: ReactNode
}

interface KeepAliveEntry {
  cleanup: () => void
  seenOnWake: boolean
}

function runCleanups(list: KeepAliveEntry[]): void {
  for (const entry of list) {
    try { entry.cleanup() } catch { /* isolate teardown failures */ }
  }
}

export function KeepAliveBoundary({ active, children }: KeepAliveBoundaryProps): ReactNode {
  const parentBoundary = useKeepAliveBoundary()
  const parentRef = useRef(parentBoundary)
  parentRef.current = parentBoundary
  const hiddenRef = useRef(!active)
  hiddenRef.current = !active
  const entriesRef = useRef(new Set<KeepAliveEntry>())

  const flushAll = useCallback(() => {
    if (entriesRef.current.size === 0) return
    const snapshot = [...entriesRef.current]
    entriesRef.current.clear()
    runCleanups(snapshot)
  }, [])

  useKeepAliveCleanup(flushAll)

  useIsomorphicLayoutEffect(() => {
    hiddenRef.current = !active
    if (!active) for (const e of entriesRef.current) e.seenOnWake = false
    return () => {
      if (parentRef.current?.isHidden() === true) for (const e of entriesRef.current) e.seenOnWake = false
    }
  }, [active])

  useEffect(() => {
    if (!active || entriesRef.current.size === 0) return
    const stale = [...entriesRef.current].filter((e) => !e.seenOnWake)
    if (stale.length === 0) return
    for (const e of stale) entriesRef.current.delete(e)
    runCleanups(stale)
  }, [active])

  const handle = useMemo<KeepAliveBoundaryHandle>(
    () => ({
      isHidden: () => hiddenRef.current || parentRef.current?.isHidden() === true,
      registerCleanup: (cleanup: () => void) => {
        const entry: KeepAliveEntry = { cleanup, seenOnWake: true }
        entriesRef.current.add(entry)
        return {
          unregister: () => { entriesRef.current.delete(entry) },
          touch: () => { entry.seenOnWake = true },
        }
      },
    }),
    [],
  )

  return (
    <KeepAliveBoundaryContext.Provider value={handle}>
      <Activity mode={active ? 'visible' : 'hidden'}>{children}</Activity>
    </KeepAliveBoundaryContext.Provider>
  )
}
