import { isUnreadConversationResult, projectWorkbenchBackgroundBadges, type BackgroundBadgePanel, type ConversationSummary, type HelmxLocale } from '@helmx/protocol/browser'
import type { StatusLightTone } from '@helmx/ui'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationStatusTooltip, conversationSubtreeIds, isPublishedBackgroundIndex, isVisibleRun, type ConversationBackgroundActivity, type ConversationBackgroundIndex } from './conversation-status-model.js'

const SUMMARY_SEPARATOR = ' · '
const CONVERSATION_STATUS_LIGHT_TONES: Record<ConversationSummary['status'], StatusLightTone | null> = {
  error: 'failed',
  blocked: 'blocked',
  working: 'working',
  done: 'done',
  idle: null,
}

export interface StatusAggregateCounts {
  backgroundActive?: boolean
  activeCount?: number
  errorCount?: number
  waitingCount?: number
  needsAttention?: boolean
}

const failed = { errorCount: 1 }
const waiting = { waitingCount: 1 }
const attention = { needsAttention: true }
const backgroundRun = { backgroundActive: true }

export type TreeStatusIndex = ReadonlyMap<number, StatusAggregateCounts>
export function treeStatusAggregate(tree: {
  hasError: boolean; hasWaiting: boolean; trackedAttention?: true; trackedFailure?: true; activeSource?: ConversationSummary
}): StatusAggregateCounts | undefined {
  if (tree.hasError || tree.trackedFailure) return failed
  if (tree.hasWaiting) return waiting
  if (tree.trackedAttention) return attention
  if (tree.activeSource && isVisibleRun(tree.activeSource)) return backgroundRun
}

export interface ResolvedConversationStatusLight {
  tone: StatusLightTone | null
  background: boolean
  tooltip: string
}

export interface ResolveConversationStatusLightInput {
  conv: Pick<ConversationSummary, 'status' | 'quiet'> & { unread?: boolean; pendingAskCount?: number; doing?: string; lastError?: string; contextUsage?: ConversationSummary['contextUsage'] }
  background?: ConversationBackgroundActivity
  aggregate?: StatusAggregateCounts
  showDone?: boolean
  t?: WebMessageTranslator
}

function appendUniqueFragment(parts: string[], fragment: string): void {
  const text = fragment.trim()
  if (text && !parts.includes(text)) parts.push(text)
}

function appendBackgroundSummary(result: Map<number, ConversationBackgroundActivity>, id: number, fragment: string): void {
  const prev = result.get(id)
  const parts = prev?.summary ? prev.summary.split(SUMMARY_SEPARATOR) : []
  appendUniqueFragment(parts, fragment)
  result.set(id, { active: true, summary: parts.join(SUMMARY_SEPARATOR) })
}

export function summarizeConversationBackgroundActivity(input: {
  panels: readonly BackgroundBadgePanel[]
  conversations: ReadonlyArray<ConversationSummary>
  pluginDocs: Record<string, unknown>
  locale?: HelmxLocale
  t: WebMessageTranslator
}): Map<number, ConversationBackgroundActivity> {
  const result = new Map<number, ConversationBackgroundActivity>()
  for (const readBadge of projectWorkbenchBackgroundBadges(input.panels, input.pluginDocs, input.locale)) {
    for (const conv of input.conversations) {
      const badge = readBadge(conv)
      if (badge !== undefined) appendBackgroundSummary(result, conv.id, badge.footerText ?? '')
    }
  }
  for (const conv of input.conversations) {
    if (conv.contextUsage?.compacting === true) appendBackgroundSummary(result, conv.id, input.t('shell.background.compacting'))
  }
  return result
}

export function resolveAggregateConversationStatus(
  conv: Pick<ConversationSummary, 'status' | 'quiet'> & { unread?: boolean; pendingAskCount?: number },
  aggregate?: StatusAggregateCounts,
): ConversationSummary['status'] {
  if (conv.status === 'error' || (aggregate?.errorCount ?? 0) > 0) return 'error'
  if (aggregate?.needsAttention || conv.status === 'blocked' || (conv.pendingAskCount ?? 0) > 0 || (aggregate?.waitingCount ?? 0) > 0) return 'blocked'
  if (isVisibleRun(conv) || (aggregate?.activeCount ?? 0) > 0) return 'working'
  if (conv.status !== 'working') return conv.status
  return isUnreadConversationResult(conv) ? 'done' : 'idle'
}

export function resolveConversationSubtreeBackground(
  conversationId: number,
  background: ConversationBackgroundIndex | undefined,
  conversations?: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId'>>,
): ConversationBackgroundActivity | undefined {
  if (!background?.size) return undefined
  if (!conversations?.length) return background.get(conversationId)
  let active = false
  const parts: string[] = []
  for (const id of conversationSubtreeIds(conversations, [conversationId], isPublishedBackgroundIndex(background))) {
    const act = background.get(id)
    if (act?.active) {
      active = true
      for (const frag of act.summary.split(SUMMARY_SEPARATOR)) appendUniqueFragment(parts, frag)
    }
  }
  return active ? { active: true, summary: parts.join(SUMMARY_SEPARATOR) } : undefined
}

export function resolveConversationStatusLight(input: ResolveConversationStatusLightInput): ResolvedConversationStatusLight {
  const showDone = input.showDone ?? true
  const status = resolveAggregateConversationStatus(input.conv, input.aggregate)
  const compacting = input.conv.contextUsage?.compacting === true
  const isExclusive = status === 'error' || status === 'blocked' || status === 'working'
  const backgroundActive = !isExclusive && (input.background?.active === true || input.aggregate?.backgroundActive === true || compacting)
  if (status === 'done' && !showDone && !backgroundActive) return { tone: null, background: false, tooltip: '' }
  const tone = backgroundActive ? 'background' : CONVERSATION_STATUS_LIGHT_TONES[status]
  if (tone === null) return { tone: null, background: false, tooltip: '' }

  const parts = input.background?.active && input.background.summary.trim() ? input.background.summary.trim().split(SUMMARY_SEPARATOR) : []
  if (compacting && input.t) appendUniqueFragment(parts, input.t('shell.background.compacting'))
  const tooltip = !input.t ? '' : input.aggregate?.needsAttention && status === 'blocked' ? input.t('status.needsAttention')
    : backgroundAwareStatusTooltip({ status, lastError: input.conv.lastError, backgroundActive, backgroundSummary: parts.join(SUMMARY_SEPARATOR), t: input.t })
  return { tone, background: backgroundActive, tooltip }
}

export const hasConversationStatusLight = (input: {
  conv: Pick<ConversationSummary, 'status' | 'quiet'> & { unread?: boolean; pendingAskCount?: number; contextUsage?: ConversationSummary['contextUsage'] }
  background?: ConversationBackgroundActivity
  showDone?: boolean
  aggregate?: StatusAggregateCounts
}): boolean => resolveConversationStatusLight(input).tone !== null

export function backgroundAwareStatusTooltip(input: {
  status: ConversationSummary['status']
  lastError?: string
  backgroundActive: boolean
  backgroundSummary?: string
  t: WebMessageTranslator
}): string {
  const base = conversationStatusTooltip(input.status, input.lastError, input.t)
  if (input.status === 'working' || input.status === 'blocked' || input.status === 'error' || !input.backgroundActive) return base
  const summary = input.backgroundSummary?.trim() ?? ''
  return summary ? input.t('shell.background.tooltipWithSummary', { base, summary }) : input.t('shell.background.tooltipRunning', { base })
}
