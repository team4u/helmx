import type { ConversationSummary, HelmxLocale, WorkbenchPanelSpec } from '@helmx/protocol/browser'
import type { StatusLightTone } from '@helmx/ui'
import { resolveWorkbenchPanelBadge } from '../conversation/workbench-model.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesUiScope, type QualifiedUiSpec } from '../lib/types.js'
import { conversationStatusTooltip, type ConversationBackgroundActivity, type ConversationBackgroundIndex } from './conversation-status-model.js'

const SUMMARY_SEPARATOR = ' · '
const STANDING_STATUS_RANK: Record<string, number> = { error: 4, blocked: 3, working: 2, done: 1 }
const CONVERSATION_STATUS_LIGHT_TONES: Record<ConversationSummary['status'], StatusLightTone | null> = {
  error: 'failed',
  blocked: 'blocked',
  working: 'working',
  done: 'done',
  idle: null,
}

export interface BackgroundBadgeDocRef {
  pluginId: string
  doc: string
}

export interface StandingStatusIndicator {
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
}

export interface StatusAggregateCounts {
  activeCount?: number
  errorCount?: number
  waitingCount?: number
}

export interface ResolvedConversationStatusLight {
  tone: StatusLightTone | null
  background: boolean
  tooltip: string
}

export interface ResolveConversationStatusLightInput {
  conv: Pick<ConversationSummary, 'status'> & { pendingAskCount?: number; doing?: string; lastError?: string; contextUsage?: ConversationSummary['contextUsage'] }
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
  panels: ReadonlyArray<QualifiedUiSpec<WorkbenchPanelSpec>>
  conversations: ReadonlyArray<ConversationSummary>
  pluginDocs: Record<string, unknown>
  locale?: HelmxLocale
  t: WebMessageTranslator
}): Map<number, ConversationBackgroundActivity> {
  const result = new Map<number, ConversationBackgroundActivity>()
  for (const panel of input.panels) {
    const badge = panel.spec.badge
    if (!badge?.byConversationField) continue
    const docValue = input.pluginDocs[`${panel.pluginId}/${badge.doc}`]
    for (const conv of input.conversations) {
      if (!matchesUiScope(conv, panel.spec.scope)) continue
      const resolved = resolveWorkbenchPanelBadge(badge, docValue, conv.id, input.locale)
      if (resolved.tone === 'accent') appendBackgroundSummary(result, conv.id, resolved.footerText ?? '')
    }
  }
  for (const conv of input.conversations) {
    if (conv.contextUsage?.compacting === true) appendBackgroundSummary(result, conv.id, input.t('shell.background.compacting'))
  }
  return result
}

export function collectBackgroundBadgeDocs(
  panels: ReadonlyArray<QualifiedUiSpec<WorkbenchPanelSpec>>,
  conversations: ReadonlyArray<ConversationSummary>,
): BackgroundBadgeDocRef[] {
  const seen = new Set<string>()
  const refs: BackgroundBadgeDocRef[] = []
  for (const panel of panels) {
    const badge = panel.spec.badge
    if (!badge?.byConversationField) continue
    if (!conversations.some((c) => matchesUiScope(c, panel.spec.scope))) continue
    const key = `${panel.pluginId}/${badge.doc}`
    if (!seen.has(key)) {
      seen.add(key)
      refs.push({ pluginId: panel.pluginId, doc: badge.doc })
    }
  }
  return refs
}

export function resolveStandingStatusIndicator(
  conversations: ReadonlyArray<ConversationSummary>,
  background: ConversationBackgroundIndex,
): StandingStatusIndicator | null {
  if (conversations.length === 0) return null
  let representative = conversations[0]!
  let top = STANDING_STATUS_RANK[representative.status] ?? 0
  let backgroundActive = false
  const parts: string[] = []
  for (const conv of conversations) {
    const rank = STANDING_STATUS_RANK[conv.status] ?? 0
    if (rank > top) {
      representative = conv
      top = rank
    }
    const act = background.get(conv.id)
    if (act?.active) {
      backgroundActive = true
      if (act.summary && !parts.includes(act.summary)) parts.push(act.summary)
    }
  }
  return { representative, backgroundActive, backgroundSummary: parts.join(SUMMARY_SEPARATOR) }
}

export function resolveAggregateConversationStatus(
  conv: Pick<ConversationSummary, 'status'> & { pendingAskCount?: number },
  aggregate?: StatusAggregateCounts,
): ConversationSummary['status'] {
  if (conv.status === 'error' || (aggregate?.errorCount ?? 0) > 0) return 'error'
  if (conv.status === 'blocked' || (conv.pendingAskCount ?? 0) > 0 || (aggregate?.waitingCount ?? 0) > 0) return 'blocked'
  if (conv.status === 'working' || (aggregate?.activeCount ?? 0) > 0) return 'working'
  return conv.status
}

export function resolveConversationSubtreeBackground(
  conversationId: number,
  background: ConversationBackgroundIndex | undefined,
  conversations?: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId'>>,
): ConversationBackgroundActivity | undefined {
  if (!background?.size) return undefined
  if (!conversations?.length) return background.get(conversationId)
  const childrenByParent = new Map<number, number[]>()
  for (const conv of conversations) {
    if (conv.parentConversationId === undefined) continue
    const list = childrenByParent.get(conv.parentConversationId)
    if (list) list.push(conv.id)
    else childrenByParent.set(conv.parentConversationId, [conv.id])
  }
  let active = false
  const parts: string[] = []
  const visited = new Set<number>()
  const queue = [conversationId]
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!
    if (visited.has(id)) continue
    visited.add(id)
    const act = background.get(id)
    if (act?.active) {
      active = true
      for (const frag of act.summary.split(SUMMARY_SEPARATOR)) appendUniqueFragment(parts, frag)
    }
    for (const childId of childrenByParent.get(id) ?? []) if (!visited.has(childId)) queue.push(childId)
  }
  return active ? { active: true, summary: parts.join(SUMMARY_SEPARATOR) } : undefined
}

export function resolveConversationStatusLight(input: ResolveConversationStatusLightInput): ResolvedConversationStatusLight {
  const showDone = input.showDone ?? true
  const status = resolveAggregateConversationStatus(input.conv, input.aggregate)
  const compacting = input.conv.contextUsage?.compacting === true
  const isExclusive = status === 'error' || status === 'blocked' || status === 'working'
  const backgroundActive = !isExclusive && (input.background?.active === true || compacting)
  if (status === 'done' && !showDone && !backgroundActive) return { tone: null, background: false, tooltip: '' }
  const tone = backgroundActive ? 'background' : CONVERSATION_STATUS_LIGHT_TONES[status]
  if (tone === null) return { tone: null, background: false, tooltip: '' }

  const parts = input.background?.active && input.background.summary.trim() ? input.background.summary.trim().split(SUMMARY_SEPARATOR) : []
  if (compacting && input.t) appendUniqueFragment(parts, input.t('shell.background.compacting'))
  const tooltip = input.t
    ? backgroundAwareStatusTooltip({ status, doing: input.conv.doing, lastError: input.conv.lastError, backgroundActive, backgroundSummary: parts.join(SUMMARY_SEPARATOR), t: input.t })
    : ''
  return { tone, background: backgroundActive, tooltip }
}

export const hasConversationStatusLight = (input: {
  conv: Pick<ConversationSummary, 'status'> & { pendingAskCount?: number; contextUsage?: ConversationSummary['contextUsage'] }
  background?: ConversationBackgroundActivity
  showDone?: boolean
  aggregate?: StatusAggregateCounts
}): boolean => resolveConversationStatusLight(input).tone !== null

export function backgroundAwareStatusTooltip(input: {
  status: ConversationSummary['status']
  doing?: string
  lastError?: string
  backgroundActive: boolean
  backgroundSummary?: string
  t: WebMessageTranslator
}): string {
  const base = conversationStatusTooltip(input.status, input.doing, input.lastError, input.t)
  if (input.status === 'working' || input.status === 'blocked' || input.status === 'error' || !input.backgroundActive) return base
  const summary = input.backgroundSummary?.trim() ?? ''
  return summary ? input.t('shell.background.tooltipWithSummary', { base, summary }) : input.t('shell.background.tooltipRunning', { base })
}
