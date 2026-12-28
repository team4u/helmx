import { matchesConversationScope, type ConversationScopeTarget } from './conversation.js'
import { DEFAULT_HELMX_LOCALE, parseLocalizedText, resolveLocalizedText, type HelmxLocale } from './locale.js'
import { parseCanonicalId } from './navigation-target.js'
import { parsePluginUiContribution, type PluginUiContribution, type WorkbenchPanelBadgeSpec, type WorkbenchPanelSpec } from './ui.js'
import { isJsonObject } from './utils.js'

export type WorkbenchBadgeTone = 'warn' | 'accent' | 'neutral'

export interface ResolvedWorkbenchBadge {
  count: number
  tone: WorkbenchBadgeTone
  footerText?: string
}

const toneValue = (tone: unknown): WorkbenchBadgeTone | undefined => (tone === 'warn' || tone === 'accent' || tone === 'neutral' ? tone : undefined)
const safeCount = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined)

export function resolveWorkbenchPanelBadge(
  badge: WorkbenchPanelBadgeSpec | undefined, docValue: unknown, conversationId: number | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): ResolvedWorkbenchBadge {
  if (badge === undefined || !isJsonObject(docValue)) return { count: 0, tone: 'neutral' }
  if (badge.byConversationField !== undefined && conversationId !== undefined) {
    const byConv = docValue[badge.byConversationField]
    const entry = isJsonObject(byConv) ? byConv[String(conversationId)] : undefined
    if (isJsonObject(entry)) {
      const count = safeCount(entry['count'])
      if (count !== undefined) {
        const parsed = parseLocalizedText(entry['footerText'])
        const footerText = parsed !== undefined ? resolveLocalizedText(parsed, locale).trim() || undefined : undefined
        return { count, tone: toneValue(entry['tone']) ?? 'neutral', ...(footerText !== undefined ? { footerText } : {}) }
      }
    }
  }
  const count = badge.countField !== undefined ? safeCount(docValue[badge.countField]) : undefined
  if (count === undefined) return { count: 0, tone: 'neutral' }
  return { count, tone: (badge.toneField !== undefined ? toneValue(docValue[badge.toneField]) : undefined) ?? 'neutral' }
}

export interface BackgroundBadgeDocRef {
  pluginId: string
  doc: string
}

export interface BackgroundBadgePanel {
  readonly pluginId: string
  readonly spec: Pick<WorkbenchPanelSpec, 'badge' | 'scope'>
}

export type BackgroundBadgeCandidate = ConversationScopeTarget & { id: number }

/** Extract workbench panels from the host's enabled contributions. */
export function collectBackgroundBadgePanels(contributions: readonly PluginUiContribution[]): BackgroundBadgePanel[] {
  const panels: BackgroundBadgePanel[] = []
  for (const raw of contributions) {
    if (raw.surface !== 'workbench.panel') continue
    const panel = parsePluginUiContribution(raw)
    if (panel?.surface === 'workbench.panel') panels.push(panel)
  }
  return panels
}

function* conversationBadges(panels: readonly BackgroundBadgePanel[]) {
  for (const { pluginId, spec: { badge, scope } } of panels) {
    if (badge?.byConversationField) yield { pluginId, badge, scope, byConversationField: badge.byConversationField }
  }
}

/** Omit candidates to discover all declared docs before reading conversation summaries. */
export function collectBackgroundBadgeDocs(
  panels: readonly BackgroundBadgePanel[],
  candidates?: readonly BackgroundBadgeCandidate[],
): BackgroundBadgeDocRef[] {
  const refs = new Map<string, BackgroundBadgeDocRef>()
  for (const { pluginId, badge, scope } of conversationBadges(panels)) {
    const key = `${pluginId}/${badge.doc}`
    if (refs.has(key) || (candidates && !candidates.some((candidate) => matchesConversationScope(scope, candidate)))) continue
    refs.set(key, { pluginId, doc: badge.doc })
  }
  return [...refs.values()]
}

/** Discover active badge candidates without a conversation catalog. Full scope matching still requires the summaries. */
export function collectBackgroundBadgeConversationIds(
  panels: readonly BackgroundBadgePanel[], pluginDocs: Readonly<Record<string, unknown>>,
): ReadonlySet<number> {
  const ids = new Set<number>()
  for (const { pluginId, badge, scope, byConversationField } of conversationBadges(panels)) {
    const docValue = pluginDocs[`${pluginId}/${badge.doc}`]
    if (!isJsonObject(docValue)) continue
    const entries = docValue[byConversationField]
    // A top-level accent fallback can discover cold conversations only when IDs are explicit.
    const candidates = scope?.conversationIds ?? (isJsonObject(entries) ? Object.keys(entries).map(parseCanonicalId) : [])
    for (const id of candidates) {
      if (id !== undefined && Number.isSafeInteger(id) && id > 0 && resolveWorkbenchPanelBadge(badge, docValue, id).tone === 'accent') ids.add(id)
    }
  }
  return ids
}

/** Readers follow panel order. Each reads one enabled panel's activity from an explicit public doc snapshot. */
export function* projectWorkbenchBackgroundBadges(
  panels: readonly BackgroundBadgePanel[],
  pluginDocs: Readonly<Record<string, unknown>>,
  locale?: HelmxLocale,
): Generator<(candidate: BackgroundBadgeCandidate) => ResolvedWorkbenchBadge | undefined> {
  for (const { pluginId, badge, scope } of conversationBadges(panels)) {
    const docValue = pluginDocs[`${pluginId}/${badge.doc}`]
    if (!isJsonObject(docValue)) continue
    yield (candidate) => {
      if (!matchesConversationScope(scope, candidate)) return undefined
      const resolved = resolveWorkbenchPanelBadge(badge, docValue, candidate.id, locale)
      // A conversation badge can mark activity with a zero count or a doc-level fallback.
      return resolved.tone === 'accent' ? resolved : undefined
    }
  }
}

/** Evaluate plugin activity one summary at a time. The projection retains no conversation summaries. */
export function createPluginBackgroundActivityProjection(input: {
  panels: readonly BackgroundBadgePanel[]
  pluginDocs: Readonly<Record<string, unknown>>
}): { has(candidate: BackgroundBadgeCandidate): boolean } {
  const readers = [...projectWorkbenchBackgroundBadges(input.panels, input.pluginDocs)]
  return { has: (candidate) => readers.some((read) => read(candidate) !== undefined) }
}
