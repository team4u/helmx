import { forwardRef, type ReactNode } from 'react'
import { joinClass } from '../join-class.js'
import { uiCopy } from '../ui-copy.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useNavigationSheet, useSheetBackdrop } from './mobile-sheet-layout.js'
import { IconButton } from './Button.js'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, type DialogContentProps } from './Dialog.js'

export interface MobileSheetProps extends DialogContentProps {
  inline?: boolean
  portalContainer?: HTMLElement | null
  overlayClassName?: string
  heading: ReactNode
  headerActions?: ReactNode
  closeLabel?: string
  beforeBody?: ReactNode
  footer?: ReactNode
  bodyId?: string
}

export const MobileSheet = forwardRef<HTMLDivElement, MobileSheetProps>(function MobileSheet(
  { inline, portalContainer, overlayClassName, heading, headerActions, closeLabel, beforeBody, footer, bodyId, className, children, ...contentProps },
  ref,
) {
  const t = useUiTranslator()
  const sheet = useNavigationSheet()
  const backdrop = useSheetBackdrop(sheet)
  return (
    <DialogPortal inline={inline} container={portalContainer ?? undefined}>
      <DialogOverlay ref={backdrop} className={joinClass('helmx-modal-backdrop', sheet && 'helmx-mobile-sheet-backdrop', overlayClassName)} data-swipe-ignore="true">
        <DialogContent
          ref={ref}
          aria-describedby={undefined}
          className={joinClass('helmx-modal', sheet && 'helmx-mobile-sheet', className)}
          data-swipe-ignore="true"
          {...contentProps}
        >
          <div className="helmx-mobile-sheet-header">
            <div className="helmx-mobile-sheet-heading">{heading}</div>
            <div className="helmx-mobile-sheet-header-actions">
              {headerActions}
              <DialogClose asChild><IconButton data-sheet-close icon="x" size="sm" variant="ghost" label={closeLabel ?? t(uiCopy.close)} /></DialogClose>
            </div>
          </div>
          {beforeBody}
          <div id={bodyId} className="helmx-mobile-sheet-body">{children}</div>
          {footer && <div className="helmx-mobile-sheet-footer">{footer}</div>}
        </DialogContent>
      </DialogOverlay>
    </DialogPortal>
  )
})
