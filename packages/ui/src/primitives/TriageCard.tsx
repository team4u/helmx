import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { assignRef, hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { isSplitOpenKey } from './navigation-gestures.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import { TRIAGE_CARD_ACTION_SELECTOR, TRIAGE_CARD_SELECTOR, TRIAGE_CARD_TRIGGER_SELECTOR } from './triage-card-selectors.js'
import { useArrowItemNavigation } from './use-arrow-item-navigation.js'

export type TriageCardTone = 'default' | 'running' | 'attention' | 'danger'

type DataAttributes = { [key: `data-${string}`]: string | number | boolean | undefined }

export interface TriageCardGridProps extends React.ComponentPropsWithoutRef<'div'> {
  keyboardNav?: boolean
  itemSelector?: string
  rowSelector?: string
  rowActionSelector?: string
}

export interface TriageCardProps extends Omit<React.ComponentPropsWithoutRef<'article'>, 'title'> {
  tone?: TriageCardTone
  quiet?: boolean
  selected?: boolean
  disabled?: boolean
  batchCheckbox?: React.ReactNode
  leading?: React.ReactNode
  title: React.ReactNode
  titleTitle?: string
  headLeading?: React.ReactNode
  status?: React.ReactNode
  actions?: React.ReactNode
  attention?: React.ReactNode
  attentionId?: string
  attentionProps?: Omit<React.ComponentPropsWithoutRef<'p'>, 'className' | 'children'> & DataAttributes
  subtitle?: React.ReactNode
  context?: React.ReactNode
  children?: React.ReactNode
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
  {
    keyboardNav = true,
    itemSelector = TRIAGE_CARD_TRIGGER_SELECTOR,
    rowSelector = TRIAGE_CARD_SELECTOR,
    rowActionSelector = TRIAGE_CARD_ACTION_SELECTOR,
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
    orientation: 'grid',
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
      className={joinClass('helmx-triage-grid', className)}
      onKeyDown={(e) => { onKeyDown?.(e); nav.onKeyDown(e) }}
      onFocusCapture={(e) => { onFocusCapture?.(e); nav.onFocusCapture(e) }}
      {...rest}
    >
      {children}
    </div>
  )
})

export const TriageCard = React.forwardRef<HTMLElement, TriageCardProps>(function TriageCard(
  {
    tone = 'default',
    quiet = false,
    selected = false,
    disabled = false,
    batchCheckbox,
    leading,
    title,
    titleTitle,
    headLeading,
    status,
    actions,
    attention,
    attentionId,
    attentionProps,
    subtitle,
    context,
    children,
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
    attentionClassName,
    subtitleClassName,
    contextClassName,
    onClick,
    ...rest
  },
  ref,
) {
  const hasHeadLeading = hasRenderable(headLeading)
  const hasStatus = hasRenderable(status)
  const hasActions = hasRenderable(actions)
  const hasAttention = hasRenderable(attention)
  const triggerDisabled = disabled || triggerProps?.disabled === true
  const resolvedAttentionId = attentionProps?.id ?? attentionId
  const {
    onClick: triggerOnClick,
    onKeyDown: triggerOnKeyDown,
    title: triggerPropTitle,
    'aria-describedby': triggerAriaDescribedBy,
    disabled: _ignoredTriggerDisabled,
    ...restTriggerProps
  } = triggerProps ?? {}
  const { onClick: actionsOnClick, ...restActionsProps } = actionsProps ?? {}
  const { id: _ignoredAttentionId, ...restAttentionProps } = attentionProps ?? {}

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
        if (!disabled && !triggerDisabled && onActivate !== undefined && shouldTriggerSurfaceClick(event)) onActivate()
      }}
      {...rest}
    >
      <div className={joinClass('helmx-triage-card-head', headClassName)}>
        {hasRenderable(batchCheckbox) ? batchCheckbox : null}
        <button
          type="button"
          {...restTriggerProps}
          className={joinClass('helmx-triage-card-open', triggerClassName)}
          title={triggerPropTitle ?? titleTitle}
          aria-describedby={triggerAriaDescribedBy ?? (hasAttention ? resolvedAttentionId : undefined)}
          disabled={triggerDisabled}
          onClick={(event) => {
            event.stopPropagation()
            triggerOnClick?.(event)
            if (!event.defaultPrevented && !triggerDisabled && onActivate !== undefined) onActivate()
          }}
          onKeyDown={(event) => {
            triggerOnKeyDown?.(event)
            if (event.defaultPrevented || triggerDisabled || onSplitOpen === undefined || !isSplitOpenKey(event)) return
            event.preventDefault()
            event.stopPropagation()
            onSplitOpen()
          }}
        >
          {leading}
          <span className={joinClass('helmx-triage-card-title', titleClassName)}>{title}</span>
        </button>
        {(hasHeadLeading || hasStatus || hasActions) ? (
          <div
            className={joinClass(
              'helmx-triage-card-head-meta',
              !hasHeadLeading && !hasStatus && hasActions ? 'helmx-triage-card-head-meta-actions-only' : undefined,
              headMetaClassName,
            )}
          >
            {headLeading}
            {hasStatus ? <span className={joinClass('helmx-triage-card-status-slot', statusSlotClassName)}>{status}</span> : null}
            {hasActions ? (
              <div
                {...restActionsProps}
                className={joinClass('helmx-triage-card-actions', actionsClassName)}
                onClick={(e) => { e.stopPropagation(); actionsOnClick?.(e) }}
              >
                {actions}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {hasAttention ? (
        <p {...restAttentionProps} id={resolvedAttentionId} className={joinClass('helmx-triage-card-attention', attentionClassName)}>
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
        aria-label={ariaLabel}
        onClick={(e) => { e.stopPropagation(); onClick(e) }}
      >
        {inner}
      </button>
    )
  }
  return <span className={joinClass('helmx-triage-project', className)} title={title}>{inner}</span>
}
