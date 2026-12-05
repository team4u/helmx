/**
 * Timeline renderer (`toolView` with `replaceRow: true`) for
 * `plan_save` and `plan_propose`.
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
import { usePluginContext, usePluginLocale, useToolActivity } from '@helmx/plugin-client'
import {
  PLAN_COPY,
  planOutcomeLabel,
  planSaveStatsLabel,
  planVersionLabel,
} from './copy.ts'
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
  const isMetaError = meta?.kind === 'propose' && meta.outcome === 'error'
  const isError = props.status === 'error' || props.isError === true || isMetaError
  const errorLine = isError ? extractFirstErrorLine(props.result) : undefined

  const toolTitle =
    props.toolName === PLAN_TOOL_SAVE
      ? t(PLAN_COPY.toolSaveTitle)
      : props.toolName === PLAN_TOOL_PROPOSE
        ? t(PLAN_COPY.toolProposeTitle)
        : props.toolName

  const iconName = isRunning
    ? 'loader'
    : props.toolName === PLAN_TOOL_SAVE
      ? 'save'
      : 'list-tree'

  let summary = ''
  if (meta !== undefined) {
    if (meta.kind === 'save') {
      const stats = planSaveStatsLabel(meta.lineCount, meta.charCount, locale)
      summary = errorLine ? `${meta.title} · ${errorLine}` : `${meta.title} · ${stats}`
    } else {
      const parts = [meta.title]
      if (
        (meta.outcome === 'approved_handoff' || meta.outcome === 'approved') &&
        meta.executionModel
      ) {
        parts.push(meta.executionModel)
      }
      if (errorLine && meta.outcome === 'error') {
        parts.push(errorLine)
      }
      summary = parts.join(' · ')
    }
  } else {
    const inputTitle = extractFallbackToolTitle(props.input)
    if (isError) {
      summary = [inputTitle, errorLine ?? t(PLAN_COPY.toolStatusError)].filter(Boolean).join(' · ')
    } else if (isRunning) {
      summary = inputTitle ?? ''
    } else {
      summary = [inputTitle, t(PLAN_COPY.toolFallbackUnavailable)].filter(Boolean).join(' · ')
    }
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
    lightLabel = meta?.kind === 'save' ? t(PLAN_COPY.toolStatusSaved) : t(PLAN_COPY.toolStatusDone)
  }

  let outcomeBadge: { tone: BadgeTone; text: string } | undefined
  if (!isRunning && meta?.kind === 'propose') {
    outcomeBadge = {
      tone: resolveProposeOutcomeBadgeTone(meta.outcome),
      text: planOutcomeLabel(meta.outcome, locale),
    }
  }

  const versionText = meta !== undefined ? planVersionLabel(meta.version) : undefined
  const durationText =
    !isRunning && props.durationMs !== undefined ? formatDurationMs(props.durationMs) : ''

  const ariaLabel = [toolTitle, summary, versionText, lightLabel, t(PLAN_COPY.toolOpenWorkbench)]
    .filter(Boolean)
    .join(' · ')

  return (
    <TimelineRow
      title={toolTitle}
      icon={iconName}
      spinning={isRunning}
      error={isError}
      summary={summary}
      disclosure={props.disclosure}
      navigation={{ label: ariaLabel, onClick: () => ctx.openWorkbench(PLAN_PANEL_ID) }}
      status={(
        <>
          {versionText !== undefined ? <Badge tone="neutral" mono>{versionText}</Badge> : null}
          {outcomeBadge !== undefined ? <Badge tone={outcomeBadge.tone}>{outcomeBadge.text}</Badge> : null}
          <StatusLight tone={lightTone} label={lightLabel} />
        </>
      )}
      trailing={durationText || undefined}
    />
  )
}
