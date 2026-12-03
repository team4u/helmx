/**
 * Host provider for the generic `<Screen sidebar={...}>` portal takeover bridge.
 *
 * Exports only the React component and its prop type (Fast Refresh compliant).
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ScreenSidebarSlotContext,
  type ScreenSidebarClaim,
  type ScreenSidebarSlotContextValue,
} from './screen-sidebar-slot-context.js'

interface OwnedClaimEntry {
  readonly owner: symbol | null
  readonly claim: ScreenSidebarClaim
}

export interface ScreenSidebarSlotProviderProps {
  /** Optional fallback callback to close the mobile navigation drawer (overridden when `<Sidebar>` registers its live handler). */
  closeMobileSidebar?: () => void
  children?: ReactNode
}

export function ScreenSidebarSlotProvider({
  closeMobileSidebar,
  children,
}: ScreenSidebarSlotProviderProps): ReactNode {
  const slotStackRef = useRef<HTMLDivElement[]>([])
  const [slotElement, setSlotElementState] = useState<HTMLDivElement | null>(null)
  const [ownedClaim, setOwnedClaimState] = useState<OwnedClaimEntry | null>(null)

  const propCloseRef = useRef<(() => void) | undefined>(closeMobileSidebar)
  propCloseRef.current = closeMobileSidebar
  const registeredCloseRef = useRef<(() => void) | null>(null)

  const attachSlotElement = useCallback((element: HTMLDivElement) => {
    const stack = slotStackRef.current
    const existingIndex = stack.indexOf(element)
    if (existingIndex !== -1) stack.splice(existingIndex, 1)
    stack.push(element)
    setSlotElementState(element)
  }, [])

  const detachSlotElement = useCallback((element: HTMLDivElement) => {
    const stack = slotStackRef.current
    const existingIndex = stack.indexOf(element)
    if (existingIndex === -1) return
    stack.splice(existingIndex, 1)
    setSlotElementState(stack.length > 0 ? stack[stack.length - 1]! : null)
  }, [])

  const setSlotElement = useCallback((element: HTMLDivElement | null) => {
    slotStackRef.current = element !== null ? [element] : []
    setSlotElementState(element)
  }, [])

  const setClaim = useCallback((next: ScreenSidebarClaim | null) => {
    setOwnedClaimState((prev) => {
      if (next === null) return prev === null ? prev : null
      if (
        prev !== null &&
        prev.owner === null &&
        prev.claim.pluginId === next.pluginId &&
        prev.claim.title === next.title
      ) {
        return prev
      }
      return { owner: null, claim: next }
    })
  }, [])

  const setOwnedClaim = useCallback((owner: symbol, next: ScreenSidebarClaim | null) => {
    setOwnedClaimState((prev) => {
      if (next === null) {
        return prev !== null && prev.owner === owner ? null : prev
      }
      if (
        prev !== null &&
        prev.owner === owner &&
        prev.claim.pluginId === next.pluginId &&
        prev.claim.title === next.title
      ) {
        return prev
      }
      return { owner, claim: next }
    })
  }, [])

  const registerCloseMobileSidebar = useCallback((handler: (() => void) | null) => {
    registeredCloseRef.current = handler
  }, [])

  const invokeCloseMobileSidebar = useCallback(() => {
    if (registeredCloseRef.current !== null) {
      registeredCloseRef.current()
      return
    }
    propCloseRef.current?.()
  }, [])

  const claim = ownedClaim?.claim ?? null

  const value = useMemo<ScreenSidebarSlotContextValue>(
    () => ({
      slotElement,
      setSlotElement,
      attachSlotElement,
      detachSlotElement,
      claim,
      setClaim,
      setOwnedClaim,
      registerCloseMobileSidebar,
      closeMobileSidebar: invokeCloseMobileSidebar,
    }),
    [
      slotElement,
      setSlotElement,
      attachSlotElement,
      detachSlotElement,
      claim,
      setClaim,
      setOwnedClaim,
      registerCloseMobileSidebar,
      invokeCloseMobileSidebar,
    ],
  )

  return (
    <ScreenSidebarSlotContext.Provider value={value}>
      {children}
    </ScreenSidebarSlotContext.Provider>
  )
}
