/**
 * Host bridge context linking `<Sidebar>`'s persistent `.sidebar-plugin-slot`
 * DOM portal target with the primary `<ScreenHost>` (`!isSplit`).
 *
 * Pure `.ts` context + hook module (Fast Refresh compliant; provider component
 * lives in `ScreenSidebarSlotProvider.tsx`).
 */
import { createContext, useContext } from 'react'

export interface ScreenSidebarClaim {
  readonly pluginId: string
  readonly title?: string
}

export interface ScreenSidebarSlotContextValue {
  /** Active DOM mount point inside `<Sidebar>` for primary `<Screen sidebar>` portals. */
  readonly slotElement: HTMLDivElement | null
  /** Direct slot setter (convenience for standalone tests). */
  setSlotElement: (element: HTMLDivElement | null) => void
  /** Race-free stack attach/detach used by `<Sidebar>` across desktop and mobile drawer transitions. */
  attachSlotElement: (element: HTMLDivElement) => void
  detachSlotElement: (element: HTMLDivElement) => void
  /** Active sidebar takeover claim from the primary screen, or `null` when unclaimed. */
  readonly claim: ScreenSidebarClaim | null
  /** Direct claim setter (convenience for standalone tests). */
  setClaim: (claim: ScreenSidebarClaim | null) => void
  /** Owner-scoped claim setter used by `ScreenHost` so stale unmounts cannot clear a newer screen's claim. */
  setOwnedClaim: (owner: symbol, claim: ScreenSidebarClaim | null) => void
  /** Registers the live mobile-drawer close handler from `<Sidebar>` (overrides default prop when mounted). */
  registerCloseMobileSidebar: (handler: (() => void) | null) => void
  /** Dismisses the mobile navigation drawer when a portalled sidebar item is activated. */
  closeMobileSidebar: () => void
}

export const ScreenSidebarSlotContext = createContext<ScreenSidebarSlotContextValue | null>(null)

/** Reads the host sidebar portal bridge, or `null` outside `<ScreenSidebarSlotProvider>`. */
export function useScreenSidebarSlot(): ScreenSidebarSlotContextValue | null {
  return useContext(ScreenSidebarSlotContext)
}
