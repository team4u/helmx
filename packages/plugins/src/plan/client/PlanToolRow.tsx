/**
 * Timeline renderer (`toolView` with `replaceRow: true`) for `plan_save` and `plan_propose`.
 * Strictly consumes `props.presentationMeta` (never `JSON.parse(props.result)`).
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import {
  Badge, Button, StatusLight, TimelineRow, TimelineRowAction,
  formatDurationMs, resolveLocalizedText, type StatusLightTone,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale, useToolActivity } from '@helmx/plugin-client'
import { PLAN_COPY, planHandoffConversationLabel, planOutcomeLabel, planSaveStatsLabel, planVersionLabel } from './copy.ts'
import {
  extractFallbackToolTitle, extractFirstErrorLine, parsePlanToolPresentationMeta,
  resolveProposeOutcomeBadgeTone, resolveProposeOutcomeLightTone,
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
  const failedLabel = isError ? t(PLAN_COPY.toolStatusError) : undefined

  const toolTitle =
    props.toolName === PLAN_TOOL_SAVE
      ? t(PLAN_COPY.toolSaveTitle)
      : props.toolName === PLAN_TOOL_PROPOSE
        ? t(PLAN_COPY.toolProposeTitle)
        : props.toolName

  const summary = meta
    ? meta.kind === 'save'
      ? `${meta.title} · ${errorLine ?? planSaveStatsLabel(meta.lineCount, meta.charCount, locale)}`
      : [
          meta.title,
          meta.outcome === 'approved_handoff' && meta.executionProfileId ? `@${meta.executionProfileId}` : undefined,
          (meta.outcome === 'approved_handoff' || meta.outcome === 'approved') && meta.executionModel ? meta.executionModel : undefined,
          errorLine && meta.outcome === 'error' ? errorLine : undefined,
        ]
          .filter(Boolean)
          .join(' · ')
    : [
        extractFallbackToolTitle(props.input),
        isError ? (errorLine ?? failedLabel) : isRunning ? undefined : t(PLAN_COPY.toolFallbackUnavailable),
      ]
        .filter(Boolean)
        .join(' · ')

  // 失败只保留左侧红叉：不出失败徽标与状态灯；非失败的审批结论徽标/状态灯照常表达真实业务结果。
  const light: [StatusLightTone, string] | undefined = isError
    ? undefined
    : isRunning
      ? ['working', t(PLAN_COPY.toolStatusRunning)]
      : meta?.kind === 'propose'
        ? [resolveProposeOutcomeLightTone(meta.outcome), planOutcomeLabel(meta.outcome, locale)]
        : ['done', t(meta?.kind === 'save' ? PLAN_COPY.toolStatusSaved : PLAN_COPY.toolStatusDone)]

  const outcomeBadge =
    !isRunning && !isError && meta?.kind === 'propose'
      ? { tone: resolveProposeOutcomeBadgeTone(meta.outcome), text: planOutcomeLabel(meta.outcome, locale) }
      : undefined
  const versionText = meta ? planVersionLabel(meta.version) : undefined
  const durationText = !isRunning && props.durationMs !== undefined ? formatDurationMs(props.durationMs) : undefined
  const ariaLabel = [toolTitle, summary, versionText, failedLabel ?? light?.[1], t(PLAN_COPY.toolOpenWorkbench)].filter(Boolean).join(' · ')
  const handoffConversationId = !isRunning && meta?.kind === 'propose' ? meta.handoffConversationId : undefined

  return (
    <TimelineRow
      title={toolTitle}
      icon={isError ? 'x' : isRunning ? 'loader' : props.toolName === PLAN_TOOL_SAVE ? 'save' : 'list-tree'}
      spinning={isRunning && !isError}
      error={isError}
      errorLabel={failedLabel}
      summary={summary}
      detail={props.detail}
      navigation={{ label: ariaLabel, onClick: () => ctx.openWorkbench(PLAN_PANEL_ID) }}
      actions={
        handoffConversationId !== undefined ? (
          <TimelineRowAction>
            <Button variant="inline" size="xs" icon="arrow-right" onClick={() => ctx.openScreen(`conversation:${handoffConversationId}`)}>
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
      statusLight={light ? <StatusLight tone={light[0]} label={light[1]} /> : undefined}
      trailing={durationText}
    />
  )
}
