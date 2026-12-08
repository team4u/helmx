/**
 * Pure domain models and strict boundary parsers for builtin:swarm client surfaces (Fast Refresh compliant).
 */
import type { TimelineRendererProps } from '@helmx/protocol/browser'
import type {
  BoardPost, BoardPostKind, BoardReceiptPost, BoardViewDoc, BoardViewHeadline, BoardViewMember,
  CollabGroupStatus, CollabGroupSummary, GroupMemberState, MemberLiveState, RetainedWorktreeInfo,
  WorkerAccess, WorkerIsolation, WorktreeHandoffSnapshot,
} from '../contracts-types.js'
import type { SwarmIndexDoc } from './models.ts'

export type {
  BoardPost, BoardPostKind, BoardReceiptPost, BoardViewDoc, CollabGroupStatus, CollabGroupSummary, GroupMemberState,
  MemberLiveState, RetainedWorktreeInfo, WorkerAccess, WorkerIsolation, WorktreeHandoffSnapshot,
}
export type BoardMemberView = BoardViewMember
export type BoardHeadline = BoardViewHeadline
export type BoardGroupView = BoardViewDoc['group']
export interface BoardReportReceiptMeta {
  renderer?: string; groupId?: string; fromSeq?: number; toSeq?: number; postCount?: number; reportCount?: number
  posts: BoardReceiptPost[]; truncatedPostsCount?: number; activeWorkingMembers: string[]; idleCatchup?: boolean
}
export interface BoardReportHeaderSummary {
  isAggregated: boolean; speakers: string[]; kindCounts: Array<{ kind: BoardPostKind; count: number }>; seqRange?: string
}
export interface BoardWakeupReceiptMeta {
  renderer?: string; groupId?: string; workerName?: string; fromSeq?: number; toSeq?: number; postCount?: number
  posts: BoardReceiptPost[]; truncatedPostsCount?: number
}
export interface SilentExitNudgeReceiptMeta {
  renderer?: string; groupId?: string; workerName?: string; taskSeq?: number; attempt?: number; rawText: string
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isFinNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isNonEmptyStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isNonEmptyStr)
const optNonNegFin = (v: unknown): number | undefined => (isFinNum(v) && v >= 0 ? v : undefined)
const optNonNegInt = (v: unknown): number | undefined => (isNonNegInt(v) ? v : undefined)
const readStr = (r: Record<string, unknown> | undefined, k: string): string | undefined => (isNonEmptyStr(r?.[k]) ? (r![k] as string) : undefined)
const readPosInt = (r: Record<string, unknown> | undefined, k: string): number | undefined => (isPosInt(r?.[k]) ? (r![k] as number) : undefined)
const readNonNegInt = (r: Record<string, unknown> | undefined, k: string): number | undefined => (isNonNegInt(r?.[k]) ? (r![k] as number) : undefined)
const readEnum = <T extends string>(v: unknown, set: ReadonlySet<T>): T | undefined => (typeof v === 'string' && set.has(v as T) ? (v as T) : undefined)

const POST_KINDS = new Set<BoardPostKind>(['brief', 'handoff', 'review', 'comment', 'blocker', 'done', 'stall'])
const LIVE_STATES = new Set<MemberLiveState>(['idle', 'working', 'blocked', 'done', 'error', 'missing'])
const HEADLINE_TONES = new Set<BoardHeadline['tone']>(['info', 'ok', 'warn', 'err'])
const HEADLINE_KINDS = new Set<BoardHeadline['kind']>(['normal', 'stall', 'blocker', 'unmerged', 'closed'])

export function parseGroups(doc: SwarmIndexDoc | undefined): CollabGroupSummary[] {
  if (!Array.isArray(doc?.groups)) return []
  const valid: CollabGroupSummary[] = []
  for (const r of doc.groups) {
    if (!isPlainObject(r) || !isNonEmptyStr(r.id) || typeof r.title !== 'string' || !isPosInt(r.coordinatorConversationId)) continue
    if (r.status !== 'active' && r.status !== 'closed') continue
    valid.push({
      id: r.id, title: r.title, coordinatorConversationId: r.coordinatorConversationId, status: r.status,
      ...(r.coordinatorDetached === true ? { coordinatorDetached: true } : {}),
      activeWorkerCount: readNonNegInt(r, 'activeWorkerCount') ?? 0,
      headSeq: readNonNegInt(r, 'headSeq') ?? 0,
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
      updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : 0,
      ...(typeof r.closedAt === 'number' ? { closedAt: r.closedAt } : {}),
    })
  }
  return valid.sort((a, b) => (a.status !== b.status ? (a.status === 'active' ? -1 : 1) : b.updatedAt - a.updatedAt))
}

function parseWorktreeSnapshot(s: unknown): WorktreeHandoffSnapshot | undefined | 'invalid' {
  if (s === undefined) return undefined
  if (
    !isPlainObject(s) || !isNonEmptyStr(s.worktreeId) || (s.branch !== undefined && typeof s.branch !== 'string') ||
    (s.commitsAhead !== undefined && !isNonNegInt(s.commitsAhead)) || !isNonNegInt(s.dirtyCount) ||
    (s.additions !== undefined && !isNonNegInt(s.additions)) || (s.deletions !== undefined && !isNonNegInt(s.deletions)) ||
    !Array.isArray(s.changedFilesPreview) || !s.changedFilesPreview.every((f) => typeof f === 'string')
  ) return 'invalid'
  return {
    worktreeId: s.worktreeId, dirtyCount: s.dirtyCount, changedFilesPreview: s.changedFilesPreview,
    ...(s.branch !== undefined ? { branch: s.branch } : {}),
    ...(s.commitsAhead !== undefined ? { commitsAhead: s.commitsAhead } : {}),
    ...(s.additions !== undefined ? { additions: s.additions } : {}),
    ...(s.deletions !== undefined ? { deletions: s.deletions } : {}),
  }
}

function parseCommonPostFields(r: Record<string, unknown>): {
  seq: number; from: string; to: string[]; kind: BoardPostKind; wake: boolean
  refs: number[]; body: string; worktreeSnapshot?: WorktreeHandoffSnapshot; createdAt: number
} | undefined {
  const kind = readEnum(r.kind, POST_KINDS)
  if (
    !isPosInt(r.seq) || !isNonEmptyStr(r.from) || !isNonEmptyStrArr(r.to) || !kind || typeof r.wake !== 'boolean' ||
    !Array.isArray(r.refs) || !r.refs.every(isPosInt) || typeof r.body !== 'string' || !isFinNum(r.createdAt) || r.createdAt < 0
  ) return undefined
  const wt = parseWorktreeSnapshot(r.worktreeSnapshot)
  if (wt === 'invalid') return undefined
  return {
    seq: r.seq, from: r.from, to: r.to, kind, wake: r.wake, refs: r.refs, body: r.body,
    ...(wt !== undefined ? { worktreeSnapshot: wt } : {}), createdAt: r.createdAt,
  }
}

export function parseBoardPost(r: unknown): BoardPost | undefined {
  if (!isPlainObject(r) || !isNonEmptyStr(r.groupId) || !isNonEmptyStrArr(r.resolvedTargets)) return undefined
  const base = parseCommonPostFields(r)
  return base ? { ...base, groupId: r.groupId, resolvedTargets: r.resolvedTargets } : undefined
}

export function parseBoardReceiptPost(raw: unknown): BoardReceiptPost | undefined {
  if (!isPlainObject(raw) || (raw.bodyTruncated !== undefined && typeof raw.bodyTruncated !== 'boolean')) return undefined
  const base = parseCommonPostFields(raw)
  return base ? { ...base, ...(raw.bodyTruncated === true ? { bodyTruncated: true } : {}) } : undefined
}

export function isExternalMemberView(member: Pick<BoardMemberView, 'driver' | 'executionId'>): boolean {
  return member.driver === 'external' || (member.driver === undefined && member.executionId !== undefined)
}

function parseMemberViewStrict(m: unknown): BoardMemberView | undefined {
  if (!isPlainObject(m)) return undefined
  const liveState = readEnum(m.liveState, LIVE_STATES)
  const driver = m.driver === 'native' || m.driver === 'external' ? m.driver : undefined
  if (m.driver !== undefined && driver === undefined) return undefined
  const isExternal = driver === 'external' || (driver === undefined && m.executionId !== undefined)
  if (isExternal) {
    if (!isNonEmptyStr(m.agentType) || !isNonEmptyStr(m.executionId) || m.conversationId !== undefined) return undefined
  } else if (!isPosInt(m.conversationId)) {
    return undefined
  }
  if (
    !isNonEmptyStr(m.name) || !isNonEmptyStr(m.profileId) || !liveState ||
    (m.access !== 'readwrite' && m.access !== 'readonly') || (m.isolation !== 'worktree' && m.isolation !== 'inherit') ||
    !isNonEmptyStr(m.nodeId) || typeof m.cwd !== 'string' || (m.worktreeId !== undefined && typeof m.worktreeId !== 'string') ||
    (m.lifecycle !== 'active' && m.lifecycle !== 'archived') || !isNonNegInt(m.readCursorSeq) || !isNonNegInt(m.pendingWakeupSeq) ||
    (m.lastPostSeq !== undefined && !isPosInt(m.lastPostSeq)) || (m.lastWakeTaskSeq !== undefined && !isPosInt(m.lastWakeTaskSeq)) ||
    (m.briefPostSeq !== undefined && !isPosInt(m.briefPostSeq)) ||
    (m.silentExitNudgeSeq !== undefined && !isPosInt(m.silentExitNudgeSeq)) || !isFinNum(m.createdAt) ||
    (m.archivedAt !== undefined && !isFinNum(m.archivedAt)) ||
    (m.model !== undefined && typeof m.model !== 'string') || (m.thinkingLevel !== undefined && typeof m.thinkingLevel !== 'string') ||
    (m.doing !== undefined && m.doing !== null && typeof m.doing !== 'string')
  ) return undefined
  let lastOutboundEdge: GroupMemberState['lastOutboundEdge']
  if (m.lastOutboundEdge !== undefined) {
    const e = m.lastOutboundEdge
    const eKind = isPlainObject(e) ? readEnum(e.kind, POST_KINDS) : undefined
    if (!isPlainObject(e) || !isPosInt(e.seq) || !isNonEmptyStrArr(e.to) || !eKind) return undefined
    lastOutboundEdge = { seq: e.seq, to: e.to, kind: eKind }
  }
  const runDurationMs = optNonNegFin(m.runDurationMs)
  const runStartedAt = optNonNegFin(m.runStartedAt)
  const pendingAskSince = optNonNegFin(m.pendingAskSince)
  const turnCount = optNonNegInt(m.turnCount)
  return {
    name: m.name,
    ...(driver !== undefined ? { driver } : {}),
    ...(isPosInt(m.conversationId) ? { conversationId: m.conversationId } : {}),
    ...(isNonEmptyStr(m.agentType) ? { agentType: m.agentType } : {}),
    ...(isNonEmptyStr(m.executionId) ? { executionId: m.executionId } : {}),
    profileId: m.profileId, access: m.access, isolation: m.isolation,
    nodeId: m.nodeId, cwd: m.cwd, lifecycle: m.lifecycle, readCursorSeq: m.readCursorSeq, pendingWakeupSeq: m.pendingWakeupSeq,
    createdAt: m.createdAt, liveState,
    ...(isNonEmptyStr(m.worktreeId) ? { worktreeId: m.worktreeId } : {}),
    ...(m.lastPostSeq !== undefined ? { lastPostSeq: m.lastPostSeq } : {}),
    ...(m.lastWakeTaskSeq !== undefined ? { lastWakeTaskSeq: m.lastWakeTaskSeq } : {}),
    ...(m.briefPostSeq !== undefined ? { briefPostSeq: m.briefPostSeq } : {}),
    ...(m.silentExitNudgeSeq !== undefined ? { silentExitNudgeSeq: m.silentExitNudgeSeq } : {}),
    ...(lastOutboundEdge ? { lastOutboundEdge } : {}),
    ...(m.doing !== undefined ? { doing: m.doing } : {}),
    ...(runDurationMs !== undefined ? { runDurationMs } : {}),
    ...(runStartedAt !== undefined ? { runStartedAt } : {}),
    ...(pendingAskSince !== undefined ? { pendingAskSince } : {}),
    ...(turnCount !== undefined ? { turnCount } : {}),
    ...(m.archivedAt !== undefined ? { archivedAt: m.archivedAt } : {}),
    ...(isNonEmptyStr(m.model) ? { model: m.model } : {}),
    ...(isNonEmptyStr(m.thinkingLevel) ? { thinkingLevel: m.thinkingLevel } : {}),
  }
}

function parseStrictArray<T>(raw: unknown, itemParser: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: T[] = []
  for (const item of raw) {
    const parsed = itemParser(item)
    if (parsed === undefined) return undefined
    out.push(parsed)
  }
  return out
}

export function parseBoardView(raw: unknown): BoardViewDoc | undefined {
  if (!isPlainObject(raw) || !isPlainObject(raw.group) || !isPlainObject(raw.headline)) return undefined
  const g = raw.group
  const h = raw.headline
  const hTone = readEnum(h.tone, HEADLINE_TONES)
  const hKind = readEnum(h.kind, HEADLINE_KINDS)
  if (
    !isNonEmptyStr(g.id) || typeof g.title !== 'string' || !isPosInt(g.coordinatorConversationId) ||
    (g.status !== 'active' && g.status !== 'closed') || !isNonNegInt(g.activeWorkerCount) || !isNonNegInt(g.headSeq) ||
    !isFinNum(g.createdAt) || !isFinNum(g.updatedAt) ||
    (g.objective !== undefined && typeof g.objective !== 'string') ||
    (g.coordinatorDetached !== undefined && typeof g.coordinatorDetached !== 'boolean') ||
    (g.maxWorkersPerGroup !== undefined && !isPosInt(g.maxWorkersPerGroup)) ||
    (g.closeSummary !== undefined && typeof g.closeSummary !== 'string') ||
    (g.closedAt !== undefined && !isFinNum(g.closedAt)) ||
    typeof h.text !== 'string' || !hTone || !hKind ||
    (h.targetMember !== undefined && typeof h.targetMember !== 'string') ||
    (h.refSeq !== undefined && !isPosInt(h.refSeq)) || !isNonEmptyStrArr(raw.activeWorkingMembers)
  ) return undefined

  const retainedWorktrees = g.retainedWorktrees === undefined ? undefined : parseStrictArray<RetainedWorktreeInfo>(g.retainedWorktrees, (w) =>
    isPlainObject(w) && isNonEmptyStr(w.memberName) && isNonEmptyStr(w.nodeId) && isNonEmptyStr(w.worktreeId) &&
    isNonEmptyStr(w.branch) && isNonEmptyStr(w.path) && isNonNegInt(w.commitsAhead)
      ? { memberName: w.memberName, nodeId: w.nodeId, worktreeId: w.worktreeId, branch: w.branch, path: w.path, commitsAhead: w.commitsAhead }
      : undefined,
  )
  if (g.retainedWorktrees !== undefined && retainedWorktrees === undefined) return undefined
  const members = parseStrictArray(raw.members, parseMemberViewStrict)
  const posts = parseStrictArray(raw.posts, parseBoardPost)
  if (!members || !posts) return undefined
  posts.sort((a, b) => a.seq - b.seq)

  return {
    group: {
      id: g.id, title: g.title, coordinatorConversationId: g.coordinatorConversationId, status: g.status,
      activeWorkerCount: g.activeWorkerCount, headSeq: g.headSeq, createdAt: g.createdAt, updatedAt: g.updatedAt,
      ...(isNonEmptyStr(g.objective) ? { objective: g.objective } : {}),
      ...(g.coordinatorDetached === true ? { coordinatorDetached: true } : {}),
      ...(g.maxWorkersPerGroup !== undefined ? { maxWorkersPerGroup: g.maxWorkersPerGroup } : {}),
      ...(retainedWorktrees ? { retainedWorktrees } : {}),
      ...(isNonEmptyStr(g.closeSummary) ? { closeSummary: g.closeSummary } : {}),
      ...(g.closedAt !== undefined ? { closedAt: g.closedAt } : {}),
    },
    headline: {
      text: h.text, tone: hTone, kind: hKind,
      ...(isNonEmptyStr(h.targetMember) ? { targetMember: h.targetMember } : {}),
      ...(h.refSeq !== undefined ? { refSeq: h.refSeq } : {}),
    },
    members, posts, activeWorkingMembers: raw.activeWorkingMembers,
  }
}

export function parseBoardReadPosts(raw: unknown): BoardPost[] | undefined {
  if (!isPlainObject(raw)) return undefined
  const out = parseStrictArray(raw.posts, parseBoardPost)
  return out?.sort((a, b) => a.seq - b.seq)
}

export function mergeBoardViewWithRead(view: BoardViewDoc, readPosts: ReadonlyArray<BoardPost>): BoardViewDoc {
  if (readPosts.length === 0) return view
  const bySeq = new Map<number, BoardPost>(view.posts.map((p) => [p.seq, p]))
  for (const p of readPosts) bySeq.set(p.seq, p)
  return { ...view, posts: [...bySeq.values()].sort((a, b) => a.seq - b.seq) }
}

function readEntryMeta(entryData: unknown): { data: Record<string, unknown> | undefined; meta: Record<string, unknown> | undefined } {
  const data = isPlainObject(entryData) ? entryData : undefined
  const meta = data && isPlainObject(data['meta']) ? data['meta'] : undefined
  return { data, meta }
}

function parseReceiptBaseMetaFromData(entryData: unknown): {
  meta: Record<string, unknown> | undefined; renderer?: string; groupId?: string; fromSeq?: number; toSeq?: number
  postCount?: number; posts: BoardReceiptPost[]; truncatedPostsCount?: number
} {
  const { meta } = readEntryMeta(entryData)
  const posts = Array.isArray(meta?.['posts'])
    ? meta['posts'].map(parseBoardReceiptPost).filter((p): p is BoardReceiptPost => p !== undefined) : []
  const renderer = readStr(meta, 'renderer')
  const groupId = readStr(meta, 'groupId')
  const fromSeq = readPosInt(meta, 'fromSeq')
  const toSeq = readPosInt(meta, 'toSeq')
  const postCount = readNonNegInt(meta, 'postCount')
  const truncatedPostsCount = readPosInt(meta, 'truncatedPostsCount')
  return {
    meta, posts,
    ...(renderer !== undefined ? { renderer } : {}),
    ...(groupId !== undefined ? { groupId } : {}),
    ...(fromSeq !== undefined ? { fromSeq } : {}),
    ...(toSeq !== undefined ? { toSeq } : {}),
    ...(postCount !== undefined ? { postCount } : {}),
    ...(truncatedPostsCount !== undefined ? { truncatedPostsCount } : {}),
  }
}

export function parseBoardReportMeta(props: TimelineRendererProps): BoardReportReceiptMeta {
  const sourceEntries = props.entries !== undefined && props.entries.length > 0 ? props.entries : [props.entry]
  if (sourceEntries.length === 1) {
    const { meta, ...base } = parseReceiptBaseMetaFromData(sourceEntries[0]!.data)
    const activeWorkingMembers = Array.isArray(meta?.['activeWorkingMembers']) ? meta['activeWorkingMembers'].filter(isNonEmptyStr) : []
    return { ...base, reportCount: 1, activeWorkingMembers, ...(meta?.['idleCatchup'] === true ? { idleCatchup: true } : {}) }
  }

  const postsBySeq = new Map<number, BoardReceiptPost>()
  let renderer: string | undefined, groupId: string | undefined, fromSeq: number | undefined, toSeq: number | undefined
  let omittedPostCount = 0, truncatedPostsCount = 0, sawPostCount = false, allIdleCatchup = true
  let activeWorkingMembers: string[] = []

  for (const entry of sourceEntries) {
    const item = parseReceiptBaseMetaFromData(entry.data)
    if (item.renderer !== undefined) renderer = item.renderer
    if (item.groupId !== undefined) groupId = item.groupId
    if (item.fromSeq !== undefined) fromSeq = fromSeq === undefined ? item.fromSeq : Math.min(fromSeq, item.fromSeq)
    if (item.toSeq !== undefined) toSeq = toSeq === undefined ? item.toSeq : Math.max(toSeq, item.toSeq)
    if (item.postCount !== undefined) { sawPostCount = true; if (item.postCount > item.posts.length) omittedPostCount += item.postCount - item.posts.length }
    if (item.truncatedPostsCount !== undefined) truncatedPostsCount += item.truncatedPostsCount
    for (const post of item.posts) postsBySeq.set(post.seq, post)
    if (Array.isArray(item.meta?.['activeWorkingMembers'])) activeWorkingMembers = item.meta['activeWorkingMembers'].filter(isNonEmptyStr)
    if (item.meta?.['idleCatchup'] !== true) allIdleCatchup = false
  }

  const posts = [...postsBySeq.values()].sort((a, b) => a.seq - b.seq)
  if (posts.length > 0) {
    fromSeq = fromSeq === undefined ? posts[0]!.seq : Math.min(fromSeq, posts[0]!.seq)
    toSeq = toSeq === undefined ? posts[posts.length - 1]!.seq : Math.max(toSeq, posts[posts.length - 1]!.seq)
  }
  const mergedPostCount = sawPostCount || posts.length > 0 ? posts.length + omittedPostCount : undefined
  return {
    ...(renderer !== undefined ? { renderer } : {}), ...(groupId !== undefined ? { groupId } : {}),
    ...(fromSeq !== undefined ? { fromSeq } : {}), ...(toSeq !== undefined ? { toSeq } : {}),
    ...(mergedPostCount !== undefined ? { postCount: mergedPostCount } : {}),
    reportCount: sourceEntries.length, posts,
    ...(truncatedPostsCount > 0 ? { truncatedPostsCount } : {}),
    activeWorkingMembers, ...(allIdleCatchup ? { idleCatchup: true } : {}),
  }
}

export function parseBoardWakeupMeta(props: TimelineRendererProps): BoardWakeupReceiptMeta {
  const { meta, ...base } = parseReceiptBaseMetaFromData(props.entry.data)
  const workerName = readStr(meta, 'workerName')
  return { ...base, ...(workerName !== undefined ? { workerName } : {}) }
}

export function parseSilentExitNudgeMeta(props: TimelineRendererProps): SilentExitNudgeReceiptMeta {
  const { data, meta } = readEntryMeta(props.entry.data)
  const renderer = readStr(meta, 'renderer'), groupId = readStr(meta, 'groupId'), workerName = readStr(meta, 'workerName')
  const taskSeq = readPosInt(meta, 'taskSeq'), attempt = readPosInt(meta, 'attempt')
  return {
    ...(renderer !== undefined ? { renderer } : {}), ...(groupId !== undefined ? { groupId } : {}),
    ...(workerName !== undefined ? { workerName } : {}), ...(taskSeq !== undefined ? { taskSeq } : {}),
    ...(attempt !== undefined ? { attempt } : {}), rawText: typeof data?.['text'] === 'string' ? data['text'] : '',
  }
}

const AGGREGATED_KIND_ORDER: ReadonlyArray<BoardPostKind> = ['blocker', 'stall', 'done', 'review', 'handoff', 'brief', 'comment']

export function summarizeBoardReportHeader(posts: readonly BoardReceiptPost[], fromSeq?: number, toSeq?: number, reportCount = 1): BoardReportHeaderSummary {
  const speakerSet = new Set<string>()
  const countsByKind = new Map<BoardPostKind, number>()
  for (const post of posts) {
    if (post.from !== '') speakerSet.add(post.from)
    countsByKind.set(post.kind, (countsByKind.get(post.kind) ?? 0) + 1)
  }
  const speakers = [...speakerSet]
  const kindCounts = AGGREGATED_KIND_ORDER.flatMap((kind) => { const c = countsByKind.get(kind); return c ? [{ kind, count: c }] : [] })
  const minSeq = fromSeq ?? posts[0]?.seq
  const maxSeq = toSeq ?? posts[posts.length - 1]?.seq
  const seqRange = minSeq !== undefined && maxSeq !== undefined ? (minSeq === maxSeq ? `#${minSeq}` : `#${minSeq}–#${maxSeq}`) : undefined
  return { isAggregated: reportCount > 1 || speakers.length > 1, speakers, kindCounts, ...(seqRange !== undefined ? { seqRange } : {}) }
}

export function selectReceiptLeadPost(posts: readonly BoardReceiptPost[], role: 'coordinator' | 'worker'): BoardReceiptPost | undefined {
  if (posts.length === 0) return undefined
  const findLast = (pred: (p: BoardReceiptPost) => boolean): BoardReceiptPost | undefined => {
    for (let i = posts.length - 1; i >= 0; i -= 1) if (pred(posts[i]!)) return posts[i]
    return undefined
  }
  return role === 'coordinator'
    ? findLast((p) => p.kind === 'blocker' || p.kind === 'stall') ?? findLast((p) => p.wake === true && p.to.includes('coordinator')) ?? posts[posts.length - 1]
    : findLast((p) => p.wake === true) ?? posts[posts.length - 1]
}

export const isReceiptDefaultOpen = (posts: readonly BoardReceiptPost[]): boolean =>
  posts.some((p) => p.kind === 'blocker' || p.kind === 'stall')

export function resolveNonDefaultWakeBadge(post: Pick<BoardPost, 'kind' | 'wake'>): 'silent' | 'woke' | undefined {
  if (post.kind === 'comment' && post.wake === true) return 'woke'
  if (post.kind !== 'comment' && post.kind !== 'stall' && post.wake === false) return 'silent'
  return undefined
}

export const SWARM_INDEX_CLOSED_GROUPS_CAP = 50

export interface SwarmGroupOption {
  id: string; title: string; coordinatorConversationId: number; status: CollabGroupStatus
  headSeq: number; createdAt: number; updatedAt: number; closedAt?: number
}

function compareSwarmGroupOptions(a: SwarmGroupOption, b: SwarmGroupOption): number {
  if (a.status !== b.status) return a.status === 'active' ? -1 : 1
  const aTime = a.closedAt ?? (a.updatedAt > 0 ? a.updatedAt : a.createdAt)
  const bTime = b.closedAt ?? (b.updatedAt > 0 ? b.updatedAt : b.createdAt)
  return bTime - aTime || b.createdAt - a.createdAt || a.id.localeCompare(b.id)
}

const toGroupOptionFromSummary = (g: CollabGroupSummary): SwarmGroupOption => ({
  id: g.id, title: g.title, coordinatorConversationId: g.coordinatorConversationId, status: g.status,
  headSeq: g.headSeq, createdAt: g.createdAt, updatedAt: g.updatedAt,
  ...(g.closedAt !== undefined ? { closedAt: g.closedAt } : {}),
})

export const countClosedGroupsInIndex = (index: SwarmIndexDoc | undefined): number =>
  parseGroups(index).filter((g) => g.status === 'closed').length

export const listCoordinatorGroupOptions = (conversationId: number | undefined, index: SwarmIndexDoc | undefined): SwarmGroupOption[] =>
  conversationId === undefined ? [] : parseGroups(index).filter((g) => g.coordinatorConversationId === conversationId).map(toGroupOptionFromSummary).sort(compareSwarmGroupOptions)

export function parseListGroupsResponse(raw: unknown): SwarmGroupOption[] | undefined {
  if (!isPlainObject(raw) || !Array.isArray(raw.groups)) return undefined
  const out: SwarmGroupOption[] = []
  for (const r of raw.groups) {
    if (!isPlainObject(r) || !isNonEmptyStr(r.groupId) || typeof r.title !== 'string' || !isPosInt(r.coordinatorConversationId)) continue
    if (r.status !== 'active' && r.status !== 'closed') continue
    const createdAt = optNonNegFin(r.createdAt) ?? 0
    const closedAt = optNonNegFin(r.closedAt)
    out.push({
      id: r.groupId, title: r.title, coordinatorConversationId: r.coordinatorConversationId, status: r.status,
      headSeq: readNonNegInt(r, 'headSeq') ?? 0, createdAt, updatedAt: closedAt ?? createdAt,
      ...(closedAt !== undefined ? { closedAt } : {}),
    })
  }
  return out.sort(compareSwarmGroupOptions)
}

export function mergeSwarmGroupOptions(input: {
  indexGroups: readonly SwarmGroupOption[]; fallbackGroups?: readonly SwarmGroupOption[]
  activeBoardGroup?: BoardGroupView; placeholderGroupId?: string; coordinatorConversationId?: number
}): SwarmGroupOption[] {
  const byId = new Map<string, SwarmGroupOption>()
  const coordId = input.coordinatorConversationId
  const matchesCoord = (g: Pick<SwarmGroupOption, 'coordinatorConversationId'>): boolean => coordId === undefined || g.coordinatorConversationId === coordId
  for (const g of input.fallbackGroups ?? []) if (matchesCoord(g)) byId.set(g.id, g)
  for (const g of input.indexGroups) if (matchesCoord(g)) byId.set(g.id, g)
  if (input.activeBoardGroup && matchesCoord(input.activeBoardGroup)) byId.set(input.activeBoardGroup.id, toGroupOptionFromSummary(input.activeBoardGroup))
  const placeholderId = input.placeholderGroupId?.trim()
  if (placeholderId && !byId.has(placeholderId)) {
    byId.set(placeholderId, { id: placeholderId, title: placeholderId, coordinatorConversationId: coordId ?? 0, status: 'closed', headSeq: 0, createdAt: 0, updatedAt: 0 })
  }
  return [...byId.values()].sort(compareSwarmGroupOptions)
}

export function formatSwarmGroupOptionLabels(options: readonly SwarmGroupOption[], formatTimestamp: (ms: number) => string): ReadonlyMap<string, string> {
  const labels = new Map<string, string>()
  const groupBy = <T>(items: readonly T[], keyOf: (i: T) => string): Map<string, T[]> => {
    const map = new Map<string, T[]>()
    for (const item of items) { const k = keyOf(item); const b = map.get(k); if (b) b.push(item); else map.set(k, [item]) }
    return map
  }
  for (const group of groupBy(options, (o) => o.title.trim()).values()) {
    if (group.length === 1) { const only = group[0]!; labels.set(only.id, only.title.trim() ? only.title : only.id); continue }
    const byCandidate = groupBy(group, (item) => {
      const base = item.title.trim() ? item.title : item.id
      return item.createdAt > 0 ? `${base} · ${formatTimestamp(item.createdAt)}` : base
    })
    for (const [candidate, colliding] of byCandidate) {
      if (colliding.length === 1) { labels.set(colliding[0]!.id, candidate); continue }
      [...colliding].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).forEach((item, idx) => labels.set(item.id, `${candidate} #${idx + 1}`))
    }
  }
  return labels
}

export interface ConversationBoardLink {
  groupId: string; coordinatorConversationId: number; workerName?: string; count: number; tone: 'accent' | 'warn' | 'neutral'; footerText?: string
}

export function resolveConversationBoardLink(conversationId: number | undefined, index: SwarmIndexDoc | undefined): ConversationBoardLink | undefined {
  if (conversationId === undefined) return undefined
  const worker = Array.isArray(index?.workers) ? index.workers.find((w) => w.conversationId === conversationId && isNonEmptyStr(w.groupId)) : undefined
  const groups = parseGroups(index)
  if (worker) {
    const g = groups.find((i) => i.id === worker.groupId)
    return {
      groupId: worker.groupId,
      coordinatorConversationId: g?.coordinatorConversationId ?? (isPosInt(worker.coordinatorConversationId) ? worker.coordinatorConversationId : conversationId),
      ...(isNonEmptyStr(worker.name) ? { workerName: worker.name } : {}),
      count: g?.activeWorkerCount ?? 0, tone: 'neutral',
    }
  }
  const cg = groups.find((g) => g.coordinatorConversationId === conversationId)
  return cg ? { groupId: cg.id, coordinatorConversationId: cg.coordinatorConversationId, count: cg.activeWorkerCount, tone: cg.status === 'active' ? 'accent' : 'neutral' } : undefined
}

export const isMemberInFlight = (m: BoardMemberView): boolean => m.lifecycle === 'active' && (m.liveState === 'working' || m.liveState === 'blocked')

export function isMemberStandby(
  m: Pick<BoardMemberView, 'lifecycle' | 'liveState' | 'briefPostSeq' | 'lastWakeTaskSeq' | 'pendingWakeupSeq' | 'readCursorSeq' | 'turnCount'>,
): boolean {
  return (
    m.lifecycle === 'active' &&
    m.liveState === 'idle' &&
    m.briefPostSeq !== undefined &&
    m.readCursorSeq < m.briefPostSeq &&
    m.lastWakeTaskSeq === undefined &&
    m.pendingWakeupSeq <= m.readCursorSeq &&
    (m.turnCount ?? 0) === 0
  )
}

export function sortBoardMembersForDisplay<T extends BoardMemberView>(members: readonly T[]): T[] {
  const rank = (m: T): number =>
    m.lifecycle !== 'active' ? 4 : m.liveState === 'blocked' ? 0 : m.liveState === 'working' ? 1 : m.liveState === 'error' ? 2 : 3
  return [...members].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

export function isMemberDelivered(m: BoardMemberView): boolean {
  if (m.lifecycle !== 'active' || m.pendingWakeupSeq > m.readCursorSeq || (m.lastPostSeq ?? 0) < (m.lastWakeTaskSeq ?? 0)) return false
  return m.liveState === 'done' || (m.liveState === 'idle' && (m.lastOutboundEdge?.kind === 'done' || m.lastOutboundEdge?.kind === 'handoff'))
}

export function boardProgressOf(members: ReadonlyArray<BoardMemberView>): { done: number; total: number } {
  const active = members.filter((m) => m.lifecycle === 'active')
  return { done: active.filter(isMemberDelivered).length, total: active.length }
}

export interface MemberActivity { post: BoardPost; direction: 'authored' | 'received' }

export function resolveMemberActivity(posts: ReadonlyArray<BoardPost>, memberName: string): MemberActivity | undefined {
  let authored: BoardPost | undefined, received: BoardPost | undefined
  for (const post of posts) {
    if (post.from === memberName && (!authored || post.seq > authored.seq)) authored = post
    if ((post.resolvedTargets.includes(memberName) || post.to.includes(memberName)) && (!received || post.seq > received.seq)) received = post
  }
  return authored ? { post: authored, direction: 'authored' } : received ? { post: received, direction: 'received' } : undefined
}

export function resolveMemberWorktree(posts: ReadonlyArray<BoardPost>, member: Pick<BoardMemberView, 'name'>): WorktreeHandoffSnapshot | undefined {
  let best: WorktreeHandoffSnapshot | undefined, bestSeq = -1
  for (const p of posts) if (p.from === member.name && p.worktreeSnapshot && p.seq > bestSeq) { bestSeq = p.seq; best = p.worktreeSnapshot }
  return best
}

export function extractPostRefs(post: BoardPost): number[] {
  const seen = new Set<number>()
  for (const r of post.refs) if (isPosInt(r) && r !== post.seq) seen.add(r)
  for (const m of post.body.matchAll(/(?:^|[\s(\[（【，。：；、·])#(\d+)\b/g)) {
    const num = Number(m[1])
    if (isPosInt(num) && num !== post.seq) seen.add(num)
  }
  return [...seen].sort((a, b) => a - b)
}

export function shouldCollapsePostBody(body: string): boolean {
  if (body.length > 360) return true
  let lines = 1
  for (let i = 0; i < body.length; i++) if (body[i] === '\n' && ++lines > 8) return true
  return false
}

export function previewPostBody(body: string): string {
  const sliced = body.split('\n').slice(0, 6).join('\n')
  return `${sliced.length > 320 ? sliced.slice(0, 320) : sliced}…`
}

export function postDigestLine(body: string, maxChars = 120): string {
  const first = body.split(/\r?\n/).map((l) => l.replaceAll(/\s+/g, ' ').trim()).find(Boolean) ?? ''
  return first.length <= maxChars ? first : `${first.slice(0, maxChars - 1)}…`
}

export const postKindBadgeTone = (k: BoardPostKind): 'ok' | 'err' | 'warn' | 'accent' | 'neutral' =>
  k === 'done' ? 'ok' : k === 'blocker' ? 'err' : k === 'stall' || k === 'review' ? 'warn' : k === 'brief' || k === 'handoff' ? 'accent' : 'neutral'
