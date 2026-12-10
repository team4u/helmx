/**
 * Timeline renderer (`toolView` with `replaceRow: true`) for `plan_save` and `plan_propose`.
 * Strictly consumes `props.presentationMeta` (never `JSON.parse(props.result)`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import {
  Badge,
  Button,
  StatusLight,
  TimelineRow,
  TimelineRowAction,
  formatDurationMs,
  resolveLocalizedText,
  type StatusLightTone,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale, useToolActivity } from '@helmx/plugin-client'
import { PLAN_COPY, planHandoffConversationLabel, planOutcomeLabel, planSaveStatsLabel, planVersionLabel } from './copy.ts'
import {
  extractFallbackToolTitle,
  extractFirstErrorLine,
  parsePlanToolPresentationMeta,
  resolveProposeOutcomeBadgeTone,
  resolveProposeOutcomeLightTone,
} from './models.ts'
import { PLAN_PANEL_ID, PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE } from './types.ts'

export function PlanToolRow(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: { en: string; 'zh-CN': string }) => resolveLocalizedText(text, locale)

  const isRunning = props.status === 'running'
  useToolActivity(props.callId, isRunning)

  const meta = parsePlanToolPresentationMeta(props.presentationMeta)
  const isError = props.status === 'error' || props.isError === true || (meta?.kind === 'propose' && meta.outcome === 'error')
  const errorLine = isError ? extractFirstErrorLine(props.result) : undefined

  const toolTitle =
    props.toolName === PLAN_TOOL_SAVE
      ? t(PLAN_COPY.toolSaveTitle)
      : props.toolName === PLAN_TOOL_PROPOSE
        ? t(PLAN_COPY.toolProposeTitle)
        : props.toolName

  let summary = ''
  if (meta) {
    if (meta.kind === 'save') {
      summary = `${meta.title} · ${errorLine ?? planSaveStatsLabel(meta.lineCount, meta.charCount, locale)}`
    } else {
      const parts = [meta.title]
      if (meta.outcome === 'approved_handoff' && meta.executionProfileId) {
        parts.push(`@${meta.executionProfileId}`)
      }
      if ((meta.outcome === 'approved_handoff' || meta.outcome === 'approved') && meta.executionModel) {
        parts.push(meta.executionModel)
      }
      if (errorLine && meta.outcome === 'error') parts.push(errorLine)
      summary = parts.join(' · ')
    }
  } else {
    const inputTitle = extractFallbackToolTitle(props.input)
    const fallback = isError ? (errorLine ?? t(PLAN_COPY.toolStatusError)) : isRunning ? undefined : t(PLAN_COPY.toolFallbackUnavailable)
    summary = [inputTitle, fallback].filter(Boolean).join(' · ')
  }

  let lightTone: StatusLightTone
  let lightLabel: string
  if (isRunning) {
    lightTone = 'working'
    lightLabel = t(PLAN_COPY.toolStatusRunning)
  } else if (meta?.kind === 'propose') {
    lightTone = resolveProposeOutcomeLightTone(meta.outcome)
    lightLabel = planOutcomeLabel(meta.outcome, locale)
  } else if (isError) {
    lightTone = 'failed'
    lightLabel = t(PLAN_COPY.toolStatusError)
  } else {
    lightTone = 'done'
    lightLabel = t(meta?.kind === 'save' ? PLAN_COPY.toolStatusSaved : PLAN_COPY.toolStatusDone)
  }

  const outcomeBadge =
    !isRunning && meta?.kind === 'propose'
      ? { tone: resolveProposeOutcomeBadgeTone(meta.outcome), text: planOutcomeLabel(meta.outcome, locale) }
      : undefined
  const versionText = meta ? planVersionLabel(meta.version) : undefined
  const durationText = !isRunning && props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined
  const ariaLabel = [toolTitle, summary, versionText, lightLabel, t(PLAN_COPY.toolOpenWorkbench)]
    .filter(Boolean)
    .join(' · ')

  const handoffConversationId =
    !isRunning && meta?.kind === 'propose' ? meta.handoffConversationId : undefined

  return (
    <TimelineRow
      title={toolTitle}
      icon={isRunning ? 'loader' : props.toolName === PLAN_TOOL_SAVE ? 'save' : 'list-tree'}
      spinning={isRunning}
      error={isError}
      summary={summary}
      disclosure={props.disclosure}
      navigation={{ label: ariaLabel, onClick: () => ctx.openWorkbench(PLAN_PANEL_ID) }}
      actions={
        handoffConversationId !== undefined ? (
          <TimelineRowAction>
            <Button
              variant="inline"
              size="xs"
              icon="arrow-right"
              onClick={() => ctx.openScreen(`conversation:${handoffConversationId}`)}
            >
              {planHandoffConversationLabel(handoffConversationId, locale)}
            </Button>
          </TimelineRowAction>
        ) : undefined
      }
      status={
        versionText || outcomeBadge ? (
          <>
            {versionText ? <Badge tone="neutral" mono>{versionText}</Badge> : null}
            {outcomeBadge ? <Badge tone={outcomeBadge.tone}>{outcomeBadge.text}</Badge> : null}
          </>
        ) : undefined
      }
      statusLight={<StatusLight tone={lightTone} label={lightLabel} />}
      trailing={durationText}
    />
  )
}
