import { createContext, useContext } from 'react'

export interface ConversationVisibility {
  readonly conversationId: number
  readonly staged: boolean
}

export const ConversationVisibilityContext = createContext<ConversationVisibility | null>(null)

export function useConversationVisibility(): ConversationVisibility | null {
  return useContext(ConversationVisibilityContext)
}
