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
  direction?: StackDirection
  gap?: StackGap
  align?: StackAlign
  justify?: StackJustify
  wrap?: boolean
  inline?: boolean
}

const DIRECTION_CLASS: Record<StackDirection, string> = { vertical: 'helmx-stack-vertical', horizontal: 'helmx-stack-horizontal' }
const GAP_CLASS: Record<StackGap, string> = { none: 'helmx-stack-gap-none', xs: 'helmx-stack-gap-xs', sm: 'helmx-stack-gap-sm', md: 'helmx-stack-gap-md', lg: 'helmx-stack-gap-lg', xl: 'helmx-stack-gap-xl' }
const ALIGN_CLASS: Record<StackAlign, string> = { start: 'helmx-stack-align-start', center: 'helmx-stack-align-center', end: 'helmx-stack-align-end', stretch: 'helmx-stack-align-stretch', baseline: 'helmx-stack-align-baseline' }
const JUSTIFY_CLASS: Record<StackJustify, string> = { start: 'helmx-stack-justify-start', center: 'helmx-stack-justify-center', end: 'helmx-stack-justify-end', between: 'helmx-stack-justify-between' }

export const Stack = React.forwardRef<HTMLDivElement, StackProps>(function Stack(
  { direction = 'vertical', gap = 'sm', align, justify, wrap = false, inline = false, className, children, ...rest },
  ref,
) {
  return (
    <div
      ref={ref}
      className={joinClass(
        'helmx-stack',
        inline ? 'helmx-stack-inline' : undefined,
        DIRECTION_CLASS[direction],
        GAP_CLASS[gap],
        align ? ALIGN_CLASS[align] : undefined,
        justify ? JUSTIFY_CLASS[justify] : undefined,
        wrap ? 'helmx-stack-wrap' : undefined,
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  )
})

export interface BatchBarProps extends HTMLAttributes<HTMLDivElement> {
  selectedCount: number
  selectedLabel: ReactNode
  exitLabel?: ReactNode
  exitTitle?: string
  exitDisabled?: boolean
  onExit?: () => void
  actions?: ReactNode
}

export function BatchBar({
  className, role = 'toolbar', selectedCount, selectedLabel, exitLabel, exitTitle, exitDisabled = false,
  onExit, actions, onKeyDown, children, ...rest
}: BatchBarProps): ReactNode {
  const t = useUiTranslator()
  const resolvedActions = hasRenderable(actions) ? actions : children
  return (
    <div
      role={role}
      className={joinClass('batch-bar', className)}
      data-selected-count={selectedCount}
      onKeyDown={(e) => {
        onKeyDown?.(e)
        if (e.defaultPrevented || isImeComposingEvent(e) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
        if (e.key === 'Escape' && onExit && !exitDisabled) {
          e.preventDefault()
          e.stopPropagation()
          onExit()
        }
      }}
      {...rest}
    >
      <div className="batch-bar-header">
        <span className="batch-bar-count tabular-nums" aria-live="polite" aria-atomic="true">{selectedLabel}</span>
        {onExit && (
          <Button variant="ghost" size="xs" disabled={exitDisabled} title={exitTitle} onClick={onExit}>
            {exitLabel ?? t(uiCopy.close)}
          </Button>
        )}
      </div>
      {hasRenderable(resolvedActions) && <div className="batch-bar-actions">{resolvedActions}</div>}
    </div>
  )
}

export type MasterDetailMobilePane = 'master' | 'detail'

export interface MasterDetailProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  master: ReactNode
  detail: ReactNode
  mobilePane?: MasterDetailMobilePane
  masterWidth?: number | string
  masterLabel?: string
  detailLabel?: string
  masterClassName?: string
  detailClassName?: string
}

export function MasterDetail({
  master, detail, mobilePane = 'master', masterWidth, masterLabel, detailLabel,
  className, masterClassName, detailClassName, style, ...rest
}: MasterDetailProps): ReactNode {
  const w = typeof masterWidth === 'number' ? `${masterWidth}px` : masterWidth
  return (
    <div
      className={joinClass('helmx-master-detail', className)}
      data-mobile-pane={mobilePane}
      style={w !== undefined ? ({ ...style, '--helmx-master-width': w } as CSSProperties) : style}
      {...rest}
    >
      <aside className={joinClass('helmx-master-detail-master', masterClassName)} aria-label={masterLabel}>{master}</aside>
      <main className={joinClass('helmx-master-detail-detail', detailClassName)} aria-label={detailLabel}>{detail}</main>
    </div>
  )
}
