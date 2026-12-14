/**
 * Shared Grouped Triage Stage primitives (`TriageCardGrid`, `TriageCard`, `TriageProjectPill`):
 * - Lightweight Quiet Surface triage card (`padding: 12px 14px`, `gap: 6px`, zero 32x32 icon box,
 *   zero heavy footer divider) shared by `ConversationOverview`, `TerminalOverviewStage`, and
 *   grouped triage plugin screens;
 * - Accessible sibling-slot click pattern: `<article>` delegates pointer clicks via
 *   `shouldTriggerSurfaceClick` (respecting text selections and interactive controls) while a
 *   dedicated `<button className="helmx-triage-card-open">` owns primary focus and keyboard
 *   activation (`Mod+Enter` split open);
 * - `TriageCardGrid` enables 4-way WAI-ARIA roving navigation by default (`keyboardNav = true`),
 *   and supports `keyboardNav={false}` when an outer grouped stage owns cross-section navigation.
 *
 * Exports only React components and TS types (Fast Refresh & SSR safe).
 */
import * as React from 'react'
import { HelmxIcon } from '../icons.js'
import { joinClass } from '../join-class.js'
import { isSplitOpenKey } from './navigation-gestures.js'
import { shouldTriggerSurfaceClick } from './primitive-helpers.js'
import {
  TRIAGE_CARD_ACTION_SELECTOR,
  TRIAGE_CARD_SELECTOR,
  TRIAGE_CARD_TRIGGER_SELECTOR,
} from './triage-card-selectors.js'
import { useArrowItemNavigation } from './use-arrow-item-navigation.js'

export type TriageCardTone = 'default' | 'running' | 'attention' | 'danger'

type DataAttributes = {
  [key: `data-${string}`]: string | number | boolean | undefined
}

export interface TriageCardGridProps extends React.ComponentPropsWithoutRef<'div'> {
  /**
   * Enable built-in 4-way roving arrow-key navigation across `TriageCard` triggers and
   * header actions (default `true`). Pass `false` when an outer grouped `<ScreenSection>`
   * container owns a single cross-section `useArrowItemNavigation`.
   */
  keyboardNav?: boolean
  /** Override the roved item selector (defaults to `TRIAGE_CARD_TRIGGER_SELECTOR`). */
  itemSelector?: string
  /** Override the card container selector for action roving (defaults to `TRIAGE_CARD_SELECTOR`). */
  rowSelector?: string
  /** Override the header action selector for action roving (defaults to `TRIAGE_CARD_ACTION_SELECTOR`). */
  rowActionSelector?: string
}

export interface TriageCardProps
  extends Omit<React.ComponentPropsWithoutRef<'article'>, 'title'> {
  /** Semantic border emphasis tone (default `'default'`). */
  tone?: TriageCardTone
  /** Quiet / recessed card surface with `font-weight: 500` title (default `false`: `font-weight: 600`). */
  quiet?: boolean
  /** Batch-selected highlight state. */
  selected?: boolean
  /** Disables card surface activation and the primary trigger button. */
  disabled?: boolean
  /** Optional leading batch checkbox rendered in the header before the primary trigger. */
  batchCheckbox?: React.ReactNode
  /** Optional inline leading identity rendered inside the primary trigger before `title` (e.g. `#12`). */
  leading?: React.ReactNode
  /** Primary card title rendered inside the main trigger button. */
  title: React.ReactNode
  /** Optional native `title` tooltip on the primary trigger button (overridden by `triggerProps.title`). */
  titleTitle?: string
  /** Optional non-interactive leading meta in the header right cluster before `status` (e.g. pin icon). */
  headLeading?: React.ReactNode
  /** Optional status indicator rendered inside a constant 22x20 slot (`14px` on touch). */
  status?: React.ReactNode
  /**
   * Optional hover/focus-revealed header actions (sibling of the main trigger button).
   * Overlays the right edge and hides `status` on `@media (hover: hover)`, and sits inline on touch.
   */
  actions?: React.ReactNode
  /** Optional 2-line clamped attention/error summary rendered below the header. */
  attention?: React.ReactNode
  /** Optional `id` stamped on the attention paragraph and auto-wired to `aria-describedby` when present. */
  attentionId?: string
  /** Optional passthrough props for the attention `<p>` element (e.g. `id`, `title`). */
  attentionProps?: Omit<React.ComponentPropsWithoutRef<'p'>, 'className' | 'children'> & DataAttributes
  /** Optional single-line muted metadata/subtitle row. */
  subtitle?: React.ReactNode
  /** Optional context / project pill row (clicks automatically stop propagation). */
  context?: React.ReactNode
  /** Optional supplementary card body (pending asks, inline actions, plugin slots, descendant chips). */
  children?: React.ReactNode
  /** Primary activation callback invoked by card surface click delegation or trigger click. */
  onActivate?: () => void
  /** Optional right-split open callback invoked on IME-guarded `Mod+Enter` from the primary trigger. */
  onSplitOpen?: () => void
  /** Semantic passthrough class on the header container `<div>`. */
  headClassName?: string
  /** Semantic passthrough class on the primary trigger `<button>`. */
  triggerClassName?: string
  /** Passthrough props on the primary trigger `<button>` (`title`, `aria-label`, `aria-pressed`, `aria-describedby`, `disabled`, `onKeyDown`, etc.). */
  triggerProps?: Omit<React.ComponentPropsWithoutRef<'button'>, 'type' | 'className' | 'children'> & DataAttributes
  /** Semantic passthrough class on the title `<span>`. */
  titleClassName?: string
  /** Semantic passthrough class on the header right meta cluster `<div>`. */
  headMetaClassName?: string
  /** Semantic passthrough class on the status slot `<span>`. */
  statusSlotClassName?: string
  /** Semantic passthrough class on the header actions wrapper `<div>`. */
  actionsClassName?: string
  /** Passthrough props on the header actions wrapper `<div>` (click propagation is always stopped). */
  actionsProps?: Omit<React.ComponentPropsWithoutRef<'div'>, 'className' | 'children'> & DataAttributes
  /** Semantic passthrough class on the attention `<p>`. */
  attentionClassName?: string
  /** Semantic passthrough class on the subtitle row `<div>`. */
  subtitleClassName?: string
  /** Semantic passthrough class on the context row `<div>`. */
  contextClassName?: string
}

export interface TriageProjectPillProps {
  /** Short project label text. */
  label: React.ReactNode
  /** Full path or tooltip title. */
  title?: string
  /** Accessible label when interactive. */
  'aria-label'?: string
  /** Optional leading icon (`HelmxIcon` name string or custom node; omit for text-only pill). */
  icon?: string | React.ReactNode
  /** Click handler; when provided renders a `<button type="button">` that stops propagation, otherwise a static `<span>`. */
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
  /** Apply monospace typography to the label (default `true`). */
  mono?: boolean
  /** Optional extra class on the outer pill element. */
  className?: string
  /** Optional extra class on the inner label `<span>`. */
  labelClassName?: string
}

const TRIAGE_CARD_TONE_CLASS: Record<TriageCardTone, string | undefined> = {
  default: undefined,
  running: 'helmx-triage-card-running',
  attention: 'helmx-triage-card-attention',
  danger: 'helmx-triage-card-danger',
}

function hasNode(node: React.ReactNode): boolean {
  return node !== undefined && node !== null && node !== false && node !== ''
}

function assignForwardedRef<T>(ref: React.ForwardedRef<T>, value: T | null): void {
  if (typeof ref === 'function') {
    ref(value)
  } else if (ref !== null) {
    ;(ref as React.MutableRefObject<T | null>).current = value
  }
}

export const TriageCardGrid = React.forwardRef<HTMLDivElement, TriageCardGridProps>(
  function TriageCardGrid(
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

    const assignRef = React.useCallback(
      (node: HTMLDivElement | null) => {
        ;(nav.containerRef as React.MutableRefObject<HTMLDivElement | null>).current = node
        assignForwardedRef(ref, node)
      },
      [nav.containerRef, ref],
    )

    return (
      <div
        ref={assignRef}
        className={joinClass('helmx-triage-grid', className)}
        onKeyDown={(event) => {
          onKeyDown?.(event)
          nav.onKeyDown(event)
        }}
        onFocusCapture={(event) => {
          onFocusCapture?.(event)
          nav.onFocusCapture(event)
        }}
        {...rest}
      >
        {children}
      </div>
    )
  },
)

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
  const hasBatchCheckbox = hasNode(batchCheckbox)
  const hasHeadLeading = hasNode(headLeading)
  const hasStatus = hasNode(status)
  const hasActions = hasNode(actions)
  const hasHeadMeta = hasHeadLeading || hasStatus || hasActions
  const actionsOnly = !hasHeadLeading && !hasStatus && hasActions
  const hasAttention = hasNode(attention)
  const hasSubtitle = hasNode(subtitle)
  const hasContext = hasNode(context)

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

  const handleArticleClick = (event: React.MouseEvent<HTMLElement>): void => {
    onClick?.(event)
    if (disabled || triggerDisabled || onActivate === undefined) return
    if (!shouldTriggerSurfaceClick(event)) return
    onActivate()
  }

  const handleTriggerClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation()
    triggerOnClick?.(event)
    if (event.defaultPrevented || triggerDisabled || onActivate === undefined) return
    onActivate()
  }

  const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
    triggerOnKeyDown?.(event)
    if (event.defaultPrevented || triggerDisabled || onSplitOpen === undefined) return
    if (!isSplitOpenKey(event)) return
    event.preventDefault()
    event.stopPropagation()
    onSplitOpen()
  }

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
      onClick={handleArticleClick}
      {...rest}
    >
      <div className={joinClass('helmx-triage-card-head', headClassName)}>
        {hasBatchCheckbox ? batchCheckbox : null}
        <button
          type="button"
          {...restTriggerProps}
          className={joinClass('helmx-triage-card-open', triggerClassName)}
          title={triggerPropTitle ?? titleTitle}
          aria-describedby={triggerAriaDescribedBy ?? (hasAttention ? resolvedAttentionId : undefined)}
          disabled={triggerDisabled}
          onClick={handleTriggerClick}
          onKeyDown={handleTriggerKeyDown}
        >
          {leading}
          <span className={joinClass('helmx-triage-card-title', titleClassName)}>{title}</span>
        </button>
        {hasHeadMeta ? (
          <div
            className={joinClass(
              'helmx-triage-card-head-meta',
              actionsOnly ? 'helmx-triage-card-head-meta-actions-only' : undefined,
              headMetaClassName,
            )}
          >
            {headLeading}
            {hasStatus ? (
              <span className={joinClass('helmx-triage-card-status-slot', statusSlotClassName)}>
                {status}
              </span>
            ) : null}
            {hasActions ? (
              <div
                {...restActionsProps}
                className={joinClass('helmx-triage-card-actions', actionsClassName)}
                onClick={(event) => {
                  event.stopPropagation()
                  actionsOnClick?.(event)
                }}
              >
                {actions}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {hasAttention ? (
        <p
          {...restAttentionProps}
          id={resolvedAttentionId}
          className={joinClass('helmx-triage-card-attention', attentionClassName)}
        >
          {attention}
        </p>
      ) : null}

      {hasSubtitle ? (
        <div className={joinClass('helmx-triage-card-sub', subtitleClassName)}>{subtitle}</div>
      ) : null}

      {hasContext ? (
        <div
          className={joinClass('helmx-triage-card-context', contextClassName)}
          onClick={(event) => event.stopPropagation()}
        >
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
  const iconNode =
    typeof icon === 'string' ? <HelmxIcon name={icon} size={11} /> : icon
  const inner = (
    <>
      {iconNode}
      <span className={joinClass('helmx-triage-project-label', mono ? 'mono' : undefined, labelClassName)}>
        {label}
      </span>
    </>
  )

  if (onClick !== undefined) {
    return (
      <button
        type="button"
        className={joinClass('helmx-triage-project', 'helmx-triage-project-interactive', className)}
        title={title}
        aria-label={ariaLabel}
        onClick={(event) => {
          event.stopPropagation()
          onClick(event)
        }}
      >
        {inner}
      </button>
    )
  }

  return (
    <span className={joinClass('helmx-triage-project', className)} title={title}>
      {inner}
    </span>
  )
}
