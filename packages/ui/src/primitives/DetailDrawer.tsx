/**
 * Right-side detail drawer shell shared by host centers and plugin screens.
 *
 * Reuses only this package's common CSS vocabulary (.primary-drawer-* family
 * + the canonical .helmx-modal-backdrop, both defined in the package's own
 * primitives CSS): no new CSS theme is introduced and no portal-free layout is
 * invented. The frame is a Radix Dialog (WAI-ARIA semantics, Escape / outside
 * click, focus trap via the Dialog wrapper in this package); the header, meta
 * line, body and footer are composable slots — business content stays in the
 * caller's JSX, this shell never touches data ports or navigation.
 *
 * SSR safe: under renderToString the DialogPortal inlines automatically, so
 * the shell renders real markup without a DOM (pass inline to force it in the
 * browser too).
 *
 * For URL-hash-synced browser/mobile Back navigation in full-screen plugin
 * views, pair this shell with `useScreenDrawer` (`<DetailDrawer {...drawer.drawerProps} />`)
 * so closed -> open pushes history and close restores the list cleanly.
 *
 * This file only exports components and TS types (Fast Refresh friendly).
 */
import { useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { Dialog, DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogTitle } from './Dialog.js'
import { isImeComposingEvent } from './primitive-helpers.js'

const FIRST_FIELD_SELECTOR = [
  'input:not([type="hidden"]):not([disabled]):not([readonly]):not([hidden])',
  'textarea:not([disabled]):not([readonly]):not([hidden])',
  'select:not([disabled]):not([hidden])',
  '[contenteditable="true"]:not([aria-disabled="true"]):not([hidden])',
  '[role="combobox"]:not([disabled]):not([aria-disabled="true"]):not([hidden])',
  '[role="switch"]:not([disabled]):not([aria-disabled="true"]):not([hidden])',
  '[role="checkbox"]:not([disabled]):not([aria-disabled="true"]):not([hidden])',
].join(', ')

function findFirstFocusableField(container: HTMLElement | null): HTMLElement | null {
  if (container === null) return null
  for (const el of Array.from(container.querySelectorAll<HTMLElement>(FIRST_FIELD_SELECTOR))) {
    if (el.closest('[hidden], [inert], [aria-hidden="true"]') !== null) continue
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        continue
      }
    }
    return el
  }
  return null
}

export interface DetailDrawerProps {
  /** Whether the drawer is open (fully controlled; onClose fires on Escape / outside click / close button). */
  open: boolean
  /** Close request: wire it to the owner state (also invoked by the header close button). */
  onClose: () => void
  /** Force inline rendering, skipping the DOM portal (SSR / renderToString default in Node). */
  inline?: boolean
  /** Main title (rendered as the Radix DialogTitle of the frame, associated via aria-labelledby). */
  title: ReactNode
  /** Inline extras right of the title (badges, versions; laid out by .primary-drawer-title-row). */
  titleExtra?: ReactNode
  /** Secondary mono line below the title (entity id / file path). */
  meta?: ReactNode
  /** Extra consumer-styled line(s) below the meta line inside the title column. */
  belowTitle?: ReactNode
  /** Extra classes appended to the title (.primary-drawer-title), e.g. break-word. */
  titleClassName?: string
  /** Extra classes appended to the meta line (.primary-drawer-id mono), e.g. text-subtle break-word. */
  metaClassName?: string
  /** Explicit accessible name; omit to fall back to the DialogTitle association. */
  'aria-label'?: string
  /** Accessible name of the header close button (defaults to the shared UI locale). */
  closeLabel?: string
  /**
   * Initial focus target: `'container'` (default) focuses the drawer frame so screen
   * readers announce the title; `'first-field'` focuses the first form control in
   * the body so create / edit drawers start ready for typing.
   */
  initialFocus?: 'container' | 'first-field'
  /** Sticky footer action row (.primary-drawer-footer); omit to render no footer. */
  footer?: ReactNode
  /** Extra classes appended to .primary-drawer-content (screen-specific layout tweaks). */
  className?: string
  /** Extra classes appended to the backdrop overlay (.helmx-modal-backdrop .primary-drawer-backdrop). */
  overlayClassName?: string
  /** Extra classes appended to .primary-drawer-body. */
  bodyClassName?: string
  /** Close button classes (defaults to the icon-size ghost button used by host centers). */
  closeButtonClassName?: string
  /** Close button glyph (defaults to the shared HelmxIcon x). */
  closeIcon?: ReactNode
  /** Drawer body content (business JSX; empty / loading states belong to the caller). */
  children: ReactNode
  /**
   * Auxiliary overlay content rendered inside the Dialog root after the drawer
   * portal (e.g. nested confirm dialogs) so it shares the same overlay layer
   * stack; state and data belong to the caller.
   */
  aux?: ReactNode
  /**
   * Escape hook of the underlying Radix DismissableLayer, passed through
   * verbatim (call `event.preventDefault()` to keep the drawer open). The layer
   * listens on `document` in the capture phase, so a React synthetic handler
   * cannot intercept it; callers needing layered Escape semantics (clear an
   * inner search first, close the drawer second) hook in here. No policy lives
   * in this shell.
   */
  onEscapeKeyDown?: (event: KeyboardEvent) => void
  /**
   * Optional submit handler triggered by `Mod+Enter` (Cmd+Enter / Ctrl+Enter)
   * inside the drawer when not composing in an IME.
   */
  onSubmit?: () => void
}

/**
 * Right-side detail drawer frame over the host .primary-drawer-* common
 * vocabulary: minimal icon-free header (title row + meta line + close),
 * scrollable body and optional footer. Composes the SSR-safe Dialog primitives
 * of this package; state and data stay with the caller.
 */
export function DetailDrawer(props: DetailDrawerProps): ReactNode {
  const t = useUiTranslator()
  const contentRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const {
    open,
    onClose,
    inline,
    title,
    titleExtra,
    meta,
    belowTitle,
    titleClassName,
    metaClassName,
    'aria-label': ariaLabel,
    closeLabel = t(uiCopy.close),
    initialFocus = 'container',
    footer,
    className,
    overlayClassName,
    bodyClassName,
    closeButtonClassName = 'btn btn-ghost btn-icon-sm',
    closeIcon = <HelmxIcon name="x" size={14} />,
    children,
    aux,
    onEscapeKeyDown,
    onSubmit,
  } = props

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (onSubmit === undefined || event.defaultPrevented || isImeComposingEvent(event)) return
    if (event.key !== 'Enter') return
    if (event.altKey || event.shiftKey) return
    if (event.metaKey === event.ctrlKey) return
    event.preventDefault()
    onSubmit()
  }

  return (
    <Dialog
      open={open}
      inline={inline}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose()
      }}
    >
      <DialogPortal inline={inline}>
        <DialogOverlay className={joinClass('helmx-modal-backdrop', 'primary-drawer-backdrop', overlayClassName)} />
        <DialogContent
          ref={contentRef}
          tabIndex={-1}
          className={joinClass('primary-drawer-content', className)}
          aria-label={ariaLabel}
          aria-describedby={undefined}
          onKeyDown={handleKeyDown}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            const firstField =
              initialFocus === 'first-field'
                ? findFirstFocusableField(bodyRef.current)
                : null
            ;(firstField ?? contentRef.current)?.focus({ preventScroll: true })
          }}
          onEscapeKeyDown={(event) => {
            if (isImeComposingEvent(event)) {
              event.preventDefault()
              return
            }
            onEscapeKeyDown?.(event)
          }}
        >
          <div className="primary-drawer-header">
            <div className="primary-drawer-header-left">
              <div className="primary-drawer-title-col">
                <div className="primary-drawer-title-row">
                  <DialogTitle className={joinClass('primary-drawer-title', titleClassName)}>{title}</DialogTitle>
                  {titleExtra}
                </div>
                {meta !== undefined && <div className={joinClass('primary-drawer-id', 'mono', metaClassName)}>{meta}</div>}
                {belowTitle}
              </div>
            </div>
            <DialogClose asChild>
              {/* Single close channel: DialogClose funnels through the controlled
                  onOpenChange(false) → onClose chain; an extra onClick here would
                  double-fire every close click. */}
              <button
                type="button"
                className={closeButtonClassName}
                aria-label={closeLabel}
                title={closeLabel}
              >
                {closeIcon}
              </button>
            </DialogClose>
          </div>
          <div ref={bodyRef} className={joinClass('primary-drawer-body', bodyClassName)}>{children}</div>
          {footer !== undefined && <div className="primary-drawer-footer">{footer}</div>}
        </DialogContent>
      </DialogPortal>
      {aux}
    </Dialog>
  )
}
