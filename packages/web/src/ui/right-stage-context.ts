/**
 * Host spatial context for content rendered inside the unified right stage:
 * exposes inline-vs-overlay mode, stack depth, back navigation, and
 * host-owned maximize/close handlers without leaking store internals into
 * leaf controls (Fast Refresh compliant `.ts` module).
 */
import { createContext, useContext } from 'react'

export interface RightStageContextValue {
  inline: boolean
  maximized: boolean
  stackDepth: number
  prevLabel?: string
  onBack?: () => void
  onToggleMaximize?: () => void
  onClose: () => void
}

export const RightStageContext = createContext<RightStageContextValue | null>(null)

export function useRightStageContext(): RightStageContextValue | null {
  return useContext(RightStageContext)
}
