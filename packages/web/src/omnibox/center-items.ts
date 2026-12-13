/**
 * Declarative item grammar shared by the System Center contributors (`profiles`,
 * `models`, `skills`, `nodes`, `plugins`): center entries, sub-tab pages, entity
 * entries, the "new <entity>" command and the active-surface spec. Every builder
 * stamps the same Pages / Commands envelope (scope, group, recency, surface affinity,
 * deduped search terms) so a domain module declares content, not envelope.
 *
 * Pure module (zero React/DOM deps), like the contributors it serves.
 */
import type { OmniboxSurfaceKind } from '@helmx/protocol/browser'
import type { ResolvedTarget } from '../lib/types.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from './domain-module.js'
import { dedupeStrings } from './item-helpers.js'
import type {
  OmniboxItem,
  OmniboxItemAffinity,
  OmniboxSearchTerms,
  OmniboxSectionOrderKey,
  OmniboxStatusBadge,
} from './types.js'

type SearchTermInput = ReadonlyArray<string | undefined | null>

/** Search terms per weight tier; every tier is trimmed and deduped case-insensitively. */
export interface OmniboxSearchSpec {
  primary: SearchTermInput
  breadcrumb?: SearchTermInput
  aliases?: SearchTermInput
  exactTokens?: SearchTermInput
}

function toSearchTerms(spec: OmniboxSearchSpec): OmniboxSearchTerms {
  return {
    primary: dedupeStrings(spec.primary),
    ...(spec.breadcrumb !== undefined ? { breadcrumb: dedupeStrings(spec.breadcrumb) } : {}),
    ...(spec.aliases !== undefined ? { aliases: dedupeStrings(spec.aliases) } : {}),
    ...(spec.exactTokens !== undefined ? { exactTokens: dedupeStrings(spec.exactTokens) } : {}),
  }
}

export interface OmniboxPageItemSpec {
  id: string
  /** Owning center surface: the first entry of `affinity.surfaces`. */
  surface: OmniboxSurfaceKind
  /** Extra surfaces the item also ranks on (e.g. `agent` for profiles, `screen` for plugin views). */
  alsoSurfaces?: ReadonlyArray<OmniboxSurfaceKind>
  /** `setting` (default) for configuration entries; `page` for navigable views. */
  kind?: 'page' | 'setting'
  title: string
  breadcrumb?: ReadonlyArray<string>
  subtitle?: string
  icon: string
  statusBadge?: OmniboxStatusBadge
  /** Shown in the curated empty state of its surface (center entries and primary views only). */
  emptyStateVisible?: boolean
  /** Identity affinity (`entityId`, `pluginId`, `screenId`, `profileId`). */
  affinity?: Omit<OmniboxItemAffinity, 'surfaces'>
  search: OmniboxSearchSpec
  target: ResolvedTarget
  /** Scroll anchor to focus after navigating (e.g. `panel:<plugin>/<id>`). */
  focusAnchor?: string
  /** Rare item extras: secondary action, setting-intent swap, provider model hints. */
  extra?: Pick<OmniboxItem, 'secondaryAction' | 'settingIntentSwap' | 'providerModels'>
}

/** Pages-scope item navigating to `target`: a center entry, a sub-tab page or an entity entry. */
export function omniboxPageItem(spec: OmniboxPageItemSpec): OmniboxItem {
  const { surface, alsoSurfaces, kind = 'setting', affinity, search, target, focusAnchor, extra, emptyStateVisible = false, ...rest } = spec
  return {
    ...rest,
    kind,
    scope: 'pages',
    group: 'pages',
    emptyStateVisible,
    recentEligible: true,
    affinity: { surfaces: [surface, ...(alsoSurfaces ?? [])], ...affinity },
    searchTerms: toSearchTerms(search),
    intent: { type: 'navigate', target, ...(focusAnchor !== undefined ? { focusAnchor } : {}) },
    ...extra,
  }
}

export interface OmniboxCreateCommandSpec {
  id: string
  surface: OmniboxSurfaceKind
  title: string
  /** Center crumb shown on the row. */
  crumb: string
  /** Extra terms beyond `title` (primary) and `crumb` (breadcrumb). */
  primary?: SearchTermInput
  breadcrumb?: SearchTermInput
  aliases: SearchTermInput
  target: ResolvedTarget
}

/** "New <entity>" command: a regular command, and the context command while its center is active. */
export function omniboxCreateCommand(spec: OmniboxCreateCommandSpec, asContext: boolean): OmniboxItem {
  return {
    id: spec.id,
    kind: 'command',
    scope: 'commands',
    group: asContext ? 'context' : 'commands',
    title: spec.title,
    breadcrumb: [spec.crumb],
    icon: 'plus',
    emptyStateVisible: asContext,
    recentEligible: true,
    affinity: { surfaces: [spec.surface] },
    searchTerms: toSearchTerms({
      primary: [spec.title, ...(spec.primary ?? [])],
      breadcrumb: [spec.crumb, ...(spec.breadcrumb ?? [])],
      aliases: spec.aliases,
    }),
    intent: { type: 'navigate', target: spec.target },
  }
}

/** Wires one center's commands: the context variants surface only while that center is active. */
export function omniboxCenterCommands(
  surface: OmniboxSurfaceKind,
  build: (ctx: OmniboxDomainBuildContext, asContext: boolean) => ReadonlyArray<OmniboxItem>,
): Pick<OmniboxDomainModule, 'buildContextCommands' | 'buildCommandItems'> {
  return {
    buildContextCommands: (ctx) => (ctx.activeSurface.kind === surface ? [...build(ctx, true)] : []),
    buildCommandItems: (ctx) => [...build(ctx, false)],
  }
}

const DEFAULT_SECTION_ORDER: ReadonlyArray<OmniboxSectionOrderKey> = [
  'pages',
  'commands',
  'resources',
  'conversations',
  'messages',
]

/** Active-surface presentation for `surface`; `null` when another surface is active (the module contract). */
export function omniboxSurfaceSpec(
  ctx: OmniboxDomainBuildContext,
  surface: OmniboxSurfaceKind,
  spec: {
    label: string
    icon?: string
    sectionOrder?: ReadonlyArray<OmniboxSectionOrderKey>
    emptyStateItems?: ReadonlyArray<OmniboxItem>
  },
): OmniboxActiveSurfaceSpec | null {
  if (ctx.activeSurface.kind !== surface) return null
  return {
    surface: ctx.activeSurface,
    label: spec.label,
    ...(spec.icon !== undefined ? { icon: spec.icon } : {}),
    sectionOrder: spec.sectionOrder ?? DEFAULT_SECTION_ORDER,
    ...(spec.emptyStateItems !== undefined ? { emptyStateItems: spec.emptyStateItems } : {}),
  }
}
