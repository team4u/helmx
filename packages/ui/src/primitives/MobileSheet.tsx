import { forwardRef, type ReactNode } from 'react'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { IconButton } from './Button.js'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, type DialogContentProps } from './Dialog.js'

export interface MobileSheetProps extends DialogContentProps {
  inline?: boolean
  portalContainer?: HTMLElement | null
  heading: ReactNode
  headerActions?: ReactNode
  closeLabel?: string
  beforeBody?: ReactNode
  bodyId?: string
}

export const MobileSheet = forwardRef<HTMLDivElement, MobileSheetProps>(function MobileSheet(
  { inline, portalContainer, heading, headerActions, closeLabel, beforeBody, bodyId, className, children, ...contentProps },
  ref,
) {
  const t = useUiTranslator()
  return (
    <DialogPortal inline={inline} container={portalContainer ?? undefined}>
      <DialogOverlay className="helmx-modal-backdrop helmx-mobile-sheet-backdrop" data-swipe-ignore="true">
        <DialogContent
          ref={ref}
          aria-describedby={undefined}
          className={joinClass('helmx-modal', 'helmx-mobile-sheet', className)}
          data-swipe-ignore="true"
          {...contentProps}
        >
          <div className="helmx-mobile-sheet-header">
            <div className="helmx-mobile-sheet-heading">{heading}</div>
            <div className="helmx-mobile-sheet-header-actions">
              {headerActions}
              <DialogClose asChild><IconButton icon="x" size="sm" variant="ghost" label={closeLabel ?? t(uiCopy.close)} /></DialogClose>
            </div>
          </div>
          {beforeBody}
          <div id={bodyId} className="helmx-mobile-sheet-body">{children}</div>
        </DialogContent>
      </DialogOverlay>
    </DialogPortal>
  )
})
