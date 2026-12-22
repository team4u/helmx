/**
 * builtin:swarm tool-call timeline renderer.
 */
import { useMemo, type ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import { Badge, ModelBadge, StatusLight, TimelineRow, formatDurationMs, resolveLocalizedText, type HelmxLocale, type StatusLightTone } from '@helmx/ui'
import { usePluginContext, usePluginDoc, usePluginLocale, useToolActivity, truncateText } from '@helmx/plugin-client'
import type { SwarmIndexDoc } from './models.ts'
import { extractSwarmPresentationMeta, resolveSwarmToolNavigation, resolveSwarmToolFacts, type SwarmToolFacts } from './model-tool-view.ts'
import { useElapsedNowMs } from './hooks.ts'
import * as C from './copy.ts'

const TOOL_TITLES: Readonly<Record<string, typeof C.TRACE_DISPATCH>> = {
  swarm_create_group: C.TRACE_CREATE_GROUP, swarm_update_group: C.TRACE_UPDATE_GROUP, swarm_dispatch_worker: C.TRACE_DISPATCH,
  swarm_board_post: C.TRACE_BOARD_POST, swarm_board_read: C.TRACE_BOARD_READ, swarm_board_status: C.TRACE_BOARD_STATUS,
  swarm_abort_worker: C.TRACE_ABORT, swarm_switch_worker_model: C.TRACE_SWITCH_MODEL, swarm_inspect_worker: C.TRACE_INSPECT,
  swarm_archive_worker: C.TRACE_ARCHIVE, swarm_close_group: C.TRACE_CLOSE_GROUP,
}

function firstDiagnosticLine(result: unknown): string {
  if (typeof result !== 'string') return ''
  for (const line of result.split(/\r?\n/)) { const t = line.trim(); if (t) return t }
  return ''
}

function buildTraceSummary(facts: SwarmToolFacts, locale: HelmxLocale): string {
  const parts: string[] = []
  switch (facts.toolName) {
    case 'swarm_create_group':
    case 'swarm_update_group': if (facts.groupTitle) parts.push(truncateText(facts.groupTitle, 80)); break
    case 'swarm_dispatch_worker':
      if (facts.memberName) parts.push(`@${facts.memberName}`)
      if (facts.taskExcerpt) parts.push(facts.taskExcerpt)
      break
    case 'swarm_board_post':
      if (facts.postKind) parts.push(C.postKindLabel(facts.postKind, locale))
      if (facts.postTargets?.length) parts.push(`-> ${facts.postTargets.slice(0, 4).map((t) => (t === 'all' || t === 'coordinator' ? t : `@${t}`)).join(', ')}`)
      if (facts.taskExcerpt) parts.push(facts.taskExcerpt)
      break
    case 'swarm_board_read': if (facts.postCount !== undefined) parts.push(C.tracePostCount(facts.postCount, locale)); break
    case 'swarm_abort_worker':
      if (facts.memberName) parts.push(`@${facts.memberName}`)
      if (facts.aborted === false) parts.push(C.traceAbortedNoop(locale))
      break
    case 'swarm_switch_worker_model':
    case 'swarm_inspect_worker':
    case 'swarm_archive_worker': if (facts.memberName) parts.push(`@${facts.memberName}`); break
    case 'swarm_close_group': if (facts.retainedCount && facts.retainedCount > 0) parts.push(C.traceRetainedCount(facts.retainedCount, locale)); break
  }
  return parts.join(' · ')
}

export function SwarmToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext(), locale = usePluginLocale(), index = usePluginDoc<SwarmIndexDoc>('index')
  const meta = extractSwarmPresentationMeta(props)
  const facts = useMemo(() => resolveSwarmToolFacts(props.toolName, props.input, meta), [props.toolName, props.input, meta])
  const clickTarget = resolveSwarmToolNavigation(facts, ctx, { index, conversationId: props.conversationId ?? ctx.conversationId })
  const isRunning = props.status === 'running', isError = props.status === 'error' || props.isError === true
  useToolActivity(props.callId, isRunning)
  const nowMs = useElapsedNowMs(isRunning)
  const elapsedMs = isRunning ? (props.startedAt !== undefined && nowMs !== undefined ? Math.max(0, nowMs - props.startedAt) : undefined) : props.durationMs
  // 调用失败只保留左侧红叉（含读屏「失败」文案），不再出失败状态灯；运行中/完成的状态灯照常。
  const lightTone: StatusLightTone = isRunning ? 'working' : 'done'
  const lightLabel = isRunning ? C.traceStatusRunning(locale) : C.traceStatusDone(locale)
  const failedLabel = isError ? C.traceStatusError(locale) : undefined
  const errorLine = isError ? firstDiagnosticLine(props.result) : ''
  const title = resolveLocalizedText(TOOL_TITLES[props.toolName] ?? C.TRACE_UNKNOWN_TOOL, locale)
  const displaySummary = isError && errorLine ? errorLine : buildTraceSummary(facts, locale)
  const seqBadge = facts.seq !== undefined ? `#${facts.seq}` : undefined
  const dispatchStandbyBadge = facts.toolName === 'swarm_dispatch_worker' && facts.wake === false ? <Badge tone="neutral">{resolveLocalizedText(C.TRACE_DISPATCH_STANDBY, locale)}</Badge> : undefined

  const navigation = clickTarget !== undefined ? {
    label: [title, displaySummary, seqBadge, clickTarget.kind === 'member' && facts.memberName ? C.traceOpenMemberLabel(facts.memberName, locale) : C.traceOpenWorkbenchLabel(locale)].filter(Boolean).join(' · '),
    onClick: clickTarget.open,
  } : undefined

  return (
    <TimelineRow
      title={title} icon={isError ? 'x' : facts.toolName === 'swarm_dispatch_worker' ? 'bot' : 'network'} stacked={facts.model !== undefined}
      error={isError} errorLabel={failedLabel} badges={dispatchStandbyBadge} summary={displaySummary}
      secondary={facts.model !== undefined ? <ModelBadge model={facts.model} thinkingLevel={facts.thinkingLevel} /> : undefined}
      detail={props.detail} navigation={navigation}
      status={seqBadge ? <Badge tone="neutral" mono>{seqBadge}</Badge> : undefined}
      statusLight={isError ? undefined : <StatusLight tone={lightTone} label={lightLabel} />}
      trailing={elapsedMs !== undefined ? formatDurationMs(elapsedMs) : undefined}
    />
  )
}
