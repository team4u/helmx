import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { RowHeader } from './RowHeader.js'
import { splitRowHeader, type DataAttributes, type RowHeaderProps } from './row-header-props.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import { TRIAGE_CARD_ACTION_SELECTOR, TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR } from './triage-card-selectors.js'
import { useRovingListProps, type RovingListProps } from './use-roving-list-props.js'

export type TriageCardTone = 'default' | 'running' | 'attention' | 'danger'


export interface TriageCardGridProps extends RovingListProps {}

export interface TriageCardProps extends Omit<React.ComponentPropsWithoutRef<'article'>, 'title'>, RowHeaderProps {
  tone?: TriageCardTone
  quiet?: boolean
  selected?: boolean
  disabled?: boolean
  batchCheckbox?: React.ReactNode
  leading?: React.ReactNode
  title: React.ReactNode
  titleTrailing?: React.ReactNode
  attention?: React.ReactNode
  attentionId?: string
  attentionProps?: Omit<React.ComponentPropsWithoutRef<'p'>, 'className' | 'children'> & DataAttributes
  subtitle?: React.ReactNode
  context?: React.ReactNode
  children?: React.ReactNode
  onActivate?: (event: React.MouseEvent<HTMLElement>) => void
  attentionClassName?: string
  subtitleClassName?: string
  contextClassName?: string
}

export interface TriageProjectPillProps {
  label: React.ReactNode
  title?: string
  'aria-label'?: string
  icon?: string | React.ReactNode
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
  mono?: boolean
  tabIndex?: number
  className?: string
  labelClassName?: string
}

const TRIAGE_CARD_TONE_CLASS: Record<TriageCardTone, string | undefined> = {
  default: undefined,
  running: 'helmx-triage-card-running',
  attention: 'helmx-triage-card-attention',
  danger: 'helmx-triage-card-danger',
}

export const TriageCardGrid = React.forwardRef<HTMLDivElement, TriageCardGridProps>(function TriageCardGrid(
  { className, ...props }, ref,
) {
  const list = useRovingListProps(ref, props, {
    itemSelector: TRIAGE_CARD_TRIGGER_SELECTOR,
    rowSelector: TRIAGE_CARD_SELECTOR,
    rowActionSelector: TRIAGE_CARD_ACTION_SELECTOR,
    orientation: 'grid',
  })
  return <div {...list} className={joinClass('helmx-triage-grid', className)} />
})

export const TriageCard = React.forwardRef<HTMLElement, TriageCardProps>(function TriageCard(
  {
    tone = 'default', quiet = false, selected = false, disabled = false, batchCheckbox, leading,
    attention, attentionId, attentionProps, attentionClassName, subtitle, subtitleClassName,
    context, contextClassName, children, className, onActivate, onClick,
    title, titleTrailing,
    ...rowProps
  },
  ref,
) {
  const { header, rest } = splitRowHeader(rowProps)
  const { triggerProps } = header
  const hasAttention = hasRenderable(attention)
  const triggerDisabled = disabled || triggerProps?.disabled === true
  const resolvedAttentionId = attentionProps?.id ?? attentionId
  return (
    <article
      ref={ref}
      className={joinClass(
        'helmx-triage-card',
        TRIAGE_CARD_TONE_CLASS[tone],
        quiet ? 'helmx-triage-card-quiet' : undefined,
        selected ? 'is-selected' : undefined,
        disabled ? 'is-disabled' : undefined,
        className,
      )}
      onClick={(event) => {
        onClick?.(event)
        if (!triggerDisabled && onActivate !== undefined && shouldTriggerSurfaceClick(event)) onActivate(event)
      }}
      {...rest}
    >
      <RowHeader
        {...header}
        prefix="helmx-triage-card"
        beforeTrigger={batchCheckbox}
        afterTrigger={titleTrailing}
        titleLeading={leading}
        title={title}
        triggerProps={{
          ...triggerProps,
          'aria-describedby': triggerProps?.['aria-describedby'] ?? (hasAttention ? resolvedAttentionId : undefined),
          disabled: triggerDisabled,
          onClick: (event) => {
            event.stopPropagation()
            triggerProps?.onClick?.(event)
            if (!event.defaultPrevented && !triggerDisabled) onActivate?.(event)
          },
        }}
      />
      {hasAttention ? (
        <p {...attentionProps} id={resolvedAttentionId} className={joinClass('helmx-triage-card-attention', attentionClassName)}>
          {attention}
        </p>
      ) : null}
      {hasRenderable(subtitle) ? <div className={joinClass('helmx-triage-card-sub', subtitleClassName)}>{subtitle}</div> : null}
      {hasRenderable(context) ? (
        <div className={joinClass('helmx-triage-card-context', contextClassName)} onClick={(e) => e.stopPropagation()}>
          {context}
        </div>
      ) : null}
      {children}
    </article>
  )
})

export function TriageProjectPill({
  label,
  title,
  'aria-label': ariaLabel,
  icon,
  onClick,
  mono = true,
  tabIndex,
  className,
  labelClassName,
}: TriageProjectPillProps): React.ReactNode {
  const inner = (
    <>
      {typeof icon === 'string' ? <HelmxIcon name={icon} size={11} /> : icon}
      <span className={joinClass('helmx-triage-project-label', mono ? 'mono' : undefined, labelClassName)}>{label}</span>
    </>
  )
  if (onClick !== undefined) {
    return (
      <button
        type="button"
        className={joinClass('helmx-triage-project', 'helmx-triage-project-interactive', className)}
        title={title}
        tabIndex={tabIndex}
        aria-label={ariaLabel}
        onClick={(e) => { e.stopPropagation(); onClick(e) }}
      >
        {inner}
      </button>
    )
  }
  return <span className={joinClass('helmx-triage-project', className)} title={title}>{inner}</span>
}
