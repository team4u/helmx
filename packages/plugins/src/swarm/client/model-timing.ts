/**
 * Pure timing derivations for builtin:swarm client surfaces (delegates elapsed math to @helmx/ui).
 */
import type { ConversationStatus, ConversationSummary } from '@helmx/protocol/browser'
import {
  DEFAULT_HELMX_LOCALE, formatCompactTimestamp, formatDurationMs, formatOffsetMs, formatStopwatchMs,
  resolveConversationTiming, type ConversationTimingSnapshot, type HelmxLocale,
} from '@helmx/ui'
import type { BoardMemberView, BoardStateDoc, CollabGroupStatus } from './board-model.ts'
import * as C from './copy.ts'

export interface MemberTimingFields { runDurationMs?: number; runStartedAt?: number; pendingAskSince?: number; pendingAskCount?: number; turnCount?: number }
export interface MemberTimingInput extends MemberTimingFields { liveState: BoardMemberView['liveState']; lifecycle?: BoardMemberView['lifecycle']; createdAt?: number }
export interface GroupTimingView { label: string; tooltip: string; membersTotalRunMs?: number }
export interface TrayMemberTimingView { label: string; tooltip: string; isWarn: boolean }
export interface PanelMemberTimingView { label: string; tooltip: string; tone: 'warn' | 'live' | 'settled' }
export interface PostTimeDisplay { label: string; fullTimestamp: string }

export function extractMemberTimingFields(member: BoardMemberView, summary: ConversationSummary | undefined, groupStatus: CollabGroupStatus): MemberTimingFields {
  const isSettled = groupStatus === 'closed' || member.lifecycle === 'archived'
  if (isSettled) {
    const runDurationMs = member.runDurationMs ?? summary?.runDurationMs
    const turnCount = member.turnCount ?? (summary && summary.completionSeq > 0 ? summary.completionSeq : undefined)
    return { ...(runDurationMs !== undefined ? { runDurationMs } : {}), ...(turnCount !== undefined ? { turnCount } : {}) }
  }
  const runDurationMs = summary?.runDurationMs ?? member.runDurationMs
  const runStartedAt = summary?.runStartedAt ?? member.runStartedAt
  const pendingAskSince = summary?.pendingAskSince ?? member.pendingAskSince
  const pendingAskCount = summary && summary.pendingAskCount > 0 ? summary.pendingAskCount : undefined
  const turnCount = summary?.completionSeq ?? member.turnCount
  return {
    ...(runDurationMs !== undefined ? { runDurationMs } : {}),
    ...(runStartedAt !== undefined ? { runStartedAt } : {}),
    ...(pendingAskSince !== undefined ? { pendingAskSince } : {}),
    ...(pendingAskCount !== undefined ? { pendingAskCount } : {}),
    ...(turnCount !== undefined ? { turnCount } : {}),
  }
}

export function boardExecutions(view: Pick<BoardStateDoc, 'group' | 'members'>, conversations: readonly ConversationSummary[]) {
  const byId = new Map(conversations.map(c => [c.id, c]))
  return view.members.map(member => {
    const summary = byId.get(member.conversationId)
    const settled = view.group.status === 'closed' || member.lifecycle === 'archived'
    const timing = extractMemberTimingFields(member, summary, view.group.status)
    const state = member.liveState
    const liveState = settled && (state === 'working' || state === 'blocked') ? 'idle'
      : timing.pendingAskCount ? 'blocked' : state
    const model = (!settled && summary?.model?.trim()) || member.model?.trim() || undefined
    const level = (!settled && summary ? summary.thinkingLevel : member.thinkingLevel)?.trim()
    return { ...member, ...timing, liveState, model, thinkingLevel: level && level !== 'off' ? level : undefined }
  })
}

export function resolveMemberTimingSnapshot(member: MemberTimingInput, options: { isSettled: boolean; nowMs?: number }): ConversationTimingSnapshot {
  const { isSettled, nowMs } = options
  const status: ConversationStatus = isSettled
    ? (member.liveState === 'done' || member.liveState === 'error' ? member.liveState : 'idle')
    : (member.liveState === 'missing' ? 'idle' : member.liveState)
  return resolveConversationTiming(
    {
      status,
      ...(member.runDurationMs !== undefined ? { runDurationMs: member.runDurationMs } : {}),
      ...(!isSettled && member.runStartedAt !== undefined ? { runStartedAt: member.runStartedAt } : {}),
      ...(!isSettled && member.pendingAskSince !== undefined ? { pendingAskSince: member.pendingAskSince } : {}),
      ...(!isSettled && member.pendingAskCount && member.pendingAskCount > 0 ? { pendingAskCount: member.pendingAskCount } : {}),
    },
    isSettled ? undefined : nowMs,
  )
}

function buildMemberTooltip(timing: ConversationTimingSnapshot, input: Pick<MemberTimingInput, 'turnCount' | 'createdAt'>, order: 'tray' | 'panel', locale: HelmxLocale): string {
  const lines: string[] = []
  if (timing.waitingMs !== undefined) lines.push(C.timingTooltipWaiting(formatStopwatchMs(timing.waitingMs), locale))
  const totalText = timing.totalRunMs !== undefined ? (timing.isRunning ? formatStopwatchMs(timing.totalRunMs) : formatDurationMs(timing.totalRunMs)) : ''
  const curLine = timing.currentRunMs !== undefined ? C.timingTooltipCurrentTurn(formatStopwatchMs(timing.currentRunMs), locale) : undefined
  const totLine = totalText ? C.timingTooltipCumulativeRun(totalText, locale) : undefined
  for (const line of order === 'tray' ? [curLine, totLine] : [totLine, curLine]) if (line) lines.push(line)
  if (input.turnCount !== undefined) lines.push(C.timingTooltipTurns(input.turnCount, locale))
  if (order === 'panel' && input.createdAt !== undefined && Number.isFinite(input.createdAt) && input.createdAt > 0) {
    lines.push(C.timingTooltipJoinedAt(formatCompactTimestamp(input.createdAt), locale))
  }
  return lines.join('\n')
}

export function resolveGroupTimingView(group: BoardStateDoc['group'], members: readonly MemberTimingInput[], nowMs: number | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): GroupTimingView | undefined {
  if (!Number.isFinite(group.createdAt) || group.createdAt <= 0) return undefined
  let label = '', closedTs: number | undefined
  if (group.status === 'closed') {
    const endAt = group.closedAt && Number.isFinite(group.closedAt) && group.closedAt > 0 ? group.closedAt : group.updatedAt
    if (!Number.isFinite(endAt) || endAt < group.createdAt) return undefined
    label = formatDurationMs(endAt - group.createdAt); closedTs = endAt
  } else {
    if (nowMs === undefined || !Number.isFinite(nowMs)) return undefined
    label = formatStopwatchMs(Math.max(0, nowMs - group.createdAt))
  }
  if (!label) return undefined

  let membersTotalRunMs = 0, hasMemberRun = false, hasRunning = false
  for (const m of members) {
    const timing = resolveMemberTimingSnapshot(m, { isSettled: group.status === 'closed' || m.lifecycle === 'archived', nowMs })
    if (timing.totalRunMs !== undefined) { membersTotalRunMs += timing.totalRunMs; hasMemberRun = true }
    if (timing.isRunning && timing.currentRunMs !== undefined) hasRunning = true
  }

  const lines = [C.timingTooltipEndToEnd(label, locale)]
  if (hasMemberRun) { const totalText = hasRunning ? formatStopwatchMs(membersTotalRunMs) : formatDurationMs(membersTotalRunMs); if (totalText) lines.push(C.timingTooltipMembersTotal(totalText, locale)) }
  lines.push(C.timingTooltipCreatedAt(formatCompactTimestamp(group.createdAt), locale))
  if (group.status === 'closed' && closedTs && closedTs > 0) lines.push(C.timingTooltipClosedAt(formatCompactTimestamp(closedTs), locale))
  return { label, tooltip: lines.join('\n'), ...(hasMemberRun ? { membersTotalRunMs } : {}) }
}

export function resolveTrayMemberTimingView(item: MemberTimingInput, nowMs: number | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): TrayMemberTimingView | undefined {
  const timing = resolveMemberTimingSnapshot(item, { isSettled: false, nowMs })
  if (timing.isBlocked && timing.waitingMs !== undefined) {
    const w = formatStopwatchMs(timing.waitingMs)
    if (w) return { label: C.timingWaitingLabel(w, locale), tooltip: buildMemberTooltip(timing, item, 'tray', locale), isWarn: true }
  } else if (timing.isRunning && timing.currentRunMs !== undefined) {
    const cur = formatStopwatchMs(timing.currentRunMs)
    if (cur) return { label: cur, tooltip: buildMemberTooltip(timing, item, 'tray', locale), isWarn: false }
  }
  return undefined
}

export function resolvePanelMemberTimingView(row: MemberTimingInput, groupStatus: CollabGroupStatus, nowMs: number | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): PanelMemberTimingView | undefined {
  const isSettled = groupStatus === 'closed' || row.lifecycle === 'archived'
  const timing = resolveMemberTimingSnapshot(row, { isSettled, nowMs })
  let label: string | undefined, tone: PanelMemberTimingView['tone'] = 'settled'
  if (!isSettled && timing.isBlocked && timing.waitingMs !== undefined) {
    const w = formatStopwatchMs(timing.waitingMs); if (w) { label = C.timingWaitingLabel(w, locale); tone = 'warn' }
  } else if (!isSettled && (timing.isBlocked || timing.isRunning) && timing.currentRunMs !== undefined) {
    const cur = formatStopwatchMs(timing.currentRunMs); if (cur) { label = cur; tone = 'live' }
  } else if (timing.settledRunMs > 0) label = formatDurationMs(timing.settledRunMs)
  return label ? { label, tooltip: buildMemberTooltip(timing, row, 'panel', locale), tone } : undefined
}

export function resolvePostTimeDisplay(postCreatedAt: number, groupCreatedAt: number): PostTimeDisplay | undefined {
  if (!Number.isFinite(postCreatedAt) || postCreatedAt <= 0) return undefined
  const fullTimestamp = formatCompactTimestamp(postCreatedAt)
  const delta = Number.isFinite(groupCreatedAt) && groupCreatedAt > 0 ? postCreatedAt - groupCreatedAt : -1
  return { label: (delta >= 0 ? formatOffsetMs(delta) : '') || fullTimestamp, fullTimestamp }
}
