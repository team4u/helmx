/** Global Omnibox search, plugin config catalog, and keyword filtering contracts (browser-safe). */
import type { ModelCatalog, SkillSummary } from './assets.js'
import type { SearchHit } from './http.js'
import type { HelmxLocale, LocalizedText } from './locale.js'
import type { MaybePromise } from './plugin-dto.js'
import type { PluginManifestConfigField } from './plugin-manifest.js'

export const HELMX_SEARCH_CAPABILITY_ID = 'helmx.search' as const
export const PLUGIN_SEARCH_ITEM_KINDS = ['page', 'setting', 'resource', 'command'] as const
export type PluginSearchItemKind = (typeof PLUGIN_SEARCH_ITEM_KINDS)[number]

export const OMNIBOX_SURFACE_KINDS = [
  'conversation', 'agent', 'overview', 'screen', 'profiles', 'models', 'skills', 'nodes', 'plugins',
] as const
export type OmniboxSurfaceKind = (typeof OMNIBOX_SURFACE_KINDS)[number]

const OMNIBOX_SURFACE_KIND_SET: ReadonlySet<string> = new Set(OMNIBOX_SURFACE_KINDS)
export const isOmniboxSurfaceKind = (value: unknown): value is OmniboxSurfaceKind =>
  typeof value === 'string' && OMNIBOX_SURFACE_KIND_SET.has(value)

export interface OmniboxSurfaceContext {
  kind: OmniboxSurfaceKind
  conversationId?: number
  profileId?: string
  pluginId?: string
  screenId?: string
  entityId?: string
  params?: Record<string, string>
}

export type OmniboxContextMatch = 'primary' | 'domain'

export interface PluginSearchProviderMeta {
  label?: LocalizedText
  icon?: string
  surfaces?: ReadonlyArray<OmniboxSurfaceKind>
}

export interface PluginSearchQuery {
  query: string
  limit: number
  locale?: HelmxLocale
  conversationId?: number
  surface?: OmniboxSurfaceContext
}

export interface PluginSearchSuggestQuery {
  limit: number
  locale?: HelmxLocale
  conversationId?: number
  surface: OmniboxSurfaceContext
}

export interface PluginSearchItemActionConfirm {
  title: LocalizedText
  description?: LocalizedText
  confirmText?: LocalizedText
  danger?: boolean
}

export interface PluginSearchItemNavigateSecondaryAction {
  label: LocalizedText
  target: string
  icon?: string
  focusAnchor?: string
  actionId?: never
}

export interface PluginSearchItemActionSecondaryAction {
  label: LocalizedText
  actionId: string
  input?: Record<string, unknown>
  icon?: string
  confirm?: PluginSearchItemActionConfirm
  successNotice?: LocalizedText
  target?: never
}

export type PluginSearchItemSecondaryAction =
  | PluginSearchItemNavigateSecondaryAction
  | PluginSearchItemActionSecondaryAction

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

export interface PluginSearchProvider {
  readonly meta?: PluginSearchProviderMeta
  search(input: PluginSearchQuery, signal: AbortSignal): MaybePromise<PluginSearchItem[]>
  suggest?(input: PluginSearchSuggestQuery, signal: AbortSignal): MaybePromise<PluginSearchItem[]>
}

export interface OmniboxPluginHit extends Omit<PluginSearchItem, 'id'> {
  pluginId: string
  itemId: string
  id: string
  contextMatch?: OmniboxContextMatch
}

interface OmniboxContextQueryFields {
  limit?: number
  locale?: HelmxLocale
  conversationId?: number
  pluginId?: string
  screenId?: string
  profileId?: string
  entityId?: string
  surfaceParams?: string
}

export interface OmniboxSearchQuery extends OmniboxContextQueryFields {
  q: string
  surface?: OmniboxSurfaceKind
  contextOnly?: boolean
}

export interface OmniboxSearchResponse {
  query: string
  messages: SearchHit[]
  pluginItems: OmniboxPluginHit[]
  messagesUnavailable?: boolean
  failedPlugins?: string[]
}

export interface OmniboxSuggestQuery extends OmniboxContextQueryFields {
  surface: OmniboxSurfaceKind
}

export interface OmniboxSuggestResponse {
  surface: OmniboxSurfaceContext
  items: OmniboxPluginHit[]
  failedPlugins?: string[]
}

export interface PluginConfigCatalogEntry {
  pluginId: string
  pluginName: LocalizedText
  pluginIcon?: string
  enabled: boolean
  fields: PluginManifestConfigField[]
}

/** Split a search query into terms, honoring paired `"exact phrase"` quotes at token boundaries. */
export function splitSearchTerms(raw: string): string[] {
  const text = raw.replace(/\0/g, ' ').trim()
  if (text.length === 0) return []
  const terms: string[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i]!)) i += 1
    if (i >= text.length) break
    if (text[i] === '"') {
      const close = text.indexOf('"', i + 1)
      if (close !== -1 && (close + 1 === text.length || /\s/.test(text[close + 1]!))) {
        const phrase = text.slice(i + 1, close).replace(/\s+/g, ' ').trim()
        if (phrase.length > 0) terms.push(phrase)
        i = close + 1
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

export function matchesSearchQuery(fields: ReadonlyArray<string | undefined>, query: string | undefined): boolean {
  if (query === undefined) return true
  const terms = splitSearchTerms(query).map((t) => t.toLowerCase())
  if (terms.length === 0) return true
  const haystack = fields.filter((f): f is string => typeof f === 'string' && f.length > 0).join('\n').toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

export function filterModelCatalog(catalog: ModelCatalog, query: string | undefined): ModelCatalog {
  if (query === undefined || splitSearchTerms(query).length === 0) return catalog
  const models = catalog.models.filter((e) => matchesSearchQuery([e.provider, e.modelId, `${e.provider}/${e.modelId}`], query))
  const refs = new Set(models.map((e) => `${e.provider}/${e.modelId}`))
  const thinkingLevels: Record<string, string[]> = {}
  for (const [ref, levels] of Object.entries(catalog.thinkingLevels)) if (refs.has(ref)) thinkingLevels[ref] = levels
  return { ...catalog, models, thinkingLevels }
}

export function filterSkillSummaries<T extends Pick<SkillSummary, 'id' | 'name' | 'description' | 'source' | 'managedByPlugin'>>(
  skills: readonly T[],
  query: string | undefined,
): T[] {
  if (query === undefined || splitSearchTerms(query).length === 0) return [...skills]
  return skills.filter((s) => matchesSearchQuery([s.id, s.name, s.description, s.source, s.managedByPlugin], query))
}
