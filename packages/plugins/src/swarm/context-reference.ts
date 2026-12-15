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
  type ContextReference,
  type ConversationSummary,
  type ResolvedContextReferenceContent,
} from '@helmx/protocol'
import {
  SWARM_PLUGIN_ID,
  isMemberStandby,
  swarmError,
  type CollabGroupRecord,
  type GroupMemberState,
  type MemberRuntimeSummary,
  type SwarmCoordinator,
} from './contracts.js'
import { SWARM_WORKBENCH_PANEL_ID } from './ui.js'

export const SWARM_MEMBER_REF_PREFIX = 'member:' as const
export const SWARM_WORKBENCH_TARGET = `plugin:${SWARM_PLUGIN_ID}/${SWARM_WORKBENCH_PANEL_ID}` as const

const MAX_LABEL_LENGTH = 256
const MAX_HINT_LENGTH = 512
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WHITESPACE_RE = /\s/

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

function sanitizeSingleLine(raw: string, fallback: string, maxLength: number): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
  const base = cleaned !== '' ? cleaned : fallback
  if (base.length <= maxLength) return base
  return `${base.slice(0, maxLength - 3)}...`
}

function truncateUtf8Safe(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const charLen = cp > 0xffff ? 2 : 1
    const utf8Len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + utf8Len > maxBytes) break
    bytes += utf8Len
    i += charLen
    cutIndex = i
  }
  return text.slice(0, cutIndex)
}

/**
 * Strictly parse a `builtin:swarm` board member reference ID (`member:<target>`).
 */
export function parseSwarmMemberReferenceId(rawId: string): string {
  if (typeof rawId !== 'string' || CONTROL_CHAR_RE.test(rawId)) {
    throw new HelmxError(
      'validation_error',
      `invalid swarm member reference id '${String(rawId)}': expected 'member:<name|coordinator|all>'`,
      400,
      { id: rawId },
    )
  }
  const trimmed = rawId.trim()
  if (!trimmed.startsWith(SWARM_MEMBER_REF_PREFIX)) {
    throw new HelmxError(
      'validation_error',
      `invalid swarm member reference id '${rawId}': expected 'member:<name|coordinator|all>'`,
      400,
      { id: rawId },
    )
  }
  const target = trimmed.slice(SWARM_MEMBER_REF_PREFIX.length)
  if (
    target === '' ||
    WHITESPACE_RE.test(target) ||
    target.includes('/') ||
    target.includes('\\') ||
    target.includes('..')
  ) {
    throw new HelmxError(
      'validation_error',
      `invalid swarm member reference id '${rawId}': target must be non-empty without whitespace or path segments`,
      400,
      { id: rawId },
    )
  }
  return target
}

export function buildSwarmMemberCompletionItem(input: {
  id: string
  label: string
  hint: string
  icon: string
  target: string
  redact?: (text: string) => string
}): SwarmMemberCompletionItem {
  const redact = input.redact ?? ((text: string) => text)
  const safeId = input.id.trim()
  const label = sanitizeSingleLine(redact(input.label), `@${safeId}`, MAX_LABEL_LENGTH)
  const hint = sanitizeSingleLine(redact(input.hint), safeId, MAX_HINT_LENGTH)
  return {
    id: safeId,
    label,
    insertText: '',
    hint,
    icon: input.icon,
    reference: {
      provider: SWARM_PLUGIN_ID,
      id: `${SWARM_MEMBER_REF_PREFIX}${safeId}`,
      label,
      hint,
      icon: input.icon,
      target: input.target,
    },
  }
}

function describeMemberStatus(
  member: GroupMemberState,
  runtime: MemberRuntimeSummary | undefined,
): string {
  if (isMemberStandby(member)) return 'standby'
  return runtime?.status ?? 'unknown'
}

function formatMemberSummaryLine(
  member: GroupMemberState,
  runtime: MemberRuntimeSummary | undefined,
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

export function resolveSwarmMemberContextReference(options: {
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

  const target = parseSwarmMemberReferenceId(reference.id)
  const participant = coordinator.groups.findGroupByParticipant(conversation.id)
  if (!participant) {
    throw swarmError(
      'swarm_group_not_found',
      `conversation #${conversation.id} is not participating in an active Swarm group`,
      404,
      { conversationId: conversation.id, target },
    )
  }

  const group: CollabGroupRecord = participant.group
  const safeGroupId = redact(group.id)
  const safeGroupTitle = redact(group.title)
  const activeMembers = group.members.filter((m) => m.lifecycle === 'active')
  const lines: string[] = []
  let readMoreHint = `Use swarm_board_status({ groupId: ${JSON.stringify(safeGroupId)} }) to inspect full Swarm group state.`

  if (target === 'all') {
    if (participant.role === 'worker') {
      throw swarmError(
        'swarm_broadcast_forbidden',
        `成员 @${participant.member.name} 禁止引用或广播 'all'；请定向点名协作成员或 'coordinator'`,
        403,
        { groupId: group.id, from: participant.member.name },
      )
    }
    lines.push(
      `Explicitly Mentioned Swarm Target: @all (Broadcast)`,
      `Group: ${safeGroupId} (${safeGroupTitle})`,
      `Active Members (${activeMembers.length}):`,
      ...(activeMembers.length > 0
        ? activeMembers.map((m) => formatMemberSummaryLine(m, coordinator.readMemberRuntime(m), redact))
        : ['- (no active worker members currently in this group)']),
      '',
      'Collaboration Directive:',
      `- The user explicitly selected @all via the @ menu in Swarm group '${safeGroupId}'.`,
      ...(activeMembers.length > 0
        ? [
            `- To broadcast an instruction or status update to all active members, call swarm_board_post({ groupId: ${JSON.stringify(safeGroupId)}, to: ["all"], kind: "brief" | "comment", wake: true, body: "..." }); do NOT answer on their behalf or fabricate board posts.`,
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
            `- To report results, ask for decisions, or escalate blockers to the coordinator, call swarm_board_post({ groupId: ${JSON.stringify(safeGroupId)}, to: ["coordinator"], kind: "done" | "blocked" | "question" | "comment", wake: true, body: "..." }); do NOT claim to have notified the coordinator without posting to the board.`,
          ]
        : [
            '- @coordinator is this conversation itself (the active group coordinator); handle the request directly as coordinator.',
          ]),
    )
  } else {
    const member = activeMembers.find((m) => m.name === target)
    if (!member) {
      throw swarmError(
        'swarm_unknown_target',
        `未知或已归档的协同目标 '@${target}'`,
        404,
        { groupId: group.id, target },
      )
    }
    const runtime = coordinator.readMemberRuntime(member)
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
            `- To instruct, hand off work to, or wake @${safeMemberName}, call swarm_board_post({ groupId: ${JSON.stringify(safeGroupId)}, to: [${JSON.stringify(safeMemberName)}], kind: "brief" | "handoff" | "review" | "question" | "comment", wake: true, body: "..." })${participant.role === 'coordinator' ? ' (or use swarm_inspect_worker / swarm_abort_worker / swarm_switch_worker_model / swarm_archive_worker when managing this worker)' : ''}. Do NOT impersonate @${safeMemberName} or fabricate board actions.`,
          ]),
    )
  }

  const fullContent = redact(lines.join('\n'))
  const totalBytes = Buffer.byteLength(fullContent, 'utf8')
  if (totalBytes <= maxBytes) {
    return { content: fullContent, totalBytes, readMoreHint }
  }
  return {
    content: truncateUtf8Safe(fullContent, maxBytes),
    totalBytes,
    readMoreHint,
  }
}
