/**
 * builtin:swarm tool-call timeline renderer.
 */
import { useMemo, type ReactNode } from 'react'
import type { ToolViewProps } from '@helmx/protocol/browser'
import {
  Badge,
  ModelBadge,
  StatusLight,
  TimelineRow,
  formatDurationMs,
  resolveLocalizedText,
  type HelmxLocale,
  type StatusLightTone,
} from '@helmx/ui'
import {
  usePluginContext,
  usePluginDoc,
  usePluginLocale,
  useToolActivity,
} from '@helmx/plugin-client'
import { SWARM_WORKBENCH_PANEL_ID, type SwarmIndexDoc } from './models.ts'
import { isPlainObject, resolveConversationBoardLink } from './board-model.ts'
import { extractSwarmPresentationMeta, resolveSwarmToolClickTarget, resolveSwarmToolFacts, type SwarmToolFacts } from './model-tool-view.ts'
import { useElapsedNowMs } from './hooks.ts'
import * as C from './copy.ts'

const TOOL_TITLES: Readonly<Record<string, typeof C.TRACE_DISPATCH>> = {
  swarm_create_group: C.TRACE_CREATE_GROUP,
  swarm_update_group: C.TRACE_UPDATE_GROUP,
  swarm_dispatch_worker: C.TRACE_DISPATCH,
  swarm_board_post: C.TRACE_BOARD_POST,
  swarm_board_read: C.TRACE_BOARD_READ,
  swarm_board_status: C.TRACE_BOARD_STATUS,
  swarm_abort_worker: C.TRACE_ABORT,
  swarm_switch_worker_model: C.TRACE_SWITCH_MODEL,
  swarm_inspect_worker: C.TRACE_INSPECT,
  swarm_archive_worker: C.TRACE_ARCHIVE,
  swarm_close_group: C.TRACE_CLOSE_GROUP,
}

/**
 * 错误诊断只信任字符串 result 的首个非空行；非字符串（结构化输出 / 缺省）不编造诊断文案，
 * 由调用方回退到业务摘要，失败事实仍由状态灯与错误样式承载。
 */
function firstDiagnosticLine(result: unknown): string {
  if (typeof result !== 'string') return ''
  for (const line of result.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed !== '') return trimmed
  }
  return ''
}

function buildTraceSummary(facts: SwarmToolFacts, locale: HelmxLocale): string {
  const parts: string[] = []
  switch (facts.toolName) {
    case 'swarm_create_group':
    case 'swarm_update_group':
      if (facts.groupTitle) parts.push(facts.groupTitle)
      break
    case 'swarm_dispatch_worker':
      if (facts.memberName) parts.push(`@${facts.memberName}`)
      if (facts.taskExcerpt) parts.push(facts.taskExcerpt)
      break
    case 'swarm_board_post':
      if (facts.postKind && facts.postKind in C.POST_KIND_LABELS) parts.push(C.postKindLabel(facts.postKind, locale))
      if (facts.postTargets?.length) {
        parts.push(`-> ${facts.postTargets.map((t) => (t === 'all' || t === 'coordinator' ? t : `@${t}`)).join(', ')}`)
      }
      if (facts.taskExcerpt) parts.push(facts.taskExcerpt)
      break
    case 'swarm_board_read':
      if (facts.postCount !== undefined) parts.push(C.tracePostCount(facts.postCount, locale))
      break
    case 'swarm_abort_worker':
      if (facts.memberName) parts.push(`@${facts.memberName}`)
      if (facts.aborted === false) parts.push(C.traceAbortedNoop(locale))
      break
    case 'swarm_switch_worker_model':
      if (facts.memberName) parts.push(`@${facts.memberName}`)
      break
    case 'swarm_inspect_worker':
    case 'swarm_archive_worker':
      if (facts.memberName) parts.push(`@${facts.memberName}`)
      break
    case 'swarm_close_group':
      if (facts.retainedCount && facts.retainedCount > 0) parts.push(C.traceRetainedCount(facts.retainedCount, locale))
      break
  }
  return parts.join(' · ')
}

export function SwarmToolView(props: ToolViewProps): ReactNode {
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const index = usePluginDoc<SwarmIndexDoc>('index')

  const meta = extractSwarmPresentationMeta(props)
  const facts = useMemo(() => resolveSwarmToolFacts(props.toolName, props.input, meta), [props.toolName, props.input, meta])
  const viewerConvId = props.conversationId ?? ctx.conversationId

  const targetGroupId = useMemo(() => {
    if (typeof meta?.['groupId'] === 'string' && meta['groupId']) return meta['groupId']
    if (isPlainObject(props.input) && typeof props.input['groupId'] === 'string' && props.input['groupId']) return props.input['groupId']
    return resolveConversationBoardLink(viewerConvId, index)?.groupId
  }, [meta, props.input, viewerConvId, index])

  const memberLookup = useMemo(() => {
    const byName = new Map<string, number>()
    if (targetGroupId && Array.isArray(index?.workers)) {
      for (const w of index.workers) {
        if (w?.groupId === targetGroupId && typeof w.name === 'string' && w.name && typeof w.conversationId === 'number' && !byName.has(w.name)) {
          byName.set(w.name, w.conversationId)
        }
      }
    }
    return (name: string): number | undefined => byName.get(name)
  }, [index, targetGroupId])

  const clickTarget = useMemo(() => resolveSwarmToolClickTarget(facts, { memberLookup }), [facts, memberLookup])
  const isRunning = props.status === 'running'
  // 协议 isError 独立于 status：宿主归一化可传 status='done' + isError=true（调用已结束但结果为错误），
  // 只看 status 会把失败行渲染成成功并隐藏错误摘要，故两者任一成立即为失败。
  const isError = props.status === 'error' || props.isError === true
  useToolActivity(props.callId, isRunning)

  const nowMs = useElapsedNowMs(isRunning)
  const elapsedMs = isRunning
    ? props.startedAt !== undefined && nowMs !== undefined ? Math.max(0, nowMs - props.startedAt) : undefined
    : props.durationMs

  const lightTone: StatusLightTone = isRunning ? 'working' : isError ? 'failed' : 'done'
  const lightLabel = isRunning ? C.traceStatusRunning(locale) : isError ? C.traceStatusError(locale) : C.traceStatusDone(locale)
  const errorLine = isError ? firstDiagnosticLine(props.result) : ''
  const title = resolveLocalizedText(TOOL_TITLES[props.toolName] ?? C.TRACE_UNKNOWN_TOOL, locale)
  const summary = buildTraceSummary(facts, locale)
  const displaySummary = isError && errorLine ? errorLine : summary
  const seqBadge = facts.seq !== undefined ? `#${facts.seq}` : undefined

  const navigation = clickTarget !== undefined ? {
    label: [title, displaySummary, seqBadge, clickTarget.kind === 'member' && facts.memberName
      ? C.traceOpenMemberLabel(facts.memberName, locale)
      : C.traceOpenWorkbenchLabel(locale)].filter(Boolean).join(' · '),
    onClick: () => {
      if (clickTarget.kind === 'member') {
        ctx.openConversationDrawer(clickTarget.conversationId)
        return
      }
      const focusParams: Record<string, unknown> = {}
      if (targetGroupId !== undefined) focusParams['groupId'] = targetGroupId
      if (facts.seq !== undefined) focusParams['postSeq'] = facts.seq
      ctx.openWorkbench(SWARM_WORKBENCH_PANEL_ID, Object.keys(focusParams).length > 0 ? focusParams : undefined)
    },
  } : undefined

  return (
    <TimelineRow
      title={title}
      icon={facts.toolName === 'swarm_dispatch_worker' ? 'bot' : 'network'}
      error={isError}
      summary={displaySummary}
      secondary={
        facts.model !== undefined ? (
          <ModelBadge model={facts.model} thinkingLevel={facts.thinkingLevel} />
        ) : undefined
      }
      disclosure={props.disclosure}
      navigation={navigation}
      status={(
        <>
          {seqBadge ? <Badge tone="neutral" mono>{seqBadge}</Badge> : null}
          <StatusLight tone={lightTone} label={lightLabel} />
        </>
      )}
      trailing={elapsedMs !== undefined ? formatDurationMs(elapsedMs) : undefined}
    />
  )
}
