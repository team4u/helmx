import { CONVERSATION_SIGNAL_BUCKETS, isConversationRunning, type AskSpec, type ConversationSummary, type HelmxLocale, type ScreenSpec, type SidebarItemBadgeSpec } from '@helmx/protocol/browser'
import { type StatusLightTone } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import { modalConversationId, type ActiveModal, type QualifiedUiSpec, type ResolvedTarget, type RightStageState } from '../lib/types.js'
import { type PendingRequests, ACTIVITY_PRIORITY, isWaitingForUser, unreadCompletion, type ConversationBackgroundIndex } from './conversation-status-model.js'
import {
  collectExcludedScreenItemIds,
  collectNavigationDocs,
  resolveScreenActivitySource,
  resolveScreenAggregateDocStatus,
  resolveScreenBadgeDocStatus,
} from './screen-status-model.js'

export { collectAttentionTrees } from './attention-tree-index.js'
export type AttentionBucket = (typeof CONVERSATION_SIGNAL_BUCKETS)[number]

export interface GlobalAttentionIndicator {
  needsAttentionCount: number
  runningCount: number
  unreadDoneCount: number
  totalCount: number
  tone: StatusLightTone | null
}

export interface AttentionTreeAggregate {
  readonly root: ConversationSummary
  readonly members: ReadonlyArray<ConversationSummary>
  readonly hasError: boolean
  readonly hasWaiting: boolean
  readonly activeSource?: ConversationSummary
  readonly hasMachineActive: boolean
  readonly bucket: AttentionBucket | null
  readonly representative: ConversationSummary
  readonly backgroundActive: boolean
  readonly backgroundSummary: string
  readonly activeDescendantCount: number
  readonly targetConversationId: number
  readonly pendingAsks?: readonly AskSpec[]
}

export interface MobileNavScreenEntry {
  readonly pluginId: string
  readonly label: string
  readonly target: Extract<ResolvedTarget, { kind: 'screen' }>
  readonly badge?: SidebarItemBadgeSpec
}

export interface MobileNavAttentionDocRef {
  readonly pluginId: string
  readonly doc: string
}

export interface MobileNavAttentionIndicator {
  readonly tone: StatusLightTone | null
  readonly summary: string
}

export type ScreenEntriesAttentionIndicator = MobileNavAttentionIndicator

const EMPTY_VIEWED: ReadonlySet<number> = new Set()
// Viewing a member can silence its signal, never promote an older unread result over a live tree.
export function unviewedTreeTone(tree: AttentionTreeAggregate, background: ConversationBackgroundIndex, viewed: ReadonlySet<number>) {
  const { root, members } = tree
  const visible = (c: ConversationSummary) => !viewed.has(c.id)
  if (members.some(c => visible(c) && c.status === 'error')) return 'failed'
  if (members.some(c => visible(c) && isWaitingForUser(c)) || tree.pendingAsks?.some(a => !viewed.has(a.conversationId))) return 'blocked'
  if (root.ownedBy === 'helmx') return null
  if (members.some(c => visible(c) && (isConversationRunning(c) || background.get(c.id)?.active))) return 'working'
  return tree.bucket === 'unread_done' && unreadCompletion(root, viewed) ? 'done' : null
}

export function firstPendingRequest(asks: readonly AskSpec[]) {
  return asks.reduce<AskSpec | undefined>((first, ask) => !first || ask.createdAt < first.createdAt ||
    ask.createdAt === first.createdAt && ask.id < first.id ? ask : first, undefined)
}

/** A pending ask can arrive before its source summary. */
export function projectAttentionTree(tree: AttentionTreeAggregate, asks?: PendingRequests): AttentionTreeAggregate {
  if (!asks?.size || tree.pendingAsks) return tree
  let pendingAsks: AskSpec[] | undefined
  for (const { id } of tree.members) {
    for (const ask of asks.get(id) ?? []) {
      if (ask.status === 'pending' && ask.conversationId === id) (pendingAsks ??= []).push(ask)
    }
  }
  const first = pendingAsks && firstPendingRequest(pendingAsks)
  return first ? { ...tree, bucket: 'needs_attention', hasWaiting: true, targetConversationId: first.conversationId, pendingAsks } : tree
}

export function resolveViewedAttentionBucket(tree: AttentionTreeAggregate, viewed: ReadonlySet<number>): AttentionBucket | null {
  return tree.bucket === 'unread_done' && viewed.has(tree.root.id) ? null : tree.bucket
}

export function summarizeAttentionTrees(
  trees: ReadonlyArray<AttentionTreeAggregate>, background: ConversationBackgroundIndex, viewed: ReadonlySet<number> = EMPTY_VIEWED,
): GlobalAttentionIndicator {
  let needsAttentionCount = 0, runningCount = 0, unreadDoneCount = 0
  let tone: StatusLightTone | null = null
  for (const tree of trees) {
    if (tree.bucket === null) continue
    const signal = unviewedTreeTone(tree, background, viewed)
    if (!signal) continue
    if (signal === 'failed' || signal === 'blocked') needsAttentionCount++
    else if (signal === 'done') unreadDoneCount++
    else runningCount++
    if (!tone || ACTIVITY_PRIORITY[signal] > ACTIVITY_PRIORITY[tone]) tone = signal
  }
  const totalCount = needsAttentionCount + runningCount + unreadDoneCount
  return { needsAttentionCount, runningCount, unreadDoneCount, totalCount, tone }
}

export function composeHonestTreeSummary(input: {
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
  activeDescendantCount: number
  root: ConversationSummary
  t: WebMessageTranslator
}): string {
  const { representative: rep, root, t } = input
  if (rep.status === 'error' && rep.lastError?.trim()) return rep.lastError.trim()
  if (input.activeDescendantCount > 0) return t('shell.attention.descendantsActive', { count: input.activeDescendantCount })
  if (isConversationRunning(root)) return ''
  if (input.backgroundActive && input.backgroundSummary.trim()) return input.backgroundSummary.trim()
  return ''
}

export function collectViewedConversationIds(input: {
  primaryTarget: ResolvedTarget | null
  rightTarget?: ResolvedTarget | null
  rightStage?: RightStageState
  activeModal?: ActiveModal
}): Set<number> {
  const viewed = new Set<number>()
  for (const target of [input.primaryTarget, input.rightTarget ?? null]) if (target?.kind === 'conversation') viewed.add(target.conversationId)
  const activeRight = input.rightStage ? activeRightStageFrame(input.rightStage) : undefined
  if (activeRight?.kind === 'conversation') viewed.add(activeRight.conversationId)
  const modalConvId = input.activeModal ? modalConversationId(input.activeModal) : undefined
  if (modalConvId !== undefined) viewed.add(modalConvId)
  return viewed
}

export function composeSignalCounts(t: WebMessageTranslator, needs: number, unread: number, running: number): string {
  const labels = {
    needs_attention: needs > 0 && t('shell.attention.needsCount', { count: needs }),
    unread_done: unread > 0 && t('shell.attention.unreadCount', { count: unread }),
    running: running > 0 && t('shell.attention.runningCount', { count: running }),
  }
  return CONVERSATION_SIGNAL_BUCKETS.map(bucket => labels[bucket]).filter(Boolean).join(' · ')
}

export const composeAttentionSummary = (indicator: GlobalAttentionIndicator, t: WebMessageTranslator) =>
  composeSignalCounts(t, indicator.needsAttentionCount, indicator.unreadDoneCount, indicator.runningCount)

export function collectMobileNavAttentionDocs(
  entries: ReadonlyArray<MobileNavScreenEntry>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): MobileNavAttentionDocRef[] {
  return collectNavigationDocs(entries, screens, 'fallback')
}

export function buildScreenEntriesAttention(input: {
  entries: ReadonlyArray<MobileNavScreenEntry>
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>
  pluginDocs: Readonly<Record<string, unknown>>
  viewedScreenTargets: ReadonlyArray<Extract<ResolvedTarget, { kind: 'screen' }>>
  locale: HelmxLocale
}): ScreenEntriesAttentionIndicator {
  let bestTone: StatusLightTone | null = null
  let bestRank = 0
  const summaryParts: string[] = []
  const byCoord = new Map(input.screens.map((s) => [`${s.pluginId}/${s.spec.id}`, s] as const))
  const seenCoords = new Set<string>()

  const consider = (label: string, tone: StatusLightTone | undefined, statusLabel: string | undefined) => {
    if (!tone) return
    const rank = ACTIVITY_PRIORITY[tone] ?? 0
    if (rank <= 0) return
    if (rank > bestRank) { bestRank = rank; bestTone = tone }
    summaryParts.push(statusLabel ? `${label} · ${statusLabel}` : label)
  }

  for (const entry of input.entries) {
    const coord = `${entry.target.pluginId}/${entry.target.screenId}` as const
    if (seenCoords.has(coord)) continue
    seenCoords.add(coord)
    const screen = byCoord.get(coord)
    const src = screen ? resolveScreenActivitySource(screen.spec) : null
    if (screen && src) {
      const { wholeScreenViewed, excludedItemIds } = collectExcludedScreenItemIds(screen.pluginId, screen.spec.id, src, input.viewedScreenTargets)
      if (!wholeScreenViewed) {
        const res = resolveScreenAggregateDocStatus(screen.pluginId, src, input.pluginDocs, input.locale, { excludedItemIds })
        consider(entry.label, res.statusTone, res.statusLabel)
      }
    } else if (entry.badge && !input.viewedScreenTargets.some((t) => t.pluginId === entry.target.pluginId && t.screenId === entry.target.screenId)) {
      const res = resolveScreenBadgeDocStatus(entry.pluginId, entry.badge, input.pluginDocs, input.locale)
      consider(entry.label, res.statusTone, res.statusLabel)
    }
  }
  return { tone: bestTone, summary: summaryParts.join(' · ') }
}

export function mergeConversationAndScreenAttention(
  conv: GlobalAttentionIndicator,
  screen: ScreenEntriesAttentionIndicator,
  t: WebMessageTranslator,
): MobileNavAttentionIndicator {
  let bestTone: StatusLightTone | null = null
  let bestRank = 0
  const parts: string[] = []
  if (conv.totalCount > 0 && conv.tone && (ACTIVITY_PRIORITY[conv.tone] ?? 0) > 0) {
    bestTone = conv.tone
    bestRank = ACTIVITY_PRIORITY[conv.tone] ?? 0
    const s = composeAttentionSummary(conv, t)
    if (s) parts.push(s)
  }
  if (screen.tone) {
    const r = ACTIVITY_PRIORITY[screen.tone] ?? 0
    if (r > bestRank) { bestRank = r; bestTone = screen.tone }
    if (screen.summary) parts.push(screen.summary)
  }
  return { tone: bestTone, summary: parts.join(' · ') }
}
