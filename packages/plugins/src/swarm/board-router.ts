import type { ScanPosts } from './board-storage.js'
/**
 * builtin:swarm pure single-board routing, wakeup/report envelopes, and view synthesis.
 */
import { HelmxError, escapeXml, type ExternalAgentMcpActionTool, type LocalizedText } from '@helmx/protocol'
import { truncate } from '../entry-text.js'
import { buildForkedChildContextBoundary } from '../shared-helpers.js'
import {
  ACTIONABLE_WAKE_KINDS, COORDINATOR_ESCALATION_KINDS, isMemberStandby, isStandbyBriefPost, swarmError, toGroupSummary,
  type BoardBadgeEntry, type BoardFrontlineSummary, type BoardMemberActivitySummary, type BoardPost, type BoardPostKind,
  type BoardReceiptPost, type BoardStateDoc, type BoardStateMember, type BoardViewDoc, type BoardViewHeadline,
  type BoardViewMember, type CollabGroupRecord, type CollabGroupSummary, type GroupMemberState, type MemberLiveSnapshot,
  type WorkerAccess, type WorkerIsolation, type WorktreeHandoffSnapshot,
} from './contracts.js'

export const MAX_BOARD_VIEW_POST_BODY_CHARS = 4_000
export const MAX_BOARD_VIEW_DOC_BYTES = 1_536 * 1024
export const MAX_RECEIPT_POSTS = 20

export const ANTI_ECHO_RULE_FOOTER =
  'Anti-echo rule: If this batch is purely informational and requires no concrete action, end your turn immediately without posting pure acknowledgments or thank-yous; while activeWorkingMembers is non-empty, you may still act on individual requests or start reviewing completed slices, but never treat partial member completion as full-group completion or close the group.'

export interface BoardCallerIdentity { role: 'coordinator' | 'worker' | 'human' | 'system'; from: string }

export const resolveDefaultWake = (kind: BoardPostKind, to: readonly string[]): boolean => to.length > 0 && kind !== 'comment'

export function resolveBoardTargets(
  group: CollabGroupRecord,
  caller: BoardCallerIdentity,
  rawTargets: readonly string[],
  options?: { wake?: boolean },
): { normalizedTo: string[]; resolvedTargets: string[] } {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    throw new HelmxError('validation_error', 'board_post.to 必须是非空目标数组', 400, { groupId: group.id })
  }
  const normalizedTo: string[] = []
  const resolved: string[] = []
  const push = (target: string): void => { if (target !== caller.from && !resolved.includes(target)) resolved.push(target) }

  for (const rawItem of rawTargets) {
    if (typeof rawItem !== 'string' || !rawItem.trim()) throw new HelmxError('validation_error', 'board_post.to 含空目标项', 400, { groupId: group.id })
    const token = rawItem.trim()
    if (!normalizedTo.includes(token)) normalizedTo.push(token)
    if (token === 'coordinator') { push('coordinator'); continue }
    if (token === 'all') {
      if (caller.role === 'worker') {
        throw swarmError('swarm_broadcast_forbidden', `成员 @${caller.from} 禁止使用 'all' 全组广播；请定向点名下一跳责任人或 'coordinator'`, 403, { groupId: group.id, from: caller.from })
      }
      for (const m of group.members) if (m.lifecycle === 'active') push(m.name)
      continue
    }
    const cleanName = token.startsWith('@') ? token.slice(1) : token
    const member = group.members.find((m) => m.name === cleanName && m.lifecycle === 'active')
    if (!member) throw swarmError('swarm_unknown_target', `未知或已归档的协同目标 '${token}'`, 404, { groupId: group.id, target: token })
    push(member.name)
  }

  if (options?.wake === true && resolved.length === 0) {
    throw swarmError('swarm_no_active_targets', '收件目标剔除发帖者自身后为空，没有可唤醒的活跃目标（如仅需留档请设 wake: false）', 409, { groupId: group.id, to: normalizedTo })
  }
  return { normalizedTo, resolvedTargets: resolved }
}

function formatSinglePostBlock(post: BoardPost): string {
  const refs = post.refs.length > 0 ? ` refs=[${post.refs.map((r) => `#${r}`).join(', ')}]` : ''
  const lines = [`#${post.seq} [${post.kind}] @${escapeXml(post.from)} -> ${post.to.map(escapeXml).join(', ')}${refs}${post.wake ? '' : ' (wake=false)'}`, escapeXml(post.body)]
  if (post.worktreeSnapshot) {
    const s = post.worktreeSnapshot
    const parts = [
      `worktreeId=${escapeXml(s.worktreeId)}`,
      ...(s.branch !== undefined ? [`branch=${escapeXml(s.branch)}`] : []),
      ...(s.commitsAhead !== undefined ? [`commitsAhead=${s.commitsAhead}`] : []),
      `dirtyCount=${s.dirtyCount}`,
      ...(s.changedFilesPreview.length > 0 ? [`files=[${s.changedFilesPreview.map(escapeXml).join(', ')}]`] : []),
    ]
    lines.push(`  [worktree] ${parts.join(' | ')}`)
  }
  return lines.join('\n')
}

export const MAX_DELIVERY_POSTS = 16
export const MAX_DELIVERY_TEXT_BYTES = 48 * 1024
const MAX_RECEIPT_BYTES = 24 * 1024

export function truncateUtf8(value: string, bytes: number): string {
  if (Buffer.byteLength(value) <= bytes) return value
  if (bytes < 3) return ''
  let end = 0, size = 3
  for (const ch of value) {
    size += Buffer.byteLength(ch)
    if (size > bytes) break
    end += ch.length
  }
  return `${value.slice(0, end)}…`
}

export function findMemberBrief(scan: ScanPosts, group: CollabGroupRecord, member: GroupMemberState): BoardPost | undefined {
  if (member.briefPostSeq !== undefined) {
    for (const post of scan(group.id, { seqs: [member.briefPostSeq] })) return post
  }
  for (const post of scan(group.id, { kind: 'brief', target: member.name })) return post
  return undefined
}

export function countPausedUnreadWakeups(
  member: Pick<GroupMemberState, 'name' | 'lifecycle' | 'readCursorSeq' | 'pendingWakeupSeq'>,
  posts: Iterable<BoardPost>,
  headSeq: number,
): number {
  if (member.lifecycle !== 'active' || member.pendingWakeupSeq > member.readCursorSeq || headSeq <= member.readCursorSeq) return 0
  let count = 0
  for (const p of posts) if (p.wake && p.seq > member.readCursorSeq && p.seq <= headSeq && p.from !== member.name && p.resolvedTargets.includes(member.name)) count += 1
  return count
}

type DeliveryPost = BoardPost & { excerpt?: true }

export function summarizeDelivery(posts: Iterable<BoardPost>, select: (p: BoardPost) => boolean, preferredSeq?: number, preferEscalation = false) {
  const recent: DeliveryPost[] = []
  let preferred: DeliveryPost | undefined, latestActionable: DeliveryPost | undefined, count = 0
  for (const p of posts) {
    if (!select(p)) continue
    count += 1
    const priority = p.seq === preferredSeq || (preferredSeq === undefined && preferEscalation && COORDINATOR_ESCALATION_KINDS.has(p.kind))
    const body = truncateUtf8(p.body, priority ? MAX_DELIVERY_TEXT_BYTES : 6 * 1024)
    const to = p.to.slice(0, 32).map((target) => truncateUtf8(target, 64)), refs = p.refs.slice(0, 32)
    const worktreeSnapshot = slimWorktreeSnapshot(p.worktreeSnapshot)
    const post: DeliveryPost = { ...p, from: truncateUtf8(p.from, 64), to, refs, body, worktreeSnapshot, resolvedTargets: [], idempotencyKey: undefined,
      ...(body !== p.body || to.length !== p.to.length || refs.length !== p.refs.length ? { excerpt: true } : {}) }
    if (ACTIONABLE_WAKE_KINDS.has(post.kind)) latestActionable = post
    if (priority) preferred = post
    recent.push(post)
    if (recent.length > MAX_DELIVERY_POSTS) recent.shift()
  }
  const required = [preferred, preferEscalation ? undefined : latestActionable].filter((p): p is DeliveryPost => p !== undefined)
  for (const post of required) {
    if (recent.some((p) => p.seq === post.seq)) continue
    if (recent.length === MAX_DELIVERY_POSTS) recent.splice(recent.findIndex((p) => !required.includes(p)), 1)
    recent.push(post)
  }
  recent.sort((a, b) => a.seq - b.seq)
  return { posts: recent, count, actionableSeq: latestActionable?.seq, preferredSeq: preferred?.seq }
}

const groupHeaderLines = (group: CollabGroupRecord): string[] => [
  `Group: ${truncateUtf8(escapeXml(group.title), 1024)} (${escapeXml(group.id)})`,
  ...(group.objective?.trim() ? [`Objective: ${truncateUtf8(escapeXml(group.objective), 2048)}`] : []),
]

function formatDeliveryBlocks(posts: readonly DeliveryPost[], total: number, header: string[], footer: string[], preferredSeq?: number): string {
  const readHint = 'Use swarm_board_read (MCP action builtin:swarm.board_read) with seqs for full posts, or sinceSeq to page through the indicated range.'
  const reserved = Buffer.byteLength([...header, `${total} matching board posts omitted or excerpted. ${readHint}`, ...footer].join('\n')) + 128
  let bytesLeft = MAX_DELIVERY_TEXT_BYTES - reserved
  let excerpted = false
  const blocks = new Map<number, string>()
  const bounded = posts.slice(-MAX_DELIVERY_POSTS)
  const preferred = bounded.find((p) => p.seq === preferredSeq)
  for (const p of preferred ? [preferred, ...bounded.filter((item) => item !== preferred)] : bounded) {
    const remainingSlots = bounded.length - blocks.size
    const share = Math.floor(bytesLeft / remainingSlots)
    const budget = p === preferred ? Math.max(share, bytesLeft - (remainingSlots - 1) * 1024) : share
    const full = formatSinglePostBlock(p)
    const block = Buffer.byteLength(full) <= budget ? full :
      `#${p.seq} [${p.kind}] @${truncateUtf8(escapeXml(p.from), 64)}${p.wake ? '' : ' (wake=false)'} (excerpt)\n${truncateUtf8(escapeXml(p.body), Math.max(0, budget - 128))}`
    excerpted ||= block !== full || p.excerpt === true
    blocks.set(p.seq, block); bytesLeft -= Buffer.byteLength(block) + 1
  }
  const omitted = total - blocks.size
  return [...header, ...bounded.map((p) => blocks.get(p.seq)!),
    ...(omitted > 0 || excerpted ? [`${omitted} matching board post(s) omitted. ${readHint}`] : []), ...footer].join('\n')
}

const SWARM_FORKED_BOUNDARY = buildForkedChildContextBoundary({
  priorTo: 'the swarm brief/wakeup',
  priorNote: 'from the fork source',
  executeLine: 'Execute your board brief directly without re-delegating.',
})

function buildWorkerSection(
  groupId: string,
  memberName: string,
  access: WorkerAccess,
  isolation: WorkerIsolation,
  opts: { forked: boolean; postRef: string; rule1Hint: string; readonlyToolPhrase: string },
): string {
  const rules = [
    `1. Always publish your task outcome via ${opts.postRef} (${opts.rule1Hint}) before ending an actionable turn; never exit silently.`,
    '2. Because wake=true wakes every target in "to", list only the actor(s) who must act now—never CC coordinator or bystanders on a peer handoff; use handoff or review if you will continue working in the same turn, reserve done for finishing your current turn, and never post pure acknowledgments.',
    '3. Reference prior board items by #seq instead of copying diffs or full reports.',
  ]
  if (access === 'readonly') {
    rules.push(
      isolation === 'inherit'
        ? `${rules.length + 1}. Your access is readonly: with isolation="inherit", your own cwd is the unmerged base directory—when verifying a worktree-isolated peer, inspect that peer's [worktree] branch or path (e.g. git diff against its branch or reading files in that worktree) rather than testing your unmodified base cwd, and post review/done/blocker via ${opts.postRef} without modifying files.`
        : `${rules.length + 1}. Your access is readonly: ${opts.readonlyToolPhrase}, inspect diffs, and post review/done/blocker via ${opts.postRef} without modifying files.`,
    )
  }
  if (opts.forked) {
    rules.push(`${rules.length + 1}. Context boundary: ${SWARM_FORKED_BOUNDARY.priorRule} ${SWARM_FORKED_BOUNDARY.delegationRule} ${SWARM_FORKED_BOUNDARY.executeRule}`)
  }
  return [
    `<active_swarm_group id="${escapeXml(groupId)}" role="worker" name="${escapeXml(memberName)}" access="${access}" isolation="${isolation}">`,
    ...rules,
    '</active_swarm_group>',
  ].join('\n')
}

/** Byte-constant worker system section (immutable identity + collaboration rules). */
export const activeSwarmGroupWorkerSection = (
  groupId: string, memberName: string, access: WorkerAccess, isolation: WorkerIsolation, forked = false,
): string =>
  buildWorkerSection(groupId, memberName, access, isolation, {
    forked, postRef: 'swarm_board_post',
    rule1Hint: 'handoff / review / done / blocker, citing #seq in refs; if invoking via MCP helmx_action, pass actionId: "builtin:swarm.board_post"',
    readonlyToolPhrase: 'run tests and checks via bash',
  })

const formatExternalBoardTool = (tool: ExternalAgentMcpActionTool | undefined): string =>
  tool === undefined ? 'the swarm board' : tool.kind === 'direct' ? `\`${tool.toolName}\`` : `\`${tool.metaToolName}({ actionId: "${tool.actionId}", ... })\``

/** External-agent worker session_open context section adapted via MCP action projection (zero native-only tool names). */
export const activeSwarmGroupExternalWorkerSection = (
  groupId: string, memberName: string, access: WorkerAccess, isolation: WorkerIsolation,
  options?: { forked?: boolean; boardPostTool?: ExternalAgentMcpActionTool },
): string =>
  buildWorkerSection(groupId, memberName, access, isolation, {
    forked: options?.forked === true, postRef: formatExternalBoardTool(options?.boardPostTool),
    rule1Hint: 'handoff / review / done / blocker, citing #seq in refs',
    readonlyToolPhrase: 'run tests and checks',
  })

export const formatWorkerWakeupEnvelope = (input: { group: CollabGroupRecord; member: GroupMemberState; posts: readonly DeliveryPost[]; fromSeq: number; toSeq: number; postCount?: number }): string => {
  const activePeers = input.group.members
    .filter((m) => m.lifecycle === 'active' && m.name !== input.member.name)
    .map((m) => `@${escapeXml(m.name)} (${m.access}, ${m.isolation})`)
  return formatDeliveryBlocks(input.posts, input.postCount ?? input.posts.length, [
    `<swarm_board_wakeup group="${escapeXml(input.group.id)}" worker="${escapeXml(input.member.name)}" seq="${input.fromSeq}..${input.toSeq}">`,
    ...groupHeaderLines(input.group),
    `Your role: @${escapeXml(input.member.name)} (access=${input.member.access}, isolation=${input.member.isolation})`,
    `Active peers: ${activePeers.length > 0 ? activePeers.join(', ') : '(none)'}`,
    '',
  ], [
    '', `Action rule: Complete the work requested of @${escapeXml(input.member.name)}, then publish your result via swarm_board_post (handoff / review / done / blocker, citing #seq in refs; if using MCP helmx_action, pass actionId: "builtin:swarm.board_post").`,
    ANTI_ECHO_RULE_FOOTER,
    '</swarm_board_wakeup>',
  ], input.member.briefPostSeq)
}

export const formatCoordinatorReportEnvelope = (input: {
  group: CollabGroupRecord; posts: readonly DeliveryPost[]; fromSeq: number; toSeq: number; postCount?: number
  activeWorkingMembers: readonly string[]; idleMembers?: readonly string[]; maxWorkersPerGroup?: number; preferredSeq?: number
}): string => {
  const activeCount = input.group.members.filter((m) => m.lifecycle === 'active').length
  const slotsAttr = input.maxWorkersPerGroup !== undefined ? ` activeWorkers="${activeCount}/${input.maxWorkersPerGroup}"` : ''
  return formatDeliveryBlocks(input.posts, input.postCount ?? input.posts.length, [
    `<swarm_board_report group="${escapeXml(input.group.id)}" seq="${input.fromSeq}..${input.toSeq}"${slotsAttr}>`,
    ...groupHeaderLines(input.group),
    `activeWorkingMembers: ${input.activeWorkingMembers.length > 0 ? input.activeWorkingMembers.map((m) => `@${escapeXml(m)}`).join(', ') : '(none)'}`,
    ...(input.idleMembers && input.idleMembers.length > 0 ? [`idleMembers: ${input.idleMembers.map(escapeXml).join(', ')}`] : []),
    '',
  ], ['', ANTI_ECHO_RULE_FOOTER, '</swarm_board_report>'], input.preferredSeq)
}

export function shouldFlushCoordinatorReport(input: { group: CollabGroupRecord; posts: Iterable<BoardPost>; busyMemberNames: ReadonlySet<string> }): boolean {
  const { group, posts, busyMemberNames } = input
  if (group.status !== 'active' || group.coordinatorDetached === true || group.coordinatorPendingSeq <= group.coordinatorNotifiedSeq) return false
  if (busyMemberNames.size === 0) return true
  for (const p of posts) {
    if (p.seq <= group.coordinatorNotifiedSeq || p.seq > group.coordinatorPendingSeq || p.from === 'coordinator') continue
    if (COORDINATOR_ESCALATION_KINDS.has(p.kind) || (p.wake && p.resolvedTargets.includes('coordinator') && (p.kind !== 'done' || !busyMemberNames.has(p.from)))) return true
  }
  return false
}

export function findIdleCatchupAnchorPost(group: CollabGroupRecord, posts: Iterable<BoardPost>, hasActionSince: (name: string, seq: number) => boolean): BoardPost | undefined {
  const activeByName = new Map(group.members.filter((m) => m.lifecycle === 'active').map((m) => [m.name, m]))
  const checkedSenders = new Set<string>()
  for (const post of posts) {
    if (isStandbyBriefPost(post)) continue
    if (post.kind === 'comment') {
      if (!post.wake) {
        if (post.resolvedTargets.some((t) => { const m = activeByName.get(t); return m !== undefined && m.readCursorSeq < post.seq })) return undefined
        const sender = activeByName.get(post.from)
        if (sender?.lastWakeTaskSeq !== undefined && !checkedSenders.has(sender.name)) {
          if (!hasActionSince(sender.name, sender.lastWakeTaskSeq)) return undefined
          checkedSenders.add(sender.name)
        }
      }
      continue
    }
    return post.kind === 'done' && group.coordinatorPendingSeq >= post.seq && group.coordinatorNotifiedSeq >= post.seq ? post : undefined
  }
  return undefined
}

function buildHeadlinePair(
  group: CollabGroupRecord, members: readonly BoardViewMember[], posts: readonly BoardPost[], activeWorkingMembers: readonly string[],
): { headline: BoardViewHeadline; localized: LocalizedText } {
  if (group.status === 'closed') {
    const retained = group.retainedWorktrees ?? []
    if (retained.length > 0) {
      return {
        headline: { kind: 'unmerged', tone: 'warn', text: `Group closed with ${retained.length} retained worktree branch(es) awaiting merge`, targetMember: retained[0]!.memberName },
        localized: { en: `Group closed with ${retained.length} retained worktree branch${retained.length === 1 ? '' : 'es'} awaiting merge`, 'zh-CN': `编组已结单，保留 ${retained.length} 个待合入工作树分支` },
      }
    }
    return {
      headline: { kind: 'closed', tone: 'ok', text: group.closeSummary ?? 'Swarm group closed' },
      localized: group.closeSummary?.trim() ? group.closeSummary : { en: 'Swarm group closed', 'zh-CN': '协同编组已结单' },
    }
  }

  const active = members.filter((m) => m.lifecycle === 'active')
  const errored = active.find((m) => m.liveState === 'error')
  const latest = posts[posts.length - 1]
  const flat = (s: string): string => s.replaceAll(/\s+/g, ' ').trim()

  if (latest?.kind === 'blocker') {
    const targetMember = latest.from !== 'system' && latest.from !== 'coordinator' ? latest.from : errored?.name
    const text = truncate(`#${latest.seq} [blocker] ${flat(latest.body)}`, 140)
    return { headline: { kind: 'blocker', tone: 'err', text, ...(targetMember ? { targetMember } : {}), refSeq: latest.seq }, localized: text }
  }
  if (errored) {
    const en = `Member @${errored.name} stopped in error state`
    return { headline: { kind: 'blocker', tone: 'err', text: en, targetMember: errored.name }, localized: { en, 'zh-CN': `成员 @${errored.name} 因错误停止` } }
  }
  if (latest?.kind === 'stall' && activeWorkingMembers.length === 0) {
    const matchMember = latest.body.match(/@([a-z][a-z0-9_-]{0,31})/)?.[1]
    const text = truncate(`#${latest.seq} [stall] ${flat(latest.body)}`, 140)
    return { headline: { kind: 'stall', tone: 'warn', text, ...(matchMember ? { targetMember: matchMember } : {}), refSeq: latest.seq }, localized: text }
  }
  if (activeWorkingMembers.length > 0) {
    const list = activeWorkingMembers.map((m) => `@${m}`).join(', ')
    return { headline: { kind: 'normal', tone: 'info', text: `Active: ${list}`, targetMember: activeWorkingMembers[0]! }, localized: { en: `Active: ${list}`, 'zh-CN': `执行中：${list}` } }
  }
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!
    if (p.kind !== 'done') continue
    const text = truncate(`#${p.seq} [done] @${p.from}: ${flat(p.body)}`, 140)
    return { headline: { kind: 'normal', tone: 'ok', text, ...(p.from !== 'coordinator' && p.from !== 'system' ? { targetMember: p.from } : {}), refSeq: p.seq }, localized: text }
  }
  if (active.length === 0) {
    const en = 'Group ready — dispatch peer roles to start collaboration'
    return { headline: { kind: 'normal', tone: 'info', text: en }, localized: { en, 'zh-CN': '编组已就绪 — 请派工对等成员开始协同' } }
  }
  if (active.every((m) => isMemberStandby(m))) {
    return {
      headline: { kind: 'normal', tone: 'info', text: `${active.length} standby member(s) ready` },
      localized: { en: `${active.length} standby member${active.length === 1 ? '' : 's'} ready`, 'zh-CN': `${active.length} 名待命成员已就绪` },
    }
  }
  return {
    headline: { kind: 'normal', tone: 'info', text: `${active.length} active member(s) idle` },
    localized: { en: `${active.length} active member${active.length === 1 ? '' : 's'} idle`, 'zh-CN': `${active.length} 名活跃成员空闲待命` },
  }
}

export const synthesizeHeadline = (group: CollabGroupRecord, members: readonly BoardViewMember[], posts: readonly BoardPost[], activeWorkingMembers: readonly string[]): BoardViewHeadline =>
  buildHeadlinePair(group, members, posts, activeWorkingMembers).headline

const slimWorktreeSnapshot = (s: WorktreeHandoffSnapshot | undefined): WorktreeHandoffSnapshot | undefined =>
  s === undefined ? undefined : {
    ...s, worktreeId: truncateUtf8(s.worktreeId, 512),
    ...(s.branch !== undefined ? { branch: truncateUtf8(s.branch, 512) } : {}),
    changedFilesPreview: s.changedFilesPreview.slice(0, 20).map((f) => truncateUtf8(f, 240)),
  }

function postDigestLine(body: string, maxChars = 90): string {
  const first = body.split(/\r?\n/).map((l) => l.replaceAll(/\s+/g, ' ').trim()).find(Boolean) ?? ''
  return first.length <= maxChars ? first : `${first.slice(0, maxChars - 1)}…`
}

function deriveFrontlineSummary(posts: readonly BoardPost[]): BoardFrontlineSummary | undefined {
  const latest = posts[posts.length - 1]
  if (!latest) return undefined
  return {
    seq: latest.seq, from: latest.from, to: latest.resolvedTargets[0] ?? latest.to[0] ?? '',
    kind: latest.kind, digest: postDigestLine(latest.body, 90),
  }
}

function deriveMemberPostSummaries(posts: readonly BoardPost[], memberName: string): {
  latestActivity?: BoardMemberActivitySummary; worktree?: WorktreeHandoffSnapshot
} {
  let authored: BoardPost | undefined, received: BoardPost | undefined, worktree: WorktreeHandoffSnapshot | undefined
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!
    if (p.from === memberName) {
      if (!authored) authored = p
      if (!worktree && p.worktreeSnapshot) worktree = slimWorktreeSnapshot(p.worktreeSnapshot)
    }
    if (!received && (p.resolvedTargets.includes(memberName) || p.to.includes(memberName))) received = p
    if (authored && worktree && received) break
  }
  const latestActivity: BoardMemberActivitySummary | undefined = authored
    ? { seq: authored.seq, kind: authored.kind, digest: postDigestLine(authored.body, 90), direction: 'authored' }
    : received
      ? { seq: received.seq, kind: received.kind, digest: postDigestLine(received.body, 90), direction: 'received' }
      : undefined
  return { ...(latestActivity ? { latestActivity } : {}), ...(worktree ? { worktree } : {}) }
}

function buildGroupSummaryView(group: CollabGroupRecord, summary: CollabGroupSummary, maxWorkersPerGroup?: number): BoardViewDoc['group'] {
  return {
    ...summary,
    ...(maxWorkersPerGroup !== undefined ? { maxWorkersPerGroup } : {}),
    ...(group.objective !== undefined ? { objective: truncate(group.objective, MAX_BOARD_VIEW_POST_BODY_CHARS) } : {}),
    ...(group.retainedWorktrees ? { retainedWorktrees: group.retainedWorktrees.map((rw) => ({ ...rw })) } : {}),
    ...(group.closeSummary !== undefined ? { closeSummary: truncate(group.closeSummary, MAX_BOARD_VIEW_POST_BODY_CHARS) } : {}),
  }
}

function slimPostForBoardView(post: BoardPost): BoardPost {
  const body = post.body.length > MAX_BOARD_VIEW_POST_BODY_CHARS ? truncate(post.body, MAX_BOARD_VIEW_POST_BODY_CHARS) : post.body
  const snapshot = slimWorktreeSnapshot(post.worktreeSnapshot)
  return body === post.body && snapshot === undefined ? post : { ...post, body, ...(snapshot !== undefined ? { worktreeSnapshot: snapshot } : {}) }
}

export function buildReceiptPostSnapshots(posts: readonly DeliveryPost[], total = posts.length): { posts: BoardReceiptPost[]; truncatedPostsCount: number } {
  const snapshots: BoardReceiptPost[] = []
  let bytes = 2
  for (let i = posts.length - 1; i >= 0 && snapshots.length < MAX_RECEIPT_POSTS; i -= 1) {
    const post = posts[i]!
    const body = truncateUtf8(post.body, MAX_BOARD_VIEW_POST_BODY_CHARS)
    const worktreeSnapshot = slimWorktreeSnapshot(post.worktreeSnapshot)
    let snapshot: BoardReceiptPost = {
      seq: post.seq, from: post.from, to: [...post.to], kind: post.kind, wake: post.wake, refs: [...post.refs], body,
      ...(body !== post.body || post.excerpt ? { bodyTruncated: true } : {}),
      ...(worktreeSnapshot !== undefined ? { worktreeSnapshot } : {}), createdAt: post.createdAt,
    }
    let size = Buffer.byteLength(JSON.stringify(snapshot)) + 1
    if (size > MAX_RECEIPT_BYTES / 2) {
      snapshot = { seq: post.seq, from: post.from, to: post.to.slice(0, 8), kind: post.kind, wake: post.wake,
        refs: post.refs.slice(0, 8), body: truncateUtf8(post.body, 1024), bodyTruncated: true, createdAt: post.createdAt }
      size = Buffer.byteLength(JSON.stringify(snapshot)) + 1
    }
    if (bytes + size > MAX_RECEIPT_BYTES) break
    snapshots.push(snapshot); bytes += size
  }
  return { posts: snapshots.reverse(), truncatedPostsCount: total - snapshots.length }
}

export function buildBoardViewDoc(input: {
  group: CollabGroupRecord; summary?: CollabGroupSummary; headline: BoardViewHeadline; members: BoardViewMember[]
  posts: readonly BoardPost[]; previewLimit: number; activeWorkingMembers: string[]; nextArchivedBefore?: number; maxWorkersPerGroup?: number; maxBytes?: number
}): BoardViewDoc {
  const { group, headline, members, posts, previewLimit, activeWorkingMembers, maxWorkersPerGroup } = input
  const maxBytes = input.maxBytes ?? MAX_BOARD_VIEW_DOC_BYTES
  const previewPosts = posts.slice(-Math.max(0, previewLimit)).map(slimPostForBoardView)
  let view: BoardViewDoc = {
    group: buildGroupSummaryView(group, input.summary ?? toGroupSummary(group), maxWorkersPerGroup),
    headline, members, posts: previewPosts, activeWorkingMembers,
    ...(group.archivedMemberCount !== undefined ? { archivedMemberCount: group.archivedMemberCount } : {}),
    ...(input.nextArchivedBefore !== undefined ? { nextArchivedBefore: input.nextArchivedBefore } : {}),
  }
  if (Buffer.byteLength(JSON.stringify(view), 'utf8') > maxBytes) {
    const trimmed = [...previewPosts]
    while (trimmed.length > 0 && Buffer.byteLength(JSON.stringify({ ...view, posts: trimmed }), 'utf8') > maxBytes) {
      trimmed.splice(0, trimmed.length > 8 ? Math.max(1, Math.floor(trimmed.length / 4)) : 1)
    }
    view = { ...view, posts: trimmed }
  }
  return view
}

export function synthesizeBoardView(input: {
  group: CollabGroupRecord; posts: readonly BoardPost[]; headlinePosts?: readonly BoardPost[]; archivedMembers?: readonly GroupMemberState[]; nextArchivedBefore?: number; previewLimit: number; maxWorkersPerGroup?: number; resolveMemberLive: (member: GroupMemberState) => MemberLiveSnapshot
}): { view: BoardViewDoc; digest: string; badge: BoardBadgeEntry; localizedHeadline: LocalizedText } {
  const { group, posts, previewLimit, maxWorkersPerGroup, resolveMemberLive } = input
  const members: BoardViewMember[] = [...group.members, ...(input.archivedMembers ?? [])].map((m) => {
    const live = resolveMemberLive(m)
    const archived = m.lifecycle === 'archived' || group.status === 'closed'
    const runDurationMs = archived ? (m.runDurationMs ?? live.runDurationMs) : (live.runDurationMs ?? m.runDurationMs)
    const turnCount = archived ? (m.turnCount ?? live.turnCount) : (live.turnCount ?? m.turnCount)
    const liveActive = !archived && live.liveState !== 'missing'
    const model = live.model?.trim() || m.model?.trim() || undefined
    const thinkingLevel = liveActive ? live.thinkingLevel : (m.thinkingLevel ?? live.thinkingLevel)
    const base: BoardViewMember = {
      ...m,
      ...(m.lastOutboundEdge ? { lastOutboundEdge: { ...m.lastOutboundEdge, to: [...m.lastOutboundEdge.to] } } : {}),
      liveState: live.liveState,
      ...(model !== undefined ? { model } : {}),
      ...(liveActive && live.doing !== undefined ? { doing: live.doing === null ? null : truncateUtf8(live.doing, 1024) } : {}),
      ...(runDurationMs !== undefined ? { runDurationMs } : {}),
      ...(liveActive && live.runStartedAt !== undefined ? { runStartedAt: live.runStartedAt } : {}),
      ...(liveActive && live.pendingAskSince !== undefined ? { pendingAskSince: live.pendingAskSince } : {}),
      ...(turnCount !== undefined ? { turnCount } : {}),
    }
    if (thinkingLevel !== undefined) base.thinkingLevel = thinkingLevel
    else delete base.thinkingLevel
    return base
  })
  const activeWorkingMembers = members.filter((m) => m.lifecycle === 'active' && (m.liveState === 'working' || m.liveState === 'blocked')).map((m) => m.name)
  const { headline, localized: localizedHeadline } = buildHeadlinePair(group, members, input.headlinePosts ?? posts, activeWorkingMembers)
  const summary = toGroupSummary(group)
  const view = buildBoardViewDoc({
    group, summary, headline, members, posts, previewLimit, activeWorkingMembers, nextArchivedBefore: input.nextArchivedBefore,
    ...(maxWorkersPerGroup !== undefined ? { maxWorkersPerGroup } : {}),
  })
  const digest = JSON.stringify({
    headSeq: group.headSeq, status: group.status, title: group.title, objective: group.objective ?? '',
    coordinatorDetached: Boolean(group.coordinatorDetached), retainedWorktrees: group.retainedWorktrees ?? [],
    closeSummary: group.closeSummary ?? '', closedAt: group.closedAt ?? 0, previewLimit, maxWorkersPerGroup: maxWorkersPerGroup ?? 0,
    members: members.map((m) => [
      m.name, m.conversationId, m.lifecycle, m.liveState, m.model ?? '', m.thinkingLevel ?? '', m.doing ?? '',
      m.access, m.isolation, m.worktreeId ?? '',
      m.readCursorSeq, m.pendingWakeupSeq, m.lastPostSeq ?? 0, m.lastWakeTaskSeq ?? 0, m.silentExitNudgeSeq ?? 0,
      m.runDurationMs ?? -1, m.runStartedAt ?? -1, m.pendingAskSince ?? -1, m.turnCount ?? -1,
    ]),
  })
  const hasWarn = headline.kind === 'stall' || headline.kind === 'blocker' || members.some((m) => m.lifecycle === 'active' && m.liveState === 'error')
  const tone: BoardBadgeEntry['tone'] = hasWarn ? 'warn' : activeWorkingMembers.length > 0 ? 'accent' : 'neutral'
  const footerText: LocalizedText | undefined = hasWarn
    ? localizedHeadline
    : activeWorkingMembers.length > 0 ? { en: `${activeWorkingMembers.length} working`, 'zh-CN': `${activeWorkingMembers.length} 项执行中` } : undefined
  return {
    view, digest, localizedHeadline,
    badge: { groupId: group.id, coordinatorConversationId: group.coordinatorConversationId, count: summary.activeWorkerCount, tone, ...(footerText ? { footerText } : {}) },
  }
}

/**
 * Lightweight live sessionDoc projection (`board-state`): omits the append-only `posts` body list and
 * high-frequency `ConversationSummary` mirrors (`doing`, live timing) already streamed via `/api/events`.
 * Digest changes only on swarm orchestration transitions, `headSeq` advances, or member `liveState` flips.
 */
export function synthesizeBoardState(input: {
  group: CollabGroupRecord; posts: readonly BoardPost[]; archivedMembers?: readonly GroupMemberState[]; nextArchivedBefore?: number; maxWorkersPerGroup?: number; resolveMemberLive: (member: GroupMemberState) => MemberLiveSnapshot
}): { state: BoardStateDoc; digest: string; badge: BoardBadgeEntry; localizedHeadline: LocalizedText } {
  const { group, posts, maxWorkersPerGroup, resolveMemberLive } = input
  const headlineMembers: BoardViewMember[] = []
  const members: BoardStateMember[] = [...group.members, ...(input.archivedMembers ?? [])].map((m) => {
    const live = resolveMemberLive(m)
    const archived = m.lifecycle === 'archived' || group.status === 'closed'
    const postSummaries = deriveMemberPostSummaries(posts, m.name)
    const base: BoardStateMember = {
      ...m,
      ...(m.lastOutboundEdge ? { lastOutboundEdge: { ...m.lastOutboundEdge, to: [...m.lastOutboundEdge.to] } } : {}),
      liveState: live.liveState,
      ...(postSummaries.latestActivity ? { latestActivity: postSummaries.latestActivity } : {}),
      ...(m.worktreeId !== undefined && postSummaries.worktree ? { worktree: postSummaries.worktree } : {}),
    }
    const turnCountForHeadline = archived ? (m.turnCount ?? live.turnCount) : (live.turnCount ?? m.turnCount)
    headlineMembers.push({ ...base, ...(turnCountForHeadline !== undefined ? { turnCount: turnCountForHeadline } : {}) })
    return base
  })
  const activeWorkingMembers = members.filter((m) => m.lifecycle === 'active' && (m.liveState === 'working' || m.liveState === 'blocked')).map((m) => m.name)
  const { headline, localized: localizedHeadline } = buildHeadlinePair(group, headlineMembers, posts, activeWorkingMembers)
  const summary = toGroupSummary(group)
  const frontline = deriveFrontlineSummary(posts)
  const state: BoardStateDoc = {
    group: buildGroupSummaryView(group, summary, maxWorkersPerGroup),
    headline, members, activeWorkingMembers,
    ...(frontline ? { frontline } : {}),
    ...(group.archivedMemberCount !== undefined ? { archivedMemberCount: group.archivedMemberCount } : {}),
    ...(input.nextArchivedBefore !== undefined ? { nextArchivedBefore: input.nextArchivedBefore } : {}),
  }
  const digest = JSON.stringify({
    id: group.id, headSeq: group.headSeq, status: group.status, title: group.title, objective: group.objective ?? '',
    coordinatorDetached: Boolean(group.coordinatorDetached), retainedWorktrees: group.retainedWorktrees ?? [],
    closeSummary: group.closeSummary ?? '', closedAt: group.closedAt ?? 0, maxWorkersPerGroup: maxWorkersPerGroup ?? 0,
    headline,
    members: members.map((m) => [
      m.name, m.conversationId, m.lifecycle, m.liveState, m.model ?? '', m.thinkingLevel ?? '',
      m.access, m.isolation, m.worktreeId ?? '',
      m.readCursorSeq, m.pendingWakeupSeq, m.lastPostSeq ?? 0, m.lastWakeTaskSeq ?? 0, m.briefPostSeq ?? 0, m.silentExitNudgeSeq ?? 0,
      m.runDurationMs ?? -1, m.turnCount ?? -1, m.archivedAt ?? -1,
    ]),
  })
  const hasWarn = headline.kind === 'stall' || headline.kind === 'blocker' || members.some((m) => m.lifecycle === 'active' && m.liveState === 'error')
  const tone: BoardBadgeEntry['tone'] = hasWarn ? 'warn' : activeWorkingMembers.length > 0 ? 'accent' : 'neutral'
  const footerText: LocalizedText | undefined = hasWarn
    ? localizedHeadline
    : activeWorkingMembers.length > 0 ? { en: `${activeWorkingMembers.length} working`, 'zh-CN': `${activeWorkingMembers.length} 项执行中` } : undefined
  return {
    state, digest, localizedHeadline,
    badge: { groupId: group.id, coordinatorConversationId: group.coordinatorConversationId, count: summary.activeWorkerCount, tone, ...(footerText ? { footerText } : {}) },
  }
}
