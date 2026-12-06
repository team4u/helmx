/**
 * Shared React 19 `<Activity>` keep-alive boundary primitive (`@helmx/ui`).
 *
 * Wraps children in `<Activity mode={active ? 'visible' : 'hidden'}>` and exposes
 * a stable `KeepAliveBoundaryHandle` over context so imperative resources
 * survive `visible -> hidden -> visible` transitions while guaranteeing
 * leak-free teardown across all unmount paths (visible child unmount, hidden
 * child swept on wake, and boundary unmount while visible or hidden).
 *
 * Fast Refresh compliant: exports only the React component and its TS props type.
 */
import { Activity, useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import {
  KeepAliveBoundaryContext,
  useKeepAliveBoundary,
  useKeepAliveCleanup,
  type KeepAliveBoundaryHandle,
} from './keep-alive-context.js'

export interface KeepAliveBoundaryProps {
  active: boolean
  children: ReactNode
}

interface KeepAliveEntry {
  cleanup: () => void
  seenOnWake: boolean
}

export function KeepAliveBoundary({ active, children }: KeepAliveBoundaryProps): ReactNode {
  const parentBoundary = useKeepAliveBoundary()
  const parentBoundaryRef = useRef(parentBoundary)
  parentBoundaryRef.current = parentBoundary

  // Update synchronously during render so child effect cleanups triggered by
  // `<Activity mode="hidden">` always observe `isHidden() === true`.
  const hiddenRef = useRef(!active)
  hiddenRef.current = !active

  const entriesRef = useRef<Set<KeepAliveEntry>>(new Set())

  const flushAll = useCallback((): void => {
    const entries = entriesRef.current
    if (entries.size === 0) return
    const snapshot = Array.from(entries)
    entries.clear()
    for (const entry of snapshot) {
      try {
        entry.cleanup()
      } catch {
        // Isolate individual teardown failures so every remaining cleanup still runs.
      }
    }
  }, [])

  // Outer unmount teardown (also composes cleanly when nested inside an outer boundary).
  useKeepAliveCleanup(flushAll)

  // Re-sync hiddenRef in layout phase (guards aborted concurrent renders) and mark
  // entries for wake-sweep whenever this boundary (or an enclosing boundary) hides.
  useIsomorphicLayoutEffect(() => {
    hiddenRef.current = !active
    if (!active) {
      for (const entry of entriesRef.current) {
        entry.seenOnWake = false
      }
    }
    return () => {
      if (parentBoundaryRef.current?.isHidden() === true) {
        for (const entry of entriesRef.current) {
          entry.seenOnWake = false
        }
      }
    }
  }, [active])

  // On wake (`active: false -> true`), surviving children run their `useEffect`s
  // bottom-up first and call `touch()`; sweep any remaining entry still unmarked
  // (children that unmounted while hidden).
  useEffect(() => {
    if (!active) return
    const entries = entriesRef.current
    if (entries.size === 0) return
    const stale: KeepAliveEntry[] = []
    for (const entry of entries) {
      if (!entry.seenOnWake) {
        stale.push(entry)
      }
    }
    if (stale.length === 0) return
    for (const entry of stale) {
      entries.delete(entry)
    }
    for (const entry of stale) {
      try {
        entry.cleanup()
      } catch {
        // Isolate individual teardown failures so every stale cleanup still runs.
      }
    }
  }, [active])

  const handle = useMemo<KeepAliveBoundaryHandle>(
    () => ({
      isHidden: () => hiddenRef.current || parentBoundaryRef.current?.isHidden() === true,
      registerCleanup: (cleanup: () => void) => {
        const entry: KeepAliveEntry = {
          cleanup,
          seenOnWake: true,
        }
        entriesRef.current.add(entry)
        return {
          unregister: () => {
            entriesRef.current.delete(entry)
          },
          touch: () => {
            entry.seenOnWake = true
          },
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
