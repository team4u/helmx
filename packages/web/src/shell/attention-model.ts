import type { AskSpec, ConversationSummary, HelmxLocale, ScreenSpec, SidebarItemBadgeSpec } from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import { modalConversationId, type ActiveModal, type QualifiedUiSpec, type ResolvedTarget, type RightStageState } from '../lib/types.js'
import { collectAttentionTrees, type AttentionTreeInput } from './attention-tree-index.js'
import { unreadCompletion, isVisibleRun, type ConversationBackgroundIndex } from './conversation-status-model.js'
import {
  collectExcludedScreenItemIds,
  collectNavigationDocs,
  resolveScreenActivitySource,
  resolveScreenAggregateDocStatus,
  resolveScreenBadgeDocStatus,
} from './screen-status-model.js'

export { collectAttentionTrees }
export type AttentionBucket = 'needs_attention' | 'running' | 'unread_done'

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
  readonly workLabel?: string
  readonly trackedAttention?: true
  readonly trackedFailure?: true
  readonly representative: ConversationSummary
  readonly backgroundActive: boolean
  readonly backgroundSummary: string
  readonly activeDescendantCount: number
  readonly targetConversationId: number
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
// The rail excludes viewed members before selecting a tree's signal. A background
// job wins over unread completion within a tree, even though done wins across trees.
export function unviewedTreeTone({ root, members, trackedAttention, trackedFailure }: AttentionTreeAggregate, background: ConversationBackgroundIndex, viewed: ReadonlySet<number>) {
  let tone: 'blocked' | 'working' | 'background' | null = null
  for (const member of members) {
    if (viewed.has(member.id)) continue
    if (member.status === 'error') return 'failed'
    if (member.status === 'blocked' || member.pendingAskCount > 0) tone = 'blocked'
    else if (isVisibleRun(member) && tone !== 'blocked') tone = 'working'
    else if (!tone && background.get(member.id)?.active) tone = 'background'
  }
  if (trackedFailure && !viewed.has(root.id)) return 'failed'
  if (trackedAttention && !viewed.has(root.id)) return 'blocked'
  return tone ?? (unreadCompletion(root, viewed) ? 'done' : null)
}

type AttentionViewInput = AttentionTreeInput & { viewedConversationIds?: ReadonlySet<number> }

export function aggregateAttentionTrees(input: AttentionViewInput): ReadonlyArray<AttentionTreeAggregate> {
  const trees = collectAttentionTrees(input)
  const viewed = input.viewedConversationIds
  return viewed?.size ? trees.map((tree) => resolveViewedAttentionBucket(tree, viewed) === tree.bucket ? tree : { ...tree, bucket: null }) : trees
}

// Only promote idle or unread trees. A live execution and native requests keep their own status.
export function hasTrackedAttention(tree: AttentionTreeAggregate, attention?: ReadonlySet<number>) {
  return (!tree.bucket || tree.bucket === 'unread_done') && attention?.has(tree.root.id)
}

export interface CardScope {
  attention?: ReadonlySet<number>
  failures?: ReadonlySet<number>
  asks?: ReadonlyMap<number, readonly AskSpec[]>
}

/** An ask can arrive before its summary. A scoped follow-up only promotes a resting tree. */
export function projectAttentionTree(tree: AttentionTreeAggregate, { attention, failures, asks }: CardScope): AttentionTreeAggregate {
  const trackedFailure = failures?.has(tree.root.id) || undefined
  const hasError = tree.hasError || !!trackedFailure
  const target = !tree.hasWaiting && asks?.size ? tree.members.find(c => asks.get(c.id)?.some(a => a.status === 'pending' && a.conversationId === c.id)) : undefined
  if (target || trackedFailure) return { ...tree, bucket: 'needs_attention', hasError, trackedFailure,
    trackedAttention: target === tree.root || undefined,
    hasWaiting: tree.hasWaiting || !!target, targetConversationId: target?.id ?? tree.targetConversationId }
  if (hasTrackedAttention(tree, attention)) return { ...tree, bucket: 'needs_attention', trackedAttention: true }
  return tree
}

export function resolveViewedAttentionBucket(tree: AttentionTreeAggregate, viewed: ReadonlySet<number>): AttentionBucket | null {
  return tree.bucket === 'unread_done' && viewed.has(tree.root.id) ? null : tree.bucket
}

export function buildAttentionModel(input: AttentionViewInput): GlobalAttentionIndicator {
  return summarizeAttentionTrees(collectAttentionTrees(input), input.background, input.viewedConversationIds)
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
    else if (tree.root.ownedBy === 'helmx') continue
    else if (signal === 'done') unreadDoneCount++
    else runningCount++
    if (!tone || STATUS_LIGHT_PRIORITY[signal] > STATUS_LIGHT_PRIORITY[tone]) tone = signal
  }
  const totalCount = needsAttentionCount + runningCount + unreadDoneCount
  return { needsAttentionCount, runningCount, unreadDoneCount, totalCount, tone }
}

export function composeHonestTreeSummary(input: {
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
  activeDescendantCount: number
  root?: ConversationSummary
  t: WebMessageTranslator
}): string {
  const { representative: rep, root, t } = input
  if (rep.status === 'error' && rep.lastError?.trim()) return rep.lastError.trim()
  if (root ? isVisibleRun(root) : input.activeDescendantCount === 0 && isVisibleRun(rep)) return ''
  if (input.activeDescendantCount > 0) return t('shell.attention.descendantsActive', { count: input.activeDescendantCount })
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
  return [
    needs > 0 && t('shell.attention.needsCount', { count: needs }),
    unread > 0 && t('shell.attention.unreadCount', { count: unread }),
    running > 0 && t('shell.attention.runningCount', { count: running }),
  ].filter(Boolean).join(' · ')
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
    const rank = STATUS_LIGHT_PRIORITY[tone] ?? 0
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
  if (conv.totalCount > 0 && conv.tone && (STATUS_LIGHT_PRIORITY[conv.tone] ?? 0) > 0) {
    bestTone = conv.tone
    bestRank = STATUS_LIGHT_PRIORITY[conv.tone] ?? 0
    const s = composeAttentionSummary(conv, t)
    if (s) parts.push(s)
  }
  if (screen.tone) {
    const r = STATUS_LIGHT_PRIORITY[screen.tone] ?? 0
    if (r > bestRank) { bestRank = r; bestTone = screen.tone }
    if (screen.summary) parts.push(screen.summary)
  }
  return { tone: bestTone, summary: parts.join(' · ') }
}
