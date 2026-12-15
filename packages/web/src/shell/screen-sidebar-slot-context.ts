import { createContext, useContext } from 'react'

export interface ScreenSidebarClaim {
  readonly pluginId: string
  readonly title?: string
}

export interface ScreenSidebarSlotContextValue {
  readonly slotElement: HTMLDivElement | null
  setSlotElement: (element: HTMLDivElement | null) => void
  attachSlotElement: (element: HTMLDivElement) => void
  detachSlotElement: (element: HTMLDivElement) => void
  readonly claim: ScreenSidebarClaim | null
  setClaim: (claim: ScreenSidebarClaim | null) => void
  setOwnedClaim: (owner: symbol, claim: ScreenSidebarClaim | null) => void
  registerCloseMobileSidebar: (handler: (() => void) | null) => void
  closeMobileSidebar: () => void
}

export const ScreenSidebarSlotContext = createContext<ScreenSidebarSlotContextValue | null>(null)
export const useScreenSidebarSlot = (): ScreenSidebarSlotContextValue | null => useContext(ScreenSidebarSlotContext)
