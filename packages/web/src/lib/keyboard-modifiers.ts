/**
 * Keyboard modifier helpers shared by list / grid navigation surfaces.
 */
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isImeComposingEvent } from '@helmx/ui'

/** `Enter` with Mod/Ctrl held (no Alt / Shift): the host-wide "open in the right split" chord (Omnibox, sidebar, overview). */
export function isModEnter(
  event: Pick<ReactKeyboardEvent<HTMLElement>, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & {
    isComposing?: boolean
    keyCode?: number
    nativeEvent?: { isComposing?: boolean; keyCode?: number }
  },
): boolean {
  if (isImeComposingEvent(event)) return false
  return event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
}
