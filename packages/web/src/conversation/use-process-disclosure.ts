import { useState } from 'react'
import type { ProcessShortcutCommand } from './timeline-model.js'

/** Activity may reveal a step inside an inspected log. Settling must never take that step away. */
export function useProcessDisclosure(reveal: boolean, shortcut?: ProcessShortcutCommand) {
  const [choice, setOpen] = useState<boolean | undefined>()
  const [sequence, setSequence] = useState(shortcut?.seq)
  if (shortcut && sequence !== shortcut.seq) {
    setSequence(shortcut.seq)
    setOpen(shortcut.open)
  } else if (choice === undefined && reveal) setOpen(true)
  const open = choice ?? reveal
  return { open, toggle: () => setOpen(!open) }
}
