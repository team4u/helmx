import { conversationActivityBucket, projectWorkbenchBackgroundBadges, summarizeConversationActivity, type BackgroundBadgePanel, type ConversationSummary, type HelmxLocale } from '@helmx/protocol/browser'
import type { StatusLightTone } from '@helmx/ui'
import { conversationIndex } from '../lib/conversation-index.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationTone, conversationStatusTooltip, conversationSubtreeIds, type ConversationBackgroundActivity, type ConversationBackgroundIndex } from './conversation-status-model.js'

const SUMMARY_SEPARATOR = ' · '

export interface StatusAggregateCounts {
  activeCount?: number
  errorCount?: number
  waitingCount?: number
  needsAttention?: boolean
}

export interface ResolvedConversationStatusLight {
  tone: StatusLightTone | null
  background: boolean
  tooltip: string
}

export interface ResolveConversationStatusLightInput {
  conv: Pick<ConversationSummary, 'status'> & { unread?: boolean; pendingAskCount?: number; doing?: string; lastError?: string; contextUsage?: ConversationSummary['contextUsage'] }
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

function conversationSignals({ conv, aggregate, background, showDone = true }: ResolveConversationStatusLightInput) {
  const hasError = conv.status === 'error' || !!aggregate?.errorCount
  const hasWaiting = conv.status === 'blocked' || !!conv.pendingAskCount || !!aggregate?.waitingCount
  const running = conv.status === 'working' || !!aggregate?.activeCount
  const hasMachineActive = running || !!background?.active || !!conv.contextUsage?.compacting
  const bucket = conversationActivityBucket({ hasError, hasWaiting, hasMachineActive }, showDone && conv.status === 'done' && !!conv.unread, aggregate?.needsAttention)
  return { bucket, hasError, running }
}

export function canMarkResultRead(input: ResolveConversationStatusLightInput) {
  return conversationSignals(input).bucket === 'unread_done'
}

export function conversationSubtreeStatus(
  root: ConversationSummary, conversations: readonly ConversationSummary[], background?: ConversationBackgroundIndex,
  attention?: ReadonlyMap<number, 'blocked' | 'failed'>, pending?: ReadonlyMap<number, readonly unknown[]>,
) {
  const byId = conversationIndex(conversations)
  const ids = conversationSubtreeIds(conversations, [root.id], true)
  const members: ConversationSummary[] = []
  const parts: string[] = []
  let active = false, failed = false, blocked = false
  for (const id of ids) {
    const member = id === root.id ? root : byId.get(id)!
    members.push(member)
    const request = attention?.get(id)
    blocked ||= request === 'blocked' || !!pending?.get(id)?.length
    failed ||= request === 'failed'
    const act = background?.get(id)
    if (act?.active) {
      active = true
      for (const frag of act.summary.split(SUMMARY_SEPARATOR)) appendUniqueFragment(parts, frag)
    }
  }
  const facts = summarizeConversationActivity(root, members, () => false)
  return {
    conv: root,
    background: active ? { active, summary: parts.join(SUMMARY_SEPARATOR) } : undefined,
    aggregate: { errorCount: Number(failed || facts.hasError), waitingCount: Number(facts.hasWaiting), needsAttention: blocked,
      activeCount: Number(facts.hasMachineActive || members.some(c => c !== root && c.contextUsage?.compacting)) },
  }
}

export function resolveConversationStatusLight(input: ResolveConversationStatusLightInput): ResolvedConversationStatusLight {
  const { bucket, hasError, running } = conversationSignals(input)
  const tone = conversationTone(bucket, hasError)
  const backgroundActive = bucket === 'running' && !running
  const compacting = input.conv.contextUsage?.compacting === true
  if (tone === null) return { tone: null, background: false, tooltip: '' }

  const parts = input.background?.active && input.background.summary.trim() ? input.background.summary.trim().split(SUMMARY_SEPARATOR) : []
  if (compacting && input.t) appendUniqueFragment(parts, input.t('shell.background.compacting'))
  const status = tone === 'failed' ? 'error' : backgroundActive ? input.conv.status : tone
  const tooltip = !input.t ? '' : input.aggregate?.needsAttention && status === 'blocked' ? input.t('status.needsAttention')
    : backgroundAwareStatusTooltip({ status, lastError: input.conv.lastError, backgroundActive, backgroundSummary: parts.join(SUMMARY_SEPARATOR), t: input.t })
  return { tone, background: backgroundActive, tooltip }
}

export const hasConversationStatusLight = (input: ResolveConversationStatusLightInput) => conversationSignals(input).bucket !== 'idle'

export function backgroundAwareStatusTooltip(input: {
  status: ConversationSummary['status']
  lastError?: string
  backgroundActive: boolean
  backgroundSummary?: string
  t: WebMessageTranslator
}): string {
  const base = conversationStatusTooltip(input.backgroundActive && (input.status === 'idle' || input.status === 'done') ? 'working' : input.status, input.lastError, input.t)
  if (input.status === 'working' || input.status === 'blocked' || input.status === 'error' || !input.backgroundActive) return base
  const summary = input.backgroundSummary?.trim() ?? ''
  return summary ? input.t('shell.background.tooltipWithSummary', { base, summary }) : base
}
