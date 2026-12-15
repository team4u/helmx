/** Timeline renderer (`toolView` with `replaceRow: true`) for `update_steps`. */
import type { ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { Badge, StatusLight, TimelineRow, formatDurationMs, type BadgeTone, type StatusLightTone } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator, useToolActivity } from '@helmx/plugin-client'
import { STEPS_COPY, stepsToolRowSummary } from './copy.ts'
import { extractFirstErrorLine, parseStepsToolPresentationMeta } from './models.ts'

export function StepsToolRow(props: ToolViewProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const isRunning = props.status === 'running'
  useToolActivity(props.callId, isRunning)

  const meta = parseStepsToolPresentationMeta(props.presentationMeta)
  const isError = props.status === 'error' || props.isError === true
  const summary = isError
    ? (extractFirstErrorLine(props.result) ?? t(STEPS_COPY.toolStatusError))
    : meta !== undefined
      ? stepsToolRowSummary(meta, locale)
      : !isRunning ? t(STEPS_COPY.toolFallbackUnavailable) : ''

  // Light reflects this call's own execution (a failed step inside a valid update is not a failed call).
  const lightTone: StatusLightTone = isRunning ? 'working' : isError ? 'failed' : 'done'
  const lightLabel = t(isRunning ? STEPS_COPY.toolStatusRunning : isError ? STEPS_COPY.toolStatusError : STEPS_COPY.toolStatusDone)

  let badge: ReactNode
  if (!isRunning && !isError && meta && !meta.cleared) {
    const tone: BadgeTone = !meta.allTerminal ? 'accent' : meta.failedCount > 0 ? 'neutral' : 'ok'
    badge = <Badge tone={tone} mono>{`${meta.done}/${meta.total}`}</Badge>
  }

  return (
    <TimelineRow
      title={t(STEPS_COPY.toolTitle)}
      icon={isRunning ? 'loader' : 'check-square'}
      spinning={isRunning}
      error={isError}
      summary={summary}
      disclosure={props.disclosure}
      status={badge}
      statusLight={<StatusLight tone={lightTone} label={lightLabel} />}
      trailing={!isRunning && props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined}
    />
  )
}
