/**
 * Consolidated layout primitives (SSR safe, Fast Refresh compliant):
 * `Stack`, `BatchBar`, and `MasterDetail`.
 */
import * as React from 'react'
import type { CSSProperties, HTMLAttributes, ReactNode } from 'react'
import { useUiTranslator } from '../ui-locale-context.js'
import { uiCopy } from '../ui-copy.js'
import { joinClass } from '../join-class.js'
import { hasRenderable } from '../has-renderable.js'
import { Button } from './Button.js'
import { isImeComposingEvent } from './primitive-helpers.js'

export type StackDirection = 'vertical' | 'horizontal'
export type StackGap = 'none' | 'xs' | 'sm' | 'md' | 'lg' | 'xl'
export type StackAlign = 'start' | 'center' | 'end' | 'stretch' | 'baseline'
export type StackJustify = 'start' | 'center' | 'end' | 'between'

export interface StackProps extends React.ComponentPropsWithoutRef<'div'> {
  /** Flex axis direction (default `'vertical'`). */
  direction?: StackDirection
  /** Spacing scale step mapped to `--space-*` tokens (default `'sm'` = 8px). */
  gap?: StackGap
  /** Cross-axis alignment. */
  align?: StackAlign
  /** Main-axis distribution. */
  justify?: StackJustify
  /** Allow items to wrap across lines. */
  wrap?: boolean
  /** Render as `inline-flex` instead of block `flex`. */
  inline?: boolean
}

const DIRECTION_CLASS: Record<StackDirection, string> = {
  vertical: 'helmx-stack-vertical',
  horizontal: 'helmx-stack-horizontal',
}

const GAP_CLASS: Record<StackGap, string> = {
  none: 'helmx-stack-gap-none',
  xs: 'helmx-stack-gap-xs',
  sm: 'helmx-stack-gap-sm',
  md: 'helmx-stack-gap-md',
  lg: 'helmx-stack-gap-lg',
  xl: 'helmx-stack-gap-xl',
}

const ALIGN_CLASS: Record<StackAlign, string> = {
  start: 'helmx-stack-align-start',
  center: 'helmx-stack-align-center',
  end: 'helmx-stack-align-end',
  stretch: 'helmx-stack-align-stretch',
  baseline: 'helmx-stack-align-baseline',
}

const JUSTIFY_CLASS: Record<StackJustify, string> = {
  start: 'helmx-stack-justify-start',
  center: 'helmx-stack-justify-center',
  end: 'helmx-stack-justify-end',
  between: 'helmx-stack-justify-between',
}

export const Stack = React.forwardRef<HTMLDivElement, StackProps>(function Stack(
  {
    direction = 'vertical',
    gap = 'sm',
    align,
    justify,
    wrap = false,
    inline = false,
    className,
    children,
    ...rest
  },
  ref,
) {
  const resolvedClass = joinClass(
    'helmx-stack',
    inline ? 'helmx-stack-inline' : undefined,
    DIRECTION_CLASS[direction],
    GAP_CLASS[gap],
    align !== undefined ? ALIGN_CLASS[align] : undefined,
    justify !== undefined ? JUSTIFY_CLASS[justify] : undefined,
    wrap ? 'helmx-stack-wrap' : undefined,
    className,
  )
  return (
    <div ref={ref} className={resolvedClass} {...rest}>
      {children}
    </div>
  )
})

export interface BatchBarProps extends HTMLAttributes<HTMLDivElement> {
  /** Number of currently selected items (surfaced via `data-selected-count`). */
  selectedCount: number
  /** Selection summary label rendered on the left of the header row. */
  selectedLabel: ReactNode
  /** Exit action label (defaults to localized `uiCopy.close`). */
  exitLabel?: ReactNode
  /** Optional title/tooltip for the exit button. */
  exitTitle?: string
  /** Disables the exit button while a batch operation is in flight. */
  exitDisabled?: boolean
  /** Callback fired when clicking the exit button (omit to hide the exit button). */
  onExit?: () => void
  /** Action buttons displayed in the secondary action row. */
  actions?: ReactNode
}

/**
 * Neutral two-row batch selection toolbar (UI HIG batch governance shell).
 */
export function BatchBar({
  className,
  role = 'toolbar',
  selectedCount,
  selectedLabel,
  exitLabel,
  exitTitle,
  exitDisabled = false,
  onExit,
  actions,
  onKeyDown,
  children,
  ...rest
}: BatchBarProps): ReactNode {
  const t = useUiTranslator()
  const resolvedActions = hasRenderable(actions) ? actions : children

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    onKeyDown?.(event)
    if (event.defaultPrevented || isImeComposingEvent(event)) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (event.key === 'Escape' && onExit !== undefined && !exitDisabled) {
      event.preventDefault()
      event.stopPropagation()
      onExit()
    }
  }

  return (
    <div
      role={role}
      className={joinClass('batch-bar', className)}
      data-selected-count={selectedCount}
      onKeyDown={handleKeyDown}
      {...rest}
    >
      <div className="batch-bar-header">
        <span className="batch-bar-count tabular-nums" aria-live="polite" aria-atomic="true">
          {selectedLabel}
        </span>
        {onExit && (
          <Button
            variant="ghost"
            size="xs"
            disabled={exitDisabled}
            title={exitTitle}
            onClick={onExit}
          >
            {exitLabel ?? t(uiCopy.close)}
          </Button>
        )}
      </div>
      {hasRenderable(resolvedActions) && (
        <div className="batch-bar-actions">{resolvedActions}</div>
      )}
    </div>
  )
}

export type MasterDetailMobilePane = 'master' | 'detail'

export interface MasterDetailProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Left master pane content (navigation list, file tree, filter rail). */
  master: ReactNode
  /** Right detail pane content (viewer, editor, inspector). */
  detail: ReactNode
  /** Active pane shown on narrow viewports (max-width: 680px container). */
  mobilePane?: MasterDetailMobilePane
  /** Master column width override (number emits px; string passes directly). */
  masterWidth?: number | string
  /** Accessible label for the master `<aside>` landmark. */
  masterLabel?: string
  /** Accessible label for the detail `<main>` landmark. */
  detailLabel?: string
  masterClassName?: string
  detailClassName?: string
}

/**
 * Full-bleed two-column master-detail shell (UI HIG Archetype 5).
 * Collapses into single-pane switching via `mobilePane` under narrow containers.
 */
export function MasterDetail({
  master,
  detail,
  mobilePane = 'master',
  masterWidth,
  masterLabel,
  detailLabel,
  className,
  masterClassName,
  detailClassName,
  style,
  ...rest
}: MasterDetailProps): ReactNode {
  const resolvedWidth = typeof masterWidth === 'number' ? `${masterWidth}px` : masterWidth
  const mergedStyle = resolvedWidth !== undefined
    ? ({ ...style, '--helmx-master-width': resolvedWidth } as CSSProperties)
    : style

  return (
    <div
      className={joinClass('helmx-master-detail', className)}
      data-mobile-pane={mobilePane}
      style={mergedStyle}
      {...rest}
    >
      <aside
        className={joinClass('helmx-master-detail-master', masterClassName)}
        aria-label={masterLabel}
      >
        {master}
      </aside>
      <main
        className={joinClass('helmx-master-detail-detail', detailClassName)}
        aria-label={detailLabel}
      >
        {detail}
      </main>
    </div>
  )
}
