/** Background tool activity registration for the containing timeline turn. */
import { createContext, useContext, useEffect } from 'react'

export interface ToolActivityRegistry {
  activeToolCallIds: ReadonlySet<string>
  registerActivity(callId: string): () => void
}

export const ToolActivityContext = createContext<ToolActivityRegistry | undefined>(undefined)

export function useToolActivity(callId: string | undefined, active: boolean): void {
  const register = useContext(ToolActivityContext)?.registerActivity
  useEffect(() => {
    if (register === undefined || callId === undefined || callId === '' || !active) return
    return register(callId)
  }, [register, callId, active])
}
