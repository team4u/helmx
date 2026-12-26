import type { OmniboxSurfaceKind } from '@helmx/protocol/browser'
import type { ResolvedTarget } from '../lib/types.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from './domain-module.js'
import { dedupeStrings } from './item-helpers.js'
import type { OmniboxItem, OmniboxItemAffinity, OmniboxSearchTerms, OmniboxSectionOrderKey } from './types.js'

type SearchTermInput = ReadonlyArray<string | undefined | null>

export interface OmniboxSearchSpec {
  primary: SearchTermInput
  breadcrumb?: SearchTermInput
  aliases?: SearchTermInput
  exactTokens?: SearchTermInput
}

export function toSearchTerms(spec: OmniboxSearchSpec): OmniboxSearchTerms {
  return {
    primary: dedupeStrings(spec.primary),
    ...(spec.breadcrumb !== undefined ? { breadcrumb: dedupeStrings(spec.breadcrumb) } : {}),
    ...(spec.aliases !== undefined ? { aliases: dedupeStrings(spec.aliases) } : {}),
    ...(spec.exactTokens !== undefined ? { exactTokens: dedupeStrings(spec.exactTokens) } : {}),
  }
}

export interface OmniboxPageItemSpec extends Pick<OmniboxItem,
  'id' | 'title' | 'breadcrumb' | 'subtitle' | 'statusBadge' | 'emptyStateVisible'
> {
  surface: OmniboxSurfaceKind
  alsoSurfaces?: ReadonlyArray<OmniboxSurfaceKind>
  kind?: 'page' | 'setting'
  icon: string
  affinity?: Omit<OmniboxItemAffinity, 'surfaces'>
  search: OmniboxSearchSpec
  target: ResolvedTarget
  focusAnchor?: string
  extra?: Pick<OmniboxItem, 'secondaryAction' | 'settingIntentSwap' | 'providerModels'>
}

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
  crumb: string
  primary?: SearchTermInput
  breadcrumb?: SearchTermInput
  aliases: SearchTermInput
  target: ResolvedTarget
}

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

export function omniboxCenterCommands(
  surface: OmniboxSurfaceKind,
  build: (ctx: OmniboxDomainBuildContext, asContext: boolean) => ReadonlyArray<OmniboxItem>,
): Pick<OmniboxDomainModule, 'buildContextCommands' | 'buildCommandItems'> {
  return {
    buildContextCommands: (ctx) => (ctx.activeSurface.kind === surface ? [...build(ctx, true)] : []),
    buildCommandItems: (ctx) => [...build(ctx, false)],
  }
}

const DEFAULT_SECTION_ORDER: ReadonlyArray<OmniboxSectionOrderKey> = ['pages', 'commands', 'resources', 'conversations', 'messages']

export function omniboxSurfaceSpec(
  ctx: OmniboxDomainBuildContext,
  surface: OmniboxSurfaceKind,
  spec: { label: string; icon?: string; sectionOrder?: ReadonlyArray<OmniboxSectionOrderKey>; emptyStateItems?: ReadonlyArray<OmniboxItem> },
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

export interface OmniboxCommandItemSpec extends Pick<OmniboxItem,
  'id' | 'title' | 'breadcrumb' | 'subtitle' | 'shortcut' | 'statusBadge' | 'emptyStateVisible' | 'recentEligible' | 'affinity' | 'intent'
> {
  group?: 'context' | 'commands'
  icon: string
  search: OmniboxSearchSpec
}

export function omniboxCommandItem(spec: OmniboxCommandItemSpec): OmniboxItem {
  const { group = 'commands', search, emptyStateVisible = false, ...rest } = spec
  return { ...rest, kind: 'command', scope: 'commands', group, emptyStateVisible, searchTerms: toSearchTerms(search) }
}

export function defineOmniboxContributor(spec: OmniboxDomainModule): OmniboxDomainModule {
  return spec
}
