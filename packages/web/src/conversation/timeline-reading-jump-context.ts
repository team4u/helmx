/**
 * Optional context provided by ConversationTimeline so in-document Markdown `#anchor`
 * jumps can record a return-to-previous scroll point before scrolling.
 */
import { createContext, useContext } from 'react'

export type BeforeAnchorJumpCallback = (label?: string) => void

export const TimelineReadingJumpContext = createContext<BeforeAnchorJumpCallback | undefined>(undefined)

export function useBeforeAnchorJump(): BeforeAnchorJumpCallback | undefined {
  return useContext(TimelineReadingJumpContext)
}
