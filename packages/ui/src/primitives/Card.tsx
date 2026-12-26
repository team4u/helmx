import * as React from 'react'
import type { ToolViewDetail } from '@helmx/protocol/browser'
import { HelmxIcon } from '../icons.js'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { useRovingListProps } from './use-roving-list-props.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'

export type CardVariant = 'elevated' | 'subtle'
export type CardTone = 'default' | 'warn' | 'danger'
export type CardGridMinWidth = 'sm' | 'md' | 'lg'
export type CardGridGap = 'sm' | 'md' | 'lg'

export interface CardSurfaceProps extends React.ComponentPropsWithoutRef<'div'> {
  actions?: React.ReactNode
}

/** Keep untitled content full-width. Touch tools follow it, pointer tools appear on hover or focus. */
export function CardSurface({ actions, children, className, ...rest }: CardSurfaceProps) {
  return (
    <div {...rest} className={joinClass('helmx-card-surface', className)}>
      {children}
      {hasRenderable(actions) && <div className="helmx-card-surface-actions">{actions}</div>}
    </div>
  )
}

export interface ActionCardProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'title' | 'children'> {
  title: string
  icon?: string
  description?: React.ReactNode
  actions?: React.ReactNode
  trailing?: React.ReactNode
  /** An optional dialog trigger on the text, separate from the action buttons. */
  detail?: ToolViewDetail
  /** Keep actions alongside the title even in narrow containers. */
  compact?: boolean
}

/** Keep one short action beside the title. Extra content gets the full text column. */
export function ActionCard({ title, icon, description, detail, actions, trailing, compact, className, ...rest }: ActionCardProps) {
  const described = hasRenderable(description)
  const inline = compact ?? !described
  const controls = hasRenderable(actions) && <div className="helmx-action-card-actions">{actions}</div>
  const text = <>
    <span className="helmx-action-card-title">{title}</span>
    {described && <span className="helmx-action-card-description">{description}</span>}
  </>
  return <div {...rest} className={joinClass('helmx-action-card', className)} data-compact={inline || undefined}>
    {icon && <span className="helmx-action-card-icon" aria-hidden="true"><HelmxIcon name={icon} size={15} /></span>}
    <div className="helmx-action-card-content">
      {detail ? <button type="button" className="helmx-action-card-text" title={detail.label} aria-haspopup="dialog" onClick={event => {
        event.currentTarget.focus({ preventScroll: true })
        detail.onOpen(event.currentTarget)
      }}>{text}</button> : <div className="helmx-action-card-text">{text}</div>}
      {!inline && controls}
    </div>
    {inline && controls}
    {trailing}
  </div>
}

export interface CardProps extends Omit<React.ComponentPropsWithoutRef<'section'>, 'title'> {
  variant?: CardVariant
  tone?: CardTone
  title?: React.ReactNode
  subtitle?: React.ReactNode
  actions?: React.ReactNode
  footer?: React.ReactNode
}

export interface SelectCardProps extends Omit<React.ComponentPropsWithoutRef<'article'>, 'title' | 'onSelect' | 'onClick'> {
  title: React.ReactNode
  icon?: string | React.ReactNode
  badges?: React.ReactNode
  status?: React.ReactNode
  subtitle?: React.ReactNode
  description?: React.ReactNode
  actions?: React.ReactNode
  footer?: React.ReactNode
  selected?: boolean
  tone?: CardTone
  disabled?: boolean
  onSelect: () => void
  'aria-label'?: string
}

export interface CardGridProps extends React.ComponentPropsWithoutRef<'div'> {
  minWidth?: CardGridMinWidth
  gap?: CardGridGap
  keyboardNav?: boolean
}

const SELECT_CARD_ACTION_SELECTOR =
  '.helmx-card-actions button, .helmx-card-actions a[href], .helmx-card-footer button, .helmx-card-footer a[href]'
const CARD_VARIANT_CLASS: Record<CardVariant, string> = { elevated: 'helmx-card', subtle: 'helmx-card helmx-card-subtle' }
const CARD_TONE_CLASS: Record<CardTone, string | undefined> = { default: undefined, warn: 'helmx-card-warn', danger: 'helmx-card-danger' }
const SELECT_CARD_TONE_CLASS: Record<CardTone, string | undefined> = { default: undefined, warn: 'helmx-select-card-warn', danger: 'helmx-select-card-danger' }
const CARD_GRID_MIN_WIDTH_CLASS: Record<CardGridMinWidth, string> = { sm: 'helmx-card-grid-sm', md: 'helmx-card-grid-md', lg: 'helmx-card-grid-lg' }
const CARD_GRID_GAP_CLASS: Record<CardGridGap, string> = { sm: 'helmx-card-grid-gap-sm', md: 'helmx-card-grid-gap-md', lg: 'helmx-card-grid-gap-lg' }

export const Card = React.forwardRef<HTMLElement, CardProps>(function Card(
  { variant = 'elevated', tone = 'default', title, subtitle, actions, footer, className, children, 'aria-label': ariaLabel, 'aria-labelledby': ariaLabelledBy, ...rest },
  ref,
) {
  const titleId = React.useId()
  const hasTitle = hasRenderable(title)
  const hasSubtitle = hasRenderable(subtitle)
  const hasActions = hasRenderable(actions)
  return (
    <section
      ref={ref}
      className={joinClass(CARD_VARIANT_CLASS[variant], CARD_TONE_CLASS[tone], className)}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel === undefined && ariaLabelledBy === undefined && hasTitle ? titleId : ariaLabelledBy}
      {...rest}
    >
      {(hasTitle || hasSubtitle || hasActions) ? (
        <div className="helmx-card-header">
          {(hasTitle || hasSubtitle) ? (
            <div className="helmx-card-heading">
              {hasTitle ? <h3 id={titleId} className="helmx-card-title">{title}</h3> : null}
              {hasSubtitle ? <div className="helmx-card-subtitle">{subtitle}</div> : null}
            </div>
          ) : null}
          {hasActions ? <div className="helmx-card-actions">{actions}</div> : null}
        </div>
      ) : null}
      {hasRenderable(children) ? <div className="helmx-card-body">{children}</div> : null}
      {hasRenderable(footer) ? <div className="helmx-card-footer">{footer}</div> : null}
    </section>
  )
})

export const SelectCard = React.forwardRef<HTMLElement, SelectCardProps>(function SelectCard(
  { title, icon, badges, status, subtitle, description, actions, footer, selected = false, tone = 'default', disabled = false, onSelect, className, children, 'aria-label': ariaLabel, ...rest },
  ref,
) {
  return (
    <article
      ref={ref}
      className={joinClass('helmx-select-card', selected ? 'is-selected' : undefined, disabled ? 'is-disabled' : undefined, SELECT_CARD_TONE_CLASS[tone], className)}
      onClick={(e) => { if (!disabled && shouldTriggerSurfaceClick(e)) onSelect() }}
      {...rest}
    >
      <div className="helmx-select-card-header">
        <button
          type="button"
          className="helmx-select-card-trigger"
          disabled={disabled}
          aria-pressed={selected}
          aria-label={ariaLabel}
          onClick={(e) => { e.stopPropagation(); if (!disabled) onSelect() }}
        >
          {hasRenderable(icon) ? (
            <span className="helmx-select-card-icon" aria-hidden="true">
              {typeof icon === 'string' ? <HelmxIcon name={icon} size={16} /> : icon}
            </span>
          ) : null}
          <span className="helmx-select-card-heading">
            <span className="helmx-select-card-title-row">
              <span className="helmx-card-title">{title}</span>
              {hasRenderable(badges) ? <span className="helmx-select-card-badges">{badges}</span> : null}
            </span>
            {hasRenderable(subtitle) ? <span className="helmx-card-subtitle">{subtitle}</span> : null}
          </span>
        </button>
        {hasRenderable(status) ? <span className="helmx-select-card-status">{status}</span> : null}
        {hasRenderable(actions) ? <div className="helmx-card-actions" onClick={(e) => e.stopPropagation()}>{actions}</div> : null}
      </div>
      {hasRenderable(description) ? <div className="helmx-select-card-desc">{description}</div> : null}
      {hasRenderable(children) ? <div className="helmx-card-body">{children}</div> : null}
      {hasRenderable(footer) ? <div className="helmx-card-footer">{footer}</div> : null}
    </article>
  )
})

export const CardGrid = React.forwardRef<HTMLDivElement, CardGridProps>(function CardGrid(
  { minWidth = 'md', gap = 'md', className, ...props },
  ref,
) {
  const navProps = useRovingListProps(ref, props, {
    itemSelector: '.helmx-select-card-trigger',
    rowSelector: '.helmx-select-card',
    rowActionSelector: SELECT_CARD_ACTION_SELECTOR,
    orientation: 'grid',
  })
  return (
    <div
      {...navProps}
      className={joinClass('helmx-card-grid', CARD_GRID_MIN_WIDTH_CLASS[minWidth], CARD_GRID_GAP_CLASS[gap], className)}
    />
  )
})
