/**
 * Presentational skeleton shared by the centered modal surfaces of this
 * package: `ModalDialog` (over the Radix `Dialog` family) and `ConfirmDialog`
 * (over the Radix `AlertDialog` family) both render this one structure over the
 * canonical `.helmx-modal*` CSS vocabulary — header (icon + title/titleExtra +
 * optional description + headerActions + close), scrollable body (or flush
 * body) and optional footer.
 *
 * The caller owns the Radix surface plus the Radix title / description
 * primitives and every dismiss affordance, so WAI-ARIA semantics
 * (`role="dialog"` vs `role="alertdialog"`) and close gating stay with the
 * caller and the two surfaces can never drift apart visually.
 *
 * This file only exports components and TS types (Fast Refresh friendly).
 */
import type { ReactNode } from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'

export interface ModalShellProps {
  /** Title node; callers wrap their own Radix title primitive with `.helmx-modal-title`. */
  title: ReactNode
  /** Optional leading icon in the header: HelmxIcon name string or custom ReactNode. */
  icon?: string | ReactNode
  /** Optional inline extras right of the title (badges, version tags, status pills). */
  titleExtra?: ReactNode
  /** Optional muted subtitle under the title; callers wrap their own Radix description primitive with `.helmx-modal-desc`. */
  description?: ReactNode
  /** Optional actions rendered on the right of the header before window controls and close button. */
  headerActions?: ReactNode
  /** Optional window-level controls (minimize, dock, fullscreen) rendered before the close button. */
  windowControls?: ReactNode
  /** Optional close affordance at the end of the header actions; omit when the surface owns its own dismiss buttons (ConfirmDialog cancel / confirm). */
  close?: ReactNode
  /** Optional secondary toolbar rendered directly below the header and above the body. */
  toolbar?: ReactNode
  /** Remove default body padding/scroll so full-bleed viewers or custom lists control their own scroll region. */
  flushBody?: boolean
  /** Extra class name appended to `.helmx-modal-body`. */
  bodyClassName?: string
  /** Optional footer action bar; omit to render no footer. */
  footer?: ReactNode
  /** Body content; non-renderable children (`null` / `undefined` / boolean) omit the body region entirely. */
  children?: ReactNode
}

function hasRenderable(node: ReactNode): boolean {
  return node !== undefined && node !== null && typeof node !== 'boolean'
}

export function ModalShell({
  title,
  icon,
  titleExtra,
  description,
  headerActions,
  windowControls,
  close,
  toolbar,
  flushBody = false,
  bodyClassName,
  footer,
  children,
}: ModalShellProps): ReactNode {
  const renderedIcon =
    typeof icon === 'string'
      ? icon !== ''
        ? <HelmxIcon name={icon} size={15} />
        : null
      : hasRenderable(icon)
        ? icon
        : null
  const hasDescription = hasRenderable(description)
  const hasHeaderTools = hasRenderable(headerActions)
  const hasHeaderChrome = hasRenderable(windowControls) || hasRenderable(close)
  const hasToolbar = hasRenderable(toolbar)
  const hasBody = hasRenderable(children)
  const hasFooter = hasRenderable(footer)

  return (
    <>
      <div
        className={joinClass(
          'helmx-modal-header',
          hasDescription ? 'helmx-modal-header-has-desc' : undefined,
          hasHeaderTools ? 'helmx-modal-header-has-tools' : undefined,
          hasHeaderChrome ? 'helmx-modal-header-has-actions' : undefined,
        )}
      >
        <div className="helmx-modal-header-main">
          {renderedIcon !== null && (
            <span className="helmx-modal-icon" aria-hidden="true">
              {renderedIcon}
            </span>
          )}
          <div className="helmx-modal-title-col">
            <div className="helmx-modal-title-row">
              {title}
              {titleExtra}
            </div>
            {hasDescription && description}
          </div>
        </div>
        {hasHeaderTools && <div className="helmx-modal-header-tools">{headerActions}</div>}
        {hasHeaderChrome && (
          <div className="helmx-modal-header-actions">
            {windowControls}
            {close}
          </div>
        )}
      </div>
      {hasToolbar && <div className="helmx-modal-toolbar">{toolbar}</div>}
      {hasBody && (
        <div className={joinClass('helmx-modal-body', flushBody ? 'helmx-modal-body-flush' : undefined, bodyClassName)}>
          {children}
        </div>
      )}
      {hasFooter && <div className="helmx-modal-footer">{footer}</div>}
    </>
  )
}
