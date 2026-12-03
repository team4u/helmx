/**
 * Keyboard modifier helpers shared by list / grid navigation surfaces.
 */
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

/** `Enter` with Mod/Ctrl held (no Alt / Shift): the host-wide "open in the right split" chord (Omnibox, sidebar, overview). */
export function isModEnter(
  event: Pick<ReactKeyboardEvent<HTMLElement>, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>,
): boolean {
  return event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
}
