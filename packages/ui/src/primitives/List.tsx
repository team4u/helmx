import * as React from 'react'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import { useRovingListProps } from './use-roving-list-props.js'

export type ListDensity = 'default' | 'compact'
export type ListRowTone = 'default' | 'warn' | 'danger'

export interface ListProps extends React.ComponentPropsWithoutRef<'div'> {
  density?: ListDensity
  label?: string
  keyboardNav?: boolean
}

export interface ListRowProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'title' | 'onSelect' | 'onClick'> {
  leading?: React.ReactNode
  title?: React.ReactNode
  meta?: React.ReactNode
  description?: React.ReactNode
  trailing?: React.ReactNode
  status?: React.ReactNode
  actions?: React.ReactNode
  selected?: boolean
  tone?: ListRowTone
  disabled?: boolean
  interactive?: boolean
  onSelect?: (event: React.MouseEvent<HTMLElement>) => void
  'aria-label'?: string
  children?: React.ReactNode
}

const LIST_ROW_ACTION_SELECTOR = [
  '.helmx-list-row-trailing',
  '.helmx-list-row-actions',
]
  .flatMap((slot) => ['button', 'a[href]', '[role="switch"]', '[role="checkbox"]', '[role="combobox"]'].map((el) => `${slot} ${el}`))
  .join(', ')

const LIST_ROW_TONE_CLASS: Record<ListRowTone, string | undefined> = {
  default: undefined,
  warn: 'helmx-list-row-warn',
  danger: 'helmx-list-row-danger',
}

export const List = React.forwardRef<HTMLDivElement, ListProps>(function List(
  { density = 'default', label, keyboardNav = true, 'aria-label': ariaLabel, role = 'list', className, onKeyDown, onFocusCapture, children, ...rest },
  ref,
) {
  const navProps = useRovingListProps(ref, { onKeyDown, onFocusCapture }, {
    itemSelector: '.helmx-list-row-trigger',
    rowSelector: '.helmx-list-row',
    rowActionSelector: LIST_ROW_ACTION_SELECTOR,
    orientation: 'vertical',
    enabled: keyboardNav,
  })
  return (
    <div
      {...navProps}
      role={role}
      aria-label={ariaLabel ?? label}
      className={joinClass('helmx-list', density === 'compact' ? 'helmx-list-compact' : undefined, className)}
      {...rest}
    >
      {children}
    </div>
  )
})

export const ListRow = React.forwardRef<HTMLDivElement, ListRowProps>(function ListRow(
  {
    leading,
    title,
    meta,
    description,
    trailing,
    status,
    actions,
    selected = false,
    tone = 'default',
    disabled = false,
    interactive,
    onSelect,
    'aria-label': ariaLabel,
    role = 'listitem',
    className,
    children,
    ...rest
  },
  ref,
) {
  const isInteractive = (interactive ?? onSelect !== undefined) && onSelect !== undefined
  const hasLeading = hasRenderable(leading)
  const hasTitle = hasRenderable(title)
  const hasMeta = hasRenderable(meta)
  const hasDescription = hasRenderable(description)
  const colClass =
    hasMeta && hasDescription ? 'helmx-list-row-cols-3' : hasMeta || hasDescription ? 'helmx-list-row-cols-2' : 'helmx-list-row-cols-1'

  const mainContent = (
    <>
      {(hasLeading || hasTitle) ? (
        <span className="helmx-list-row-primary">
          {hasLeading ? <span className="helmx-list-row-leading">{leading}</span> : null}
          {hasTitle ? <span className="helmx-list-row-title">{title}</span> : null}
        </span>
      ) : null}
      {hasMeta ? <span className="helmx-list-row-meta">{meta}</span> : null}
      {hasDescription ? (
        <span className="helmx-list-row-desc" title={typeof description === 'string' ? description : undefined}>{description}</span>
      ) : null}
    </>
  )

  return (
    <div
      ref={ref}
      role={role}
      className={joinClass(
        'helmx-list-row',
        isInteractive ? 'helmx-list-row-interactive' : undefined,
        selected ? 'is-selected' : undefined,
        disabled ? 'is-disabled' : undefined,
        LIST_ROW_TONE_CLASS[tone],
        className,
      )}
      onClick={isInteractive ? (e) => { if (!disabled && shouldTriggerSurfaceClick(e)) onSelect(e) } : undefined}
      {...rest}
    >
      <div className="helmx-list-row-line">
        {isInteractive ? (
          <button
            type="button"
            className={joinClass('helmx-list-row-trigger', colClass)}
            disabled={disabled}
            aria-pressed={selected}
            aria-label={ariaLabel}
            onClick={(e) => { e.stopPropagation(); if (!disabled) onSelect(e) }}
          >
            {mainContent}
          </button>
        ) : (
          <div className={joinClass('helmx-list-row-static', colClass)}>{mainContent}</div>
        )}
        {hasRenderable(trailing) ? <div className="helmx-list-row-trailing" onClick={(e) => e.stopPropagation()}>{trailing}</div> : null}
        {hasRenderable(status) ? <div className="helmx-list-row-status">{status}</div> : null}
        {hasRenderable(actions) ? <div className="helmx-list-row-actions" onClick={(e) => e.stopPropagation()}>{actions}</div> : null}
      </div>
      {hasRenderable(children) ? <div className="helmx-list-row-extra">{children}</div> : null}
    </div>
  )
})
