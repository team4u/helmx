/**
 * Timeline renderer (`toolView` with `replaceRow: true`) for `update_steps`.
 * Strictly consumes `props.presentationMeta` (never `JSON.parse(props.result)`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import {
  Badge,
  StatusLight,
  TimelineRow,
  formatDurationMs,
  resolveLocalizedText,
  type BadgeTone,
  type StatusLightTone,
} from '@helmx/ui'
import { usePluginLocale, useToolActivity } from '@helmx/plugin-client'
import { STEPS_COPY, stepsToolRowSummary } from './copy.ts'
import { extractFirstErrorLine, parseStepsToolPresentationMeta } from './models.ts'

export function StepsToolRow(props: ToolViewProps): ReactNode {
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const isRunning = props.status === 'running'
  useToolActivity(props.callId, isRunning)

  const meta = parseStepsToolPresentationMeta(props.presentationMeta)
  const isError = props.status === 'error' || props.isError === true
  const errorLine = isError ? extractFirstErrorLine(props.result) : undefined
  const toolTitle = t(STEPS_COPY.toolTitle)

  let summary = ''
  if (isError) {
    summary = errorLine ?? t(STEPS_COPY.toolStatusError)
  } else if (meta !== undefined) {
    summary = stepsToolRowSummary(meta, locale)
  } else if (!isRunning) {
    summary = t(STEPS_COPY.toolFallbackUnavailable)
  }

  let lightTone: StatusLightTone
  let lightLabel: string
  if (isRunning) {
    lightTone = 'working'
    lightLabel = t(STEPS_COPY.toolStatusRunning)
  } else if (isError) {
    lightTone = 'failed'
    lightLabel = t(STEPS_COPY.toolStatusError)
  } else if (meta !== undefined && !meta.cleared && meta.failedCount > 0) {
    lightTone = 'failed'
    lightLabel = t(STEPS_COPY.statusFailed)
  } else {
    lightTone = 'done'
    lightLabel = t(STEPS_COPY.toolStatusDone)
  }

  let badgeTone: BadgeTone | undefined
  let badgeText: string | undefined
  if (!isRunning && !isError && meta !== undefined && !meta.cleared) {
    badgeText = `${meta.done}/${meta.total}`
    badgeTone = meta.failedCount > 0 ? 'err' : meta.allTerminal ? 'ok' : 'accent'
  }

  const durationText =
    !isRunning && props.durationMs !== undefined ? formatDurationMs(props.durationMs) : ''

  return (
    <TimelineRow
      title={toolTitle}
      icon={isRunning ? 'loader' : 'check-square'}
      spinning={isRunning}
      error={isError}
      summary={summary}
      disclosure={props.disclosure}
      status={(
        <>
          {badgeText !== undefined && badgeTone !== undefined ? <Badge tone={badgeTone} mono>{badgeText}</Badge> : null}
          <StatusLight tone={lightTone} label={lightLabel} />
        </>
      )}
      trailing={durationText || undefined}
    />
  )
}
