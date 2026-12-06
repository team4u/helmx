/**
 * Shared KeepAliveBoundary context and hooks (`@helmx/ui`).
 *
 * Kept in a standalone `.ts` module so `KeepAliveBoundary.tsx` exports ONLY
 * React components and TS types (Fast Refresh contract).
 */
import { createContext, useContext, useEffect, useRef } from 'react'

/**
 * Handle published by `<KeepAliveBoundary>` so imperative resources
 * (Milkdown/ProseMirror EditorViews, Blob URL caches, custom subscriptions)
 * can distinguish React `<Activity mode="hidden">` hiding from true unmount
 * and register deterministic teardown when the boundary unmounts or a hidden
 * child is swept on wake.
 */
export interface KeepAliveBoundaryHandle {
  /**
   * Returns `true` while the enclosing `<KeepAliveBoundary>` (or an ancestor
   * boundary) is hidden via `<Activity mode="hidden">`.
   */
  isHidden(): boolean
  /**
   * Registers an imperative teardown callback on the boundary.
   * - `unregister()` removes the callback without invoking it.
   * - `touch()` marks the entry as still alive when waking from `hidden -> visible`.
   */
  registerCleanup(cleanup: () => void): { unregister: () => void; touch: () => void }
}

export const KeepAliveBoundaryContext = createContext<KeepAliveBoundaryHandle | null>(null)

export function useKeepAliveBoundary(): KeepAliveBoundaryHandle | null {
  return useContext(KeepAliveBoundaryContext)
}

/**
 * Binds an imperative teardown callback to the enclosing `<KeepAliveBoundary>`
 * lifecycle (or to normal component unmount when rendered outside any boundary):
 *
 * - On mount / wake (`hidden -> visible`), registers or re-touches the entry;
 * - On effect cleanup while `boundary.isHidden()`, leaves the callback registered
 *   on the boundary without invoking it yet;
 * - Otherwise (no boundary, visible child unmount, or boundary unmount), invokes
 *   the latest `cleanup` closure immediately and unregisters (never double-invoked).
 */
export function useKeepAliveCleanup(cleanup: () => void): void {
  const boundary = useKeepAliveBoundary()
  const cleanupRef = useRef(cleanup)
  cleanupRef.current = cleanup

  const registrationRef = useRef<{
    boundary: KeepAliveBoundaryHandle
    unregister: () => void
    touch: () => void
  } | null>(null)

  useEffect(() => {
    if (boundary !== null) {
      const existing = registrationRef.current
      if (existing !== null && existing.boundary === boundary) {
        existing.touch()
      } else {
        existing?.unregister()
        const reg = boundary.registerCleanup(() => {
          // Clear ref before running teardown so any subsequent child effect cleanup
          // during parent-first boundary unmount will not invoke `cleanup` twice.
          registrationRef.current = null
          cleanupRef.current()
        })
        registrationRef.current = {
          boundary,
          unregister: reg.unregister,
          touch: reg.touch,
        }
      }
    } else if (registrationRef.current !== null) {
      registrationRef.current.unregister()
      registrationRef.current = null
    }

    return () => {
      if (boundary === null) {
        cleanupRef.current()
        return
      }
      if (boundary.isHidden()) {
        return
      }
      const reg = registrationRef.current
      if (reg === null) {
        return
      }
      registrationRef.current = null
      reg.unregister()
      cleanupRef.current()
    }
  }, [boundary])
}
