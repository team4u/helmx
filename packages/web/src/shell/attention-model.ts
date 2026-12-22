import type { ConversationSummary, HelmxLocale, Profile, ScreenSpec, SidebarItemBadgeSpec } from '@helmx/protocol/browser'
import { STATUS_LIGHT_PRIORITY, type StatusLightTone } from '@helmx/ui'
import { isConversationArchived } from '../conversation/archive-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { PluginActivityLike } from '../lib/live-state.js'
import { activeRightStageFrame } from '../lib/right-stage-model.js'
import { modalConversationId, type ActiveModal, type QualifiedUiSpec, type ResolvedTarget, type RightStageState } from '../lib/types.js'
import { resolveStandingStatusIndicator } from './background-activity-model.js'
import { collectEnabledPluginIds, isProfileVisible, type ConversationBackgroundIndex } from './conversation-status-model.js'
import { resolveNotificationRootId } from './quiet-notify-model.js'
import {
  collectExcludedScreenItemIds,
  resolveScreenActivitySource,
  resolveScreenAggregateDocStatus,
  resolveScreenBadgeDocStatus,
} from './screen-status-model.js'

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
  readonly hasMachineActive: boolean
  readonly bucket: AttentionBucket | null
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
const isWaitingForHuman = (c: Pick<ConversationSummary, 'status' | 'pendingAskCount'>): boolean => c.status === 'blocked' || c.pendingAskCount > 0
const isMachineActive = (c: Pick<ConversationSummary, 'id' | 'status'>, bg: ConversationBackgroundIndex): boolean =>
  c.status === 'working' || bg.get(c.id)?.active === true

interface AttentionTreeInput {
  conversations: ReadonlyArray<ConversationSummary>
  background: ConversationBackgroundIndex
  profiles: ReadonlyArray<Profile>
  plugins: ReadonlyArray<{ id: string } & PluginActivityLike>
}

export function collectAttentionTrees(input: AttentionTreeInput): ReadonlyArray<AttentionTreeAggregate> {
  const byId = new Map(input.conversations.map((c) => [c.id, c] as const))
  const enabledPluginIds = collectEnabledPluginIds(input.plugins)
  const trees = new Map<number, ConversationSummary[]>()
  for (const conv of input.conversations) {
    const rootId = resolveNotificationRootId(byId, conv.id)
    const list = trees.get(rootId)
    if (list) list.push(conv)
    else trees.set(rootId, [conv])
  }
  const rootIds = [...trees.keys()].sort((a, b) => byId.get(b)!.createdAt - byId.get(a)!.createdAt || b - a)

  const out: AttentionTreeAggregate[] = []
  for (const rootId of rootIds) {
    const root = byId.get(rootId)
    const members = trees.get(rootId)
    if (!root || !members || isConversationArchived(root)) continue
    const profile = input.profiles.find((p) => p.id === root.profileId)
    if (profile && !isProfileVisible(profile, enabledPluginIds)) continue

    let hasError = false
    let hasWaiting = false
    let hasMachineActive = false
    let activeDescendantCount = 0
    for (const m of members) {
      if (m.status === 'error') hasError = true
      if (isWaitingForHuman(m)) hasWaiting = true
      if (isMachineActive(m, input.background)) hasMachineActive = true
      if (m.id !== root.id && (m.status === 'working' || m.status === 'blocked' || input.background.get(m.id)?.active === true)) {
        activeDescendantCount += 1
      }
    }
    const bucket: AttentionBucket | null =
      hasError || hasWaiting
        ? 'needs_attention'
        : hasMachineActive
          ? 'running'
          : root.ownedBy !== 'helmx' && root.status === 'done' && root.unread === true
            ? 'unread_done'
            : null

    const standing = resolveStandingStatusIndicator([...members].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id), input.background)
    if (!standing) continue

    let targetConversationId = root.id
    for (const m of members) {
      if (!isWaitingForHuman(m)) continue
      const cur = byId.get(targetConversationId)
      if (!cur || !isWaitingForHuman(cur) || m.updatedAt > cur.updatedAt || (m.updatedAt === cur.updatedAt && m.id > cur.id)) {
        targetConversationId = m.id
      }
    }
    out.push({
      root,
      members,
      hasError,
      hasWaiting,
      hasMachineActive,
      bucket,
      representative: standing.representative,
      backgroundActive: standing.backgroundActive,
      backgroundSummary: standing.backgroundSummary,
      activeDescendantCount,
      targetConversationId,
    })
  }
  return out
}

type AttentionViewInput = AttentionTreeInput & { viewedConversationIds?: ReadonlySet<number> }

export function aggregateAttentionTrees(input: AttentionViewInput): ReadonlyArray<AttentionTreeAggregate> {
  const trees = collectAttentionTrees(input)
  const viewed = input.viewedConversationIds
  return viewed?.size ? trees.map((tree) => resolveViewedAttentionBucket(tree, viewed) === tree.bucket ? tree : { ...tree, bucket: null }) : trees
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
  let needsAttentionCount = 0
  let runningCount = 0
  let unreadDoneCount = 0
  let totalCount = 0
  let toneRank = 0
  let tone: StatusLightTone | null = null

  for (const { root, members, bucket: treeBucket } of trees) {
    if (treeBucket === null) continue
    let hasError = false
    let hasWaiting = false
    let hasMachineActive = false
    let hasWorking = false
    for (const m of members) {
      if (viewed.has(m.id)) continue
      if (m.status === 'error') hasError = true
      if (isWaitingForHuman(m)) hasWaiting = true
      if (m.status === 'working') hasWorking = true
      if (isMachineActive(m, background)) hasMachineActive = true
    }
    const isAuto = root.ownedBy === 'helmx'
    const bucket: AttentionBucket | null =
      hasError || hasWaiting ? 'needs_attention' : hasMachineActive ? 'running' : !isAuto && root.status === 'done' && root.unread && !viewed.has(root.id) ? 'unread_done' : null
    if (!bucket || (isAuto && bucket !== 'needs_attention')) continue
    totalCount += 1
    if (bucket === 'needs_attention') needsAttentionCount += 1
    else if (bucket === 'running') runningCount += 1
    else unreadDoneCount += 1
    const t: StatusLightTone = bucket === 'needs_attention' ? (hasError ? 'failed' : 'blocked') : bucket === 'unread_done' ? 'done' : hasWorking ? 'working' : 'background'
    if (STATUS_LIGHT_PRIORITY[t] > toneRank) {
      toneRank = STATUS_LIGHT_PRIORITY[t]
      tone = t
    }
  }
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
  if (root?.status === 'working' || (root === undefined && input.activeDescendantCount === 0 && rep.status === 'working')) return ''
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

export function composeAttentionSummary(indicator: GlobalAttentionIndicator, t: WebMessageTranslator): string {
  return [
    indicator.needsAttentionCount > 0 ? t('shell.attention.needsCount', { count: indicator.needsAttentionCount }) : '',
    indicator.unreadDoneCount > 0 ? t('shell.attention.unreadCount', { count: indicator.unreadDoneCount }) : '',
    indicator.runningCount > 0 ? t('shell.attention.runningCount', { count: indicator.runningCount }) : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

export function collectMobileNavAttentionDocs(
  entries: ReadonlyArray<MobileNavScreenEntry>,
  screens: ReadonlyArray<QualifiedUiSpec<ScreenSpec>>,
): MobileNavAttentionDocRef[] {
  const byCoord = new Map(screens.map((s) => [`${s.pluginId}/${s.spec.id}`, s] as const))
  const seen = new Set<string>()
  const refs: MobileNavAttentionDocRef[] = []
  const push = (pluginId: string, doc: string) => {
    const key = `${pluginId}/${doc}`
    if (!seen.has(key)) { seen.add(key); refs.push({ pluginId, doc }) }
  }
  for (const entry of entries) {
    const screen = byCoord.get(`${entry.target.pluginId}/${entry.target.screenId}`)
    const src = screen ? resolveScreenActivitySource(screen.spec) : null
    if (screen && src) push(screen.pluginId, src.doc)
    else if (entry.badge) push(entry.pluginId, entry.badge.doc)
  }
  return refs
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
