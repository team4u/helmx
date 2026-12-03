/**
 * Static, pure-function Omnibox domain module assembly (zero mutable global registry).
 *
 * Every domain owns its own `omnibox-contributor.ts` file; this module wires the
 * static list in deterministic display priority and collects the synchronous 0ms
 * catalog plus active-surface presentation spec in one pass.
 */
import { conversationOmniboxModule } from '../conversation/omnibox-contributor.js'
import { modelsOmniboxModule } from '../models/omnibox-contributor.js'
import { nodesOmniboxModule } from '../nodes/omnibox-contributor.js'
import { overviewOmniboxModule } from '../overview/omnibox-contributor.js'
import { pluginsOmniboxModule } from '../plugins/omnibox-contributor.js'
import { profilesOmniboxModule } from '../profiles/omnibox-contributor.js'
import { shellOmniboxModule } from '../shell/omnibox-contributor.js'
import { skillsOmniboxModule } from '../skills/omnibox-contributor.js'
import type {
  OmniboxActiveSurfaceSpec,
  OmniboxDomainBuildContext,
  OmniboxDomainModule,
} from './domain-module.js'
import type { OmniboxItem } from './types.js'

export const OMNIBOX_DOMAIN_MODULES: ReadonlyArray<OmniboxDomainModule> = [
  conversationOmniboxModule,
  overviewOmniboxModule,
  profilesOmniboxModule,
  modelsOmniboxModule,
  skillsOmniboxModule,
  nodesOmniboxModule,
  pluginsOmniboxModule,
  shellOmniboxModule,
]

export interface CollectedOmniboxDomainCatalog {
  activeSurfaceSpec: OmniboxActiveSurfaceSpec
  contextItems: OmniboxItem[]
  recentConversationItems: OmniboxItem[]
  pageItems: OmniboxItem[]
  commandItems: OmniboxItem[]
  conversationItems: OmniboxItem[]
}

/**
 * Purely collects all synchronous 0ms domain items and resolves the active surface spec
 * from `modules` (defaults to the static `OMNIBOX_DOMAIN_MODULES` list).
 */
export function collectOmniboxDomainCatalog(
  ctx: OmniboxDomainBuildContext,
  modules: ReadonlyArray<OmniboxDomainModule> = OMNIBOX_DOMAIN_MODULES,
): CollectedOmniboxDomainCatalog {
  const contextItems: OmniboxItem[] = []
  const recentConversationItems: OmniboxItem[] = []
  const pageItems: OmniboxItem[] = []
  const commandItems: OmniboxItem[] = []
  const conversationItems: OmniboxItem[] = []
  let activeSurfaceSpec: OmniboxActiveSurfaceSpec | null = null

  for (const mod of modules) {
    if (mod.buildContextCommands !== undefined) {
      contextItems.push(...mod.buildContextCommands(ctx))
    }
    if (mod.buildRecentConversationItems !== undefined) {
      recentConversationItems.push(...mod.buildRecentConversationItems(ctx))
    }
    if (mod.buildPageItems !== undefined) {
      pageItems.push(...mod.buildPageItems(ctx))
    }
    if (mod.buildCommandItems !== undefined) {
      commandItems.push(...mod.buildCommandItems(ctx))
    }
    if (mod.buildConversationItems !== undefined) {
      conversationItems.push(...mod.buildConversationItems(ctx))
    }
    if (activeSurfaceSpec === null && mod.describeActiveSurface !== undefined) {
      activeSurfaceSpec = mod.describeActiveSurface(ctx)
    }
  }

  return {
    activeSurfaceSpec: activeSurfaceSpec ?? {
      surface: ctx.activeSurface,
      label: ctx.activeSurface.kind,
    },
    contextItems,
    recentConversationItems,
    pageItems,
    commandItems,
    conversationItems,
  }
}
