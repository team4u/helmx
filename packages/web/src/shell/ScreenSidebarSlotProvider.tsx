import { useMemo, useRef, useState, type ReactNode } from 'react'
import type { OverlayLayer } from '@helmx/ui'
import {
  ScreenSidebarSlotContext,
  type ScreenSidebarClaim,
  type ScreenSidebarSlotContextValue,
} from './screen-sidebar-slot-context.js'

type Slot = { element: HTMLDivElement; layer: OverlayLayer | null }
type Claim = { owner: symbol; claim: ScreenSidebarClaim }

export interface ScreenSidebarSlotProviderProps {
  closeMobileSidebar?: () => void
  children?: ReactNode
}

export function ScreenSidebarSlotProvider({ closeMobileSidebar, children }: ScreenSidebarSlotProviderProps): ReactNode {
  // Drawer and desktop slots may overlap during a portal handoff. Always expose the newest live mount.
  const [slots, setSlots] = useState<Slot[]>([])
  const [owned, setOwned] = useState<Claim | null>(null)
  const fallback = useRef(closeMobileSidebar)
  fallback.current = closeMobileSidebar
  const registered = useRef<(() => void) | null>(null)
  const actions = useMemo(() => ({
    mountSlot(element: HTMLDivElement, layer: OverlayLayer | null) {
      setSlots(prev => [...prev, { element, layer }])
      return () => setSlots(prev => prev.filter(slot => slot.element !== element))
    },
    updateLayer(element: HTMLDivElement, layer: OverlayLayer | null) {
      setSlots(prev => {
        const slot = prev.find(s => s.element === element)
        if (!slot || (slot.layer?.overlayZIndex === layer?.overlayZIndex && slot.layer?.contentZIndex === layer?.contentZIndex)) return prev
        return prev.map(s => s === slot ? { element, layer } : s)
      })
    },
    setOwnedClaim(owner: symbol, claim: ScreenSidebarClaim | null) {
      setOwned(prev => {
        if (!claim) return prev?.owner === owner ? null : prev
        if (prev?.owner === owner && prev.claim.pluginId === claim.pluginId && prev.claim.title === claim.title) return prev
        return { owner, claim }
      })
    },
    registerCloseMobileSidebar(handler: (() => void) | null) { registered.current = handler },
    closeMobileSidebar() { (registered.current ?? fallback.current)?.() },
  }), [])
  const top = slots.at(-1)
  const value = useMemo<ScreenSidebarSlotContextValue>(() => ({
    ...actions, slotElement: top?.element ?? null, overlayLayer: top?.layer ?? null, claim: owned?.claim ?? null,
  }), [actions, top, owned])
  return <ScreenSidebarSlotContext.Provider value={value}>{children}</ScreenSidebarSlotContext.Provider>
}
