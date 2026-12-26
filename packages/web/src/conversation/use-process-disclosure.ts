import { useState } from 'react'
import type { ProcessShortcutCommand } from './timeline-model.js'

/** Activity may reveal a step inside an inspected log. Settling must never take that step away. */
export function useProcessDisclosure(reveal: boolean, shortcut?: ProcessShortcutCommand) {
  const [choice, setOpen] = useState<boolean | undefined>()
  // Each shortcut dispatch creates one command shared by all groups in the targeted turn.
  const [applied, setApplied] = useState(shortcut)
  if (shortcut && applied !== shortcut) {
    setApplied(shortcut)
    setOpen(shortcut.open)
  } else if (choice === undefined && reveal) setOpen(true)
  return { open: choice ?? reveal, toggle: () => setOpen(!choice), setOpen }
}
