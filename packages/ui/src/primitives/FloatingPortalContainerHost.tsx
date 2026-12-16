import { useState, type ReactNode } from 'react'
import { FloatingPortalContainerContext } from './floating-portal-container.js'

export interface FloatingPortalContainerHostProps {
  active?: boolean
  children?: ReactNode
}

/** Keep the portal target beside the hosted content so its scroll containers cannot clip layers. */
export function FloatingPortalContainerHost({ active = true, children }: FloatingPortalContainerHostProps) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  return (
    <FloatingPortalContainerContext.Provider value={active ? container : null}>
      {children}
      <div ref={setContainer} className="helmx-floating-portal-container" />
    </FloatingPortalContainerContext.Provider>
  )
}
