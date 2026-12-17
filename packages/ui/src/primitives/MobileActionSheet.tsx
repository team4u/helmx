import { useRef, type ReactElement, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { Dialog, DialogContent, DialogOverlay, DialogPortal, DialogTitle, DialogTrigger } from './Dialog.js'
import { useArrowItemNavigation } from './use-arrow-item-navigation.js'

export interface MobileActionSheetItem {
  id: string
  label: string
  ariaLabel?: string
  icon: string
  onSelect: () => void
}

export interface MobileActionSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  trigger: ReactElement
  items: readonly MobileActionSheetItem[]
  portalContainer?: HTMLElement | null
}

export function MobileActionSheet({ open, onOpenChange, title, trigger, items, portalContainer }: MobileActionSheetProps): ReactNode {
  const selected = useRef(false)
  const nav = useArrowItemNavigation({ itemSelector: '.helmx-mobile-action-sheet-item', orientation: 'grid' })

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => {
      if (nextOpen) selected.current = false
      onOpenChange(nextOpen)
    }}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogPortal container={portalContainer ?? undefined}>
        <DialogOverlay className="helmx-mobile-action-sheet-backdrop" data-swipe-ignore="true" />
        <DialogContent
          className="helmx-mobile-action-sheet"
          aria-describedby={undefined}
          data-swipe-ignore="true"
          onCloseAutoFocus={(event) => {
            // The selected action can synchronously focus an editor or open another dialog.
            const active = document.activeElement
            if (selected.current && active instanceof HTMLElement && active !== document.body && !active.closest('.helmx-mobile-action-sheet')) {
              event.preventDefault()
            }
          }}
        >
          <DialogTitle className="sr-only">{title}</DialogTitle>
          <div className="helmx-mobile-action-sheet-items" onKeyDown={nav.onKeyDown}>
            {items.map(({ id, label, ariaLabel, icon, onSelect }) => (
              <button
                key={id}
                type="button"
                className="helmx-mobile-action-sheet-item"
                aria-label={ariaLabel}
                onClick={() => {
                  selected.current = true
                  onOpenChange(false)
                  onSelect()
                }}
              >
                <HelmxIcon name={icon} size={22} />
                <span>{label}</span>
              </button>
            ))}
          </div>
        </DialogContent>
      </DialogPortal>
    </Dialog>
  )
}
