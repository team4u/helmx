/**
 * builtin:swarm single-point action & model-tool declarations (11 business tools + 1 query action + 1 UI completer).
 */
import type { ConversationScope, HelmxPluginContext, MaybePromise, PluginActionContext, Schema } from '@helmx/protocol'
import { DIRECT_WORK_GUIDELINE } from '../dispatch-guidelines.js'
import {
  BOARD_POST_LABELS, COORDINATOR_SCOPE, HISTORY_PARTICIPANT_SCOPE, PARTICIPANT_SCOPE, isMemberStandby, memberDisplayRef, readCallerPrincipal,
  type BoardPost, type BoardViewDoc, type RetainedWorktreeInfo, type SwarmCoordinator, type UncleanedWorktreeInfo,
} from './contracts.js'
import * as Schemas from './action-schemas.js'
import {
  checkCoordinatorEligibility, createGroupHandlers, createSwarmDispatchGuard, ensureCoordinatorGroup,
  getInflightGroupCreation, type EnsureCoordinatorGroupInput, type ListGroupSummary,
} from './actions-group.js'
import { createWorkerHandlers, type DispatchInput, type InspectWorkerResult } from './actions-worker.js'
import { createBoardHandlers } from './actions-board.js'
import { truncateUtf8 } from './board-router.js'

export {
  checkCoordinatorEligibility, ensureCoordinatorGroup, getInflightGroupCreation,
  type DispatchInput, type EnsureCoordinatorGroupInput, type ListGroupSummary,
}

const boundedText = (v: string, max: number): string | undefined => { const t = v.trim(); return t === '' ? undefined : t.length > max ? t.slice(0, max) : t }
const callKeyOf = (c: PluginActionContext): string | undefined => c.conversationId !== undefined && c.callId?.trim() ? `${c.conversationId}:${c.callId}` : undefined

function formatBoardPostLine(p: BoardPost): string {
  const wt = p.worktreeSnapshot
    ? ` [worktree ${p.worktreeSnapshot.branch ?? p.worktreeSnapshot.worktreeId}: dirty=${p.worktreeSnapshot.dirtyCount}${p.worktreeSnapshot.commitsAhead !== undefined ? `, +${p.worktreeSnapshot.commitsAhead}` : ''}]` : ''
  const refs = p.refs.length > 0 ? ` refs=${p.refs.map((r) => `#${r}`).join(',')}` : ''
  return `#${p.seq} [${p.kind}] ${p.from} -> ${p.to.join(', ')}${refs}${wt}: ${p.body}`
}

function formatBoardStatusSummary(view: BoardViewDoc): string {
  const lines = [
    `Group "${view.group.title}" (${view.group.id}, status=${view.group.status}, headSeq=${view.group.headSeq})`,
    `Headline [${view.headline.tone}/${view.headline.kind}]: ${view.headline.text}`,
  ]
  if (view.activeWorkingMembers.length > 0) lines.push(`Active working members: ${view.activeWorkingMembers.map((m) => `@${m}`).join(', ')}`)
  if (view.members.length > 0) {
    const activeCount = view.members.filter((m) => m.lifecycle === 'active').length
    const cap = view.group.maxWorkersPerGroup !== undefined ? `active ${activeCount}/${view.group.maxWorkersPerGroup}, total ${view.members.length}` : `${view.members.length}`
    lines.push(`Members (${cap}): ${view.members.map((m) => {
      const paused = m.pausedWakeupCount ?? 0
      const stateText = isMemberStandby(m) ? 'standby' : m.liveState
      return `@${m.name} (${memberDisplayRef(m)}, ${m.lifecycle}, ${stateText}${m.model !== undefined ? `, model=${m.model}${m.thinkingLevel !== undefined ? `(${m.thinkingLevel})` : ''}` : ''}, cursor=${m.readCursorSeq}/${m.pendingWakeupSeq}${paused > 0 ? `, pausedWakeups=${paused}` : ''}${m.worktreeId !== undefined ? `, worktree=${m.worktreeId}` : ''})`
    }).join('; ')}`)
  }
  if (view.nextArchivedBefore !== undefined) lines.push(`Continue archived members with archivedBefore=${view.nextArchivedBefore}`)
  if (view.group.retainedWorktrees?.length) {
    lines.push(`Retained worktrees: ${view.group.retainedWorktrees.map((w) => `@${w.memberName}:${w.branch} (+${w.commitsAhead}, ${w.nodeId !== 'local' ? `node=${w.nodeId}, ` : ''}${w.path})`).join('; ')}`)
  }
  if (view.posts.length > 0) {
    const recent = view.posts.slice(-5).map(formatBoardPostLine)
    lines.push(`Recent posts (${recent.length}/${view.posts.length}):\n${recent.join('\n')}`)
  }
  return lines.join('\n')
}

function formatInspectWorkerSummary(res: InspectWorkerResult): string {
  const header = `Member @${res.name} (#${res.conversationId}, group=${res.groupId}, profile=${res.profileId}, status=${res.status}${res.worktreeId !== undefined ? `, worktree=${res.worktreeId}` : ''}${res.doing !== null ? `, doing="${res.doing}"` : ''}, artifacts=${res.artifacts.length})`
  if (res.recentEntries.length === 0) return header
  const entries = res.recentEntries.slice(-5).map((e) => `- [${e.kind}] ${e.text}`)
  return `${header}\nRecent timeline (${entries.length}/${res.recentEntries.length}):\n${entries.join('\n')}`
}

const groupMeta = (groupId: string, title: string): Record<string, unknown> => {
  const groupTitle = boundedText(title, 120)
  return { groupId, ...(groupTitle ? { groupTitle } : {}) }
}

function postSummary(post: BoardPost) {
  const targets = post.resolvedTargets.length ? post.resolvedTargets : post.to
  const names = targets.slice(0, 2).map(name => name === 'all' || name === 'coordinator' || name.startsWith('@') ? name : `@${name}`).join(', ')
  const route = `${names}${targets.length > 2 ? ` +${targets.length - 2}` : ''}`
  const kind = BOARD_POST_LABELS[post.kind]
  const suffix = `${route ? ` → ${route}` : ''} · #${post.seq}`
  return { en: kind.en + suffix, 'zh-CN': kind['zh-CN'] + suffix }
}

function boardStatusSummary({ group, headline, activeWorkingMembers }: BoardViewDoc) {
  if (headline.kind === 'blocker' || headline.kind === 'stall') return BOARD_POST_LABELS[headline.kind]
  if (headline.kind === 'unmerged') return { en: 'Unmerged branches', 'zh-CN': '分支待合入' }
  if (group.status === 'closed') return { en: 'Closed', 'zh-CN': '已结单' }
  return { en: `${activeWorkingMembers.length} working`, 'zh-CN': `${activeWorkingMembers.length} 人执行中` }
}

function workerCapacityMeta({ activeWorkerCount, maxWorkersPerGroup, remainingWorkerSlots }: Pick<Schemas.DispatchWorkerResult, 'activeWorkerCount' | 'maxWorkersPerGroup' | 'remainingWorkerSlots'>) {
  return { activeWorkerCount, maxWorkersPerGroup, remainingWorkerSlots }
}

function detailWorktrees(worktrees: readonly (RetainedWorktreeInfo | UncleanedWorktreeInfo)[], redact: (value: string) => string) {
  return worktrees.slice(0, Schemas.TOOL_WORKTREE_LIMIT).map((w) => ({
    memberName: truncateUtf8(redact(w.memberName), 32), nodeId: truncateUtf8(redact(w.nodeId), 128), worktreeId: truncateUtf8(redact(w.worktreeId), 384),
    branch: truncateUtf8(redact(w.branch), 128), path: truncateUtf8(redact(w.path), 256),
    ...('commitsAhead' in w ? { commitsAhead: w.commitsAhead } : {}),
  }))
}

export function registerSwarmActions(ctx: HelmxPluginContext, coordinator: SwarmCoordinator): void {
  const redact = (value: string) => ctx.host.redact(value)
  const guard = createSwarmDispatchGuard()
  const { createGroup, updateGroup, closeGroup, listGroups } = createGroupHandlers(ctx, coordinator, guard)
  const { dispatchWorker, abortWorker, switchWorkerModel, inspectWorker, archiveWorker } = createWorkerHandlers(ctx, coordinator, guard)
  const { boardPost, boardRead, boardStatus, completeBoardMembers } = createBoardHandlers(ctx, coordinator)

  function registerTool<TIn, TOut>(spec: {
    id: string; cli: string; command?: string; description: string; scope?: ConversationScope; idempotent?: boolean
    promptSnippet?: string; promptGuidelines?: string[]; inputSchema: Schema<TIn>; outputSchema: Schema<TOut>
    handler: (input: TIn, context: PluginActionContext) => MaybePromise<TOut>
    formatOutput: (input: NoInfer<TIn>, output: NoInfer<TOut>) => string
    projectPresentationMeta: (input: NoInfer<TIn>, output: NoInfer<TOut>) => Record<string, unknown>
  }): void {
    const { cli, command = spec.id.replaceAll('_', '-'), formatOutput, ...action } = spec
    ctx.action<TIn, TOut>({
      ...action,
      cli: { command: ['swarm', command], description: cli },
      exposeAsTool: { name: `swarm_${spec.id}`, replay: 'safe', formatOutput },
      presentationMetaSchema: Schemas.swarmToolPresentationMetaSchema,
    })
  }

  const groupPresentation = (_input: unknown, { groupId, group, maxWorkersPerGroup }: Schemas.GroupResult) => {
    const title = redact(group.title)
    return {
      ...groupMeta(groupId, title), summary: boundedText(title.replace(/\s+/g, ' '), 80) ?? groupId,
      activeWorkerCount: group.activeWorkerCount, maxWorkersPerGroup,
    }
  }

  registerTool({
    id: 'create_group', cli: 'Create an active swarm collaboration group',
    description: 'Start a peer swarm collaboration board on the current top-level human conversation (unlocks swarm_* tools; default cap is 12 concurrent active workers per group—check maxWorkersPerGroup in the output and batch/archive finished idle workers when coordinating larger workloads). Use only for open-ended multi-round peer collaboration (live peer handoffs, writer/reviewer loops, or reshaping the squad mid-flight), not for one-off concurrent role division, a single subtask, or a fixed pipeline.',
    promptGuidelines: [
      // 自包含措辞：不点名其他插件工具名，避免其他插件停用后留下过期推荐。
      DIRECT_WORK_GUIDELINE,
      'Open a peer group only for open-ended multi-round peer collaboration (live handoffs, writer/reviewer loops, or reshaping the squad mid-flight) and create it upfront before any delegation; while a group is active, keep all delegation on its board. Otherwise work directly in the current turn — do not open a group just to parallelize a splittable task or to avoid doing the work yourself.',
      'Once active, call load_skill({ skillId: "swarm" }) when available before dispatching workers via swarm_dispatch_worker.',
    ],
    inputSchema: Schemas.createGroupInputSchema, outputSchema: Schemas.createGroupOutputSchema,
    handler: (input, c) => createGroup(input, c.conversationId, callKeyOf(c), readCallerPrincipal(c)),
    formatOutput: (_i, r) => `Created swarm group "${r.group.title}" (${r.groupId}, maxActiveWorkers=${r.maxWorkersPerGroup}).`,
    projectPresentationMeta: groupPresentation,
  })

  registerTool({
    id: 'update_group', cli: 'Update swarm collaboration group metadata',
    description: 'Update the active swarm collaboration group title or objective.',
    scope: COORDINATOR_SCOPE, inputSchema: Schemas.updateGroupInputSchema, outputSchema: Schemas.createGroupOutputSchema,
    handler: (input, c) => updateGroup(input, c.conversationId, readCallerPrincipal(c)),
    formatOutput: (_i, r) => `Updated swarm group "${r.group.title}" (${r.groupId}).`,
    projectPresentationMeta: groupPresentation,
  })

  registerTool({
    id: 'dispatch_worker', cli: 'Recruit a named swarm peer worker',
    description: 'Recruit a named peer role into the active swarm collaboration group with optional worktree isolation, clean-anchor conversation forking, model/effort override, and optional wake: false standby recruitment (bounded by maxWorkersPerGroup, default 12 active workers—archive finished idle workers via swarm_archive_worker to free slots). By default starts the worker asynchronously in the background and returns immediately; with wake: false, records the brief on the board without starting a turn so its first peer handoff or coordinator wakeup delivers both together.',
    scope: COORDINATOR_SCOPE, inputSchema: Schemas.dispatchInputSchema, outputSchema: Schemas.dispatchWorkerOutputSchema,
    handler: (input, c) => dispatchWorker(input, c.conversationId, c.signal, callKeyOf(c), readCallerPrincipal(c)),
    formatOutput: (_i, r) => `Dispatched @${r.name} (#${r.workerConversationId})${r.wake ? '' : ' [standby, wake=false]'} in group ${r.groupId}${r.worktreeId ? `, worktree=${r.worktreeId}` : ''}, brief=#${r.postSeq} (activeWorkers=${r.activeWorkerCount}/${r.maxWorkersPerGroup}, remaining=${r.remainingWorkerSlots}).`,
    projectPresentationMeta: (_i, r) => ({
      summary: r.wake ? `@${r.name}` : { en: `@${r.name} · standby`, 'zh-CN': `@${r.name} · 待命` },
      ...(r.model ? { model: boundedText(r.model, 200) } : {}),
      ...(r.effort ? { effort: boundedText(r.effort, 32) } : {}),
      groupId: r.groupId, memberName: r.name, workerConversationId: r.workerConversationId, seq: r.postSeq, wake: r.wake,
      ...(r.worktreeId ? { worktreeId: truncateUtf8(redact(r.worktreeId), 512) } : {}), ...workerCapacityMeta(r),
    }),
  })

  registerTool({
    id: 'board_post', cli: 'Publish a post to the swarm collaboration board',
    description: 'Publish a structured message on the swarm collaboration board with deterministic target resolution and orthogonal wake control (handoff and done posts from worktree members automatically attach a worktree snapshot).',
    scope: PARTICIPANT_SCOPE, inputSchema: Schemas.boardPostInputSchema, outputSchema: Schemas.boardPostOutputSchema,
    handler: (input, c) => boardPost(input, c.conversationId, c.signal, callKeyOf(c), readCallerPrincipal(c)),
    formatOutput: (_i, r) => {
      const base = `Posted #${r.post.seq} [${r.post.kind}] -> ${(r.post.resolvedTargets.length > 0 ? r.post.resolvedTargets : r.post.to).join(', ')} (wake=${r.post.wake}).`
      if (!r.post.wake) {
        const peerTargets = r.post.resolvedTargets.filter((t) => t !== 'coordinator')
        if (peerTargets.length > 0) return `${base} Note: wake=false recorded passively without waking ${peerTargets.map((t) => `@${t}`).join(', ')} (use brief/handoff/review or wake=true if action is required).`
      }
      return base
    },
    projectPresentationMeta: (_i, { post }) => ({
      summary: postSummary(post),
      groupId: post.groupId, postKind: post.kind, seq: post.seq, postFrom: post.from, postAudience: post.resolvedTargets, wake: post.wake,
    }),
  })

  registerTool({
    id: 'board_read', cli: 'Read posts from the swarm collaboration board',
    description: 'Read bounded pages of board posts. Use sinceSeq for forward reads, beforeSeq for older pages, and seqs for exact references. Preserve filters when following the returned cursor.',
    idempotent: true, scope: HISTORY_PARTICIPANT_SCOPE, inputSchema: Schemas.boardReadInputSchema, outputSchema: Schemas.boardReadOutputSchema,
    handler: (input, c) => boardRead(input, c.conversationId, readCallerPrincipal(c)),
    formatOutput: (_i, r) => r.postChunk ? [r.postChunk.text, ...(r.postChunk.nextOffset !== undefined ? [`Continue with postOffset=${r.postChunk.nextOffset}`] : [])].join('\n') : [
      `Board ${r.groupId} (headSeq=${r.headSeq}, returned=${r.posts.length})`,
      ...(r.nextSinceSeq !== undefined ? [`Continue with sinceSeq=${r.nextSinceSeq}`] : []),
      ...(r.nextBeforeSeq !== undefined ? [`Continue with beforeSeq=${r.nextBeforeSeq}`] : []),
      ...r.posts.map(formatBoardPostLine),
    ].join('\n'),
    projectPresentationMeta: (_i, r) => ({
      summary: r.postChunk ? `#${r.postChunk.seq}` : { en: `${r.posts.length} post${r.posts.length === 1 ? '' : 's'}`, 'zh-CN': `${r.posts.length} 条消息` },
      groupId: r.groupId, seq: r.headSeq, postCount: r.posts.length,
      ...(r.postChunk ? {
        chunkSeq: r.postChunk.seq,
        ...(r.postChunk.nextOffset !== undefined ? { nextOffset: r.postChunk.nextOffset } : {}),
      } : {
        boardPosts: r.posts.slice(0, Schemas.TOOL_BOARD_POST_LIMIT).map((post) => {
          const to = post.to
          const redacted = redact(post.body)
          const body = truncateUtf8(redacted, Schemas.TOOL_BOARD_BODY_BYTES)
          return {
            seq: post.seq, kind: post.kind, from: truncateUtf8(redact(post.from), 64),
            to: to.slice(0, Schemas.TOOL_BOARD_AUDIENCE_LIMIT).map((name) => truncateUtf8(redact(name), 64)),
            audienceCount: to.length, body, bodyTruncated: body !== redacted || r.excerptedSeqs?.includes(post.seq) === true,
          }
        }),
        ...(r.nextSinceSeq !== undefined ? { nextSinceSeq: r.nextSinceSeq } : {}),
        ...(r.nextBeforeSeq !== undefined ? { nextBeforeSeq: r.nextBeforeSeq } : {}),
      }),
    }),
  })

  registerTool({
    id: 'board_status', cli: 'Inspect swarm collaboration group board status',
    description: 'Inspect live swarm collaboration group status, member cursors and live states, activeWorkingMembers, and retained worktrees.',
    idempotent: true, scope: HISTORY_PARTICIPANT_SCOPE, inputSchema: Schemas.boardStatusInputSchema, outputSchema: Schemas.boardStatusOutputSchema,
    handler: (input, c) => boardStatus(input, c.conversationId, readCallerPrincipal(c)),
    formatOutput: (_i, r) => formatBoardStatusSummary(r),
    projectPresentationMeta: (_i, r) => ({
      summary: boardStatusSummary(r),
      ...groupMeta(r.group.id, redact(r.group.title)), seq: r.group.headSeq, postCount: r.posts.length,
      groupStatus: r.group.status, headline: truncateUtf8(redact(r.headline.text), 512),
      activeWorkerCount: r.group.activeWorkerCount,
      ...(r.group.maxWorkersPerGroup !== undefined ? { maxWorkersPerGroup: r.group.maxWorkersPerGroup } : {}),
      activeWorkingMembers: r.activeWorkingMembers,
      ...(r.nextArchivedBefore !== undefined ? { nextArchivedBefore: r.nextArchivedBefore } : {}),
    }),
  })

  registerTool({
    id: 'abort_worker', cli: 'Abort an in-flight swarm worker turn in place',
    description: 'Stop an in-flight swarm worker turn in place while preserving its conversation history and managed worktree hold for follow-up correction.',
    scope: COORDINATOR_SCOPE, inputSchema: Schemas.workerIdInputSchema, outputSchema: Schemas.abortWorkerOutputSchema,
    handler: (input, c) => abortWorker(input, c.conversationId, c.signal, readCallerPrincipal(c)),
    formatOutput: (_i, r) => {
      const ref = `#${r.workerConversationId}`
      if (r.aborted && r.settled) {
        const pausedCount = r.pausedWakeupCount ?? 0
        return pausedCount > 0
          ? `Aborted @${r.name} (${ref}); worker is now idle (paused ${pausedCount} pending wakeup post${pausedCount === 1 ? '' : 's'} — will not auto-resume; send a new wake=true post to resume or call swarm_archive_worker to retire).`
          : `Aborted @${r.name} (${ref}); worker is now idle.`
      }
      if (r.aborted) return `Abort requested for @${r.name} (${ref}), but worker is still settling or blocked; inspect via swarm_board_status before archiving.`
      if (r.settled) return `Member @${r.name} (${ref}) was not running.`
      return `Member @${r.name} (${ref}) was not aborted (finished previous turn or entered a new turn and is still busy); inspect via swarm_board_status or call swarm_abort_worker again.`
    },
    projectPresentationMeta: (_i, r) => ({
      summary: r.aborted ? `@${r.name}` : r.settled
        ? { en: `@${r.name} · not running`, 'zh-CN': `@${r.name} · 未在运行` }
        : { en: `@${r.name} · no turn aborted`, 'zh-CN': `@${r.name} · 未中止回合` },
      workerConversationId: r.workerConversationId, memberName: r.name, aborted: r.aborted, settled: r.settled,
      ...(r.pausedWakeupCount !== undefined ? { pausedWakeupCount: r.pausedWakeupCount } : {}),
    }),
  })

  registerTool({
    id: 'switch_worker_model', command: 'switch-model', cli: 'Switch a swarm worker conversation model (live or idle)',
    description: 'Switch an active swarm worker conversation to another model (or tier/<id>) and optional thinking effort in place while preserving its conversation history. Works on both idle and working workers: by default (restart: false) hot-switches live so the next LLM request uses the new model without interrupting in-flight tools; pass restart: true to abort a stuck/working/blocked turn, switch model, and wake immediately on the new model.',
    scope: COORDINATOR_SCOPE, inputSchema: Schemas.switchModelInputSchema, outputSchema: Schemas.switchModelOutputSchema,
    handler: (input, c) => switchWorkerModel(input, c.conversationId, callKeyOf(c), c.signal, readCallerPrincipal(c)),
    formatOutput: (_i, r) => {
      const modeNote = r.appliedMode === 'live' ? ' (live hot-switch: takes effect on the next LLM request)' : r.appliedMode === 'restarted' ? ' (aborted in-flight turn and restarted on new model)' : ''
      return `Switched @${r.name} (#${r.workerConversationId}) model to ${r.model}${r.effort ? ` (effort=${r.effort})` : ''}${modeNote}${r.postSeq !== undefined ? ` and posted brief #${r.postSeq}` : ''}.`
    },
    projectPresentationMeta: (_i, r) => {
      const model = boundedText(r.model, 200), effort = r.effort ? boundedText(r.effort, 32) : undefined
      return {
        summary: `@${r.name}`, workerConversationId: r.workerConversationId, memberName: r.name, appliedMode: r.appliedMode,
        ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(r.postSeq !== undefined ? { seq: r.postSeq } : {}),
      }
    },
  })

  registerTool({
    id: 'inspect_worker', cli: 'Inspect a swarm worker',
    description: "Read a swarm worker's recent timeline summary, artifact list, and bound worktreeId.",
    idempotent: true, scope: PARTICIPANT_SCOPE, inputSchema: Schemas.workerIdInputSchema, outputSchema: Schemas.inspectWorkerOutputSchema,
    handler: (input, c) => inspectWorker(input, c.conversationId, readCallerPrincipal(c)),
    formatOutput: (_i, r) => formatInspectWorkerSummary(r),
    projectPresentationMeta: (_i, r) => ({
      summary: `@${r.name}`,
      groupId: r.groupId, workerConversationId: r.conversationId, memberName: r.name, memberStatus: r.status,
      memberTitle: truncateUtf8(redact(r.title), 256), profileId: r.profileId,
      ...(r.doing !== null ? { doing: truncateUtf8(redact(r.doing), 1024) } : {}),
      ...(r.worktreeId ? { worktreeId: truncateUtf8(redact(r.worktreeId), 512) } : {}),
    }),
  })

  registerTool({
    id: 'archive_worker', cli: 'Archive an idle swarm worker',
    description: 'Archive an idle swarm worker (verifying worktree merge safety and releasing worktree holds when applicable; pass allowUnverifiedUsage: true on nodes without process-usage scanning if you have verified no process holds the directory).',
    scope: COORDINATOR_SCOPE, inputSchema: Schemas.archiveWorkerInputSchema, outputSchema: Schemas.archiveWorkerOutputSchema,
    handler: (input, c) => archiveWorker(input, c.conversationId, c.signal, readCallerPrincipal(c)),
    formatOutput: (_i, r) => {
      const ref = r.name ? `@${r.name} (#${r.workerConversationId})` : `#${r.workerConversationId}`
      return r.uncleanedWorktree === undefined
        ? `Archived worker ${ref} (activeWorkers=${r.activeWorkerCount}/${r.maxWorkersPerGroup}, remaining=${r.remainingWorkerSlots}).`
        : `Archived worker ${ref} (hold released; activeWorkers=${r.activeWorkerCount}/${r.maxWorkersPerGroup}, remaining=${r.remainingWorkerSlots}); directory for @${r.uncleanedWorktree.memberName} (${r.uncleanedWorktree.worktreeId}, branch=${r.uncleanedWorktree.branch}) was kept because the node does not support process occupancy scanning. After verifying no process uses it, run cleanup_worktree({ worktreeId: ${JSON.stringify(r.uncleanedWorktree.worktreeId)}, deleteBranch: true, allowUnverifiedUsage: true }) or "helmx worktrees cleanup --worktree-id ${r.uncleanedWorktree.worktreeId} --delete-branch --allow-unverified-usage".`
    },
    projectPresentationMeta: (_i, r) => ({
      summary: r.name ? `@${r.name}` : `#${r.workerConversationId}`,
      workerConversationId: r.workerConversationId, ...(r.name ? { memberName: r.name } : {}), archived: r.archived,
      ...workerCapacityMeta(r), ...(r.uncleanedWorktree ? { uncleanedCount: 1, uncleanedWorktrees: detailWorktrees([r.uncleanedWorktree], redact) } : {}),
    }),
  })

  registerTool({
    id: 'close_group', cli: 'Close a swarm collaboration group',
    description: 'Close the swarm collaboration group in full-cleanup mode or retain-branches mode (keepWorktree: true releases holds and preserves modified branches in retainedWorktrees; force: true closes past the uncommitted/unmerged guard, discarding unmerged member worktree content; on nodes without process-usage scanning, clean worktrees release holds and remain listed in uncleanedWorktrees unless allowUnverifiedUsage: true is explicitly passed).',
    scope: COORDINATOR_SCOPE, inputSchema: Schemas.closeGroupInputSchema, outputSchema: Schemas.closeGroupOutputSchema,
    handler: (input, c) => closeGroup(input, c.conversationId, c.signal, readCallerPrincipal(c)),
    formatOutput: (_i, r) => {
      const parts: string[] = []
      if (r.retainedWorktrees.length === 0 && (!r.uncleanedWorktrees || r.uncleanedWorktrees.length === 0)) parts.push(`Closed swarm group ${r.groupId} cleanly.`)
      else if (r.retainedWorktrees.length > 0) parts.push(`Closed swarm group ${r.groupId}; retained ${r.retainedWorktrees.length} worktree(s) for merge: ${r.retainedWorktrees.map((w) => `@${w.memberName}:${w.branch} (+${w.commitsAhead}${w.nodeId !== 'local' ? `, node=${w.nodeId}` : ''})`).join(', ')}.`)
      else parts.push(`Closed swarm group ${r.groupId} (holds released).`)
      if (r.uncleanedWorktrees?.length) {
        parts.push(`Skipped automatic deletion of ${r.uncleanedWorktrees.length} clean worktree(s) because the target node does not support process occupancy scanning: ${r.uncleanedWorktrees.map((w) => `@${w.memberName}:${w.worktreeId} (${w.path})`).join(', ')}. After confirming no process uses them, clean up via cleanup_worktree(..., allowUnverifiedUsage: true) or "helmx worktrees cleanup --worktree-id <id> --delete-branch --allow-unverified-usage".`)
      }
      return parts.join(' ')
    },
    projectPresentationMeta: (_i, r) => ({
      summary: r.retainedWorktrees.length || r.uncleanedWorktrees?.length ? {
        en: `${r.retainedWorktrees.length} kept · ${r.uncleanedWorktrees?.length ?? 0} pending cleanup`,
        'zh-CN': `保留 ${r.retainedWorktrees.length} 个工作树 · 待清理 ${r.uncleanedWorktrees?.length ?? 0} 个`,
      } : { en: 'Cleaned up', 'zh-CN': '已清理' },
      groupId: r.groupId, closed: r.closed, retainedCount: r.retainedWorktrees.length, retainedWorktrees: detailWorktrees(r.retainedWorktrees, redact),
      uncleanedCount: r.uncleanedWorktrees?.length ?? 0, uncleanedWorktrees: detailWorktrees(r.uncleanedWorktrees ?? [], redact),
    }),
  })

  ctx.action({
    id: 'list_groups', description: 'List swarm collaboration groups with bounded metadata summaries (optionally filtered by status or coordinatorConversationId).',
    exposeToPrompt: false, idempotent: true, cli: { command: ['swarm', 'list-groups'], description: 'List swarm collaboration groups' },
    inputSchema: Schemas.listGroupsInputSchema, outputSchema: Schemas.listGroupsOutputSchema, handler: (input: Schemas.ListGroupsInput) => listGroups(input),
  })

  ctx.action({
    id: 'complete_board_members', description: 'List mentionable swarm collaboration board roles for composer @ completion.',
    visibility: 'ui', idempotent: true, scope: PARTICIPANT_SCOPE, inputSchema: Schemas.completerInputSchema, outputSchema: Schemas.completerOutputSchema,
    handler: (input: Schemas.CompleterInput, c: PluginActionContext) => completeBoardMembers(input, c.conversationId),
  })
}
