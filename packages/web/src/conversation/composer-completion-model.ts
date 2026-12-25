/**
 * Frontend closed-loop pure logic for composerCompleter (the protocol's
 * ComposerCompleterSpec):
 * - trigger token detection/replacement: the char before the trigger must be
 *   start-of-line or whitespace (a space boundary); tokens may contain Chinese
 *   and path slashes; email user@x, URL a.com/@b and time 12:30 never trigger;
 * - source filtering/sorting: trigger + conversation-scope hits, stable order
 *   by descending priority (default 0);
 * - boundary validation: top-level doc fields and action results are checked
 *   item by item; invalid items are dropped and counted in diagnostics (never
 *   silently);
 * - candidate merging: deduped per "plugin + source" namespace, merged with a
 *   cap, space-tokenized AND filtering (Chinese friendly).
 * Pure functions with no React dependency, consumed by Composer, the
 * subscription hook and unit tests alike.
 */
import {
  resolveLocalizedText,
  type ActionManifest,
  type ComposerCompleterSpec,
  type ComposerCompletionItem,
  type ConversationScopeTarget,
  type ConversationSummary,
  type HelmxLocale,
  type LocalizedText,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import type { QualifiedUiSpec } from '../lib/types.js'
import { matchesUiScope } from '../lib/types.js'
import { normalizeContextReference } from './context-references.js'

export type CompletionTrigger = '/' | '@' | '#' | ':'

/** Visible candidate cap inside a single-source or locked-group popover:
 * keyboard cycling stays within this scrollable list. */
export const COMPLETION_VISIBLE_LIMIT = 50

/** Per-group preview cap during multi-group cross-search so no high-volume
 * source can drown out lower-priority groups; users drill in for the full list. */
export const COMPLETION_GROUP_PREVIEW_LIMIT = 3

/** Hard cap of the merge layer: a runaway source contributes at most this
 * many candidates; beyond that it is truncated and reported explicitly. */
export const COMPLETION_MERGE_LIMIT = 100

/** Debounce window for action-source queries. */
export const COMPLETION_QUERY_DEBOUNCE_MS = 150

let completionQueryDebounceMs = COMPLETION_QUERY_DEBOUNCE_MS

/** Read active completion action-source query debounce (150ms in production; overridable in tests). */
export function getCompletionQueryDebounceMs(): number {
  return completionQueryDebounceMs
}

/** Override completion action-source query debounce for tests. */
export function patchCompletionQueryDebounceMs(ms: number): void {
  completionQueryDebounceMs = ms
}

/** Reset completion action-source query debounce to the production default (150ms). */
export function resetCompletionQueryDebounceMs(): void {
  completionQueryDebounceMs = COMPLETION_QUERY_DEBOUNCE_MS
}

/** Slash command / prompt template / skill token: preceded by start-of-line or
 * whitespace, allows Unicode (e.g. Chinese template title queries) while rejecting
 * additional path slashes so `/root/code` or `a/b` never triggers the slash menu. */
const SLASH_TOKEN_RE = /(?:^|\s)\/([^\s/]*)$/
/** '@' '#' ':' completion token: the trigger must be preceded by start-of-line
 * or whitespace; the token allows non-whitespace chars (Chinese/slashes/dots). */
const TRIGGER_TOKEN_RE = /(?:^|\s)([@#:])([^\s]*)$/
/** Picked replacement: the nearest trigger token before the caret (including
 * the trigger symbol) is replaced wholesale by insertText. */
const REPLACE_TOKEN_RE = /(?:^|\s)([/@#:][^\s]*)$/

export interface CompletionToken {
  trigger: '/' | '@' | '#' | ':'
  query: string
  /** Start index of the trigger symbol within the whole text (inclusive). */
  tokenStart: number
}

/** Detect the nearest completion trigger token before the caret; slash wins
 * first (its command namespace is independent and the character sets are
 * disjoint). */
export function detectCompletionToken(beforeCaret: string): CompletionToken | null {
  const slash = SLASH_TOKEN_RE.exec(beforeCaret)
  if (slash !== null) {
    const query = slash[1] ?? ''
    return { trigger: '/', query, tokenStart: beforeCaret.length - query.length - 1 }
  }
  const hit = TRIGGER_TOKEN_RE.exec(beforeCaret)
  if (hit !== null) {
    const query = hit[2] ?? ''
    return { trigger: hit[1] as '@' | '#' | ':', query, tokenStart: beforeCaret.length - query.length - 1 }
  }
  return null
}

/** Replace the nearest trigger token before the caret (including the trigger
 * symbol) with insertText, keeping surrounding text; insert in place when no
 * token is found. */
export function replaceTriggerToken(
  text: string,
  caret: number,
  insertText: string,
): { next: string; nextCaret: number } {
  const pos = Math.max(0, Math.min(text.length, Math.trunc(caret) || 0))
  const hit = REPLACE_TOKEN_RE.exec(text.slice(0, pos))
  const start = hit !== null ? pos - (hit[1]?.length ?? 0) : pos
  const next = text.slice(0, start) + insertText + text.slice(pos)
  return { next, nextCaret: start + insertText.length }
}

/** Remove a picked reference token and leave the caret ready for the next word. */
export function replaceReferenceToken(text: string, caret: number): { next: string; nextCaret: number } {
  const token = detectCompletionToken(text.slice(0, caret))
  if (token === null || token.trigger === '/') return { next: text, nextCaret: caret }
  const suffix = text.slice(caret).replace(/^\S*/, '')
  const prefix = text.slice(0, token.tokenStart)
  if (prefix.endsWith(' ')) return { next: prefix + (suffix.startsWith(' ') ? suffix.slice(1) : suffix), nextCaret: prefix.length }
  const separator = suffix.startsWith(' ') ? '' : ' '
  return { next: prefix + separator + suffix, nextCaret: prefix.length + 1 }
}

/** Completion sources available in the current conversation (or standby scope target) for a trigger:
 * trigger + scope hits, stable order by descending priority. */
export function completersForTrigger(
  completers: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>> | undefined,
  trigger: CompletionTrigger,
  conversation: ConversationSummary | undefined,
  scopeTarget?: ConversationScopeTarget,
): Array<QualifiedUiSpec<ComposerCompleterSpec>> {
  const effectiveTarget = conversation ?? scopeTarget
  return (completers ?? [])
    .filter((c) => c.spec.trigger === trigger && matchesUiScope(effectiveTarget, c.spec.scope))
    .sort((a, b) => (b.spec.priority ?? 0) - (a.spec.priority ?? 0))
}

/** Single-candidate boundary validation: id/label must be non-empty strings,
 * insertText must be a string, hint/icon optional strings, reference an optional
 * valid ContextReference. */
export function validateCompletionItem(entry: unknown): ComposerCompletionItem | null {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
  const e = entry as Record<string, unknown>
  if (typeof e['id'] !== 'string' || e['id'] === '') return null
  if (typeof e['label'] !== 'string' || e['label'] === '') return null
  if (typeof e['insertText'] !== 'string') return null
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

export interface ExtractedItems {
  /** Valid parsed candidates; null means the document is not loaded yet (not an error). */
  items: ComposerCompletionItem[] | null
  /** Diagnostics for invalid content (exposed per source; other sources unaffected). */
  error?: string
}

/** doc / sessionDoc source extraction: reads only safe top-level fields of the
 * contributing plugin's own public document, validating each item at the
 * boundary. */
export function extractCompletionItems(
  docValue: unknown,
  itemsField: string,
  t: WebMessageTranslator,
): ExtractedItems {
  if (docValue === undefined || docValue === null) return { items: null }
  if (typeof docValue !== 'object' || Array.isArray(docValue)) {
    return { items: null, error: t('composer.completion.docNotObject') }
  }
  const raw = (docValue as Record<string, unknown>)[itemsField]
  if (!Array.isArray(raw)) return { items: null, error: t('composer.completion.docMissingField', { field: itemsField }) }
  return parseCompletionItems(raw, t)
}

/** action source result parsing: ComposerCompletionResult { items } validated
 * item by item. */
export function parseCompletionActionResult(
  result: unknown,
  t: WebMessageTranslator,
): ExtractedItems {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { items: null, error: t('composer.completion.invalidActionResult') }
  }
  const items = (result as Record<string, unknown>)['items']
  if (!Array.isArray(items)) return { items: null, error: t('composer.completion.missingItemsArray') }
  return parseCompletionItems(items, t)
}

function parseCompletionItems(items: readonly unknown[], t: WebMessageTranslator): ExtractedItems {
  const valid: ComposerCompletionItem[] = []
  let dropped = 0
  for (const entry of items) {
    const item = validateCompletionItem(entry)
    if (item !== null) valid.push(item)
    else dropped++
  }
  return { items: valid, error: dropped > 0 ? t('composer.completion.droppedItems', { count: dropped }) : undefined }
}

/** Pre-call verification for action sources: a real manifest must exist and
 * declare idempotent:true (only idempotent read-only actions may serve as
 * completion sources). */
export function resolveCompletionActionManifest(
  actions: ReadonlyArray<ActionManifest> | undefined,
  pluginId: string,
  actionId: string,
  t: WebMessageTranslator,
): ActionManifest | string {
  const manifest = (actions ?? []).find((a) => a.pluginId === pluginId && a.id === actionId)
  if (manifest === undefined) return t('composer.completion.actionNotRegistered', { pluginId, actionId })
  if (manifest.idempotent !== true) return t('composer.completion.actionNotIdempotent', { pluginId, actionId })
  return manifest
}

export function verifyCompletionActionManifest(
  actions: ReadonlyArray<ActionManifest> | undefined, pluginId: string, actionId: string, t: WebMessageTranslator,
): string | null {
  const result = resolveCompletionActionManifest(actions, pluginId, actionId, t)
  return typeof result === 'string' ? result : null
}

export interface CompletionActionCallPlan {
  /** Built action input; null with an attached error when the current context
   * cannot satisfy required parameters. */
  input: Record<string, unknown> | null
  conversationId?: number
  error?: string
}

/**
 * Assemble the completion query input from the current context (a real
 * conversation or the standby draft's profileId) and the action manifest's
 * inputSchema:
 * - real conversation: its ID is passed in the action context. Include it in
 *   the input only if the action declares that parameter;
 * - no conversation (standby draft):
 *   - schema.required forcing conversationId -> explicit error that an
 *     existing conversation is required (never fake an ID);
 *   - schema.properties declaring profileId (and a profileId provided) ->
 *     { query, profileId };
 *   - otherwise -> { query } (avoid pushing undeclared fields into an external
 *     plugin with additionalProperties:false).
 */
export function buildCompletionActionCall(
  manifest: ActionManifest,
  query: string,
  context: { conversationId?: number; profileId?: string },
  t: WebMessageTranslator,
): CompletionActionCallPlan {
  const schema = manifest.inputSchema as { properties?: unknown; required?: unknown } | undefined
  const props = schema?.properties !== null && typeof schema?.properties === 'object' && !Array.isArray(schema?.properties)
    ? schema.properties : undefined
  if (context.conversationId !== undefined) {
    return {
      input: props !== undefined && Object.hasOwn(props, 'conversationId') ? { query, conversationId: context.conversationId } : { query },
      conversationId: context.conversationId,
    }
  }
  const required = Array.isArray(schema?.required) ? schema.required : []
  if (required.includes('conversationId')) {
    return {
      input: null,
      error: t('composer.completion.actionNeedsConversation', { pluginId: manifest.pluginId, actionId: manifest.id }),
    }
  }
  if (context.profileId !== undefined && props !== undefined && Object.hasOwn(props, 'profileId')) {
    return { input: { query, profileId: context.profileId } }
  }
  return { input: { query } }
}

/** Space-tokenized AND filtering (case-insensitive, Chinese-includes
 * friendly); an empty query returns items unchanged.
 * Candidate labels often carry a trigger prefix (#tag) while the query has it
 * stripped (the word); therefore every term matches both the raw and the
 * stripped form, so "#word" queries still hit "#tag".*/
export function filterByQuery(
  items: ReadonlyArray<ComposerCompletionItem>,
  query: string,
): ComposerCompletionItem[] {
  const raw = query.toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (raw.length === 0) return [...items]
  // Strip a leading trigger symbol from each term (it may ride along with
  // pasted text); either form matching is enough.
  const terms = raw.flatMap((term) => {
    const stripped = term.replace(/^[@#:\/]+/, '')
    return stripped === '' || stripped === term ? [term] : [term, stripped]
  })
  return items.filter((item) => {
    const haystack = `${item.label}\n${item.id}\n${item.hint ?? ''}`.toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}

/** Stable source identifier shared by category directory, locked scope and merged groups. */
export function completionSourceKey(pluginId: string, specId?: string): string {
  return specId !== undefined && specId !== '' ? `${pluginId}/${specId}` : pluginId
}

export interface CompletionCategoryOption {
  /** Stable key matching `completionSourceKey(pluginId, specId)`. */
  key: string
  pluginId: string
  specId: string
  /** Localized display label for the active UI locale. */
  label: string
  /** Optional HelmxIcon name declared by the plugin. */
  icon?: string
  /** Lower-cased cross-locale search haystack built from all label variants + spec.id. */
  searchText: string
}

function collectLocalizedTextValues(text: LocalizedText): string[] {
  if (typeof text === 'string') return [text]
  return Object.values(text).filter((v): v is string => typeof v === 'string' && v.trim() !== '')
}

/** Build category directory descriptors from priority-ordered in-scope completers. */
export function buildCompletionCategories(
  sources: ReadonlyArray<QualifiedUiSpec<ComposerCompleterSpec>>,
  locale: HelmxLocale,
): CompletionCategoryOption[] {
  return sources.map((src) => {
    const label = resolveLocalizedText(src.spec.label, locale).trim() || src.spec.id
    const allLabels = collectLocalizedTextValues(src.spec.label)
    const searchText = `${allLabels.join('\n')}\n${src.spec.id}`.toLowerCase()
    return {
      key: completionSourceKey(src.pluginId, src.spec.id),
      pluginId: src.pluginId,
      specId: src.spec.id,
      label,
      ...(src.spec.icon !== undefined && src.spec.icon.trim() !== '' ? { icon: src.spec.icon.trim() } : {}),
      searchText,
    }
  })
}

/** Match category descriptors against a non-empty query (supports Chinese, English,
 * and cross-locale matching with leading trigger symbols stripped). */
export function matchCompletionCategories(
  categories: ReadonlyArray<CompletionCategoryOption>,
  query: string,
): CompletionCategoryOption[] {
  const raw = query.toLowerCase().split(/\s+/).filter((t) => t !== '')
  if (raw.length === 0) return []
  const terms = raw.map((term) => {
    const stripped = term.replace(/^[@#:\/]+/, '')
    return stripped !== '' ? stripped : term
  })
  return categories.filter((cat) => terms.every((term) => cat.searchText.includes(term)))
}

export interface CompletionSourceGroupInput {
  pluginId: string
  specId?: string
  groupLabel?: string
  icon?: string
  items: ReadonlyArray<ComposerCompletionItem> | null
}

export interface MergedCompletionItem {
  /** Stable key deduped within the plugin + source namespace. */
  key: string
  item: ComposerCompletionItem
  groupKey?: string
  groupLabel?: string
}

export interface CompletionGroup {
  key: string
  pluginId: string
  specId?: string
  label: string
  icon?: string
  items: MergedCompletionItem[]
  /** Total merged candidate count in this group before preview slicing. */
  totalCount?: number
}

/** Merge candidates in source order: identical ids across plugins or distinct
 * completer specs are not deduped (namespace isolation); truncation past the
 * limit is reported faithfully while preserving group identity. */
export function mergeCompletionItems(
  groups: ReadonlyArray<CompletionSourceGroupInput>,
  limit: number = COMPLETION_MERGE_LIMIT,
): { items: MergedCompletionItem[]; groups: CompletionGroup[]; total: number; truncated: boolean } {
  const seen = new Set<string>()
  const out: MergedCompletionItem[] = []
  const mergedGroups: CompletionGroup[] = []
  for (const group of groups) {
    if (group.items === null) continue
    const hasSpecId = group.specId !== undefined && group.specId !== ''
    const namespace = hasSpecId ? `${group.pluginId}\u0000${group.specId}` : group.pluginId
    const groupKey = completionSourceKey(group.pluginId, group.specId)
    const groupLabel = group.groupLabel ?? ''
    const groupItems: MergedCompletionItem[] = []
    for (const item of group.items) {
      const key = `${namespace}\u0000${item.id}`
      if (seen.has(key)) continue
      seen.add(key)
      if (out.length < limit) {
        const entry: MergedCompletionItem = {
          key,
          item,
          groupKey,
          ...(groupLabel !== '' ? { groupLabel } : {}),
        }
        out.push(entry)
        groupItems.push(entry)
      }
    }
    if (groupItems.length > 0) {
      mergedGroups.push({
        key: groupKey,
        pluginId: group.pluginId,
        ...(hasSpecId ? { specId: group.specId } : {}),
        label: groupLabel,
        ...(group.icon !== undefined && group.icon !== '' ? { icon: group.icon } : {}),
        items: groupItems,
        totalCount: groupItems.length,
      })
    }
  }
  return { items: out, groups: mergedGroups, total: seen.size, truncated: seen.size > limit }
}

export interface SelectVisibleCompletionGroupsOptions {
  /** True when the user locked onto a single category (grants the full single-group visible limit). */
  locked?: boolean
  /** Cap for single-group / locked view (defaults to COMPLETION_VISIBLE_LIMIT). */
  visibleLimit?: number
  /** Per-group preview cap when 2+ groups have hits in unlocked cross-search (defaults to COMPLETION_GROUP_PREVIEW_LIMIT). */
  perGroupLimit?: number
}

/**
 * Select visible completion groups & flattened items for the popover:
 * - Single group or locked category: display up to `visibleLimit` (default 50) items.
 * - Multiple matching groups in unlocked cross-search: show up to `perGroupLimit` (default 3)
 *   items per group across ALL matching groups so a noisy source never drowns out the rest,
 *   while preserving `totalCount` so each group header can offer one-click drill-down.
 */
export function selectVisibleCompletionGroups(
  groups: ReadonlyArray<CompletionGroup>,
  options: SelectVisibleCompletionGroupsOptions = {},
): { groups: CompletionGroup[]; items: MergedCompletionItem[] } {
  const {
    locked = false,
    visibleLimit = COMPLETION_VISIBLE_LIMIT,
    perGroupLimit = COMPLETION_GROUP_PREVIEW_LIMIT,
  } = options
  const nonEmpty = groups.filter((group) => group.items.length > 0)
  if (nonEmpty.length === 0 || visibleLimit <= 0) {
    return { groups: [], items: [] }
  }

  const singleGroupView = locked || nonEmpty.length === 1
  const visibleGroups: CompletionGroup[] = []
  const flatItems: MergedCompletionItem[] = []

  if (singleGroupView) {
    for (const group of nonEmpty) {
      const remaining = visibleLimit - flatItems.length
      if (remaining <= 0) break
      const slice = group.items.slice(0, remaining)
      if (slice.length === 0) continue
      visibleGroups.push({
        ...group,
        items: slice,
        totalCount: group.totalCount ?? group.items.length,
      })
      flatItems.push(...slice)
    }
    return { groups: visibleGroups, items: flatItems }
  }

  const cap = Math.max(1, perGroupLimit)
  for (const group of nonEmpty) {
    const slice = group.items.slice(0, cap)
    if (slice.length === 0) continue
    visibleGroups.push({
      ...group,
      items: slice,
      totalCount: group.totalCount ?? group.items.length,
    })
    flatItems.push(...slice)
  }

  return { groups: visibleGroups, items: flatItems }
}
