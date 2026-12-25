import { useCallback, useEffect, useState } from 'react'
import { useArrowItemNavigation, useContextMenuTrigger } from '@helmx/ui'

// The tree and card stream each own one pair of mutually exclusive menus. Resolve
// against the current collection so a refresh cannot leave a stale action target.
export function useNoteMenus<T>(
  items: ReadonlyMap<string, T>, itemSelector: string, rowSelector: string, rowActionSelector: string, disabled = false,
) {
  const [buttonKey, setButtonKey] = useState<string | null>(null)
  const closeButton = useCallback(() => setButtonKey(null), [])
  const context = useContextMenuTrigger<string>({ returnFocusSelector: itemSelector, disabled, onOpen: closeButton })
  const nav = useArrowItemNavigation<HTMLDivElement>({ itemSelector, rowSelector, rowActionSelector, orientation: 'vertical', roving: true })
  const target = context.target === null ? undefined : items.get(context.target)
  const { close, open } = context
  useEffect(() => { if (open && !target) close() }, [open, target, close])
  useEffect(() => { if (buttonKey !== null && !items.has(buttonKey)) closeButton() }, [items, buttonKey, closeButton])

  const button = (key: string) => ({
    open: key === buttonKey,
    onOpenChange(next: boolean) {
      if (next) close()
      setButtonKey(next ? key : null)
    },
  })
  return { nav, context, target, button, closeButton }
}
