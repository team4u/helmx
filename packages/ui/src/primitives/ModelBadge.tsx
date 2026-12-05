/**
 * Shared read-only model + thinking-level badge primitive (SSR safe, Fast Refresh compliant).
 * Formats `provider/model` via `@helmx/protocol/browser` `formatModelShortName` and appends
 * the active thinking level when non-empty and not `'off'`, matching `ModelPickerTrigger`.
 */
import type { ReactNode } from 'react'
import { formatModelShortName } from '@helmx/protocol/browser'
import { joinClass } from '../join-class.js'
import { Badge } from './Badge.js'

export interface ModelBadgeProps {
  /** Model identifier (`provider/model`, `tier/<id>`, or bare model ID). */
  model?: string
  /** Effective thinking / reasoning level (empty or `'off'` is omitted). */
  thinkingLevel?: string
  className?: string
}

export function ModelBadge({ model, thinkingLevel, className }: ModelBadgeProps): ReactNode {
  const shortName = formatModelShortName(model)
  if (shortName === '') return null
  const rawModel = model?.trim() ?? shortName
  const rawLevel = thinkingLevel?.trim() ?? ''
  const showLevel = rawLevel !== '' && rawLevel !== 'off'
  const tooltip = showLevel ? `${rawModel} · thinking: ${rawLevel}` : rawModel

  return (
    <Badge
      tone="neutral"
      mono
      className={joinClass('helmx-model-badge', className)}
      title={tooltip}
    >
      <span className="helmx-model-badge-name">{shortName}</span>
      {showLevel ? (
        <>
          <span className="helmx-model-badge-sep" aria-hidden="true">·</span>
          <span className="helmx-model-badge-level">{rawLevel}</span>
        </>
      ) : null}
    </Badge>
  )
}
