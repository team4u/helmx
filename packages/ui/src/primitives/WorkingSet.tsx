import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { assignRef, hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { isSplitOpenKey } from './navigation-gestures.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import { useArrowItemNavigation } from './use-arrow-item-navigation.js'
import {
  WORKING_SET_ROW_ACTION_SELECTOR,
  WORKING_SET_ROW_SELECTOR,
  WORKING_SET_ROW_TRIGGER_SELECTOR,
} from './working-set-selectors.js'

export type WorkingSetListVariant = 'list' | 'sections'
type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }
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

export interface WorkingSetListProps extends React.ComponentPropsWithoutRef<'div'> {
  variant?: WorkingSetListVariant
  keyboardNav?: boolean
  itemSelector?: string
  rowSelector?: string
  rowActionSelector?: string
}

export interface WorkingSetRowProps extends Omit<React.ComponentPropsWithoutRef<'div'>, 'title'> {
  title?: React.ReactNode
  titleSlot?: React.ReactNode
  titleLeading?: React.ReactNode
  leading?: React.ReactNode
  headLeading?: React.ReactNode
  status?: React.ReactNode
  actions?: React.ReactNode
  meta?: React.ReactNode
  metaTrailing?: React.ReactNode
  quiet?: boolean
  active?: boolean
  split?: boolean
  selected?: boolean
  located?: boolean
  renaming?: boolean
  titleTitle?: string
  onActivate?: () => void
  onSplitOpen?: () => void
  headClassName?: string
  triggerClassName?: string
  triggerProps?: Omit<React.ComponentPropsWithoutRef<'button'>, 'type' | 'className' | 'children'> & DataAttributes
  titleClassName?: string
  headMetaClassName?: string
  statusSlotClassName?: string
  actionsClassName?: string
  actionsProps?: Omit<React.ComponentPropsWithoutRef<'div'>, 'className' | 'children'> & DataAttributes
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
  {
    variant = 'list',
    keyboardNav = true,
    itemSelector = WORKING_SET_ROW_TRIGGER_SELECTOR,
    rowSelector = WORKING_SET_ROW_SELECTOR,
    rowActionSelector = WORKING_SET_ROW_ACTION_SELECTOR,
    className,
    onKeyDown,
    onFocusCapture,
    children,
    ...rest
  },
  ref,
) {
  const nav = useArrowItemNavigation<HTMLDivElement>({
    itemSelector,
    rowSelector,
    rowActionSelector,
    orientation: 'vertical',
    roving: true,
    enabled: keyboardNav,
  })
  const mergedRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      ;(nav.containerRef as React.MutableRefObject<HTMLDivElement | null>).current = node
      assignRef(ref, node)
    },
    [nav.containerRef, ref],
  )
  return (
    <div
      ref={mergedRef}
      className={joinClass('helmx-working-set-list', variant === 'sections' ? 'helmx-working-set-sections' : undefined, className)}
      onKeyDown={(e) => { onKeyDown?.(e); nav.onKeyDown(e) }}
      onFocusCapture={(e) => { onFocusCapture?.(e); nav.onFocusCapture(e) }}
      {...rest}
    >
      {children}
    </div>
  )
})

export const WorkingSetRow = React.forwardRef<HTMLDivElement, WorkingSetRowProps>(function WorkingSetRow(
  {
    title,
    titleSlot,
    titleLeading,
    leading,
    headLeading,
    status,
    actions,
    meta,
    metaTrailing,
    quiet = false,
    active = false,
    split = false,
    selected = false,
    located = false,
    renaming = false,
    titleTitle,
    onActivate,
    onSplitOpen,
    className,
    headClassName,
    triggerClassName,
    triggerProps,
    titleClassName,
    headMetaClassName,
    statusSlotClassName,
    actionsClassName,
    actionsProps,
    metaClassName,
    metaTextClassName,
    metaTrailingClassName,
    onClick,
    ...rest
  },
  ref,
) {
  const hasLeading = hasRenderable(leading)
  const hasHeadLeading = hasRenderable(headLeading)
  const hasStatus = hasRenderable(status)
  const hasActions = hasRenderable(actions)
  const hasMeta = hasRenderable(meta)
  const hasMetaTrailing = hasRenderable(metaTrailing)

  const {
    onClick: triggerOnClick,
    onKeyDown: triggerOnKeyDown,
    title: triggerPropTitle,
    'aria-current': triggerAriaCurrent,
    ...restTriggerProps
  } = triggerProps ?? {}
  const resolvedAriaCurrent =
    triggerProps !== undefined && 'aria-current' in triggerProps ? triggerAriaCurrent : active ? ('page' as const) : undefined
  const { onClick: actionsOnClick, ...restActionsProps } = actionsProps ?? {}

  return (
    <div
      ref={ref}
      className={joinClass(
        'helmx-working-set-row',
        quiet ? 'helmx-working-set-row-quiet' : undefined,
        hasLeading ? 'helmx-working-set-row-has-leading' : undefined,
        active ? 'is-active' : undefined,
        split ? 'is-split' : undefined,
        selected ? 'is-selected' : undefined,
        located ? 'is-located' : undefined,
        renaming ? 'is-renaming' : undefined,
        className,
      )}
      onClick={(e) => {
        onClick?.(e)
        if (onActivate !== undefined && !renaming && triggerProps?.disabled !== true && shouldTriggerSurfaceClick(e)) onActivate()
      }}
      {...rest}
    >
      <div className={joinClass('helmx-working-set-row-head', headClassName)}>
        {hasLeading ? leading : null}
        {hasRenderable(titleSlot) ? (
          titleSlot
        ) : (
          <button
            type="button"
            {...restTriggerProps}
            className={joinClass('helmx-working-set-row-open', triggerClassName)}
            title={triggerPropTitle ?? titleTitle}
            aria-current={resolvedAriaCurrent}
            onClick={(e) => {
              triggerOnClick?.(e)
              if (onActivate === undefined || e.defaultPrevented || renaming || triggerProps?.disabled === true) return
              e.stopPropagation()
              onActivate()
            }}
            onKeyDown={(e) => {
              triggerOnKeyDown?.(e)
              if (onSplitOpen === undefined || e.defaultPrevented || renaming || triggerProps?.disabled === true || !isSplitOpenKey(e)) return
              e.preventDefault()
              e.stopPropagation()
              onSplitOpen()
            }}
          >
            {titleLeading}
            <span className={joinClass('helmx-working-set-row-title', titleClassName)}>{title}</span>
          </button>
        )}
        {(hasHeadLeading || hasStatus || hasActions) ? (
          <div
            className={joinClass(
              'helmx-working-set-row-head-meta',
              !hasHeadLeading && !hasStatus && hasActions ? 'helmx-working-set-row-head-meta-actions-only' : undefined,
              headMetaClassName,
            )}
          >
            {headLeading}
            {hasStatus ? <span className={joinClass('helmx-working-set-row-status-slot', statusSlotClassName)}>{status}</span> : null}
            {hasActions ? (
              <div
                {...restActionsProps}
                className={joinClass('helmx-working-set-row-actions', actionsClassName)}
                onClick={(e) => { e.stopPropagation(); actionsOnClick?.(e) }}
              >
                {actions}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {(hasMeta || hasMetaTrailing) ? (
        <div className={joinClass('helmx-working-set-row-meta', metaClassName)}>
          {hasMeta ? <div className={joinClass('helmx-working-set-row-meta-text', metaTextClassName)}>{meta}</div> : null}
          {hasMetaTrailing ? <div className={joinClass('helmx-working-set-row-meta-trailing', metaTrailingClassName)}>{metaTrailing}</div> : null}
        </div>
      ) : null}
    </div>
  )
})
