import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useModalSheet, useNavigationSheet, useSheetBackdrop } from './mobile-sheet-layout.js'
import { FloatingPortalContainerContext } from './floating-portal-container.js'
import { KeepAliveBoundary } from './KeepAliveBoundary.js'
import { Button, IconButton } from './Button.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { useIsomorphicLayoutEffect } from '../use-isomorphic-layout-effect.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'
import { FieldContext } from './field-context.js'
import { ModalShell, type ModalShellProps } from './DialogFrame.js'
import { findFallbackFocusTarget, isElementVisiblyFocusable, isImeComposingEvent, OverlayLayerContext, useOpenState } from './primitive-helpers.js'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  type DialogContentProps,
} from './Dialog.js'

export type ModalDialogSize = 'sm' | 'md' | 'lg' | 'fullscreen'

export interface ModalDialogProps extends Omit<ModalShellProps, 'close'>,
  Pick<DialogContentProps, 'onOpenAutoFocus' | 'onCloseAutoFocus' | 'onEscapeKeyDown'> {
  open: boolean
  onClose: () => void
  size?: ModalDialogSize
  allowFullscreen?: boolean
  fullscreen?: boolean
  onFullscreenChange?: (fullscreen: boolean) => void
  /** Offer suspension only on mobile. A suspended preview can resume at any width. */
  mobilePreview?: boolean
  suspended?: boolean
  onSuspendedChange?: (suspended: boolean) => void
  /** Route browser dismissal through the dialog's own discard flow. */
  dirty?: boolean
  closeDisabled?: boolean
  closeLabel?: string
  inline?: boolean
  portalContainer?: HTMLElement | null
  closeWatcher?: boolean
  className?: string
  overlayClassName?: string
  'aria-label'?: string
  initialFocus?: 'container' | 'first-field'
  onSubmit?: () => void
  children: ReactNode
}

const FIRST_FIELD_SELECTOR = [
  'input:not([type="hidden"]):not([readonly])',
  'textarea:not([readonly])',
  'select',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[role="combobox"]',
  '[role="switch"]',
  '[role="checkbox"]',
].join(', ')

function modalContentProps(
  props: ModalDialogProps,
  size: ModalDialogSize,
  contentRef: { current: HTMLDivElement | null },
  sheet: boolean,
): DialogContentProps {
  const { onSubmit } = props
  return {
    className: joinClass('helmx-modal', `helmx-modal-${size}`, sheet && 'helmx-mobile-sheet', props.className),
    ...(sheet && { 'data-swipe-ignore': 'true' }),
    'aria-label': props['aria-label'],
    ...(hasRenderable(props.description) ? {} : { 'aria-describedby': undefined }),
    onOpenAutoFocus: props.onOpenAutoFocus ?? (event => {
      event.preventDefault()
      const content = contentRef.current
      if (content === null) return
      const fields = props.initialFocus === 'first-field'
        ? content.querySelector(':scope > .helmx-modal-body')?.querySelectorAll<HTMLElement>(FIRST_FIELD_SELECTOR)
        : undefined
      const field = fields && Array.from(fields).find((element) => !element.matches(':disabled') && isElementVisiblyFocusable(element))
      ;(field ?? content).focus({ preventScroll: true })
    }),
    onKeyDown: onSubmit === undefined ? undefined : (event) => {
      if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey === event.metaKey || isImeComposingEvent(event)) return
      // Leave the shortcut to the innermost dialog, including portalled children.
      if (!(event.target instanceof Element) || event.target.closest('[role="dialog"], [role="alertdialog"]') !== contentRef.current) return
      event.preventDefault()
      onSubmit()
    },
    onEscapeKeyDown(event) {
      if (props.closeDisabled) event.preventDefault()
      else props.onEscapeKeyDown?.(event)
    },
  }
}

function modalBackdropClass(fullscreen: boolean, sheet: boolean, className?: string): string {
  return joinClass(
    'helmx-modal-backdrop',
    fullscreen ? 'helmx-modal-backdrop-fullscreen' : undefined,
    sheet && 'helmx-mobile-sheet-backdrop',
    className,
  )
}

const PreviewTarget = createContext<HTMLDivElement | null>(null)
const AttachPreviewTarget = createContext<((node: HTMLDivElement | null) => void) | null>(null)

export function MobilePreviewProvider({ children }: { children: ReactNode }) {
  const [target, attach] = useState<HTMLDivElement | null>(null)
  return <AttachPreviewTarget.Provider value={attach}>
    <PreviewTarget.Provider value={target}>{children}</PreviewTarget.Provider>
  </AttachPreviewTarget.Provider>
}

export function MobilePreviewBar() {
  const t = useUiTranslator()
  const attach = useContext(AttachPreviewTarget)
  return <div ref={attach} className="helmx-suspended-previews" role="region" aria-label={t(uiCopy.suspendedPreviews)} data-swipe-ignore="true" />
}

function SuspendButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  const t = useUiTranslator()
  const mobile = useNavigationSheet()
  return mobile ? <IconButton size="sm" icon="minus" label={t(uiCopy.suspendPreview)} disabled={disabled} onClick={onClick} /> : null
}

function OpenModal(props: ModalDialogProps) {
  const t = useUiTranslator()
  const { onClose, closeDisabled, inline, closeWatcher, title, description, size = 'md' } = props
  const contentRef = useRef<HTMLDivElement>(null)
  const guard = closeDisabled ? 'busy' : props.dirty ? 'dirty' : undefined
  useIsomorphicLayoutEffect(() => {
    if (!guard) return
    const prevent = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', prevent)
    return () => window.removeEventListener('beforeunload', prevent)
  }, [guard])
  const resumeRef = useRef<HTMLButtonElement>(null)
  const target = useContext(PreviewTarget)
  // An enclosing modal would make the resume control unreachable.
  const parentLayer = useContext(OverlayLayerContext)
  const portalContainer = useContext(FloatingPortalContainerContext)
  const [resumeTitle, setResumeTitle] = useState(typeof title === 'string' ? title : props['aria-label'])
  const [suspended, setSuspended] = useOpenState({ open: props.suspended, onOpenChange: props.onSuspendedChange })
  const [expanded, setExpanded] = useOpenState({ open: props.fullscreen, onOpenChange: props.onFullscreenChange })
  const fullscreen = size === 'fullscreen' || (props.allowFullscreen === true && expanded)
  const sheet = useModalSheet(true, props.sheet) && !fullscreen
  const backdrop = useSheetBackdrop(sheet)
  const suspend = () => {
    // Copy just the text so a visually hidden title is readable and controls are never duplicated.
    setResumeTitle(contentRef.current?.querySelector('.helmx-modal-title')?.textContent?.trim() || props['aria-label'])
    setSuspended(true)
  }
  // A larger viewport can clamp the last page. Keep the offset for the return to the sheet.
  const positions = useRef(new Map<HTMLElement, { top: number; left: number }>())
  useIsomorphicLayoutEffect(() => {
    if (suspended) return
    for (const [el, pos] of positions.current) {
      if (!contentRef.current?.contains(el) || el.closest('[data-activity-scroll="manual"]')) positions.current.delete(el)
      else {
        if (el.scrollTop !== pos.top) el.scrollTop = pos.top
        if (el.scrollLeft !== pos.left) el.scrollLeft = pos.left
      }
    }
  }, [fullscreen, sheet, suspended])

  const dialog = (
    <Dialog open inline={inline} closeWatcher={closeWatcher} onOpenChange={(open) => { if (!open && !closeDisabled) onClose() }}>
      <DialogPortal inline={inline} container={props.portalContainer}>
        <DialogOverlay ref={backdrop} data-swipe-ignore={sheet || undefined} className={modalBackdropClass(fullscreen, sheet, props.overlayClassName)}>
          <DialogContent
            ref={contentRef}
            aria-modal="true"
            data-editor-guard={guard}
            {...modalContentProps(props, fullscreen ? 'fullscreen' : size, contentRef, sheet)}
            onScrollCapture={props.allowFullscreen || props.mobilePreview ? (event) => {
              const el = event.target
              if (!(el instanceof HTMLElement) || !event.currentTarget.contains(el) || el.closest('[data-activity-scroll="manual"]')) return
              for (const tracked of positions.current.keys()) {
                if (!event.currentTarget.contains(tracked)) positions.current.delete(tracked)
              }
              const saved = positions.current.get(el)
              if (fullscreen && saved && saved.top > el.scrollTop && saved.left === el.scrollLeft &&
                el.scrollTop + el.clientHeight >= el.scrollHeight - 1) return
              if (el.scrollTop === 0 && el.scrollLeft === 0) positions.current.delete(el)
              else positions.current.set(el, { top: el.scrollTop, left: el.scrollLeft })
            } : undefined}
            onCloseAutoFocus={(event) => {
              if (resumeRef.current) {
                event.preventDefault()
                resumeRef.current.focus({ preventScroll: true })
              } else props.onCloseAutoFocus?.(event)
            }}
            onPointerDownOutside={(event) => { if (closeDisabled) event.preventDefault() }}
            onInteractOutside={(event) => { if (closeDisabled) event.preventDefault() }}
          >
            <ModalShell {...props} sheet={sheet}
              title={<DialogTitle className="helmx-modal-title">{title}</DialogTitle>}
              description={hasRenderable(description) ? <DialogDescription className="helmx-modal-desc">{description}</DialogDescription> : undefined}
              close={<>
                {props.mobilePreview && target && !parentLayer && !portalContainer && <SuspendButton onClick={suspend} disabled={closeDisabled} />}
                {props.allowFullscreen && size !== 'fullscreen' && <IconButton size="sm" icon={fullscreen ? 'minimize-2' : 'maximize-2'}
                  label={t(fullscreen ? uiCopy.exitFullscreen : uiCopy.enterFullscreen)} aria-pressed={fullscreen}
                  disabled={closeDisabled} onMouseDown={event => event.preventDefault()} onClick={() => setExpanded(!expanded)} />}
                <DialogClose asChild>
                  <IconButton data-sheet-close={sheet || undefined} icon="x" size="sm" label={props.closeLabel ?? t(uiCopy.close)} disabled={closeDisabled} />
                </DialogClose>
              </>} />
          </DialogContent>
        </DialogOverlay>
      </DialogPortal>
    </Dialog>
  )
  if (!props.mobilePreview) return dialog
  const label = resumeTitle ? `${t(uiCopy.resumePreview)} · ${resumeTitle}` : t(uiCopy.resumePreview)
  return <>
    <KeepAliveBoundary active={!suspended}>{dialog}</KeepAliveBoundary>
    {suspended && target && createPortal(
      <div className="helmx-suspended-preview">
        <Button ref={resumeRef} size="sm" variant="ghost" icon="arrow-up" data-resume-preview="true"
          aria-label={label} title={label} onClick={() => setSuspended(false)}>
          {resumeTitle || label}
        </Button>
        <IconButton size="sm" icon="x" label={`${props.closeLabel ?? t(uiCopy.close)} · ${resumeTitle || label}`} disabled={closeDisabled} onClick={event => {
          const item = event.currentTarget.parentElement
          const sibling = item?.nextElementSibling ?? item?.previousElementSibling
          onClose()
          ;(sibling?.querySelector<HTMLButtonElement>('[data-resume-preview]') ?? findFallbackFocusTarget({ excludeRoot: item }))?.focus({ preventScroll: true })
        }} />
      </div>, target,
    )}
  </>
}

export function ModalDialog(props: ModalDialogProps): ReactNode {
  return props.open ? <FieldContext.Provider value={null}><OpenModal {...props} /></FieldContext.Provider> : null
}
