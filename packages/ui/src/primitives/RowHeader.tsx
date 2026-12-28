import type { ReactNode } from 'react'
import { hasRenderable } from '../has-renderable.js'
import { joinClass } from '../join-class.js'
import { isSplitOpenKey } from './navigation-gestures.js'
import type { RowHeaderProps } from './row-header-props.js'

/** The trigger and trailing actions must be siblings for roving focus and independent clicks. */
export function RowHeader({
  prefix, headLeading, status, actions, title, titleTitle, titleLeading, titleSlot, beforeTrigger, afterTrigger,
  triggerProps, actionsProps, onSplitOpen, headClassName, triggerClassName, titleClassName,
  headMetaClassName, statusSlotClassName, actionsClassName,
}: RowHeaderProps & {
  prefix: 'helmx-working-set-row' | 'helmx-triage-card'
  title?: ReactNode
  titleLeading?: ReactNode
  titleSlot?: ReactNode
  beforeTrigger?: ReactNode
  afterTrigger?: ReactNode
}) {
  const hasLeading = hasRenderable(headLeading)
  const hasStatus = hasRenderable(status)
  const hasActions = hasRenderable(actions)
  return (
    <div className={joinClass(`${prefix}-head`, headClassName)}>
      {hasRenderable(beforeTrigger) ? beforeTrigger : null}
      {hasRenderable(titleSlot) ? titleSlot : (
        <button
          type="button"
          {...triggerProps}
          className={joinClass(`${prefix}-open`, triggerClassName)}
          title={triggerProps?.title ?? titleTitle}
          onKeyDown={(event) => {
            triggerProps?.onKeyDown?.(event)
            if (event.defaultPrevented || triggerProps?.disabled === true || !onSplitOpen || !isSplitOpenKey(event)) return
            event.preventDefault()
            event.stopPropagation()
            onSplitOpen()
          }}
        >
          {titleLeading}
          <span className={joinClass(`${prefix}-title`, titleClassName)}>{title}</span>
        </button>
      )}
      {afterTrigger}
      {(hasLeading || hasStatus || hasActions) && (
        <div className={joinClass(`${prefix}-head-meta`, !hasLeading && !hasStatus && `${prefix}-head-meta-actions-only`, headMetaClassName)}>
          {headLeading}
          {hasStatus && <span className={joinClass(`${prefix}-status-slot`, statusSlotClassName)}>{status}</span>}
          {hasActions && (
            <div
              {...actionsProps}
              className={joinClass(`${prefix}-actions`, actionsClassName)}
              onClick={(event) => { event.stopPropagation(); actionsProps?.onClick?.(event) }}
            >
              {actions}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
