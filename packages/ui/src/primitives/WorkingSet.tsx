/**
 * Shared Working Set sidebar primitives (`WorkingSetActionBar`, `WorkingSetControlRow`,
 * `WorkingSetGroupTrigger`, `WorkingSetSection`, `WorkingSetList`, `WorkingSetRow`):
 * - Unified quiet sidebar object rhythm shared across host `SidebarConversationList`,
 *   `TerminalSidebar`, and plugin `<Screen sidebar>` working-set lists;
 * - Zero hardcoded outer padding (hosted `.sidebar-scroll` vs `.term-sidebar-popover`),
 *   zero hardcoded search/dropdown state, zero redundant leading icons on sections/rows;
 * - Single-stop WAI-ARIA roving navigation via `WorkingSetList` (caller `onKeyDown` runs
 *   before internal arrow nav so host tree/shortcut handlers compose cleanly);
 * - Exact `:has(.helmx-working-set-row-open:focus-visible)` focus-ring delegation.
 *
 * Exports only React components and TS types (Fast Refresh & SSR safe).
 */
import * as React from 'react'
import { HelmxIcon } from '../icons.js'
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

type DataAttributes = {
  [key: `data-${string}`]: string | number | boolean | undefined
}

export type WorkingSetActionBarProps = React.ComponentPropsWithoutRef<'div'>

export interface WorkingSetControlRowProps extends React.ComponentPropsWithoutRef<'div'> {
  /** Leading control slot (typically `<DropdownMenu>` wrapping `<WorkingSetGroupTrigger>`). */
  start?: React.ReactNode
  /** Trailing icon action buttons (locate, filter toggle, batch toggle). */
  actions?: React.ReactNode
  /** Semantic passthrough class on the trailing actions container. */
  actionsClassName?: string
}

export interface WorkingSetGroupTriggerProps
  extends Omit<React.ComponentPropsWithoutRef<'button'>, 'type' | 'children'> {
  /** Active group-by label text. */
  label: React.ReactNode
  /** Semantic passthrough class on the label `<span>` (e.g. `sidebar-group-by-label`). */
  labelClassName?: string
  /** Semantic passthrough class on the chevron icon. */
  chevronClassName?: string
}

export interface WorkingSetSectionProps
  extends Omit<React.ComponentPropsWithoutRef<'section'>, 'title'> {
  /** Section heading label text. */
  title: React.ReactNode
  /** Whether the collapsible section body is expanded (default `true`). */
  open?: boolean
  /** Callback invoked when the section toggle button is clicked. */
  onToggle?: () => void
  /**
   * Optional leading micro-icon rendered inside the toggle button before `title` (e.g. pin icon).
   * Omit by default to keep section headers free of redundant icons.
   */
  leading?: React.ReactNode
  /** Optional inline badge rendered inside the toggle button after the chevron (e.g. offline node badge). */
  badge?: React.ReactNode
  /** Optional right-aligned `tabular-nums` item count (omit/`undefined` to hide). */
  count?: React.ReactNode
  /** Optional attention indicator shown inside the toggle button after `count` while collapsed (`open === false`). */
  collapsedAttention?: React.ReactNode
  /** Optional sibling trailing actions rendered outside the toggle button (e.g. `+` create or batch group toggle). */
  actions?: React.ReactNode
  /** Render title in monospace font (e.g. remote node IDs). */
  monoTitle?: boolean
  /** Render the disclosure chevron and `aria-expanded` on the header button (default `true`). */
  collapsible?: boolean
  /** Optional `id` on the toggle button (auto-wired to `aria-labelledby` on `<section>` when unset). */
  toggleId?: string
  /** Optional native `title` tooltip on the toggle button. */
  toggleTitle?: string
  /** Passthrough props on the toggle `<button>` (does NOT stamp `data-sidebar-nav-close` by default). */
  toggleProps?: Omit<React.ComponentPropsWithoutRef<'button'>, 'type' | 'className' | 'children' | 'id' | 'title'> & DataAttributes
  /** Semantic passthrough class on the header container `<div>`. */
  headClassName?: string
  /** Semantic passthrough class on the toggle `<button>`. */
  toggleClassName?: string
  /** Semantic passthrough class on the title `<span>`. */
  titleClassName?: string
  /** Semantic passthrough class on the chevron icon. */
  chevronClassName?: string
  /** Semantic passthrough class on the count `<span>`. */
  countClassName?: string
  /** Semantic passthrough class on the collapsed-attention wrapper `<span>`. */
  collapsedAttentionClassName?: string
  /** Passthrough props on the collapsed-attention wrapper `<span>` (e.g. `data-testid`). */
  collapsedAttentionProps?: Omit<React.ComponentPropsWithoutRef<'span'>, 'className' | 'children'> & DataAttributes
  /** Optional wrapper class around `children` when expanded (omitted = render `children` directly). */
  contentClassName?: string
}

export interface WorkingSetListProps extends React.ComponentPropsWithoutRef<'div'> {
  /** Layout variant: `'list'` (2px row gap, default) or `'sections'` (10px group gap + vertical scroll). */
  variant?: WorkingSetListVariant
  /**
   * Enable built-in vertical roving arrow-key navigation (default `true`).
   * Pass `false` on inner per-section lists when an outer `WorkingSetList` owns cross-section roving.
   */
  keyboardNav?: boolean
  /** Override roved item selector (defaults to `WORKING_SET_ROW_TRIGGER_SELECTOR`). */
  itemSelector?: string
  /** Override row container selector for action roving (defaults to `WORKING_SET_ROW_SELECTOR`). */
  rowSelector?: string
  /** Override trailing action selector for action roving (defaults to `WORKING_SET_ROW_ACTION_SELECTOR`). */
  rowActionSelector?: string
}

export interface WorkingSetRowProps
  extends Omit<React.ComponentPropsWithoutRef<'div'>, 'title'> {
  /** Primary row title rendered inside the main trigger button when `titleSlot` is omitted. */
  title?: React.ReactNode
  /** Optional replacement for the primary trigger button (e.g. inline rename `<Input>`). */
  titleSlot?: React.ReactNode
  /** Optional leading micro-icon inside the trigger button before `title` (e.g. pin icon; default none). */
  titleLeading?: React.ReactNode
  /** Optional leading control rendered before the trigger button (e.g. batch checkbox; indents second-line `meta`). */
  leading?: React.ReactNode
  /** Optional non-interactive leading meta in the header right cluster before `status` (e.g. pane tag). */
  headLeading?: React.ReactNode
  /** Optional status indicator rendered inside a constant 22x20 slot (`14px` on touch). */
  status?: React.ReactNode
  /**
   * Optional hover/focus-revealed header actions (sibling of the main trigger button).
   * Renders as a right-edge gradient overlay hiding status/headLeading on `@media (hover: hover)`,
   * and sits inline on touch devices.
   */
  actions?: React.ReactNode
  /** Optional second-line left metadata content (`11px` muted flex row). */
  meta?: React.ReactNode
  /** Optional second-line right trailing content (relative timestamp, descendant toggle, etc.). */
  metaTrailing?: React.ReactNode
  /** Quiet / de-emphasized object row (`font-weight: 400` when neither active nor split; `500` otherwise). */
  quiet?: boolean
  /** Active primary-pane state (`--nav-list-active-bg` highlight + default `aria-current="page"`). */
  active?: boolean
  /** Secondary right-split presence state (`--nav-split-bg` + hairline border). */
  split?: boolean
  /** Batch-selected highlight state. */
  selected?: boolean
  /** Temporary locate-scroll highlight state (`--accent-bg` + `1.5px` accent ring). */
  located?: boolean
  /** Inline rename active state (`--bg-hover` + focus hairline ring). */
  renaming?: boolean
  /** Optional native `title` tooltip on the primary trigger button (overridden by `triggerProps.title`). */
  titleTitle?: string
  /** Optional simple activation callback (surface click + trigger click; omit when using `createNavigableItemHandlers`). */
  onActivate?: () => void
  /** Optional simple right-split callback (`Mod+Enter` on primary trigger; omit when using `createNavigableItemHandlers`). */
  onSplitOpen?: () => void
  /** Semantic passthrough class on the header container `<div>`. */
  headClassName?: string
  /** Semantic passthrough class on the primary trigger `<button>`. */
  triggerClassName?: string
  /** Passthrough props on the primary trigger `<button>` (`data-sidebar-nav-close`, `aria-current`, `aria-pressed`, `aria-label`, `disabled`, `title`, `onDoubleClick`, `onKeyDown`, etc.). */
  triggerProps?: Omit<React.ComponentPropsWithoutRef<'button'>, 'type' | 'className' | 'children'> & DataAttributes
  /** Semantic passthrough class on the title `<span>`. */
  titleClassName?: string
  /** Semantic passthrough class on the header right meta cluster `<div>`. */
  headMetaClassName?: string
  /** Semantic passthrough class on the status slot `<span>`. */
  statusSlotClassName?: string
  /** Semantic passthrough class on the header actions wrapper `<div>`. */
  actionsClassName?: string
  /** Passthrough props on the header actions wrapper `<div>` (e.g. `data-sidebar-nav-close="false"`; click propagation is always stopped). */
  actionsProps?: Omit<React.ComponentPropsWithoutRef<'div'>, 'className' | 'children'> & DataAttributes
  /** Semantic passthrough class on the second-line metadata row `<div>`. */
  metaClassName?: string
  /** Semantic passthrough class on the second-line left metadata text container `<div>`. */
  metaTextClassName?: string
  /** Semantic passthrough class on the second-line right trailing container `<div>`. */
  metaTrailingClassName?: string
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

export const WorkingSetActionBar = React.forwardRef<HTMLDivElement, WorkingSetActionBarProps>(
  function WorkingSetActionBar({ className, children, ...rest }, ref) {
    return (
      <div ref={ref} className={joinClass('helmx-working-set-actions', className)} {...rest}>
        {children}
      </div>
    )
  },
)

export const WorkingSetControlRow = React.forwardRef<HTMLDivElement, WorkingSetControlRowProps>(
  function WorkingSetControlRow({ start, actions, className, actionsClassName, ...rest }, ref) {
    const hasActions = hasNode(actions)
    return (
      <div ref={ref} className={joinClass('helmx-working-set-controls', className)} {...rest}>
        {start}
        {hasActions ? (
          <div className={joinClass('helmx-working-set-controls-actions', actionsClassName)}>
            {actions}
          </div>
        ) : null}
      </div>
    )
  },
)

export const WorkingSetGroupTrigger = React.forwardRef<HTMLButtonElement, WorkingSetGroupTriggerProps>(
  function WorkingSetGroupTrigger({ label, className, labelClassName, chevronClassName, ...rest }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        className={joinClass('helmx-working-set-group-btn', className)}
        {...rest}
      >
        <span className={joinClass('helmx-working-set-group-label', labelClassName)}>{label}</span>
        <HelmxIcon
          name="chevrons-up-down"
          size={12}
          className={joinClass('helmx-working-set-group-chevron', chevronClassName)}
        />
      </button>
    )
  },
)

export const WorkingSetSection = React.forwardRef<HTMLElement, WorkingSetSectionProps>(
  function WorkingSetSection(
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
    const hasCount = hasNode(count)
    const hasCollapsedAttention = !open && hasNode(collapsedAttention)
    const { onClick: toggleOnClick, ...restToggleProps } = toggleProps ?? {}
    const resolvedAriaLabelledBy =
      ariaLabel === undefined && ariaLabelledBy === undefined ? toggleId : ariaLabelledBy

    return (
      <section
        ref={ref}
        className={joinClass('helmx-working-set-section', className)}
        aria-label={ariaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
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
            onClick={(event) => {
              toggleOnClick?.(event)
              if (!event.defaultPrevented) onToggle?.()
            }}
          >
            {leading}
            <span
              className={joinClass(
                'helmx-working-set-section-title',
                monoTitle ? 'mono' : undefined,
                titleClassName,
              )}
            >
              {title}
            </span>
            {collapsible ? (
              <HelmxIcon
                name={open ? 'chevron-down' : 'chevron-right'}
                size={12}
                className={joinClass('helmx-working-set-section-chevron', chevronClassName)}
              />
            ) : null}
            {badge}
            {hasCount ? (
              <span className={joinClass('helmx-working-set-section-count tabular-nums', countClassName)}>
                {count}
              </span>
            ) : null}
            {hasCollapsedAttention ? (
              <span
                {...collapsedAttentionProps}
                className={joinClass('helmx-working-set-section-attention', collapsedAttentionClassName)}
              >
                {collapsedAttention}
              </span>
            ) : null}
          </button>
          {actions}
        </div>
        {open ? (
          contentClassName !== undefined ? (
            <div className={contentClassName}>{children}</div>
          ) : (
            children
          )
        ) : null}
      </section>
    )
  },
)

export const WorkingSetList = React.forwardRef<HTMLDivElement, WorkingSetListProps>(
  function WorkingSetList(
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
        className={joinClass(
          'helmx-working-set-list',
          variant === 'sections' ? 'helmx-working-set-sections' : undefined,
          className,
        )}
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

export const WorkingSetRow = React.forwardRef<HTMLDivElement, WorkingSetRowProps>(
  function WorkingSetRow(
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
    const hasLeading = hasNode(leading)
    const hasTitleSlot = hasNode(titleSlot)
    const hasHeadLeading = hasNode(headLeading)
    const hasStatus = hasNode(status)
    const hasActions = hasNode(actions)
    const hasHeadMeta = hasHeadLeading || hasStatus || hasActions
    const actionsOnly = !hasHeadLeading && !hasStatus && hasActions
    const hasMeta = hasNode(meta)
    const hasMetaTrailing = hasNode(metaTrailing)

    const {
      onClick: triggerOnClick,
      onKeyDown: triggerOnKeyDown,
      title: triggerPropTitle,
      'aria-current': triggerAriaCurrent,
      ...restTriggerProps
    } = triggerProps ?? {}
    const hasExplicitAriaCurrent = triggerProps !== undefined && 'aria-current' in triggerProps
    const resolvedAriaCurrent = hasExplicitAriaCurrent
      ? triggerAriaCurrent
      : active
        ? ('page' as const)
        : undefined
    const { onClick: actionsOnClick, ...restActionsProps } = actionsProps ?? {}

    const handleRowClick = (event: React.MouseEvent<HTMLDivElement>): void => {
      onClick?.(event)
      if (onActivate === undefined || renaming || triggerProps?.disabled === true) return
      if (!shouldTriggerSurfaceClick(event)) return
      onActivate()
    }

    const handleTriggerClick = (event: React.MouseEvent<HTMLButtonElement>): void => {
      triggerOnClick?.(event)
      if (onActivate === undefined || event.defaultPrevented || renaming || triggerProps?.disabled === true) {
        return
      }
      event.stopPropagation()
      onActivate()
    }

    const handleTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>): void => {
      triggerOnKeyDown?.(event)
      if (onSplitOpen === undefined || event.defaultPrevented || renaming || triggerProps?.disabled === true) {
        return
      }
      if (!isSplitOpenKey(event)) return
      event.preventDefault()
      event.stopPropagation()
      onSplitOpen()
    }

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
        onClick={handleRowClick}
        {...rest}
      >
        <div className={joinClass('helmx-working-set-row-head', headClassName)}>
          {hasLeading ? leading : null}
          {hasTitleSlot ? (
            titleSlot
          ) : (
            <button
              type="button"
              {...restTriggerProps}
              className={joinClass('helmx-working-set-row-open', triggerClassName)}
              title={triggerPropTitle ?? titleTitle}
              aria-current={resolvedAriaCurrent}
              onClick={handleTriggerClick}
              onKeyDown={handleTriggerKeyDown}
            >
              {titleLeading}
              <span className={joinClass('helmx-working-set-row-title', titleClassName)}>
                {title}
              </span>
            </button>
          )}
          {hasHeadMeta ? (
            <div
              className={joinClass(
                'helmx-working-set-row-head-meta',
                actionsOnly ? 'helmx-working-set-row-head-meta-actions-only' : undefined,
                headMetaClassName,
              )}
            >
              {headLeading}
              {hasStatus ? (
                <span className={joinClass('helmx-working-set-row-status-slot', statusSlotClassName)}>
                  {status}
                </span>
              ) : null}
              {hasActions ? (
                <div
                  {...restActionsProps}
                  className={joinClass('helmx-working-set-row-actions', actionsClassName)}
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

        {(hasMeta || hasMetaTrailing) ? (
          <div className={joinClass('helmx-working-set-row-meta', metaClassName)}>
            {hasMeta ? (
              <div className={joinClass('helmx-working-set-row-meta-text', metaTextClassName)}>
                {meta}
              </div>
            ) : null}
            {hasMetaTrailing ? (
              <div className={joinClass('helmx-working-set-row-meta-trailing', metaTrailingClassName)}>
                {metaTrailing}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  },
)
