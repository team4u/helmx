import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import type { OverlayLayer } from '@helmx/ui'
import {
  ScreenSidebarSlotContext,
  type ScreenSidebarClaim,
  type ScreenSidebarSlotContextValue,
} from './screen-sidebar-slot-context.js'

interface OwnedClaimEntry {
  readonly owner: symbol | null
  readonly claim: ScreenSidebarClaim
}

interface SlotStackEntry {
  readonly element: HTMLDivElement
  overlayLayer: OverlayLayer | null
}

interface ActiveSlotState {
  readonly slotElement: HTMLDivElement | null
  readonly overlayLayer: OverlayLayer | null
}

const EMPTY_SLOT_STATE: ActiveSlotState = { slotElement: null, overlayLayer: null }

export interface ScreenSidebarSlotProviderProps {
  closeMobileSidebar?: () => void
  children?: ReactNode
}

const sameClaim = (prev: OwnedClaimEntry | null, owner: symbol | null, next: ScreenSidebarClaim) =>
  prev !== null && prev.owner === owner && prev.claim.pluginId === next.pluginId && prev.claim.title === next.title

const sameOverlayLayer = (a: OverlayLayer | null, b: OverlayLayer | null) =>
  a === b || (a !== null && b !== null && a.overlayZIndex === b.overlayZIndex && a.contentZIndex === b.contentZIndex)

const sameSlotState = (a: ActiveSlotState, b: ActiveSlotState) =>
  a.slotElement === b.slotElement && sameOverlayLayer(a.overlayLayer, b.overlayLayer)

export function ScreenSidebarSlotProvider({ closeMobileSidebar, children }: ScreenSidebarSlotProviderProps): ReactNode {
  const stackRef = useRef<SlotStackEntry[]>([])
  const [slotState, setSlotState] = useState<ActiveSlotState>(EMPTY_SLOT_STATE)
  const [ownedClaim, setOwnedClaimState] = useState<OwnedClaimEntry | null>(null)
  const propCloseRef = useRef(closeMobileSidebar)
  propCloseRef.current = closeMobileSidebar
  const registeredCloseRef = useRef<(() => void) | null>(null)

  const syncTopSlot = useCallback(() => {
    const top = stackRef.current[stackRef.current.length - 1]
    const next: ActiveSlotState = top !== undefined ? { slotElement: top.element, overlayLayer: top.overlayLayer } : EMPTY_SLOT_STATE
    setSlotState((prev) => (sameSlotState(prev, next) ? prev : next))
  }, [])

  const attachSlotElement = useCallback((el: HTMLDivElement, overlayLayer: OverlayLayer | null = null) => {
    const idx = stackRef.current.findIndex((entry) => entry.element === el)
    if (idx !== -1) stackRef.current.splice(idx, 1)
    stackRef.current.push({ element: el, overlayLayer })
    syncTopSlot()
  }, [syncTopSlot])

  const setSlotOverlayLayer = useCallback((el: HTMLDivElement, overlayLayer: OverlayLayer | null) => {
    const entry = stackRef.current.find((item) => item.element === el)
    if (entry === undefined || sameOverlayLayer(entry.overlayLayer, overlayLayer)) return
    entry.overlayLayer = overlayLayer
    syncTopSlot()
  }, [syncTopSlot])

  const detachSlotElement = useCallback((el: HTMLDivElement) => {
    const idx = stackRef.current.findIndex((entry) => entry.element === el)
    if (idx === -1) return
    stackRef.current.splice(idx, 1)
    syncTopSlot()
  }, [syncTopSlot])

  const setSlotElement = useCallback((el: HTMLDivElement | null) => {
    stackRef.current = el !== null ? [{ element: el, overlayLayer: null }] : []
    syncTopSlot()
  }, [syncTopSlot])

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
      slotElement: slotState.slotElement,
      overlayLayer: slotState.overlayLayer,
      setSlotElement,
      attachSlotElement,
      setSlotOverlayLayer,
      detachSlotElement,
      claim,
      setClaim,
      setOwnedClaim,
      registerCloseMobileSidebar,
      closeMobileSidebar: invokeCloseMobileSidebar,
    }),
    [
      slotState,
      setSlotElement,
      attachSlotElement,
      setSlotOverlayLayer,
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
