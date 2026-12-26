import { createContext, useContext } from 'react'
import type { OverlayLayer } from '@helmx/ui'

export interface ScreenSidebarClaim {
  readonly pluginId: string
  readonly title?: string
}

export interface ScreenSidebarSlotContextValue {
  readonly slotElement: HTMLDivElement | null
  readonly overlayLayer: OverlayLayer | null
  mountSlot: (element: HTMLDivElement, layer: OverlayLayer | null) => () => void
  updateLayer: (element: HTMLDivElement, layer: OverlayLayer | null) => void
  readonly claim: ScreenSidebarClaim | null
  setOwnedClaim: (owner: symbol, claim: ScreenSidebarClaim | null) => void
  registerCloseMobileSidebar: (handler: (() => void) | null) => void
  closeMobileSidebar: () => void
}

export const ScreenSidebarSlotContext = createContext<ScreenSidebarSlotContextValue | null>(null)
export const useScreenSidebarSlot = (): ScreenSidebarSlotContextValue | null => useContext(ScreenSidebarSlotContext)
