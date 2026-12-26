/**
 * Tool detail (`toolView.detailClient`) for `plan_save` and `plan_propose`.
 * Only reads what this call itself carries: `props.presentationMeta` (title / version / approval outcome)
 * and `props.input` (plan body, summary). Never borrows the live draft to pose as history and never
 * parses `props.result` text — raw output, errors, truncation and spill artifacts stay with the host.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import type { ToolDetailProps } from '@helmx/protocol/browser'
import { Badge, Button, CopyButton, KvGrid, Stack, ToolDetailSection, ToolDetailText, resolveLocalizedText, type LocalizedText } from '@helmx/ui'
import { MarkdownView, usePluginContext, usePluginLocale } from '@helmx/plugin-client'
import { PLAN_COPY, planHandoffConversationLabel, planOutcomeLabel, planSaveStatsLabel, planVersionLabel } from './copy.ts'
import {
  extractFallbackToolTitle, extractPlanProposeSummary, extractPlanSaveMarkdown, parsePlanToolPresentationMeta,
  resolveProposeOutcomeBadgeTone,
} from './models.ts'
import { PLAN_PANEL_ID, PLAN_TOOL_SAVE } from './types.ts'

export function PlanToolDetail(props: ToolDetailProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)

  const meta = parsePlanToolPresentationMeta(props.presentationMeta)
  const isSave = props.toolName === PLAN_TOOL_SAVE
  const isRunning = props.status === 'running'
  const isError = props.status === 'error' || props.isError === true || (meta?.kind === 'propose' && meta.outcome === 'error')
  const title = meta?.title ?? extractFallbackToolTitle(props.input) ?? t(isSave ? PLAN_COPY.toolSaveTitle : PLAN_COPY.toolProposeTitle)
  const markdown = isSave ? extractPlanSaveMarkdown(props.input) : undefined
  const summary = isSave ? undefined : extractPlanProposeSummary(props.input)
  // The plugin-authored decision text (e.g. revision feedback) is shown verbatim for non-approval outcomes;
  // it is never parsed, and approval facts come from `presentationMeta` instead.
  const decisionText =
    meta?.kind === 'propose' && (meta.outcome === 'revised' || meta.outcome === 'cancelled' || meta.outcome === 'superseded') && typeof props.result === 'string'
      ? props.result
      : undefined

  // The state badge only states this call's own conclusion: running / failed / saved / approval outcome.
  const stateBadge: ReactNode = isRunning
    ? <Badge tone="accent">{t(PLAN_COPY.toolStatusRunning)}</Badge>
    : isError
      ? <Badge tone="err">{t(PLAN_COPY.toolStatusError)}</Badge>
      : meta?.kind === 'propose'
        ? <Badge tone={resolveProposeOutcomeBadgeTone(meta.outcome)}>{planOutcomeLabel(meta.outcome, locale)}</Badge>
        : meta?.kind === 'save'
          ? <Badge tone="ok">{t(PLAN_COPY.toolStatusSaved)}</Badge>
          : undefined

  // Jumping away from the modal: close the detail first so the target is not covered by the dialog.
  const jump = (navigate: () => void): void => { props.onClose(); navigate() }
  const handoffConversationId = meta?.kind === 'propose' ? meta.handoffConversationId : undefined

  const facts: Array<{ key: ReactNode; value: ReactNode }> = []
  if (meta?.kind === 'save') {
    facts.push({ key: t(PLAN_COPY.detailSize), value: <span className="tabular-nums">{planSaveStatsLabel(meta.lineCount, meta.charCount, locale)}</span> })
  }
  if (meta?.kind === 'propose') {
    const artifactId = meta.artifactId
    if (artifactId !== undefined && artifactId !== props.artifactRef) {
      facts.push({
        key: t(PLAN_COPY.approvedKvArtifact),
        value: <Button variant="inline" size="xs" icon="file-text" onClick={() => jump(() => ctx.openArtifact(artifactId))}>{meta.artifactName ?? artifactId}</Button>,
      })
    }
    if (meta.executionProfileId !== undefined) facts.push({ key: t(PLAN_COPY.approvedKvExecutionProfile), value: <span className="mono">@{meta.executionProfileId}</span> })
    if (meta.executionModel !== undefined) facts.push({ key: t(PLAN_COPY.approvedKvExecutionModel), value: <span className="mono">{meta.executionModel}</span> })
    if (meta.executionThinkingLevel !== undefined) facts.push({ key: t(PLAN_COPY.detailThinkingLevel), value: <span className="mono">{meta.executionThinkingLevel}</span> })
    if (meta.outcome === 'approved_handoff') {
      facts.push({ key: t(PLAN_COPY.approvedKvHandoff), value: t(handoffConversationId !== undefined ? PLAN_COPY.handoffCrossProfile : PLAN_COPY.handoffYes) })
    }
    if (handoffConversationId !== undefined) {
      facts.push({
        key: t(PLAN_COPY.approvedKvHandoffConversation),
        value: (
          <Button variant="inline" size="xs" icon="arrow-right" onClick={() => jump(() => ctx.openScreen(`conversation:${handoffConversationId}`))}>
            {planHandoffConversationLabel(handoffConversationId, locale)}
          </Button>
        ),
      })
    }
  }
  // The panel shows the conversation's current plan, not this historical version; the label says so.
  facts.push({
    key: t(PLAN_COPY.detailPlanPanel),
    value: <Button variant="inline" size="xs" icon="list-tree" onClick={() => jump(() => ctx.openWorkbench(PLAN_PANEL_ID))}>{t(PLAN_COPY.detailOpenCurrentPlan)}</Button>,
  })

  const note = isRunning
    ? t(isSave ? PLAN_COPY.detailSaving : PLAN_COPY.detailAwaitingApproval)
    : !isError && meta === undefined
      ? t(PLAN_COPY.toolFallbackUnavailable)
      : undefined

  return (
    <Stack gap="md" className="plan-tool-detail">
      <ToolDetailSection title={title} actions={<>{meta ? <Badge tone="neutral" mono>{planVersionLabel(meta.version)}</Badge> : null}{stateBadge}</>}>
        <KvGrid items={facts} />
        {note !== undefined ? <ToolDetailText text={note} /> : null}
      </ToolDetailSection>
      {summary !== undefined ? (
        <ToolDetailSection title={t(PLAN_COPY.detailSummary)}>
          <ToolDetailText text={summary} />
        </ToolDetailSection>
      ) : null}
      {decisionText !== undefined ? (
        <ToolDetailSection title={t(PLAN_COPY.detailDecision)}>
          <ToolDetailText text={decisionText} />
        </ToolDetailSection>
      ) : null}
      {markdown !== undefined ? (
        <ToolDetailSection title={t(PLAN_COPY.detailPlanBody)} actions={<CopyButton text={markdown} label={t(PLAN_COPY.copyDraft)} responsiveLabel />}>
          <MarkdownView className="plan-markdown selectable" text={markdown} conversationId={props.conversationId} />
        </ToolDetailSection>
      ) : null}
    </Stack>
  )
}
