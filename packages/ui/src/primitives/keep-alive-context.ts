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

  const registration = useRef<{
    boundary: KeepAliveBoundaryHandle
    handle: ReturnType<KeepAliveBoundaryHandle['registerCleanup']>
  } | null>(null)

  useEffect(() => {
    const existing = registration.current
    if (existing?.boundary !== boundary) {
      existing?.handle.unregister()
      registration.current = null
    }
    if (!boundary) return () => cleanupRef.current()

    // Parent-first teardown clears the entry before the child effect can run again.
    const dispose = () => {
      registration.current = null
      cleanupRef.current()
    }
    if (registration.current) registration.current.handle.touch()
    else registration.current = { boundary, handle: boundary.registerCleanup(dispose) }
    return () => {
      if (!registration.current || boundary.isHidden()) return
      registration.current.handle.unregister()
      dispose()
    }
  }, [boundary])
}
