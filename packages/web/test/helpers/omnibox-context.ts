import type { ConversationSummary } from '@helmx/protocol/browser'
import { createWebTranslator } from '../../src/i18n/catalog.js'
import { groupUiContributions, type GroupedUiSpecs } from '../../src/lib/types.js'
import type { OmniboxDomainBuildContext } from '../../src/omnibox/domain-module.js'
import { resolveOmniboxSurfaceContext } from '../../src/omnibox/surface-protocol.js'
import { makeConversation } from './fixtures.js'

export const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) => makeConversation(id, {
  title: `Topic ${id}`, profileId: 'coder', cwd: '/work', model: 'faux/model', completionSeq: 0,
  createdAt: id * 1000, updatedAt: id * 1000, ...overrides,
})

type DomainOptions = Partial<Omit<OmniboxDomainBuildContext, 'groupedUi'>> & { groupedUi?: Partial<GroupedUiSpecs> }

export function makeDomainCtx(options: DomainOptions = {}): OmniboxDomainBuildContext {
  const { activeTarget = { kind: 'overview' }, conversations = [], plugins = [], locale = 'en', groupedUi: ui, ...overrides } = options
  const activeConversation = options.activeConversation ?? (activeTarget.kind === 'conversation'
    ? conversations.find(c => c.id === activeTarget.conversationId) : undefined)
  const groupedUi = { ...groupUiContributions([]), ...ui }
  return {
    activeTarget, activePanel: 'primary', activeSurface: resolveOmniboxSurfaceContext(activeTarget, activeConversation), activeConversation,
    workbenchOpen: false, rightOpen: false, sidebarCollapsed: false, themePreference: 'system', localePref: 'auto', quietNotifyEnabled: false,
    conversations, background: new Map(), profiles: [], templates: [], providers: [], credentials: [], models: [], skills: [], nodes: [],
    plugins, enabledPluginIds: new Set(plugins.filter(p => p.enabled).map(p => p.id)),
    actions: [], pluginConfigCatalog: [], groupedUi, scopedPluginCommands: groupedUi.commands,
    locale, t: createWebTranslator(locale),
    setWorkbenchOpen: () => {}, closeRightStage: () => {}, onInvokePluginCommand: () => {}, openTargetRaw: () => {},
    openShortcuts: () => {}, toggleTheme: () => {}, setLocale: () => {}, setQuietNotify: async () => {},
    ...overrides,
  }
}
