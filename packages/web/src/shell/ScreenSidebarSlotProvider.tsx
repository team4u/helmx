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
  closeMobileSidebar?: () => void
  children?: ReactNode
}

const sameClaim = (prev: OwnedClaimEntry | null, owner: symbol | null, next: ScreenSidebarClaim) =>
  prev !== null && prev.owner === owner && prev.claim.pluginId === next.pluginId && prev.claim.title === next.title

export function ScreenSidebarSlotProvider({ closeMobileSidebar, children }: ScreenSidebarSlotProviderProps): ReactNode {
  const stackRef = useRef<HTMLDivElement[]>([])
  const [slotElement, setSlotElementState] = useState<HTMLDivElement | null>(null)
  const [ownedClaim, setOwnedClaimState] = useState<OwnedClaimEntry | null>(null)
  const propCloseRef = useRef(closeMobileSidebar)
  propCloseRef.current = closeMobileSidebar
  const registeredCloseRef = useRef<(() => void) | null>(null)

  const attachSlotElement = useCallback((el: HTMLDivElement) => {
    const idx = stackRef.current.indexOf(el)
    if (idx !== -1) stackRef.current.splice(idx, 1)
    stackRef.current.push(el)
    setSlotElementState(el)
  }, [])

  const detachSlotElement = useCallback((el: HTMLDivElement) => {
    const idx = stackRef.current.indexOf(el)
    if (idx === -1) return
    stackRef.current.splice(idx, 1)
    setSlotElementState(stackRef.current[stackRef.current.length - 1] ?? null)
  }, [])

  const setSlotElement = useCallback((el: HTMLDivElement | null) => {
    stackRef.current = el !== null ? [el] : []
    setSlotElementState(el)
  }, [])

  const setClaim = useCallback((next: ScreenSidebarClaim | null) => {
    setOwnedClaimState((prev) =>
      next === null ? (prev === null ? prev : null) : sameClaim(prev, null, next) ? prev : { owner: null, claim: next },
    )
  }, [])

  const setOwnedClaim = useCallback((owner: symbol, next: ScreenSidebarClaim | null) => {
    setOwnedClaimState((prev) =>
      next === null
        ? prev?.owner === owner
          ? null
          : prev
        : sameClaim(prev, owner, next)
          ? prev
          : { owner, claim: next },
    )
  }, [])

  const registerCloseMobileSidebar = useCallback((handler: (() => void) | null) => {
    registeredCloseRef.current = handler
  }, [])

  const invokeCloseMobileSidebar = useCallback(() => {
    ;(registeredCloseRef.current ?? propCloseRef.current)?.()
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

  return <ScreenSidebarSlotContext.Provider value={value}>{children}</ScreenSidebarSlotContext.Provider>
}
