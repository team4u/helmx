/**
 * Global Omnibox search & plugin config catalog contracts (browser-safe: zero `node:*`,
 * zero `typebox`, zero `@earendil-works/pi-*` dependencies).
 *
 * Exported jointly by `@helmx/protocol` and `@helmx/protocol/browser`.
 */
import type { ModelCatalog, SkillSummary } from './assets.js'
import type { SearchHit } from './http.js'
import type { HelmxLocale, LocalizedText } from './locale.js'
import type { MaybePromise } from './plugin-dto.js'
import type { PluginManifestConfigField } from './plugin-manifest.js'

/** Capability ID registered via `ctx.provide(HELMX_SEARCH_CAPABILITY_ID, provider)` for Omnibox dynamic search. */
export const HELMX_SEARCH_CAPABILITY_ID = 'helmx.search' as const

/** Allowed item kinds for plugin dynamic search results. */
export const PLUGIN_SEARCH_ITEM_KINDS = ['page', 'setting', 'resource', 'command'] as const
export type PluginSearchItemKind = (typeof PLUGIN_SEARCH_ITEM_KINDS)[number]

/** Host UI surface kinds recognized by context-aware Omnibox search & empty-state suggestions. */
export const OMNIBOX_SURFACE_KINDS = [
  'conversation',
  'agent',
  'overview',
  'screen',
  'profiles',
  'models',
  'skills',
  'nodes',
  'plugins',
] as const
export type OmniboxSurfaceKind = (typeof OMNIBOX_SURFACE_KINDS)[number]

const OMNIBOX_SURFACE_KIND_SET: ReadonlySet<string> = new Set(OMNIBOX_SURFACE_KINDS)

/** Runtime type guard for {@link OmniboxSurfaceKind}. */
export function isOmniboxSurfaceKind(value: unknown): value is OmniboxSurfaceKind {
  return typeof value === 'string' && OMNIBOX_SURFACE_KIND_SET.has(value)
}

/** Active UI surface context passed to Omnibox search/suggest and `helmx.search` providers. */
export interface OmniboxSurfaceContext {
  kind: OmniboxSurfaceKind
  conversationId?: number
  profileId?: string
  pluginId?: string
  screenId?: string
  entityId?: string
  params?: Record<string, string>
}

/** Surface affinity classification stamped on `OmniboxPluginHit` when a provider matches the active surface. */
export type OmniboxContextMatch = 'primary' | 'domain'

/** Optional declarative metadata attached to a `PluginSearchProvider` (zero plugin-id hardcoding in kernel). */
export interface PluginSearchProviderMeta {
  label?: LocalizedText
  icon?: string
  surfaces?: ReadonlyArray<OmniboxSurfaceKind>
}

/** Query passed to active `helmx.search` capability providers. */
export interface PluginSearchQuery {
  query: string
  limit: number
  locale?: HelmxLocale
  conversationId?: number
  surface?: OmniboxSurfaceContext
}

/** Empty-state suggestion query passed to surface-matched `helmx.search` providers implementing `suggest`. */
export interface PluginSearchSuggestQuery {
  limit: number
  locale?: HelmxLocale
  conversationId?: number
  surface: OmniboxSurfaceContext
}

/** Optional confirmation dialog descriptor for a declarative `helmx.search` action secondaryAction. */
export interface PluginSearchItemActionConfirm {
  title: LocalizedText
  description?: LocalizedText
  confirmText?: LocalizedText
  danger?: boolean
}

/** Declarative secondary navigation action on a plugin `helmx.search` item (e.g. `Alt+Enter`). */
export interface PluginSearchItemNavigateSecondaryAction {
  label: LocalizedText
  target: string
  icon?: string
  focusAnchor?: string
  actionId?: never
}

/** Declarative in-place plugin action secondaryAction on a `helmx.search` item (e.g. `Alt+Enter`). */
export interface PluginSearchItemActionSecondaryAction {
  label: LocalizedText
  actionId: string
  input?: Record<string, unknown>
  icon?: string
  confirm?: PluginSearchItemActionConfirm
  successNotice?: LocalizedText
  target?: never
}

/** Optional declarative secondary action on a plugin `helmx.search` item (`target` navigation OR in-place `actionId` execution). */
export type PluginSearchItemSecondaryAction =
  | PluginSearchItemNavigateSecondaryAction
  | PluginSearchItemActionSecondaryAction

/** Single search item returned by a plugin `helmx.search` provider. */
export interface PluginSearchItem {
  id: string
  kind?: PluginSearchItemKind
  title: LocalizedText
  subtitle?: LocalizedText
  breadcrumb?: LocalizedText[]
  icon?: string
  badge?: LocalizedText
  target: string
  focusAnchor?: string
  secondaryAction?: PluginSearchItemSecondaryAction
  score?: number
}

/** Backend dynamic search capability implemented by plugins via `ctx.provide('helmx.search', provider)`. */
export interface PluginSearchProvider {
  readonly meta?: PluginSearchProviderMeta
  search(input: PluginSearchQuery, signal: AbortSignal): MaybePromise<PluginSearchItem[]>
  suggest?(input: PluginSearchSuggestQuery, signal: AbortSignal): MaybePromise<PluginSearchItem[]>
}

/** Plugin dynamic search hit returned by `GET /api/omnibox/search` and `GET /api/omnibox/suggest` (`id` is `${pluginId}/${itemId}`). */
export interface OmniboxPluginHit extends Omit<PluginSearchItem, 'id'> {
  pluginId: string
  itemId: string
  id: string
  contextMatch?: OmniboxContextMatch
}

/** Validated query parameters of `GET /api/omnibox/search`. */
export interface OmniboxSearchQuery {
  q: string
  limit?: number
  locale?: HelmxLocale
  conversationId?: number
  surface?: OmniboxSurfaceKind
  pluginId?: string
  screenId?: string
  profileId?: string
  entityId?: string
  surfaceParams?: string
  contextOnly?: boolean
}

/** Aggregated response of `GET /api/omnibox/search`. */
export interface OmniboxSearchResponse {
  query: string
  messages: SearchHit[]
  pluginItems: OmniboxPluginHit[]
  messagesUnavailable?: boolean
  failedPlugins?: string[]
}

/** Validated query parameters of `GET /api/omnibox/suggest`. */
export interface OmniboxSuggestQuery {
  surface: OmniboxSurfaceKind
  limit?: number
  locale?: HelmxLocale
  conversationId?: number
  pluginId?: string
  screenId?: string
  profileId?: string
  entityId?: string
  surfaceParams?: string
}

/** Aggregated response of `GET /api/omnibox/suggest`. */
export interface OmniboxSuggestResponse {
  surface: OmniboxSurfaceContext
  items: OmniboxPluginHit[]
  failedPlugins?: string[]
}

/** Static, secret-stripped plugin config schema entry returned by `GET /api/plugins/config-catalog`. */
export interface PluginConfigCatalogEntry {
  pluginId: string
  pluginName: LocalizedText
  pluginIcon?: string
  enabled: boolean
  fields: PluginManifestConfigField[]
}

/**
 * Splits a search query into terms while honoring paired `"exact phrase"` quotes at token
 * boundaries. Unclosed quotes, mid-token quotes, `:`, `@`, and `-` remain literal so plugin IDs
 * (`builtin:notes`), CLI flags (`--current`), and model names (`gpt-5`) search verbatim.
 */
export function splitSearchTerms(raw: string): string[] {
  const text = raw.replace(/\0/g, ' ').trim()
  if (text.length === 0) return []

  const terms: string[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1
    if (i >= text.length) break

    if (text[i] === '"') {
      const closeIdx = text.indexOf('"', i + 1)
      if (closeIdx !== -1 && (closeIdx + 1 === text.length || /\s/.test(text[closeIdx + 1]!))) {
        const phrase = text.slice(i + 1, closeIdx).replace(/\s+/g, ' ').trim()
        if (phrase.length > 0) terms.push(phrase)
        i = closeIdx + 1
        continue
      }
    }

    let end = i
    while (end < text.length && !/\s/.test(text[end]!)) end += 1
    if (end > i) terms.push(text.slice(i, end))
    i = end
  }
  return terms
}

/** Case-insensitive whitespace-tokenized AND match against a list of optional text fields. */
export function matchesSearchQuery(
  fields: ReadonlyArray<string | undefined>,
  query: string | undefined,
): boolean {
  if (query === undefined) return true
  const terms = splitSearchTerms(query).map((t) => t.toLowerCase())
  if (terms.length === 0) return true
  const haystack = fields.filter((f): f is string => typeof f === 'string' && f.length > 0).join('\n').toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

/** Filter a `ModelCatalog` by optional keyword query `q` (matches provider, modelId, or `provider/modelId`). */
export function filterModelCatalog(catalog: ModelCatalog, query: string | undefined): ModelCatalog {
  if (query === undefined || splitSearchTerms(query).length === 0) return catalog
  const models = catalog.models.filter((entry) =>
    matchesSearchQuery([entry.provider, entry.modelId, `${entry.provider}/${entry.modelId}`], query),
  )
  const matchedRefs = new Set(models.map((entry) => `${entry.provider}/${entry.modelId}`))
  const thinkingLevels: Record<string, string[]> = {}
  for (const [ref, levels] of Object.entries(catalog.thinkingLevels)) {
    if (matchedRefs.has(ref)) thinkingLevels[ref] = levels
  }
  return {
    ...catalog,
    models,
    thinkingLevels,
  }
}

/** Filter a `SkillSummary[]` list by optional keyword query `q` (matches id, name, description, source, managedByPlugin). */
export function filterSkillSummaries<T extends Pick<SkillSummary, 'id' | 'name' | 'description' | 'source' | 'managedByPlugin'>>(
  skills: readonly T[],
  query: string | undefined,
): T[] {
  if (query === undefined || splitSearchTerms(query).length === 0) return [...skills]
  return skills.filter((skill) =>
    matchesSearchQuery([skill.id, skill.name, skill.description, skill.source, skill.managedByPlugin], query),
  )
}
