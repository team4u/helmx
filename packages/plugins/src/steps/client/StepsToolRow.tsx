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
  const failedLabel = isError ? t(STEPS_COPY.toolStatusError) : undefined
  const summary = isError
    ? (extractFirstErrorLine(props.result) ?? failedLabel)
    : meta !== undefined
      ? stepsToolRowSummary(meta, locale)
      : !isRunning ? t(STEPS_COPY.toolFallbackUnavailable) : ''

  // 灯只表达本次调用自己的执行（合法更新里的失败步骤不算调用失败）；调用失败只保留左侧红叉，不出失败灯。
  const lightTone: StatusLightTone = isRunning ? 'working' : 'done'
  const lightLabel = t(isRunning ? STEPS_COPY.toolStatusRunning : STEPS_COPY.toolStatusDone)

  let badge: ReactNode
  if (!isRunning && !isError && meta && !meta.cleared) {
    const tone: BadgeTone = !meta.allTerminal ? 'accent' : meta.failedCount > 0 ? 'neutral' : 'ok'
    badge = <Badge tone={tone} mono>{`${meta.done}/${meta.total}`}</Badge>
  }

  return (
    <TimelineRow
      title={t(STEPS_COPY.toolTitle)}
      icon={isError ? 'x' : isRunning ? 'loader' : 'check-square'}
      spinning={isRunning && !isError}
      error={isError}
      errorLabel={failedLabel}
      summary={summary}
      detail={props.detail}
      status={badge}
      statusLight={isError ? undefined : <StatusLight tone={lightTone} label={lightLabel} />}
      trailing={!isRunning && props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined}
    />
  )
}
