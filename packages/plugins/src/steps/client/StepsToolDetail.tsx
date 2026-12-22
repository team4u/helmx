/**
 * Tool detail (`toolView.detailClient`) for `update_steps`.
 * Renders the checklist snapshot this call persisted (`props.presentationMeta.steps`) with the statuses it
 * recorded; never reads the live session checklist to pose as history and never parses `props.result`.
 * Raw input/output, errors and truncation stay with the host dialog. Exports only React components (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import type { ToolDetailProps } from '@helmx/protocol/browser'
import { Badge, DockTrayRow, ToolDetailSection, ToolDetailText } from '@helmx/ui'
import { usePluginLocale, usePluginTranslator } from '@helmx/plugin-client'
import { STEPS_COPY, stepSnapshotStatusLabel, stepsDetailStatsLabel } from './copy.ts'
import { parseStepsToolPresentationMeta, resolveStepSnapshotTone, resolveStepsProgressBadgeTone } from './models.ts'
import type { StepStatus } from './types.ts'

export function StepsToolDetail(props: ToolDetailProps): ReactNode {
  const locale = usePluginLocale()
  const t = usePluginTranslator()
  const meta = parseStepsToolPresentationMeta(props.presentationMeta)
  const isRunning = props.status === 'running'
  const isError = props.status === 'error' || props.isError === true
  // A failed call carries no saved snapshot; only a settled call with structured meta shows the checklist.
  const snapshot = !isRunning && !isError ? meta : undefined

  const rowBadge = (status: StepStatus): ReactNode => {
    if (status === 'failed') return <Badge tone="err" className="steps-tray-row-tag">{t(STEPS_COPY.statusFailed)}</Badge>
    if (status === 'skipped') return <Badge tone="neutral" className="steps-tray-row-tag">{t(STEPS_COPY.statusSkipped)}</Badge>
    if (status === 'in_progress') return <Badge tone="accent" className="steps-tray-row-tag">{stepSnapshotStatusLabel(status, locale)}</Badge>
    return undefined
  }

  return (
    <ToolDetailSection
      title={t(STEPS_COPY.detailChecklist)}
      actions={
        <>
          {snapshot ? <Badge tone="neutral" mono>{`v${snapshot.version}`}</Badge> : null}
          {snapshot && !snapshot.cleared ? <Badge tone={resolveStepsProgressBadgeTone(snapshot)} mono>{`${snapshot.done}/${snapshot.total}`}</Badge> : null}
          {isRunning ? <Badge tone="accent">{t(STEPS_COPY.toolStatusRunning)}</Badge> : null}
          {isError ? <Badge tone="err">{t(STEPS_COPY.toolStatusError)}</Badge> : null}
        </>
      }
    >
      {isRunning ? <ToolDetailText text={t(STEPS_COPY.detailRunning)} /> : null}
      {!isRunning && snapshot === undefined ? <ToolDetailText text={t(STEPS_COPY.detailNoSnapshot)} /> : null}
      {snapshot?.cleared ? <ToolDetailText text={t(STEPS_COPY.toolCleared)} /> : null}
      {snapshot && !snapshot.cleared ? <ToolDetailText text={stepsDetailStatsLabel(snapshot, locale)} /> : null}
      {snapshot && !snapshot.cleared ? (
        <div className="steps-detail-list">
          {snapshot.steps.map((step, index) => (
            <DockTrayRow
              key={`${index}:${step.title}`}
              classPrefix="steps-tray"
              status={resolveStepSnapshotTone(step.status)}
              statusLabel={stepSnapshotStatusLabel(step.status, locale)}
              title={step.title}
              badge={rowBadge(step.status)}
            />
          ))}
        </div>
      ) : null}
    </ToolDetailSection>
  )
}
