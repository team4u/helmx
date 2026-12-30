/**
 * Swarm board-member (`@` mention) completion & bounded context-reference resolution for `builtin:swarm`.
 *
 * Security & honesty invariants:
 * - Strictly parses `member:<target>` (`coordinator`, `all`, or an active worker name; rejects
 *   whitespace, path separators, traversal, and control characters with `400 validation_error`);
 * - Enforces live participation in an active Swarm group (`404 swarm_group_not_found`), worker
 *   broadcast restrictions (`403 swarm_broadcast_forbidden` on `member:all`), and active member
 *   existence (`404 swarm_unknown_target` for unknown or archived members);
 * - Redacts all rendered metadata via `SecretStash` and bounds output to the UTF-8 `maxBytes` budget.
 */
import {
  HelmxError,
  type ContextReference, type HelmxHostApi,
  type ConversationSummary,
  type ResolvedContextReferenceContent,
} from '@helmx/protocol'
import { boundMentionContent, buildMentionCompletion, parseMentionReferenceId } from '../mention-reference.js'
import {
  SWARM_PLUGIN_ID,
  isMemberStandby,
  swarmError,
  type GroupMemberState,
  type SwarmCoordinator,
} from './contracts.js'
import type { BoardPostInput } from './action-schemas.js'
import { guardGroup, guardMember } from './access.js'
import { SWARM_WORKBENCH_PANEL_ID } from './ui.js'

export const SWARM_MEMBER_REF_PREFIX = 'member:' as const
export const SWARM_WORKBENCH_TARGET = `plugin:${SWARM_PLUGIN_ID}/${SWARM_WORKBENCH_PANEL_ID}` as const

export interface SwarmMemberCompletionItem {
  id: string
  label: string
  insertText: string
  hint: string
  icon: string
  reference: ContextReference & {
    hint: string
    icon: string
    target: string
  }
}

/** Parse the structured ID used by the Swarm member completion provider. */
export function parseSwarmMemberReferenceId(rawId: string): string {
  return parseMentionReferenceId(rawId, SWARM_MEMBER_REF_PREFIX, 'swarm member', 'member:<name|coordinator|all>', 'target')
}

export function buildSwarmMemberCompletionItem(input: {
  id: string
  label: string
  hint: string
  icon: string
  target: string
  redact?: (text: string) => string
}): SwarmMemberCompletionItem {
  return buildMentionCompletion({ ...input, provider: SWARM_PLUGIN_ID, kind: 'member', prefix: SWARM_MEMBER_REF_PREFIX })
}

function describeMemberStatus(
  member: GroupMemberState,
  runtime: ConversationSummary | undefined,
): string {
  if (isMemberStandby(member)) return 'standby'
  return runtime?.status ?? 'unknown'
}

function formatMemberSummaryLine(
  member: GroupMemberState,
  runtime: ConversationSummary | undefined,
  redact: (text: string) => string,
): string {
  const status = describeMemberStatus(member, runtime)
  const parts = [
    `@${redact(member.name)}`,
    `conversation:${member.conversationId}`,
    `profile=${redact(member.profileId)}`,
    `status=${status}`,
    `access=${member.access}`,
    `isolation=${member.isolation}`,
    ...(member.worktreeId !== undefined ? [`worktree=${redact(member.worktreeId)}`] : []),
    ...(runtime?.doing ? [`doing="${redact(runtime.doing)}"`] : []),
  ]
  return `- ${parts.join(' | ')}`
}

export function assertMemberReferenceAccess(host: HelmxHostApi, coordinator: SwarmCoordinator, reference: ContextReference, conversationId?: number) {
  if (reference.kind !== 'member' || reference.range || reference.expectedRevision) throw new HelmxError('validation_error', 'Invalid swarm member reference', 400)
  const target = parseSwarmMemberReferenceId(reference.id)
  const participant = conversationId !== undefined && coordinator.groups.findGroupByParticipant(conversationId)
  if (!participant) throw swarmError('swarm_group_not_found', '当前会话未参与活跃协作组', 404)
  const { group } = participant
  guardGroup(host, group, 'read')
  if (target === 'all' && participant.role === 'worker') throw swarmError('swarm_broadcast_forbidden', '成员禁止引用全组', 403)
  const selected = group.members.filter(m => m.lifecycle === 'active' && (target === 'all' || m.name === target))
  if (target !== 'coordinator' && target !== 'all' && !selected.length) throw swarmError('swarm_unknown_target', `未知或已归档的协同目标 '@${target}'`, 404)
  for (const member of selected) guardMember(host, group.id, member, 'read')
  return { group, participant, target, activeMembers: selected }
}

export function resolveSwarmMemberContextReference(options: {
  host: HelmxHostApi
  reference: ContextReference
  conversation: ConversationSummary
  maxBytes: number
  signal?: AbortSignal
  coordinator: SwarmCoordinator
  redact: (text: string) => string
}): ResolvedContextReferenceContent {
  const { reference, conversation, maxBytes, signal, coordinator, redact } = options
  if (signal?.aborted) {
    throw new HelmxError('aborted', 'Swarm member context reference resolution aborted', 499)
  }
  if (!coordinator.isActive() || coordinator.isShutdown()) {
    throw new HelmxError(
      'plugin_disabled',
      `${SWARM_PLUGIN_ID} is inactive; cannot resolve Swarm member context reference`,
      409,
      { pluginId: SWARM_PLUGIN_ID },
    )
  }

  const { group, participant, target, activeMembers } = assertMemberReferenceAccess(options.host, coordinator, reference, conversation.id)
  const safeGroupId = redact(group.id)
  const safeGroupTitle = redact(group.title)
  const postExample = (kind: BoardPostInput['kind'], wake = true): string => {
    const input: BoardPostInput = { groupId: safeGroupId, to: [redact(target)], kind, wake, body: '...' }
    return `swarm_board_post(${JSON.stringify(input)})`
  }
  const lines: string[] = []
  let readMoreHint = `Use swarm_board_status({ groupId: ${JSON.stringify(safeGroupId)} }) to inspect full Swarm group state.`

  if (target === 'all') {
    lines.push(
      `Explicitly Mentioned Swarm Target: @all (Broadcast)`,
      `Group: ${safeGroupId} (${safeGroupTitle})`,
      `Active Members (${activeMembers.length}):`,
      ...(activeMembers.length > 0
        ? activeMembers.map((m) => formatMemberSummaryLine(m, coordinator.readConversationOrUndefined(m.conversationId), redact))
        : ['- (no active worker members currently in this group)']),
      '',
      'Collaboration Directive:',
      `- The user explicitly selected @all via the @ menu in Swarm group '${safeGroupId}'.`,
      ...(activeMembers.length > 0
        ? [
            `- Send instructions with ${postExample('brief')} or share a passive update with ${postExample('comment', false)}.`,
            '- Do not answer on behalf of members or fabricate board posts.',
          ]
        : [
            '- There are currently no active worker members to broadcast to; dispatch workers first via swarm_dispatch_worker or inform the user honestly.',
          ]),
    )
  } else if (target === 'coordinator') {
    const coordConv = coordinator.readConversationOrUndefined(group.coordinatorConversationId)
    lines.push(
      `Explicitly Mentioned Swarm Target: @coordinator`,
      `Group: ${safeGroupId} (${safeGroupTitle})`,
      `Coordinator Conversation: conversation:${group.coordinatorConversationId}${coordConv ? ` (profile=${redact(coordConv.profileId)}, status=${coordConv.status})` : ''}`,
      '',
      'Collaboration Directive:',
      ...(participant.role === 'worker'
        ? [
            `- The user explicitly selected @coordinator via the @ menu in Swarm group '${safeGroupId}'.`,
            `- Escalate a blocker with ${postExample('blocker')}.`,
            `- Ask for a decision with ${postExample('comment')}.`,
            `- Report final results with ${postExample('done')}. Only claim notification after posting.`,
          ]
        : [
            '- @coordinator is this conversation itself (the active group coordinator); handle the request directly as coordinator.',
          ]),
    )
  } else {
    const member = activeMembers[0]!
    const runtime = coordinator.readConversationOrUndefined(member.conversationId)
    const status = describeMemberStatus(member, runtime)
    const safeMemberName = redact(member.name)
    readMoreHint = `Use swarm_inspect_worker({ groupId: ${JSON.stringify(safeGroupId)}, name: ${JSON.stringify(safeMemberName)} }) or swarm_board_status({ groupId: ${JSON.stringify(safeGroupId)} }) for live details.`
    lines.push(
      `Explicitly Mentioned Swarm Member: @${safeMemberName}`,
      `Group: ${safeGroupId} (${safeGroupTitle})`,
      `Worker Conversation: conversation:${member.conversationId}`,
      `Profile: ${redact(member.profileId)} | Access: ${member.access} | Isolation: ${member.isolation} | Status: ${status}`,
      ...(member.worktreeId !== undefined ? [`Worktree: ${redact(member.worktreeId)}`] : []),
      ...(runtime?.model !== undefined ? [`Model: ${redact(runtime.model)}${runtime.thinkingLevel ? ` (${redact(runtime.thinkingLevel)})` : ''}`] : []),
      ...(runtime?.doing ? [`Doing: ${redact(runtime.doing)}`] : []),
      `Board Cursor: read=${member.readCursorSeq} / pendingWakeup=${member.pendingWakeupSeq}`,
      '',
      'Collaboration Directive:',
      ...(participant.role === 'worker' && participant.member.name === member.name
        ? [
            `- @${safeMemberName} is your own member identity in Swarm group '${safeGroupId}'; handle the user's request directly.`,
          ]
        : [
            `- The user explicitly selected Swarm member @${safeMemberName} via the @ menu (intentional structured mention).`,
            `- Assign work with ${postExample('brief')} or hand it off with ${postExample('handoff')}.`,
            `- Send feedback with ${postExample('review')} or ask a question with ${postExample('comment')}.`,
            ...(participant.role === 'coordinator' ? ['- Manage this worker with swarm_inspect_worker / swarm_abort_worker / swarm_switch_worker_model / swarm_archive_worker.'] : []),
            `- Do not impersonate @${safeMemberName} or fabricate board actions.`,
          ]),
    )
  }

  return boundMentionContent(redact(lines.join('\n')), maxBytes, readMoreHint)
}
