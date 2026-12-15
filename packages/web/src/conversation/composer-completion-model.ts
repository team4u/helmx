/** Pure logic for composerCompleter trigger detection, validation, merging, and group budgeting. */
import type {
  ActionManifest,
  ComposerCompleterSpec,
  ComposerCompletionItem,
  ConversationScopeTarget,
  ConversationSummary,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { matchesUiScope, type QualifiedUiSpec } from '../lib/types.js'
import { normalizeContextReference } from './context-references.js'

export type CompletionTrigger = '@' | '#' | ':'
export const COMPLETION_VISIBLE_LIMIT = 15
export const COMPLETION_EMPTY_QUERY_PER_GROUP_LIMIT = 5
export const COMPLETION_MERGE_LIMIT = 100
export const COMPLETION_QUERY_DEBOUNCE_MS = 150

let completionQueryDebounceMs = COMPLETION_QUERY_DEBOUNCE_MS
export const getCompletionQueryDebounceMs = (): number => completionQueryDebounceMs
export const patchCompletionQueryDebounceMs = (ms: number): void => { completionQueryDebounceMs = ms }
export const resetCompletionQueryDebounceMs = (): void => { completionQueryDebounceMs = COMPLETION_QUERY_DEBOUNCE_MS }

const SLASH_TOKEN_RE = /(?:^|\s)\/([^\s/]*)$/
const TRIGGER_TOKEN_RE = /(?:^|\s)([@#:])([^\s]*)$/
const REPLACE_TOKEN_RE = /(?:^|\s)([/@#:][^\s]*)$/

export interface CompletionToken {
  trigger: '/' | '@' | '#' | ':'
  query: string
  tokenStart: number
}

export function detectCompletionToken(beforeCaret: string): CompletionToken | null {
  const slash = SLASH_TOKEN_RE.exec(beforeCaret)
  if (slash !== null) {
    const query = slash[1] ?? ''
    return { trigger: '/', query, tokenStart: beforeCaret.length - query.length - 1 }
  }
  const hit = TRIGGER_TOKEN_RE.exec(beforeCaret)
  if (hit !== null) {
    const query = hit[2] ?? ''
    return { trigger: hit[1] as CompletionTrigger, query, tokenStart: beforeCaret.length - query.length - 1 }
  }
  return null
}

export function replaceTriggerToken(text: string, caret: number, insertText: string): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const hit = REPLACE_TOKEN_RE.exec(text.slice(0, pos))
  const start = hit !== null ? pos - (hit[1]?.length ?? 0) : pos
  return { next: text.slice(0, start) + insertText + text.slice(pos), nextCaret: start + insertText.length }
}

export function completersForTrigger(
  completers: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>> | undefined,
  trigger: CompletionTrigger,
  conversation: ConversationSummary | undefined,
  scopeTarget?: ConversationScopeTarget,
): Array<QualifiedUiSpec<ComposerCompleterSpec>> {
  const target = conversation ?? scopeTarget
  return (completers ?? [])
    .filter((c) => c.spec.trigger === trigger && matchesUiScope(target, c.spec.scope))
    .sort((a, b) => (b.spec.priority ?? 0) - (a.spec.priority ?? 0))
}

export function validateCompletionItem(entry: unknown): ComposerCompletionItem | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const e = entry as Record<string, unknown>
  if (typeof e['id'] !== 'string' || e['id'] === '' || typeof e['label'] !== 'string' || e['label'] === '' || typeof e['insertText'] !== 'string') return null
  if (e['hint'] !== undefined && typeof e['hint'] !== 'string') return null
  if (e['icon'] !== undefined && typeof e['icon'] !== 'string') return null
  let reference: ComposerCompletionItem['reference']
  if (e['reference'] !== undefined) {
    const normalized = normalizeContextReference(e['reference'])
    if (normalized === null) return null
    reference = normalized
  }
  return {
    id: e['id'],
    label: e['label'],
    insertText: e['insertText'],
    ...(e['hint'] !== undefined ? { hint: e['hint'] } : {}),
    ...(e['icon'] !== undefined ? { icon: e['icon'] } : {}),
    ...(reference !== undefined ? { reference } : {}),
  }
}

export interface ExtractedItems { items: ComposerCompletionItem[] | null; error?: string }

function validateItemArray(raw: ReadonlyArray<unknown>, t: WebMessageTranslator): ExtractedItems {
  const items: ComposerCompletionItem[] = []
  let dropped = 0
  for (const entry of raw) {
    const item = validateCompletionItem(entry)
    if (item !== null) items.push(item)
    else dropped++
  }
  return { items, error: dropped > 0 ? t('composer.completion.droppedItems', { count: dropped }) : undefined }
}

export function extractCompletionItems(docValue: unknown, itemsField: string, t: WebMessageTranslator): ExtractedItems {
  if (docValue === undefined || docValue === null) return { items: null }
  if (typeof docValue !== 'object' || Array.isArray(docValue)) return { items: null, error: t('composer.completion.docNotObject') }
  const raw = (docValue as Record<string, unknown>)[itemsField]
  if (!Array.isArray(raw)) return { items: null, error: t('composer.completion.docMissingField', { field: itemsField }) }
  return validateItemArray(raw, t)
}

export function parseCompletionActionResult(result: unknown, t: WebMessageTranslator): ExtractedItems {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return { items: null, error: t('composer.completion.invalidActionResult') }
  const items = (result as Record<string, unknown>)['items']
  if (!Array.isArray(items)) return { items: null, error: t('composer.completion.missingItemsArray') }
  return validateItemArray(items, t)
}

export function verifyCompletionActionManifest(
  actions: ReadonlyArray<ActionManifest> | undefined,
  pluginId: string,
  actionId: string,
  t: WebMessageTranslator,
): string | null {
  const manifest = (actions ?? []).find((a) => a.pluginId === pluginId && a.id === actionId)
  if (!manifest) return t('composer.completion.actionNotRegistered', { pluginId, actionId })
  if (manifest.idempotent !== true) return t('composer.completion.actionNotIdempotent', { pluginId, actionId })
  return null
}

export interface CompletionActionCallPlan { input: Record<string, unknown> | null; conversationId?: number; error?: string }

export function buildCompletionActionCall(
  manifest: ActionManifest,
  query: string,
  context: { conversationId?: number; profileId?: string },
  t: WebMessageTranslator,
): CompletionActionCallPlan {
  if (context.conversationId !== undefined) return { input: { query, conversationId: context.conversationId }, conversationId: context.conversationId }
  const schema = manifest.inputSchema as { properties?: unknown; required?: unknown } | undefined
  if (Array.isArray(schema?.required) && schema.required.includes('conversationId')) {
    return { input: null, error: t('composer.completion.actionNeedsConversation', { pluginId: manifest.pluginId, actionId: manifest.id }) }
  }
  const props = schema?.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? (schema.properties as Record<string, unknown>) : undefined
  if (context.profileId !== undefined && props !== undefined && Object.hasOwn(props, 'profileId')) return { input: { query, profileId: context.profileId } }
  return { input: { query } }
}

export function filterByQuery(items: ReadonlyArray<ComposerCompletionItem>, query: string): ComposerCompletionItem[] {
  const raw = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (raw.length === 0) return [...items]
  const terms = raw.flatMap((term) => {
    const stripped = term.replace(/^[@#:/]+/, '')
    return stripped === '' || stripped === term ? [term] : [term, stripped]
  })
  return items.filter((item) => {
    const hay = `${item.label}\n${item.id}\n${item.hint ?? ''}`.toLowerCase()
    return terms.every((term) => hay.includes(term))
  })
}

export interface CompletionSourceGroupInput { pluginId: string; specId?: string; groupLabel?: string; items: ReadonlyArray<ComposerCompletionItem> | null }
export interface MergedCompletionItem { key: string; item: ComposerCompletionItem; groupKey?: string; groupLabel?: string }
export interface CompletionGroup { key: string; pluginId: string; specId?: string; label: string; items: MergedCompletionItem[] }

export function mergeCompletionItems(
  groups: ReadonlyArray<CompletionSourceGroupInput>,
  limit: number = COMPLETION_MERGE_LIMIT,
): { items: MergedCompletionItem[]; groups: CompletionGroup[]; total: number; truncated: boolean } {
  const seen = new Set<string>()
  const out: MergedCompletionItem[] = []
  const mergedGroups: CompletionGroup[] = []
  for (const g of groups) {
    if (g.items === null) continue
    const hasSpec = Boolean(g.specId)
    const ns = hasSpec ? `${g.pluginId}\u0000${g.specId}` : g.pluginId
    const groupKey = hasSpec ? `${g.pluginId}/${g.specId}` : g.pluginId
    const groupLabel = g.groupLabel ?? ''
    const groupItems: MergedCompletionItem[] = []
    for (const item of g.items) {
      const key = `${ns}\u0000${item.id}`
      if (seen.has(key)) continue
      seen.add(key)
      if (out.length < limit) {
        const entry: MergedCompletionItem = { key, item, groupKey, ...(groupLabel ? { groupLabel } : {}) }
        out.push(entry)
        groupItems.push(entry)
      }
    }
    if (groupItems.length > 0) mergedGroups.push({ key: groupKey, pluginId: g.pluginId, ...(hasSpec ? { specId: g.specId } : {}), label: groupLabel, items: groupItems })
  }
  return { items: out, groups: mergedGroups, total: seen.size, truncated: seen.size > limit }
}

export function selectVisibleCompletionGroups(
  groups: ReadonlyArray<CompletionGroup>,
  query: string,
  visibleLimit: number = COMPLETION_VISIBLE_LIMIT,
  emptyQueryPerGroupLimit: number = COMPLETION_EMPTY_QUERY_PER_GROUP_LIMIT,
): { groups: CompletionGroup[]; items: MergedCompletionItem[] } {
  const nonEmpty = groups.filter((g) => g.items.length > 0)
  if (nonEmpty.length === 0 || visibleLimit <= 0) return { groups: [], items: [] }
  const perGroupCap = query.trim() === '' && nonEmpty.length > 1
    ? Math.max(1, Math.min(emptyQueryPerGroupLimit, Math.floor(visibleLimit / nonEmpty.length)))
    : visibleLimit
  const visibleGroups: CompletionGroup[] = []
  const flatItems: MergedCompletionItem[] = []
  for (const g of nonEmpty) {
    const remaining = visibleLimit - flatItems.length
    if (remaining <= 0) break
    const take = Math.min(g.items.length, perGroupCap, remaining)
    if (take <= 0) continue
    const slice = g.items.slice(0, take)
    visibleGroups.push({ ...g, items: slice })
    flatItems.push(...slice)
  }
  return { groups: visibleGroups, items: flatItems }
}
