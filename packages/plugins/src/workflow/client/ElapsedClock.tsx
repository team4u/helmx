/**
 * Leaf 1Hz timer components isolating `useSharedNowMs` re-renders from parent cards/trays/panels.
 * Exports only React components and TS types (Fast Refresh compliant).
 */
import type { ReactNode } from 'react'
import { Tooltip, formatCompactTimestamp, formatDurationMs, formatStopwatchMs } from '@helmx/ui'
import { usePluginLocale, useSharedNowMs } from '@helmx/plugin-client'
import type { WorkflowRunSummary } from '../../contracts-types.js'
import { timingNodeTotalLine, timingSettledLine, timingStartedLine, timingWallLine, trayAwaitingElapsed } from './copy.js'
import { summarizeWorkflowTiming } from './models.js'

export interface ElapsedClockProps { active: boolean; startedAt?: number; settledMs?: number; awaitingApproval?: boolean; className?: string; fallback?: ReactNode }

export function ElapsedClock(props: ElapsedClockProps): ReactNode {
  const locale = usePluginLocale()
  const nowMs = useSharedNowMs(props.active && props.startedAt !== undefined)
  const ms = props.active
    ? (props.startedAt !== undefined && nowMs !== undefined && nowMs >= props.startedAt ? nowMs - props.startedAt : undefined)
    : (props.settledMs !== undefined && Number.isFinite(props.settledMs) && props.settledMs >= 0 ? props.settledMs : undefined)
  const formatted = props.active ? formatStopwatchMs(ms) : formatDurationMs(ms)
  if (!formatted) return props.fallback ?? null
  return <span className={props.className ? `${props.className} tabular-nums` : 'tabular-nums'}>{props.awaitingApproval ? trayAwaitingElapsed(formatted, locale) : formatted}</span>
}

export interface WorkflowTimingClockProps { run: WorkflowRunSummary; className?: string; fallback?: ReactNode }

export function WorkflowTimingClock({ run, className, fallback }: WorkflowTimingClockProps): ReactNode {
  const locale = usePluginLocale()
  const live = run.status === 'running'
  const timing = summarizeWorkflowTiming(run, useSharedNowMs(live))
  if (timing.wallElapsedMs === undefined) return fallback ?? null
  const fmt = live ? formatStopwatchMs : formatDurationMs
  const wallText = fmt(timing.wallElapsedMs)
  if (!wallText) return fallback ?? null
  const nodeTotalText = timing.measuredNodeCount > 1 && timing.nodeTotalDurationMs !== undefined ? fmt(timing.nodeTotalDurationMs) : undefined
  return (
    <Tooltip
      content={
        <div className="wf-timing-tooltip flex-col text-sm tabular-nums">
          <div>{timingWallLine(wallText, locale)}</div>
          {nodeTotalText ? <div>{timingNodeTotalLine(nodeTotalText, locale)}</div> : null}
          {timing.startedAt !== undefined ? <div>{timingStartedLine(formatCompactTimestamp(timing.startedAt), locale)}</div> : null}
          {timing.settledAt !== undefined ? <div>{timingSettledLine(formatCompactTimestamp(timing.settledAt), locale)}</div> : null}
        </div>
      }
    >
      <span className={className ? `${className} tabular-nums` : 'tabular-nums'}>{wallText}</span>
    </Tooltip>
  )
}
