/**
 * builtin:swarm crash-recovery & boot-reconciliation helpers:
 * - authoritative inflight submission classification (pi_submissions);
 * - settled member timeline outcome classification;
 * - orphan conversation tag & worktree hold cleanup on boot.
 */
import {
  HelmxError, isJsonObject, type ConversationEntry, type ConversationSummary, type HelmxHostApi, type HelmxPluginContext,
} from '@helmx/protocol'
import { lastAssistantText, truncate } from '../entry-text.js'
import { errorMessageOf, isConversationNotFoundError } from '../shared-helpers.js'
import {
  ARCHIVED_COORDINATOR_TAG, ARCHIVED_WORKER_TAG, COORDINATOR_TAG, SWARM_PLUGIN_ID, WORKER_TAG, MAX_UNANSWERED_RECOVERY_RETRIES,
  isStatusActiveRun, setConversationTags,
  type CollabGroupRuntime, type CollabGroupRecord, type GroupMemberState, type InflightReportIntent, type UnansweredRecoveryState,
} from './contracts.js'
import { WORKTREE_PLUGIN_ID, cleanupManagedWorktree, isUsageUnverifiableWorktreeError, releaseWorktreeHoldById } from './worktree-bridge.js'

export type InflightIntentStatus = 'missing_conv' | 'active' | 'settled' | 'unanswered' | 'uncommitted'

export async function classifyInflightIntent(
  host: Pick<HelmxHostApi, 'getConversationSubmission'>, conversationId: number, summary: Pick<ConversationSummary, 'status' | 'completionSeq'> | undefined, intent: { requestId: string },
): Promise<InflightIntentStatus> {
  if (summary === undefined) return 'missing_conv'
  try {
    const sub = await host.getConversationSubmission(conversationId, intent.requestId)
    if (sub === undefined) return 'uncommitted'
    return sub.status === 'queued' || sub.status === 'placed' ? 'active' : sub.status === 'done' ? 'settled' : 'unanswered'
  } catch (err) { if (isConversationNotFoundError(err)) return 'missing_conv'; throw err }
}

export async function isWakeCompletionLatchInFlight(
  host: Pick<HelmxHostApi, 'getConversationSubmission'>,
  member: Pick<GroupMemberState, 'conversationId' | 'lastWakeCompletionSeq' | 'lastWakeRequestId'>,
  summary: Pick<ConversationSummary, 'status' | 'completionSeq'>,
): Promise<boolean> {
  if (member.lastWakeCompletionSeq === undefined || summary.completionSeq > member.lastWakeCompletionSeq) return false
  if (isStatusActiveRun(summary.status)) return true
  if (!member.lastWakeRequestId) return false
  return await classifyInflightIntent(host, member.conversationId, summary, { requestId: member.lastWakeRequestId }) === 'active'
}

export function nextUnansweredRecovery(intent: { requestId: string; attempt?: number }, toSeq: number): UnansweredRecoveryState {
  const attempt = intent.attempt ?? Number(/:r(\d+)$/.exec(intent.requestId)?.[1] ?? 0)
  return attempt < MAX_UNANSWERED_RECOVERY_RETRIES
    ? { toSeq, nextAttempt: attempt + 1 }
    : { toSeq, nextAttempt: attempt, exhausted: true }
}

export function clearWakeLatch(target: GroupMemberState, expected?: Pick<GroupMemberState, 'lastWakeCompletionSeq' | 'lastWakeRequestId'>): void | false {
  if (expected && (target.lastWakeCompletionSeq !== expected.lastWakeCompletionSeq || target.lastWakeRequestId !== expected.lastWakeRequestId)) return false
  delete target.lastWakeCompletionSeq
  delete target.lastWakeRequestId
}

export function noteWakeLatch(target: GroupMemberState, intent: { requestId: string; baseCompletionSeq: number }, liveCompletionSeq?: number): void {
  target.lastWakeCompletionSeq = Math.max(intent.baseCompletionSeq, liveCompletionSeq ?? intent.baseCompletionSeq)
  target.lastWakeRequestId = intent.requestId
}

export function clearMemberTaskFields(target: GroupMemberState, includeWakeup = false): void {
  clearWakeLatch(target)
  delete target.lastWakeTaskSeq
  delete target.silentExitNudgeSeq
  delete target.inflightNudge
  delete target.nudgeRecovery
  if (includeWakeup) {
    delete target.inflightWakeup
    delete target.wakeupRecovery
  }
}

export function advanceWakeCursor(member: GroupMemberState, toSeq: number, actionableSeq?: number): void {
  member.readCursorSeq = Math.max(member.readCursorSeq, toSeq)
  if (actionableSeq !== undefined) member.lastWakeTaskSeq = Math.max(member.lastWakeTaskSeq ?? 0, actionableSeq)
  delete member.wakeupRecovery
}

export function completeCoordinatorReport(group: CollabGroupRecord, intent: InflightReportIntent): void {
  if (!intent.requestId.startsWith('swarm-report-idle:')) group.coordinatorNotifiedSeq = Math.max(group.coordinatorNotifiedSeq, intent.toSeq)
  if (intent.hadActiveWorkers) group.lastReportHadActiveWorkers = true
  else delete group.lastReportHadActiveWorkers
  delete group.inflightReport
  delete group.reportRecovery
}

export const hasUnresolvedTask = (member: GroupMemberState): boolean =>
  member.lastWakeTaskSeq !== undefined && (member.lastPostSeq ?? 0) < member.lastWakeTaskSeq

export function submitWorkerInput(
  host: Pick<HelmxHostApi, 'submitInputGuarded'>, conversationId: number, body: string, requestId: string,
  stateChangeSeq: number | undefined, meta: NonNullable<Parameters<HelmxHostApi['submitInputGuarded']>[2]>['meta'],
) {
  return host.submitInputGuarded(conversationId, body, { whenBusy: 'followUp', requestId, meta }, {
    expectedOwnership: 'helmx', ...(stateChangeSeq !== undefined ? { expectedStateSeq: stateChangeSeq } : {}),
  })
}

export type MemberSettledClassification =
  | { kind: 'pending_queue' } | { kind: 'aborted' } | { kind: 'completed' } | { kind: 'failed'; error?: string }

function matchesMemberWakeOrNudgeInput(entry: ConversationEntry, groupId: string, memberName: string, taskSeq: number): boolean {
  if (entry.kind !== 'helmx.input' || !isJsonObject(entry.data) || typeof entry.data['id'] !== 'string') return false
  const id = entry.data['id'].replace(/:r\d+$/, '')
  if (id === `swarm-nudge:${groupId}:${memberName}:${taskSeq}`) return true
  const prefix = `swarm-wakeup:${groupId}:${memberName}:`
  if (!id.startsWith(prefix)) return false
  const dash = id.indexOf('-', prefix.length)
  if (dash <= prefix.length) return false
  const toSeq = Number(id.slice(dash + 1))
  return Number.isInteger(toSeq) && toSeq >= taskSeq
}

export function classifyMemberDetailOutcome(
  entries: readonly ConversationEntry[],
  summary: Pick<ConversationSummary, 'status' | 'completionSeq' | 'lastError'>,
  groupId: string,
  member: Pick<GroupMemberState, 'name' | 'lastWakeTaskSeq' | 'lastWakeCompletionSeq'>,
): MemberSettledClassification {
  if (summary.status === 'error') return { kind: 'failed', ...(summary.lastError !== undefined ? { error: summary.lastError } : {}) }
  const taskSeq = member.lastWakeTaskSeq
  if (taskSeq === undefined) return { kind: 'pending_queue' }
  const completionAdvanced = member.lastWakeCompletionSeq === undefined || summary.completionSeq > member.lastWakeCompletionSeq
  let lastInputIdx = -1
  for (let i = entries.length - 1; i >= 0; i -= 1) if (entries[i]!.kind === 'helmx.input') { lastInputIdx = i; break }
  if (!completionAdvanced && (lastInputIdx === -1 || !matchesMemberWakeOrNudgeInput(entries[lastInputIdx]!, groupId, member.name, taskSeq))) {
    return { kind: 'pending_queue' }
  }
  const tail = lastInputIdx >= 0 ? entries.slice(lastInputIdx + 1) : entries
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const entry = tail[i]!
    if (entry.kind !== 'pi.assistant' || !Array.isArray(entry.model)) continue
    for (let j = entry.model.length - 1; j >= 0; j -= 1) {
      const msg = entry.model[j]
      if (!isJsonObject(msg) || msg['role'] !== 'assistant') continue
      if (msg['stopReason'] === 'aborted' || msg['stopReason'] === 'toolUse') return { kind: 'aborted' }
      if (msg['stopReason'] === 'error') {
        const errText = typeof msg['errorMessage'] === 'string' ? msg['errorMessage'].trim() : ''
        return { kind: 'failed', ...(errText !== '' ? { error: errText } : {}) }
      }
      return { kind: 'completed' }
    }
  }
  return { kind: 'aborted' }
}

export async function collectMemberLastReplySummary(host: Pick<HelmxHostApi, 'getConversationDetail' | 'redact'>, conversationId: number): Promise<string> {
  const lastText = lastAssistantText((await host.getConversationDetail(conversationId, { limit: 10 })).entries).trim()
  return lastText === '' ? '' : truncate(host.redact(lastText), 600)
}

export async function reconcileOrphanConversations(ctx: HelmxPluginContext, groups: Iterable<CollabGroupRecord>): Promise<void> {
  const activeCoordinators = new Set<number>(), activeWorkers = new Set<number>()
  for (const group of groups) {
    if (group.status !== 'active') continue
    activeCoordinators.add(group.coordinatorConversationId)
    for (const member of group.members) if (member.lifecycle === 'active') activeWorkers.add(member.conversationId)
  }
  const changes: Array<[Pick<ConversationSummary, 'id' | 'tags'>, string, string[]]> = []
  ctx.host.visitConversations({ visit({ id, tags, parentConversationId }) {
    const coord = tags.includes(COORDINATOR_TAG), worker = tags.includes(WORKER_TAG)
    if (activeCoordinators.has(id)) {
      if (!coord || tags.includes(ARCHIVED_COORDINATOR_TAG)) changes.push([{ id, tags }, COORDINATOR_TAG, [ARCHIVED_COORDINATOR_TAG]])
    } else if (activeWorkers.has(id)) {
      if (!worker || coord || tags.includes(ARCHIVED_WORKER_TAG)) changes.push([{ id, tags }, WORKER_TAG, [ARCHIVED_WORKER_TAG, COORDINATOR_TAG]])
    } else if (worker || (coord && parentConversationId !== undefined)) {
      changes.push([{ id, tags }, ARCHIVED_WORKER_TAG, [WORKER_TAG, COORDINATOR_TAG]])
    } else if (coord) changes.push([{ id, tags }, ARCHIVED_COORDINATOR_TAG, [COORDINATOR_TAG]])
  } })
  for (const change of changes) await setConversationTags(ctx, ...change)
}

async function listSwarmHolds(ctx: HelmxPluginContext) {
  try {
    const { worktrees } = await ctx.host.invokeAction(WORKTREE_PLUGIN_ID, 'list_worktrees', {}) as {
      worktrees?: Array<{ id: string; status: string; hold?: { pluginId: string; holdId: string } }>
    }
    return (worktrees ?? []).filter(wt => wt.status === 'active' && wt.hold?.pluginId === SWARM_PLUGIN_ID)
  } catch (error) {
    if (error instanceof HelmxError && (error.code === 'unknown_plugin' || error.code === 'plugin_disabled' || error.code === 'unknown_action')) return []
    throw error
  }
}

// An empty store cannot authorize relabeling active conversations or reclaiming their worktrees.
export async function assertSwarmStateAvailable(ctx: HelmxPluginContext, groups: CollabGroupRuntime): Promise<void> {
  for (const _ of groups.listGroups()) return
  let tagged: string | undefined
  ctx.host.visitConversations({ visit({ id, tags }) {
    if (!tags.includes(COORDINATOR_TAG) && !tags.includes(WORKER_TAG)) return
    tagged = `会话 #${id}`
    return false
  } })
  const resource = tagged ?? (await listSwarmHolds(ctx))[0]?.id
  if (resource) throw new HelmxError('swarm_state_missing', `Swarm 数据库为空，但 ${resource} 仍关联协作组。已停止恢复，请核实数据目录并恢复完整备份。`, 500)
}

export async function reconcileOrphanWorktreeHolds(
  ctx: HelmxPluginContext, groups: ReadonlyMap<string, CollabGroupRecord>,
  isDispatching: (id: string, name: string) => boolean, logDiagnostic: (message: string) => void, isAlive: () => boolean,
): Promise<void> {
  for (const wt of await listSwarmHolds(ctx)) {
    // The active map is cleared on shutdown and no longer proves that a hold is orphaned.
    if (!isAlive()) return
    const holdId = wt.hold?.holdId ?? ''
    // A replay may acquire a hold before committing its member, or commit while another tree is cleaned.
    const [id, name] = holdId.split(':')
    if (id && name && (isDispatching(id, name) || groups.get(id)?.members.some(m =>
      m.name === name && m.lifecycle === 'active' && m.worktreeId === wt.id))) continue
    if (holdId === '') { logDiagnostic(`跳过空 holdId 的孤儿 worktree '${wt.id}'`); continue }
    try {
      await cleanupManagedWorktree(ctx, wt.id)
      logDiagnostic(`已回收孤儿 worktree '${wt.id}' (holdId=${holdId})`)
    } catch (err) {
      if (isUsageUnverifiableWorktreeError(err) || (err instanceof HelmxError && (err.code === 'worktree_dirty' || err.code === 'worktree_missing'))) {
        try {
          await releaseWorktreeHoldById(ctx, holdId, wt.id)
          logDiagnostic(`已保留孤儿工作树登记 '${wt.id}' 并解除 Swarm 持有锁，请核实后再清理。${errorMessageOf(err)}`)
        } catch (releaseError) {
          logDiagnostic(`已保留孤儿工作树登记 '${wt.id}'，解除 Swarm 持有锁失败。${errorMessageOf(releaseError)}`)
        }
        continue
      }
      logDiagnostic(`回收孤儿 worktree '${wt.id}' 失败（已跳过不阻断启动）：${errorMessageOf(err)}`)
    }
  }
}
