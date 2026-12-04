/**
 * Pure-function layer for sidebar "conversation background in-flight" state
 * (zero React/DOM dependencies, directly unit-testable).
 *
 * Data sources:
 * 1. The generic workbench.panel badge contract — panels among the enabled
 *    plugins' groupedUi.workbenchPanels that declare badge.byConversationField;
 *    their public docs provide a per-conversation index of
 *    { count, tone?, footerText? } (resolved by resolveWorkbenchPanelBadge).
 * 2. The conversation context-compaction state —
 *    conversation.contextUsage?.compacting === true (an async kernel compaction
 *    in flight; needs no extra plugin doc and merges straight into the same
 *    in-flight index and the "Compacting context" summary).
 * This layer knows no plugin IDs and adds no protocol fields; the pure
 * functions only derive. On-demand badge-doc loading is done by the Sidebar
 * effect via store.ensurePluginDoc (the pure functions have zero side effects).
 *
 * In-flight verdict (minimal and strict, relying only on contract-native
 * fields, never parsing arbitrary plugin copy):
 * - Only per-conversation indexes (byConversationField) participate: global
 *   countField/toneField badges cannot be attributed to a specific
 *   conversation — lighting up any row would mislead;
 * - An entry with tone === 'accent' is in flight: builtin:workflow's
 *   `run-badges` sets accent when running > 0 (footerText like "2 Running").
 *   tone = 'neutral' (historical counts) and tone = 'warn' (e.g. background
 *   failure summaries) never light the in-flight ring — counts and failures
 *   are already visible as workbench badges; not in flight means do not
 *   pretend to be;
 * - count never participates in the verdict (it includes all history, not
 *   just in-flight work);
 * - footerText and "Compacting context" enter the tooltip summary verbatim
 *   (deduplicated, joined with " · "); string meanings are never parsed.
 */

import type { ConversationSummary, HelmxLocale, WorkbenchPanelSpec } from '@helmx/protocol/browser'
import type { StatusLightTone } from '@helmx/ui'
import type { QualifiedUiSpec } from '../lib/types.js'
import { matchesUiScope } from '../lib/types.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { resolveWorkbenchPanelBadge } from '../conversation/workbench-model.js'
import {
  conversationStatusDotClass,
  conversationStatusTooltip,
  type ConversationBackgroundActivity,
  type ConversationBackgroundIndex,
} from './conversation-status-model.js'

/** Separator for summary fragments (matching the workbench footer join style). */
const SUMMARY_SEPARATOR = ' · '

// COMPACTING_SUMMARY was a constant; the copy now lives in the message catalog ('shell.background.compacting')

/** Merge a non-empty, not-yet-seen summary fragment into the conversation's background entry. */
function appendBackgroundSummary(
  result: Map<number, ConversationBackgroundActivity>,
  conversationId: number,
  fragment: string,
): void {
  const text = fragment.trim()
  const prev = result.get(conversationId)
  const parts = prev === undefined || prev.summary === '' ? [] : prev.summary.split(SUMMARY_SEPARATOR)
  if (text !== '' && !parts.includes(text)) parts.push(text)
  result.set(conversationId, { active: true, summary: parts.join(SUMMARY_SEPARATOR) })
}

/**
 * Summarize per-conversation background in-flight activity:
 * - Consume enabled panels declaring badge.byConversationField (the
 *   conversation must match panel.spec.scope), marking tone = 'accent' entries
 *   in flight and merging their footerText;
 * - Check each conversation's contextUsage?.compacting === true, marking it in
 *   flight and merging the "Compacting context" copy;
 * - When a plugin is disabled its UI contributions and docs vanish from the
 *   store, so panel sources naturally zero out.
 */
export function summarizeConversationBackgroundActivity(input: {
  panels: ReadonlyArray<QualifiedUiSpec<WorkbenchPanelSpec>>
  conversations: ReadonlyArray<ConversationSummary>
  pluginDocs: Record<string, unknown>
  /** Locale for resolving LocalizedText badge footerText (defaults to DEFAULT_HELMX_LOCALE). */
  locale?: HelmxLocale
  /** Locale translator for the compaction summary. */
  t: WebMessageTranslator
}): Map<number, ConversationBackgroundActivity> {
  const { t } = input
  const result = new Map<number, ConversationBackgroundActivity>()
  const perConversationPanels = input.panels.filter(
    (panel) => panel.spec.badge?.byConversationField !== undefined,
  )
  for (const panel of perConversationPanels) {
    const badge = panel.spec.badge
    if (badge === undefined) continue
    const docValue = input.pluginDocs[`${panel.pluginId}/${badge.doc}`]
    for (const conversation of input.conversations) {
      if (!matchesUiScope(conversation, panel.spec.scope)) continue
      const resolved = resolveWorkbenchPanelBadge(badge, docValue, conversation.id, input.locale)
      if (resolved.tone !== 'accent') continue
      appendBackgroundSummary(result, conversation.id, resolved.footerText ?? '')
    }
  }
  for (const conversation of input.conversations) {
    if (conversation.contextUsage?.compacting === true) {
      appendBackgroundSummary(result, conversation.id, t('shell.background.compacting'))
    }
  }
  return result
}

/** Badge-doc references the sidebar must load on demand (deduplicated; the Sidebar effect calls ensurePluginDoc). */
export interface BackgroundBadgeDocRef {
  pluginId: string
  doc: string
}

/**
 * Collect the badge docs the sidebar should load on demand: only panels that
 * declare byConversationField AND whose scope matches at least one conversation
 * (global-badge docs drive no per-conversation in-flight state, so skip them).
 */
export function collectBackgroundBadgeDocs(
  panels: ReadonlyArray<QualifiedUiSpec<WorkbenchPanelSpec>>,
  conversations: ReadonlyArray<ConversationSummary>,
): BackgroundBadgeDocRef[] {
  const seen = new Set<string>()
  const refs: BackgroundBadgeDocRef[] = []
  for (const panel of panels) {
    const badge = panel.spec.badge
    if (badge?.byConversationField === undefined) continue
    if (!conversations.some((conversation) => matchesUiScope(conversation, panel.spec.scope))) continue
    const key = `${panel.pluginId}/${badge.doc}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push({ pluginId: panel.pluginId, doc: badge.doc })
  }
  return refs
}

/**
 * Collapsed-standing aggregate indicator for an agent row:
 * - representative: the conversation with the highest base-status priority
 *   under the agent (error > blocked > working > done > idle; ties keep the
 *   list head — the pinned/latest-first order; an all-idle list keeps its
 *   head, compatible with the previous "watch primaryConversation" behavior) —
 *   this surfaces non-primary conversations' unread done dots and background
 *   in-flight state;
 * - backgroundActive / backgroundSummary: the aggregate background in-flight
 *   state of any conversation under the agent (footerText deduplicated and
 *   joined). Light rendering is adjudicated by resolveStatusLight's single
 *   light: when the representative is working/blocked/error the status light
 *   is exclusive (the standing's background ring is hidden); when it is
 *   idle/done it yields to the single hollow background ring; the expanded
 *   state is presented by each child row, never duplicated on the standing row.
 */
export interface StandingStatusIndicator {
  representative: ConversationSummary
  backgroundActive: boolean
  backgroundSummary: string
}

/** Base-status aggregate priority: error > blocked > working > done > idle (idle does not compete). */
const STANDING_STATUS_RANK: Record<string, number> = {
  error: 4,
  blocked: 3,
  working: 2,
  done: 1,
}

export function resolveStandingStatusIndicator(
  conversations: ReadonlyArray<ConversationSummary>,
  background: ConversationBackgroundIndex,
): StandingStatusIndicator | null {
  if (conversations.length === 0) return null
  const first = conversations[0]
  if (first === undefined) return null
  let representative = first
  let top = STANDING_STATUS_RANK[representative.status] ?? 0
  for (let i = 1; i < conversations.length; i++) {
    const candidate = conversations[i]
    if (candidate === undefined) continue
    const rank = STANDING_STATUS_RANK[candidate.status] ?? 0
    if (rank > top) {
      representative = candidate
      top = rank
    }
  }
  let backgroundActive = false
  const parts: string[] = []
  for (const conversation of conversations) {
    const activity = background.get(conversation.id)
    if (activity?.active !== true) continue
    backgroundActive = true
    if (activity.summary !== '' && !parts.includes(activity.summary)) parts.push(activity.summary)
  }
  return { representative, backgroundActive, backgroundSummary: parts.join(SUMMARY_SEPARATOR) }
}

/** Full class name of the background in-flight hollow ring (shares the status-dot base class). */
const BACKGROUND_DOT_CLASS = 'status-dot status-dot-background'

/** Single-light rendering verdict: base status dot OR background hollow ring, never a second light. */
export interface StatusLight {
  /** Full class name of the single light slot (status-dot prefix included); null = no light (idle with no background work). */
  dotClass: string | null
  /** Whether this light is the background hollow ring (only then does the tooltip append the background summary). */
  background: boolean
}

export interface StatusAggregateCounts {
  activeCount?: number
  errorCount?: number
  waitingCount?: number
}

/**
 * Single-light priority (each sidebar conversation/agent standing row keeps
 * exactly one light slot):
 * 1. working / blocked / error: the main status light is exclusive; the
 *    background hollow ring never renders;
 * 2. idle / done with background work in flight on the row: render only the
 *    background hollow ring (idle's no-light and done's green dot yield — the
 *    parent conversation is idle/finished while the background keeps running);
 * 3. No background work: keep the existing five-state display (done green dot,
 *    idle no light, the rest their own status dots).
 */
export function resolveStatusLight(
  status: ConversationSummary['status'],
  backgroundActive: boolean,
): StatusLight {
  const base = conversationStatusDotClass(status)
  if (status === 'working' || status === 'blocked' || status === 'error') {
    return { dotClass: base, background: false }
  }
  if (backgroundActive) return { dotClass: BACKGROUND_DOT_CLASS, background: true }
  return { dotClass: base, background: false }
}

/** Resolve effective status from a conversation and optional subtree aggregate counts. */
export function resolveAggregateConversationStatus(
  conv: Pick<ConversationSummary, 'status'> & { pendingAskCount?: number },
  aggregate?: StatusAggregateCounts,
): ConversationSummary['status'] {
  if (conv.status === 'error' || (aggregate?.errorCount ?? 0) > 0) return 'error'
  if (
    conv.status === 'blocked' ||
    (conv.pendingAskCount ?? 0) > 0 ||
    (aggregate?.waitingCount ?? 0) > 0
  ) {
    return 'blocked'
  }
  if (conv.status === 'working' || (aggregate?.activeCount ?? 0) > 0) return 'working'
  return conv.status
}

/**
 * Aggregate background in-flight activity for a conversation and its surviving
 * descendant subtree (BFS with cycle guard). Returns `undefined` when nothing in
 * the subtree has active background work.
 */
export function resolveConversationSubtreeBackground(
  conversationId: number,
  background: ConversationBackgroundIndex | undefined,
  conversations?: ReadonlyArray<Pick<ConversationSummary, 'id' | 'parentConversationId'>>,
): ConversationBackgroundActivity | undefined {
  if (background === undefined || background.size === 0) return undefined
  if (conversations === undefined || conversations.length === 0) {
    return background.get(conversationId)
  }

  const childrenByParent = new Map<number, number[]>()
  for (const conv of conversations) {
    if (conv.parentConversationId === undefined) continue
    let list = childrenByParent.get(conv.parentConversationId)
    if (list === undefined) {
      list = []
      childrenByParent.set(conv.parentConversationId, list)
    }
    list.push(conv.id)
  }

  let active = false
  const parts: string[] = []
  const visited = new Set<number>()
  const queue: number[] = [conversationId]

  for (let head = 0; head < queue.length; head++) {
    const currentId = queue[head]!
    if (visited.has(currentId)) continue
    visited.add(currentId)

    const activity = background.get(currentId)
    if (activity?.active === true) {
      active = true
      const raw = activity.summary.trim()
      if (raw !== '') {
        for (const fragment of raw.split(SUMMARY_SEPARATOR)) {
          const text = fragment.trim()
          if (text !== '' && !parts.includes(text)) {
            parts.push(text)
          }
        }
      }
    }

    const children = childrenByParent.get(currentId)
    if (children !== undefined) {
      for (const childId of children) {
        if (!visited.has(childId)) {
          queue.push(childId)
        }
      }
    }
  }

  if (!active) return undefined
  return { active: true, summary: parts.join(SUMMARY_SEPARATOR) }
}

export interface ResolvedConversationStatusLight {
  tone: StatusLightTone | null
  background: boolean
  tooltip: string
}

export interface ResolveConversationStatusLightInput {
  conv: Pick<ConversationSummary, 'status'> & {
    pendingAskCount?: number
    doing?: string
    lastError?: string
    contextUsage?: ConversationSummary['contextUsage']
  }
  background?: ConversationBackgroundActivity
  aggregate?: StatusAggregateCounts
  showDone?: boolean
  t?: WebMessageTranslator
}

const CONVERSATION_STATUS_LIGHT_TONES: Record<ConversationSummary['status'], StatusLightTone | null> = {
  error: 'failed',
  blocked: 'blocked',
  working: 'working',
  done: 'done',
  idle: null,
}

/**
 * Single source of truth for conversation status lights across sidebar rows,
 * overview cards/chips, Omnibox hits, workspace tabs, and right-stage tabs:
 * `error ('failed') > blocked/pendingAsk ('blocked') > working ('working') > background/compacting ('background') > done & showDone ('done') > null`.
 */
export function resolveConversationStatusLight(
  input: ResolveConversationStatusLightInput,
): ResolvedConversationStatusLight {
  const showDone = input.showDone ?? true
  const effectiveStatus = resolveAggregateConversationStatus(input.conv, input.aggregate)
  const compacting = input.conv.contextUsage?.compacting === true
  const isExclusiveMain =
    effectiveStatus === 'error' ||
    effectiveStatus === 'blocked' ||
    effectiveStatus === 'working'
  const backgroundActive =
    !isExclusiveMain && (input.background?.active === true || compacting)

  if (effectiveStatus === 'done' && !showDone && !backgroundActive) {
    return { tone: null, background: false, tooltip: '' }
  }

  const tone: StatusLightTone | null = backgroundActive
    ? 'background'
    : CONVERSATION_STATUS_LIGHT_TONES[effectiveStatus]

  if (tone === null) {
    return { tone: null, background: false, tooltip: '' }
  }

  let summary = input.background?.active === true ? input.background.summary.trim() : ''
  if (compacting && input.t !== undefined) {
    const compactingText = input.t('shell.background.compacting').trim()
    if (compactingText !== '') {
      const parts = summary === '' ? [] : summary.split(SUMMARY_SEPARATOR)
      if (!parts.includes(compactingText)) {
        parts.push(compactingText)
      }
      summary = parts.join(SUMMARY_SEPARATOR)
    }
  }

  const tooltip =
    input.t !== undefined
      ? backgroundAwareStatusTooltip({
          status: effectiveStatus,
          doing: input.conv.doing,
          lastError: input.conv.lastError,
          backgroundActive,
          backgroundSummary: summary,
          t: input.t,
        })
      : ''

  return {
    tone,
    background: backgroundActive,
    tooltip,
  }
}

/** Return whether a conversation indicator slot should render (idle / read-done with no background work omits the slot). */
export function hasConversationStatusLight(input: {
  conv: Pick<ConversationSummary, 'status'> & {
    pendingAskCount?: number
    contextUsage?: ConversationSummary['contextUsage']
  }
  background?: ConversationBackgroundActivity
  showDone?: boolean
  aggregate?: StatusAggregateCounts
}): boolean {
  return resolveConversationStatusLight(input).tone !== null
}

/**
 * Single-light hover tooltip: the main status light (working/blocked/error)
 * states only the main-turn diagnosis (doing/lastError) without appending the
 * background summary, so it does not distract from the active main turn; only
 * when the light is the background hollow ring (idle/done yielded) does the
 * base status copy get the background run summary appended, making explicit
 * that the parent conversation is idle/finished while background work keeps
 * running. With nothing in flight the copy matches the existing text exactly.
 */
export function backgroundAwareStatusTooltip(input: {
  status: ConversationSummary['status']
  doing?: string
  lastError?: string
  backgroundActive: boolean
  backgroundSummary?: string
  /** Locale translator for the suffix copy. */
  t: WebMessageTranslator
}): string {
  const { t } = input
  const base = conversationStatusTooltip(input.status, input.doing, input.lastError, t)
  const light = resolveStatusLight(input.status, input.backgroundActive)
  if (!light.background) return base
  const summary = input.backgroundSummary?.trim() ?? ''
  return summary === ''
    ? t('shell.background.tooltipRunning', { base })
    : t('shell.background.tooltipWithSummary', { base, summary })
}
