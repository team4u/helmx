import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { RowHeader } from './RowHeader.js'
import { splitRowHeader, type DataAttributes, type RowHeaderProps } from './row-header-props.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import { useRovingListProps, type RovingListProps } from './use-roving-list-props.js'
import {
  WORKING_SET_ROW_ACTION_SELECTOR,
  WORKING_SET_ROW_SELECTOR,
  WORKING_SET_ROW_TRIGGER_SELECTOR,
} from './working-set-selectors.js'

export type WorkingSetListVariant = 'list' | 'sections'
export type WorkingSetActionBarProps = React.ComponentPropsWithoutRef<'div'>

export interface WorkingSetControlRowProps extends React.ComponentPropsWithoutRef<'div'> {
  start?: React.ReactNode
  actions?: React.ReactNode
  actionsClassName?: string
}

export interface WorkingSetGroupTriggerProps extends Omit<React.ComponentPropsWithoutRef<'button'>, 'type' | 'children'> {
  label: React.ReactNode
  labelClassName?: string
  chevronClassName?: string
}

export interface WorkingSetSectionProps extends Omit<React.ComponentPropsWithoutRef<'section'>, 'title'> {
  title: React.ReactNode
  open?: boolean
  onToggle?: () => void
  leading?: React.ReactNode
  badge?: React.ReactNode
  count?: React.ReactNode
  collapsedAttention?: React.ReactNode
  actions?: React.ReactNode
  monoTitle?: boolean
  collapsible?: boolean
  toggleId?: string
  toggleTitle?: string
  toggleProps?: Omit<React.ComponentPropsWithoutRef<'button'>, 'type' | 'className' | 'children' | 'id' | 'title'> & DataAttributes
  headClassName?: string
  toggleClassName?: string
  titleClassName?: string
  chevronClassName?: string
  countClassName?: string
  collapsedAttentionClassName?: string
  collapsedAttentionProps?: Omit<React.ComponentPropsWithoutRef<'span'>, 'className' | 'children'> & DataAttributes
  contentClassName?: string
}

export interface WorkingSetListProps extends RovingListProps {
  variant?: WorkingSetListVariant
}

export interface WorkingSetRowProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'title'>, RowHeaderProps {
  title?: React.ReactNode
  titleSlot?: React.ReactNode
  titleLeading?: React.ReactNode
  titleTrailing?: React.ReactNode
  leading?: React.ReactNode
  meta?: React.ReactNode
  metaTrailing?: React.ReactNode
  quiet?: boolean
  active?: boolean
  split?: boolean
  selected?: boolean
  located?: boolean
  renaming?: boolean
  onActivate?: () => void
  metaClassName?: string
  metaTextClassName?: string
  metaTrailingClassName?: string
}

export const WorkingSetActionBar = React.forwardRef<HTMLDivElement, WorkingSetActionBarProps>(
  function WorkingSetActionBar({ className, children, ...rest }, ref) {
    return <div ref={ref} className={joinClass('helmx-working-set-actions', className)} {...rest}>{children}</div>
  },
)

export const WorkingSetControlRow = React.forwardRef<HTMLDivElement, WorkingSetControlRowProps>(
  function WorkingSetControlRow({ start, actions, className, actionsClassName, ...rest }, ref) {
    return (
      <div ref={ref} className={joinClass('helmx-working-set-controls', className)} {...rest}>
        {start}
        {hasRenderable(actions) ? <div className={joinClass('helmx-working-set-controls-actions', actionsClassName)}>{actions}</div> : null}
      </div>
    )
  },
)

export const WorkingSetGroupTrigger = React.forwardRef<HTMLButtonElement, WorkingSetGroupTriggerProps>(
  function WorkingSetGroupTrigger({ label, className, labelClassName, chevronClassName, ...rest }, ref) {
    return (
      <button ref={ref} type="button" className={joinClass('helmx-working-set-group-btn', className)} {...rest}>
        <span className={joinClass('helmx-working-set-group-label', labelClassName)}>{label}</span>
        <HelmxIcon name="chevrons-up-down" size={12} className={joinClass('helmx-working-set-group-chevron', chevronClassName)} />
      </button>
    )
  },
)

export const WorkingSetSection = React.forwardRef<HTMLElement, WorkingSetSectionProps>(function WorkingSetSection(
  {
    title,
    open = true,
    onToggle,
    leading,
    badge,
    count,
    collapsedAttention,
    actions,
    monoTitle = false,
    collapsible = true,
    toggleId,
    toggleTitle,
    toggleProps,
    className,
    headClassName,
    toggleClassName,
    titleClassName,
    chevronClassName,
    countClassName,
    collapsedAttentionClassName,
    collapsedAttentionProps,
    contentClassName,
    children,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    ...rest
  },
  ref,
) {
  const { onClick: toggleOnClick, ...restToggleProps } = toggleProps ?? {}
  return (
    <section
      ref={ref}
      className={joinClass('helmx-working-set-section', className)}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel === undefined && ariaLabelledBy === undefined ? toggleId : ariaLabelledBy}
      {...rest}
    >
      <div className={joinClass('helmx-working-set-section-head', headClassName)}>
        <button
          id={toggleId}
          type="button"
          {...restToggleProps}
          className={joinClass('helmx-working-set-section-toggle', toggleClassName)}
          aria-expanded={collapsible ? open : restToggleProps['aria-expanded']}
          title={toggleTitle}
          onClick={(e) => { toggleOnClick?.(e); if (!e.defaultPrevented) onToggle?.() }}
        >
          {leading}
          <span className={joinClass('helmx-working-set-section-title', monoTitle ? 'mono' : undefined, titleClassName)}>{title}</span>
          {collapsible ? (
            <HelmxIcon name={open ? 'chevron-down' : 'chevron-right'} size={12} className={joinClass('helmx-working-set-section-chevron', chevronClassName)} />
          ) : null}
          {badge}
          {hasRenderable(count) ? <span className={joinClass('helmx-working-set-section-count tabular-nums', countClassName)}>{count}</span> : null}
          {!open && hasRenderable(collapsedAttention) ? (
            <span {...collapsedAttentionProps} className={joinClass('helmx-working-set-section-attention', collapsedAttentionClassName)}>
              {collapsedAttention}
            </span>
          ) : null}
        </button>
        {actions}
      </div>
      {open ? (contentClassName !== undefined ? <div className={contentClassName}>{children}</div> : children) : null}
    </section>
  )
})

export const WorkingSetList = React.forwardRef<HTMLDivElement, WorkingSetListProps>(function WorkingSetList(
  { variant = 'list', className, ...props }, ref,
) {
  const list = useRovingListProps(ref, props, {
    itemSelector: WORKING_SET_ROW_TRIGGER_SELECTOR,
    rowSelector: WORKING_SET_ROW_SELECTOR,
    rowActionSelector: WORKING_SET_ROW_ACTION_SELECTOR,
    orientation: 'vertical',
  })
  return <div {...list} className={joinClass('helmx-working-set-list', variant === 'sections' && 'helmx-working-set-sections', className)} />
})

export const WorkingSetRow = React.forwardRef<HTMLDivElement, WorkingSetRowProps>(function WorkingSetRow(
  {
    titleSlot, titleLeading, titleTrailing, leading, meta, metaTrailing, quiet = false, active = false, split = false,
    selected = false, located = false, renaming = false, onActivate, className, onClick,
    metaClassName, metaTextClassName, metaTrailingClassName,
    title,
    ...rowProps
  },
  ref,
) {
  const { header, rest } = splitRowHeader(rowProps)
  const { triggerProps } = header
  const hasMeta = hasRenderable(meta)
  const hasMetaTrailing = hasRenderable(metaTrailing)
  const canActivate = !renaming && triggerProps?.disabled !== true && onActivate !== undefined
  return (
    <div
      ref={ref}
      className={joinClass(
        'helmx-working-set-row',
        quiet ? 'helmx-working-set-row-quiet' : undefined,
        hasRenderable(leading) ? 'helmx-working-set-row-has-leading' : undefined,
        active ? 'is-active' : undefined,
        split ? 'is-split' : undefined,
        selected ? 'is-selected' : undefined,
        located ? 'is-located' : undefined,
        renaming ? 'is-renaming' : undefined,
        className,
      )}
      onClick={(e) => {
        onClick?.(e)
        if (canActivate && shouldTriggerSurfaceClick(e)) onActivate()
      }}
      {...rest}
    >
      <RowHeader
        {...header}
        prefix="helmx-working-set-row"
        beforeTrigger={leading}
        afterTrigger={titleTrailing}
        titleSlot={titleSlot}
        titleLeading={titleLeading}
        title={title}
        onSplitOpen={renaming ? undefined : header.onSplitOpen}
        triggerProps={{
          'aria-current': active ? 'page' : undefined,
          ...triggerProps,
          onClick: (event) => {
            triggerProps?.onClick?.(event)
            if (!canActivate || event.defaultPrevented) return
            event.stopPropagation()
            onActivate()
          },
        }}
      />
      {(hasMeta || hasMetaTrailing) ? (
        <div className={joinClass('helmx-working-set-row-meta', metaClassName)}>
          {hasMeta ? <div className={joinClass('helmx-working-set-row-meta-text', metaTextClassName)}>{meta}</div> : null}
          {hasMetaTrailing ? <div className={joinClass('helmx-working-set-row-meta-trailing', metaTrailingClassName)}>{metaTrailing}</div> : null}
        </div>
      ) : null}
    </div>
  )
})
