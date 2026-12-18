/**
 * Pure unit tests for the context-aware, domain-autonomous Helmx Omnibox engine (zero DOM).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type {
  ActionManifest,
  CommandSpec,
  ConversationSummary,
  CredentialSummary,
  HelmxLocale,
  NodeInfo,
  OmniboxPluginHit,
  PluginConfigCatalogEntry,
  PluginSummary,
  Profile,
  PromptTemplate,
  ProviderConfig,
  SkillSummary,
} from '@helmx/protocol/browser'
import {
  buildAsyncMessageItems,
  buildLocalConversationItems,
  buildRecentConversationItems,
} from '../src/conversation/omnibox-contributor.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import type { ModelDescriptor } from '../src/lib/api.js'
import type { QualifiedCommand } from '../src/lib/commands-model.js'
import type { GroupedUiSpecs, ResolvedTarget } from '../src/lib/types.js'
import type { OmniboxDomainBuildContext } from '../src/omnibox/domain-module.js'
import { collectOmniboxDomainCatalog, OMNIBOX_DOMAIN_MODULES } from '../src/omnibox/domain-registry.js'
import {
  computeFrecencyBonus,
  loadFrecencyEntries,
  MAX_OMNIBOX_FRECENCY_ENTRIES,
  OMNIBOX_FRECENCY_STORAGE_KEY,
  recordFrecencyUse,
} from '../src/omnibox/frecency.js'
import {
  computeAffinityBonus,
  computeItemSurfaceAffinity,
  OMNIBOX_DOMAIN_AFFINITY_BONUS,
  OMNIBOX_PRIMARY_AFFINITY_BONUS,
  parseOmniboxQuery,
  resolveNextOmniboxScope,
  resolveOmniboxEscapeAction,
  resolveSnippetHighlightSegments,
  resolveSubtitleHighlightSegments,
  resolveTitleHighlightSegments,
} from '../src/omnibox/matcher.js'
import { buildAsyncWorkspaceFileItems, resolveWorkspaceFileSearchProviders } from '../src/omnibox/workspace-files.js'
import { getCharPinyins, matchChinesePinyin } from '../src/omnibox/pinyin.js'
import { fetchWorkspaceFilePreviewHead, OMNIBOX_PREVIEW_MAX_FILE_BYTES } from '../src/omnibox/preview-model.js'
import { modalsMessages } from '../src/i18n/resources/modals.js'
import { commonMessages } from '../src/i18n/resources/common.js'
import { conversationMessages } from '../src/i18n/resources/conversation.js'
import { shellMessages } from '../src/i18n/resources/shell.js'
import { stubFetch } from './helpers/fetch-stub.js'
import { buildAsyncPluginResourceItems } from '../src/omnibox/plugin-resources.js'
import {
  clearOmniboxQueryHistory,
  getOmniboxQueryHistory,
  MAX_OMNIBOX_QUERY_HISTORY,
  recordOmniboxQueryHistory,
} from '../src/omnibox/query-history.js'
import {
  ALL_SCOPE_QUOTAS,
  buildOmniboxView,
  buildQuotaSection,
  CONTEXT_ONLY_ASYNC_LIMIT,
  CONTEXT_ONLY_SYNC_LIMIT,
  DEDICATED_SCOPE_SYNC_LIMIT,
  EXPANDED_SCOPE_SYNC_LIMIT,
} from '../src/omnibox/ranker.js'
import { isSurfaceSuggestEligible, resolveOmniboxSurfaceContext } from '../src/omnibox/surface-protocol.js'
import type { OmniboxItem } from '../src/omnibox/types.js'
import { createMemoryStorage } from './helpers/dom-harness.js'
import { makeConversation, makePlugin as makeBasePlugin } from './helpers/fixtures.js'

const tEn = createWebTranslator('en')
const tZh = createWebTranslator('zh-CN')
const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, { title: `Topic ${id}`, profileId: 'coder', cwd: '/work', model: 'faux/model', completionSeq: 0, createdAt: id * 1000, updatedAt: id * 1000, ...overrides })
const mkPlugin = (id: string, name: { en: string; 'zh-CN': string }, enabled = true): PluginSummary =>
  makeBasePlugin({ id, name, version: '0.1.0', enabled })
const makeEmptyGroupedUi = (overrides: Partial<GroupedUiSpecs> = {}): GroupedUiSpecs => ({
  sidebarItems: [], screens: [], timelineRenderers: [], markdownCodeBlocks: [], toolViews: [],
  composerCompleters: [], workbenchPanels: [], commands: [], settingsPanels: [], pluginSlots: [],
  ...overrides,
})

interface MakeDomainCtxOptions {
  activeTarget?: ResolvedTarget; activeConversation?: ConversationSummary; conversations?: ReadonlyArray<ConversationSummary>
  profiles?: ReadonlyArray<Profile>; templates?: ReadonlyArray<PromptTemplate>; plugins?: ReadonlyArray<PluginSummary>
  enabledPluginIds?: ReadonlySet<string>; providers?: ReadonlyArray<ProviderConfig>; credentials?: ReadonlyArray<CredentialSummary>
  models?: ReadonlyArray<ModelDescriptor>; skills?: ReadonlyArray<SkillSummary>; nodes?: ReadonlyArray<NodeInfo>
  actions?: ReadonlyArray<ActionManifest>; pluginConfigCatalog?: ReadonlyArray<PluginConfigCatalogEntry>
  groupedUi?: Partial<GroupedUiSpecs>; scopedPluginCommands?: ReadonlyArray<QualifiedCommand>; locale?: HelmxLocale
  sidebarCollapsed?: boolean; themePreference?: 'system' | 'light' | 'dark'; localePref?: 'auto' | HelmxLocale
  quietNotifyEnabled?: boolean; workbenchOpen?: boolean; rightOpen?: boolean
  workspaceTabs?: OmniboxDomainBuildContext['workspaceTabs']; primaryTarget?: ResolvedTarget
}

function makeDomainCtx(opts: MakeDomainCtxOptions = {}): OmniboxDomainBuildContext {
  const locale = opts.locale ?? 'en'
  const conversations = opts.conversations ?? []
  const activeTarget: ResolvedTarget = opts.activeTarget ?? { kind: 'overview' }
  const activeConversation = opts.activeConversation ?? (activeTarget.kind === 'conversation' ? conversations.find((c) => c.id === activeTarget.conversationId) : undefined)
  const plugins = opts.plugins ?? []
  const groupedUi = makeEmptyGroupedUi(opts.groupedUi)
  return {
    activeTarget, activePanel: 'primary', activeSurface: resolveOmniboxSurfaceContext(activeTarget, activeConversation), activeConversation,
    workbenchOpen: opts.workbenchOpen ?? false, rightOpen: opts.rightOpen ?? false, sidebarCollapsed: opts.sidebarCollapsed ?? false,
    themePreference: opts.themePreference ?? 'system', localePref: opts.localePref ?? 'auto', quietNotifyEnabled: opts.quietNotifyEnabled ?? false,
    conversations, background: new Map(), profiles: opts.profiles ?? [], templates: opts.templates ?? [], providers: opts.providers ?? [],
    credentials: opts.credentials ?? [], models: opts.models ?? [], skills: opts.skills ?? [], nodes: opts.nodes ?? [], plugins,
    enabledPluginIds: opts.enabledPluginIds ?? new Set(plugins.filter((p) => p.enabled).map((p) => p.id)),
    actions: opts.actions ?? [], pluginConfigCatalog: opts.pluginConfigCatalog ?? [], groupedUi,
    scopedPluginCommands: opts.scopedPluginCommands ?? groupedUi.commands,
    ...(opts.workspaceTabs !== undefined ? { workspaceTabs: opts.workspaceTabs } : {}),
    ...(opts.primaryTarget !== undefined ? { primaryTarget: opts.primaryTarget } : {}),
    locale, t: locale === 'zh-CN' ? tZh : tEn,
    setWorkbenchOpen: () => {}, closeRightStage: () => {}, onInvokePluginCommand: () => {}, openTargetRaw: () => {},
    openShortcuts: () => {}, toggleTheme: () => {}, setLocale: () => {}, setQuietNotify: async () => {},
  }
}

type BuildViewInput = Parameters<typeof buildOmniboxView>[0]
const viewFor = (overrides: Partial<BuildViewInput> = {}) =>
  buildOmniboxView({ query: '', scope: 'all', contextItems: [], recentConversationItems: [], pageItems: [], commandItems: [], conversationItems: [], asyncPluginItems: [], asyncMessageItems: [], ...overrides })
const catalogView = (c: ReturnType<typeof collectOmniboxDomainCatalog>, overrides: Partial<BuildViewInput> = {}) =>
  viewFor({
    activeSurface: c.activeSurfaceSpec.surface, activeSurfaceSpec: c.activeSurfaceSpec,
    openTabItems: c.openTabItems, closedTabItems: c.closedTabItems, tabGroups: c.tabGroups,
    contextItems: c.contextItems, recentConversationItems: c.recentConversationItems,
    pageItems: c.pageItems, commandItems: c.commandItems, conversationItems: c.conversationItems, ...overrides,
  })

describe('omnibox-model', () => {
  test('query prefix parsing, scope cycling, 6-layer Escape, surface protocol sanitization & suggest eligibility', () => {
    for (const [raw, prefixMode, effectiveScope, searchText, exactConversationId] of [
      ['> theme dark', '>', 'commands', 'theme dark', null],
      ['# deploy', '#', 'conversations', 'deploy', null],
      ['#42', '#', 'conversations', '42', 42],
      ['builtin:workflow', null, 'all', 'builtin:workflow', null],
      ['@gpu-1', null, 'all', '@gpu-1', null],
    ] as const) {
      const p = parseOmniboxQuery(raw, 'all')
      assert.deepEqual([p.prefixMode, p.effectiveScope, p.searchText, p.exactConversationId], [prefixMode, effectiveScope, searchText, exactConversationId])
    }

    for (const [from, dir, expected] of [
      ['all', 1, 'activity'], ['activity', 1, 'tabs'], ['tabs', 1, 'conversations'],
      ['conversations', 1, 'pages'], ['pages', 1, 'commands'], ['commands', 1, 'all'],
      ['all', -1, 'commands'], ['commands', -1, 'pages'],
    ] as const) assert.equal(resolveNextOmniboxScope(from, dir), expected)

    const noAct = ['all', 'tabs', 'conversations', 'pages', 'commands'] as const
    assert.deepEqual([resolveNextOmniboxScope('all', 1, noAct), resolveNextOmniboxScope('tabs', -1, noAct)], ['tabs', 'all'])

    for (const [state, expected] of [
      [{ isComposing: true, isRenaming: true, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }, 'ignore-ime'],
      [{ isComposing: false, isRenaming: true, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }, 'cancel-rename'],
      [{ isComposing: false, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }, 'close-preview'],
      [{ isComposing: false, hasPreview: false, query: 'x', contextOnly: true, scope: 'pages' }, 'clear-query'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: true, scope: 'pages' }, 'clear-context-only'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'pages' }, 'reset-scope'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'all' }, 'close-modal'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'activity', homeScope: 'activity' }, 'close-modal'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'tabs', homeScope: 'activity' }, 'reset-scope'],
    ] as Array<[Parameters<typeof resolveOmniboxEscapeAction>[0], string]>) {
      assert.equal(resolveOmniboxEscapeAction(state), expected)
    }

    const convSurf = resolveOmniboxSurfaceContext({ kind: 'conversation', conversationId: 12 }, makeConv(12, { profileId: 'coder' }))
    assert.deepEqual([convSurf, isSurfaceSuggestEligible(convSurf)], [{ kind: 'conversation', conversationId: 12, profileId: 'coder' }, false])
    const agentSurf = resolveOmniboxSurfaceContext({ kind: 'agent', profileId: 'writer', nodeId: 'gpu-1' })
    assert.deepEqual([agentSurf, isSurfaceSuggestEligible(agentSurf)], [{ kind: 'agent', profileId: 'writer', params: { nodeId: 'gpu-1' } }, false])
    const screenSurf = resolveOmniboxSurfaceContext({ kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { folder: 'work', __proto__: 'bad', empty: '' } as Record<string, string> })
    assert.deepEqual([screenSurf, isSurfaceSuggestEligible(screenSurf)], [{ kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { folder: 'work' } }, true])
    assert.deepEqual(resolveOmniboxSurfaceContext({ kind: 'models', providerId: 'anthropic', tab: 'providers' }), { kind: 'models', entityId: 'anthropic', params: { tab: 'providers' } })
    assert.deepEqual(resolveOmniboxSurfaceContext({ kind: 'screen', pluginId: 'bad\nplugin', screenId: 'x'.repeat(257), params: { ok: 'clean', 'bad\tkey': 'val', badVal: 'line1\r\nline2', ctrlVal: 'nul\x00byte' } }), { kind: 'screen', params: { ok: 'clean' } })
    assert.deepEqual(resolveOmniboxSurfaceContext({ kind: 'models', providerId: 'bad\x7fprovider' }), { kind: 'models' })
    assert.deepEqual(resolveOmniboxSurfaceContext({ kind: 'agent', profileId: 'p'.repeat(129) }), { kind: 'agent' })
    for (const [kind, ok] of [['models', true], ['nodes', true], ['plugins', true], ['overview', false], ['profiles', false], ['skills', false]] as const) {
      assert.equal(isSurfaceSuggestEligible({ kind }), ok)
    }
  })

  test('bilingual matching, acronyms, snippet highlights, frecency LRU, quoted phrases, Load More, query history & buildQuotaSection', () => {
    const catalog = collectOmniboxDomainCatalog(makeDomainCtx({
      plugins: [mkPlugin('builtin:port-forward', { en: 'Port Forward', 'zh-CN': '端口转发' })],
      enabledPluginIds: new Set(['builtin:port-forward']),
      groupedUi: { screens: [{ pluginId: 'builtin:port-forward', spec: { id: 'tunnels', label: { en: 'Port Forward', 'zh-CN': '端口转发' }, description: { en: 'Manage TCP tunnels', 'zh-CN': '管理 TCP 端口映射' }, keywords: ['tunnel', 'tcp'] } }] },
    }))
    const pfHit = viewFor({ query: 'pf', pageItems: catalog.pageItems }).rows.find((r) => r.id === 'view:builtin:port-forward/tunnels')!
    assert.deepEqual(resolveTitleHighlightSegments(pfHit.title, pfHit.titleHighlights, 'pf').filter((s) => s.highlighted).map((s) => s.text), ['P', 'F'])
    assert.ok(viewFor({ query: '端口转发', pageItems: catalog.pageItems }).rows.some((r) => r.id === 'view:builtin:port-forward/tunnels'))
    assert.ok(viewFor({ query: 'md', scope: 'pages', pageItems: catalog.pageItems }).rows.some((r) => r.id === 'builtin:open-models-defaults'))
    assert.deepEqual(resolveSnippetHighlightSegments('Title match only', [], 'title'), [{ text: 'Title match only', highlighted: false }])
    assert.deepEqual(resolveSnippetHighlightSegments('Deploy alpha now', [{ start: 7, end: 12 }], 'alpha'), [{ text: 'Deploy ', highlighted: false }, { text: 'alpha', highlighted: true }, { text: ' now', highlighted: false }])

    // Frecency bounded LRU
    const storage = createMemoryStorage()
    let entries = loadFrecencyEntries(storage)
    assert.deepEqual(entries, [])
    const DAY_MS = 86_400_000
    for (let i = 1; i <= 40; i++) entries = recordFrecencyUse(entries, `item:${i}`, i * DAY_MS, storage)
    assert.deepEqual([entries.length, entries[0]?.id, entries.some((e) => e.id === 'item:1')], [MAX_OMNIBOX_FRECENCY_ENTRIES, 'item:40', false])
    const raw = JSON.parse(storage.data.get(OMNIBOX_FRECENCY_STORAGE_KEY) ?? '[]') as Array<Record<string, unknown>>
    for (const row of raw) assert.deepEqual(Object.keys(row).sort(), ['count', 'id', 'lastUsedAt'])
    const reloaded = loadFrecencyEntries(storage)
    assert.ok(computeFrecencyBonus(reloaded[0], 40 * DAY_MS) > computeFrecencyBonus(reloaded.at(-1), 40 * DAY_MS))

    // Quoted phrase, Load More expansion, overview jump, query history
    assert.deepEqual(parseOmniboxQuery('"port forward" builtin:notes', 'all').tokens, ['port forward', 'builtin:notes'])
    assert.deepEqual(parseOmniboxQuery('"port forward', 'all').tokens, ['"port', 'forward'])
    assert.deepEqual(resolveTitleHighlightSegments('Open Port Forward Rules', undefined, '"port forward"').filter((s) => s.highlighted).map((s) => s.text), ['Port Forward'])

    const convItems = buildLocalConversationItems(Array.from({ length: 35 }, (_, i) => makeConv(i + 1, { title: `Deploy checklist ${i + 1}` })), tEn)
    const initV = viewFor({ query: 'Deploy', scope: 'conversations', conversationItems: convItems, formatOverviewFilterLabel: () => 'Filter in overview' })
    assert.deepEqual([initV.sections[0]?.items.length, initV.hasMoreLocal, initV.sections[0]?.directoryAction], [DEDICATED_SCOPE_SYNC_LIMIT, true, { label: 'Filter in overview', target: { kind: 'overview', params: { q: 'Deploy' } } }])
    const expV = viewFor({ query: 'Deploy', scope: 'conversations', expanded: true, conversationItems: convItems })
    assert.deepEqual([expV.sections[0]?.items.length, expV.hasMoreLocal], [Math.min(35, EXPANDED_SCOPE_SYNC_LIMIT), false])

    clearOmniboxQueryHistory()
    recordOmniboxQueryHistory('   ')
    assert.deepEqual(getOmniboxQueryHistory(), [])
    for (let i = 1; i <= MAX_OMNIBOX_QUERY_HISTORY + 2; i++) recordOmniboxQueryHistory(`query-${i}`)
    assert.deepEqual([getOmniboxQueryHistory().length, getOmniboxQueryHistory()[0]], [MAX_OMNIBOX_QUERY_HISTORY, `query-${MAX_OMNIBOX_QUERY_HISTORY + 2}`])
    recordOmniboxQueryHistory('query-4')
    assert.equal(getOmniboxQueryHistory()[0], 'query-4')
    clearOmniboxQueryHistory()

    // buildQuotaSection dedup & cap
    const mkItem = (id: string): OmniboxItem => ({ id, kind: 'page', scope: 'pages', group: 'pages', title: id, searchTerms: { primary: [id] }, intent: { type: 'navigate', target: { kind: 'overview' } } })
    const seen = new Set<string>(['already'])
    const sec = buildQuotaSection({ key: 'pages', zone: 'sync', items: ['already', 'p1', 'p2', 'p3'].map(mkItem), quota: 2, seenIds: seen, viewAllScope: 'pages' })!
    assert.deepEqual([sec.items.map((x) => x.id), sec.totalCount, sec.viewAllScope, seen.has('p2'), seen.has('p3')], [['p1', 'p2'], 3, 'pages', true, false])
    assert.equal(buildQuotaSection({ key: 'commands', zone: 'sync', items: [mkItem('p1')], quota: 4, seenIds: seen }), null)
  })

  test('8 autonomous domain modules assembly, anti-chaos quotas, Sync-Upper/Async-Lower & secondaryAction mapping', () => {
    assert.deepEqual(OMNIBOX_DOMAIN_MODULES.map((m) => m.id), ['conversation', 'overview', 'profiles', 'models', 'skills', 'nodes', 'plugins', 'shell'])
    const activeConv = makeConv(7)
    const catalog = collectOmniboxDomainCatalog(makeDomainCtx({
      activeTarget: { kind: 'conversation', conversationId: 7 }, activeConversation: activeConv, conversations: [activeConv],
      profiles: [{ id: 'coder', name: 'Coder', model: 'anthropic/claude-sonnet-4' }],
      plugins: [mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' }, true), mkPlugin('builtin:memory', { en: 'Memory', 'zh-CN': '记忆' }, false)],
      enabledPluginIds: new Set(['builtin:workflow']),
      providers: [{ id: 'my-gateway', label: 'My Gateway', baseUrl: 'https://gw.example.com/v1', protocol: 'openai', models: ['claude-3-7-sonnet'], enabled: true }],
      models: [{ id: 'my-gateway/claude-3-7-sonnet', provider: 'my-gateway', modelId: 'claude-3-7-sonnet', label: 'Claude 3.7 Sonnet', available: true, thinkingLevels: [] }],
      skills: [{ id: 'deploy-runbook', name: 'Deploy Runbook', description: 'Production rollout checklist', source: 'data', references: [] }],
      nodes: [{ id: 'gpu-1', hostname: 'gpu-box', platform: 'linux', kind: 'byom', online: false }],
      actions: [{ pluginId: 'core:host', id: 'info', description: 'Inspect hub status', inputSchema: {}, outputSchema: {} }],
      pluginConfigCatalog: [{ pluginId: 'builtin:memory', pluginName: { en: 'Memory', 'zh-CN': '记忆' }, enabled: false, fields: [{ key: 'storage/cache.retentionDays', path: ['storage/cache', 'retentionDays'], type: 'number', secret: false, required: false, label: { en: 'Retention Days', 'zh-CN': '保留天数' }, description: { en: 'Days', 'zh-CN': '天数' } }] }],
      sidebarCollapsed: true, quietNotifyEnabled: true,
      groupedUi: {
        screens: [{ pluginId: 'builtin:workflow', spec: { id: 'runs', label: { en: 'Workflow Runs', 'zh-CN': '工作流运行' }, description: { en: 'Inspect', 'zh-CN': '查看' }, keywords: ['pipeline', 'dag'] } }],
        settingsPanels: [{ pluginId: 'builtin:memory', spec: { id: 'index-stats', label: { en: 'Memory Index Stats', 'zh-CN': '记忆索引统计' }, keywords: ['fts'] } }],
        workbenchPanels: [{ pluginId: 'builtin:changes', spec: { id: 'diff', label: { en: 'Changes', 'zh-CN': '变更' } } }],
        commands: [{ pluginId: 'builtin:workflow', spec: { id: 'open-runs', title: { en: 'Jump to Workflow Runs', 'zh-CN': '打开工作流运行' }, target: 'screen:builtin:workflow/runs?tab=active' } }],
      },
    }))
    const { pageItems, commandItems } = catalog
    assert.ok(pageItems.some((i) => i.id === 'builtin:overview-archived') && pageItems.some((i) => i.id === 'builtin:open-plugins-core'))
    assert.equal(pageItems.find((i) => i.id === 'builtin:open-models-defaults')?.intent.type, 'navigate')

    const coderAll = viewFor({ query: 'coder', pageItems }).rows.find((r) => r.id === 'profile:coder')
    assert.deepEqual([coderAll?.intent, coderAll?.secondaryAction?.intent], [{ type: 'navigate', target: { kind: 'agent', profileId: 'coder' } }, { type: 'navigate', target: { kind: 'profiles', profileId: 'coder' } }])
    const coderPages = viewFor({ query: 'coder', scope: 'pages', pageItems }).rows.find((r) => r.id === 'profile:coder')
    assert.deepEqual([coderPages?.intent, coderPages?.secondaryAction?.intent], [{ type: 'navigate', target: { kind: 'profiles', profileId: 'coder' } }, { type: 'navigate', target: { kind: 'agent', profileId: 'coder' } }])
    assert.deepEqual(viewFor({ query: 'coder settings', pageItems }).rows.find((r) => r.id === 'profile:coder')?.intent, { type: 'navigate', target: { kind: 'profiles', profileId: 'coder' } })

    assert.equal(pageItems.some((i) => i.id === 'plugin-detail:builtin:workflow'), false)
    assert.deepEqual(pageItems.find((i) => i.id === 'view:builtin:workflow/runs')?.secondaryAction?.intent, { type: 'navigate', target: { kind: 'plugins', pluginId: 'builtin:workflow' } })
    assert.equal(pageItems.find((i) => i.id === 'plugin-detail:builtin:memory')?.statusBadge?.label, 'Disabled')
    assert.ok(viewFor({ query: 'claude-3-7', pageItems, formatMatchedModelSubtitle: (m, s) => `Model: ${m}${s ? ` · ${s}` : ''}` }).rows.find((r) => r.id === 'provider:my-gateway')?.subtitle?.includes('Model: Claude 3.7 Sonnet'))
    assert.equal(pageItems.find((i) => i.id === 'node:gpu-1')?.statusBadge?.label, 'Offline')
    assert.ok(pageItems.some((i) => i.id === 'skill:deploy-runbook') && pageItems.some((i) => i.id === 'core-action:core:host/info'))
    assert.deepEqual(pageItems.find((i) => i.id === 'settings-panel:builtin:memory/index-stats')?.intent, { type: 'navigate', target: { kind: 'plugins', pluginId: 'builtin:memory' }, focusAnchor: 'panel:builtin:memory/index-stats' })
    assert.deepEqual(pageItems.find((i) => i.id === 'plugin-config:builtin:memory/storage/cache.retentionDays')?.intent, { type: 'navigate', target: { kind: 'plugins', pluginId: 'builtin:memory' }, focusAnchor: 'config:builtin:memory/storage~1cache/retentionDays' })
    assert.deepEqual(commandItems.filter((c) => c.id.startsWith('workbench:')).map((i) => i.intent), [{ type: 'workbench', tab: 'artifacts', conversationId: 7 }, { type: 'workbench', tab: 'plugin:builtin:changes/diff', conversationId: 7 }])
    assert.equal(collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'overview' } })).commandItems.some((c) => c.id.startsWith('workbench:')), false)
    assert.deepEqual(commandItems.find((c) => c.id === 'plugin:builtin:workflow/open-runs')?.intent, { type: 'navigate', target: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs', params: { tab: 'active' } } })
    assert.deepEqual([commandItems.find((c) => c.id === 'builtin:toggle-sidebar')?.statusBadge?.label, commandItems.find((c) => c.id === 'builtin:toggle-quiet-notify')?.statusBadge?.label], ['Collapsed', 'On'])
    for (const id of ['builtin:create-profile', 'builtin:create-model-gateway', 'builtin:create-node']) assert.ok(commandItems.some((c) => c.id === id))

    // Anti-chaos quotas & Sync-Upper / Async-Lower
    const manyPages: OmniboxItem[] = Array.from({ length: 12 }, (_, idx) => ({ id: `skill:deploy-${idx}`, kind: 'page', scope: 'pages', group: 'pages', title: `Deploy Skill ${idx}`, emptyStateVisible: false, recentEligible: true, searchTerms: { primary: [`Deploy Skill ${idx}`], aliases: ['deploy'] }, intent: { type: 'navigate', target: { kind: 'skills', skillId: `deploy-${idx}` } } }))
    const visiblePage: OmniboxItem = { id: 'builtin:open-overview', kind: 'page', scope: 'pages', group: 'pages', title: 'Open conversation overview', emptyStateVisible: true, recentEligible: true, searchTerms: { primary: ['Open conversation overview'] }, intent: { type: 'navigate', target: { kind: 'overview' } } }
    const convs = Array.from({ length: 8 }, (_, idx) => makeConv(idx + 1, { title: `Deploy chat ${idx + 1}` }))
    const recentConvs = buildRecentConversationItems(convs, undefined, new Map(), tEn)
    const localConvs = buildLocalConversationItems(convs, tEn)
    const emptyView = viewFor({ contextItems: collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'overview' }, conversations: convs })).contextItems, recentConversationItems: recentConvs, pageItems: [visiblePage, ...manyPages], conversationItems: localConvs, frecencyEntries: [{ id: 'skill:deploy-3', count: 2, lastUsedAt: 9999 }] })
    assert.deepEqual(emptyView.sections.map((s) => s.key), ['context', 'recent', 'quick'])
    assert.ok(emptyView.sections[1]!.items.some((i) => i.id === 'skill:deploy-3'))
    assert.equal(emptyView.rows.filter((r) => r.id.startsWith('skill:deploy-')).length, 1)

    const pluginHits: OmniboxPluginHit[] = [
      ...Array.from({ length: 6 }, (_, idx) => ({ id: `builtin:workflow/run-${idx}`, pluginId: 'builtin:workflow', itemId: `run-${idx}`, kind: 'resource' as const, title: { en: `Deploy Run ${idx}`, 'zh-CN': `部署运行 ${idx}` }, target: `screen:builtin:workflow/runs?runId=run-${idx}`, score: 90 - idx })),
      { id: 'builtin:workflow/bad', pluginId: 'builtin:workflow', itemId: 'bad', title: 'Broken', target: 'javascript:alert(1)', score: 100 },
    ]
    const asyncPluginItems = buildAsyncPluginResourceItems(pluginHits, convs, [], 'en')
    assert.equal(asyncPluginItems.length, 6)
    const asyncMessageItems = buildAsyncMessageItems(Array.from({ length: 6 }, (_, idx) => ({ conversationId: 100 + idx, entryId: idx + 1, title: `Archive ${idx}`, snippet: `deploy pipeline log ${idx}` })), convs, tEn)
    const searchView = viewFor({ query: 'deploy', recentConversationItems: recentConvs, pageItems: [visiblePage, ...manyPages], conversationItems: localConvs, asyncPluginItems, asyncMessageItems })
    assert.deepEqual(searchView.sections.map((s) => [s.key, s.items.length]), [['pages', ALL_SCOPE_QUOTAS.pages], ['conversations', ALL_SCOPE_QUOTAS.conversations], ['resources', ALL_SCOPE_QUOTAS.resources], ['messages', ALL_SCOPE_QUOTAS.messages]])
    assert.ok(searchView.rows.findIndex((r) => r.isAsync === true) > searchView.rows.map((r) => r.isAsync !== true).lastIndexOf(true))
    assert.equal(viewFor({ query: '#3', recentConversationItems: recentConvs, conversationItems: localConvs }).rows[0]?.id, 'conv:3')
    assert.deepEqual([viewFor({ query: 'Deploy Skill 2', pageItems: manyPages }).sections[0]?.key, tZh('common.all')], ['top-hit', '全部'])

    // Declarative secondaryAction mapping
    const wfPlugins = [mkPlugin('builtin:workflow', { en: 'Workflows', 'zh-CN': '工作流' })]
    const secItems = buildAsyncPluginResourceItems([
      { pluginId: 'builtin:workflow', itemId: 'p1', id: 'builtin:workflow/p1', kind: 'resource', title: 'Deploy API', target: 'screen:builtin:workflow/library?preset=deploy', secondaryAction: { label: { en: 'Run', 'zh-CN': '运行' }, icon: 'play', actionId: 'run', input: { preset: 'deploy' }, confirm: { title: { en: 'Confirm', 'zh-CN': '确认运行预设' }, description: { en: 'Prod', 'zh-CN': '发布到生产环境' }, confirmText: { en: 'Run', 'zh-CN': '确认运行' } } }, score: 96 },
      { pluginId: 'builtin:workflow', itemId: 'p2', id: 'builtin:workflow/p2', kind: 'resource', title: 'Open Runs', target: 'screen:builtin:workflow/library?preset=nav', secondaryAction: { label: { en: 'Runs', 'zh-CN': '运行记录' }, icon: 'git-branch', target: 'screen:builtin:workflow/library?tab=runs' }, score: 90 },
      { pluginId: 'builtin:workflow', itemId: 'p3', id: 'builtin:workflow/p3', kind: 'resource', title: 'Bad', target: 'screen:builtin:workflow/library?preset=bad', secondaryAction: { label: 'Run', target: 'javascript:alert(1)' }, score: 80 },
    ], [], wfPlugins, 'zh-CN')
    assert.deepEqual(secItems[0]?.secondaryAction, { label: '运行', icon: 'play', intent: { type: 'plugin-action', pluginId: 'builtin:workflow', actionId: 'run', input: { preset: 'deploy' }, confirm: { title: '确认运行预设', description: '发布到生产环境', confirmText: '确认运行' } } })
    assert.deepEqual(secItems[1]?.secondaryAction, { label: '运行记录', icon: 'git-branch', intent: { type: 'navigate', target: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs' } } } })
    assert.equal(secItems[2]?.secondaryAction, undefined)
  })

  test('context affinity, sectionOrder per surface, contextOnly filtering (> / # override), recent profile priority, and regressions', () => {
    assert.deepEqual([computeAffinityBonus('primary'), computeAffinityBonus('domain'), computeAffinityBonus('none')], [OMNIBOX_PRIMARY_AFFINITY_BONUS, OMNIBOX_DOMAIN_AFFINITY_BONUS, 0])
    const plugins = [mkPlugin('ext:notes', { en: 'Notes', 'zh-CN': '笔记' }), mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' })]
    const cmds: Array<{ pluginId: string; spec: CommandSpec }> = [
      { pluginId: 'ext:notes', spec: { id: 'new-deploy-note', title: { en: 'Create deploy note', 'zh-CN': '新建部署笔记' }, surfaces: ['screen'], screenIds: ['library'], actionId: 'createNote' } },
      { pluginId: 'ext:notes', spec: { id: 'settings-only-cmd', title: { en: 'Deploy archive cleanup', 'zh-CN': '清理部署归档' }, surfaces: ['screen'], screenIds: ['archive'], actionId: 'cleanup' } },
      { pluginId: 'builtin:workflow', spec: { id: 'tiers-deploy', title: { en: 'Configure deploy tier', 'zh-CN': '配置部署档位' }, surfaces: ['models'], actionId: 'openTier' } },
    ]
    const screenCtx = makeDomainCtx({
      activeTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' }, plugins,
      skills: [{ id: 'deploy', name: 'deploy', description: 'Exact', source: 'data', references: [] }, { id: 'deploy-helper', name: 'Deploy Helper', description: 'Global', source: 'data', references: [] }],
      conversations: [makeConv(1, { title: 'Deploy standup' })],
      groupedUi: { screens: [{ pluginId: 'ext:notes', spec: { id: 'library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' } }, { pluginId: 'ext:notes', spec: { id: 'archive', label: { en: 'Notes Archive', 'zh-CN': '笔记归档' } } }], commands: cmds },
    })
    const sc = collectOmniboxDomainCatalog(screenCtx)
    assert.deepEqual([sc.activeSurfaceSpec.label, sc.activeSurfaceSpec.icon], ['Notes Library', 'book-open'])
    assert.deepEqual(['plugin:ext:notes/new-deploy-note', 'plugin:ext:notes/settings-only-cmd', 'plugin:builtin:workflow/tiers-deploy'].map((id) => sc.contextItems.some((i) => i.id === id)), [true, false, false])
    const findCmd = (id: string) => sc.commandItems.find((i) => i.id === id)!
    assert.deepEqual([
      computeItemSurfaceAffinity(findCmd('plugin:ext:notes/new-deploy-note'), screenCtx.activeSurface),
      computeItemSurfaceAffinity(findCmd('plugin:ext:notes/settings-only-cmd'), screenCtx.activeSurface),
      computeItemSurfaceAffinity(findCmd('plugin:builtin:workflow/tiers-deploy'), screenCtx.activeSurface),
      computeItemSurfaceAffinity(findCmd('plugin:builtin:workflow/tiers-deploy'), { kind: 'models' }),
    ], ['primary', 'none', 'none', 'domain'])

    const view = catalogView(sc, {
      query: 'deploy',
      asyncPluginItems: buildAsyncPluginResourceItems([
        { id: 'ext:notes/note-deploy', pluginId: 'ext:notes', itemId: 'note-deploy', kind: 'resource', title: 'Deploy Runbook Note', target: 'screen:ext:notes/library?note=note-deploy', score: 92, contextMatch: 'primary' },
        { id: 'builtin:workflow/wf-deploy', pluginId: 'builtin:workflow', itemId: 'wf-deploy', kind: 'resource', title: 'Workflow Deploy Pipeline', target: 'screen:builtin:workflow/runs?runId=wf-deploy', score: 99 },
      ], [], plugins, 'en'),
      formatSurfaceSectionTitle: (l) => `In ${l}`, formatFilterToSurfaceLabel: (l) => `Filter to ${l}`,
    })
    assert.deepEqual([view.sections[0]?.key, view.sections[0]?.items[0]?.id, view.sections[1]?.key, view.sections[1]?.title, view.sections[1]?.filterToSurfaceAction?.label], ['top-hit', 'skill:deploy', 'surface-context', 'In Notes Library', 'Filter to Notes Library'])
    assert.equal(new Set(view.rows.map((r) => r.id)).size, view.rows.length)
    assert.deepEqual(view.sections.find((s) => s.key === 'resources')?.items.map((i) => i.id), ['plugin-hit:builtin:workflow/wf-deploy'])

    // sectionOrder adapts per surface
    const alphaConvs = [makeConv(10, { title: 'Alpha thread' })]
    const alphaSkills: SkillSummary[] = [{ id: 'alpha-skill', name: 'Alpha skill', description: 'Alpha', source: 'data', references: [] }]
    const alphaAsync = {
      asyncPluginItems: buildAsyncPluginResourceItems([{ id: 'builtin:workflow/alpha', pluginId: 'builtin:workflow', itemId: 'alpha', title: 'Alpha wf', target: 'overview', score: 80 }], alphaConvs, plugins, 'en'),
      asyncMessageItems: buildAsyncMessageItems([{ conversationId: 99, entryId: 1, title: 'Other', snippet: 'alpha message' }], alphaConvs, tEn),
    }
    const ovKeys = catalogView(collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'overview' }, conversations: alphaConvs, skills: alphaSkills })), { query: 'alpha', ...alphaAsync }).sections.map((s) => s.key)
    const mdKeys = catalogView(collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'models' }, conversations: alphaConvs, skills: alphaSkills })), { query: 'alpha', ...alphaAsync }).sections.map((s) => s.key)
    assert.ok(ovKeys.indexOf('conversations') < ovKeys.indexOf('pages') && ovKeys.indexOf('messages') < ovKeys.indexOf('resources'))
    assert.ok(mdKeys.indexOf('pages') < mdKeys.indexOf('conversations') && mdKeys.indexOf('resources') < mdKeys.indexOf('messages'))

    // contextOnly filtering + > / # suspension + models contextOnly cap
    const conv12 = makeConv(12, { title: 'Release checklist', profileId: 'coder' })
    const conv99 = makeConv(99, { title: 'Release unrelated', profileId: 'writer' })
    const convCat = collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'conversation', conversationId: 12 }, activeConversation: conv12, conversations: [conv12, conv99], skills: [{ id: 'release-skill', name: 'Release skill', description: 'Global', source: 'data', references: [] }] }))
    const msgs = buildAsyncMessageItems([...Array.from({ length: 26 }, (_, i) => ({ conversationId: 12, entryId: i + 1, title: 'Release checklist', snippet: `release step ${i + 1}` })), { conversationId: 99, entryId: 1, title: 'Release unrelated', snippet: 'release in conv 99' }], [conv12, conv99], tEn, 12)
    const scoped = catalogView(convCat, { query: 'release', contextOnly: true, asyncMessageItems: msgs })
    const msgSec = scoped.sections.find((s) => s.key === 'messages')!
    assert.deepEqual([scoped.effectiveContextOnly, scoped.rows.some((r) => r.id === 'skill:release-skill' || r.id === 'conv:99' || r.id === 'msg:99:1'), msgSec.items.length, msgSec.totalCount, msgSec.viewAllScope], [true, false, CONTEXT_ONLY_ASYNC_LIMIT, CONTEXT_ONLY_ASYNC_LIMIT, undefined])
    assert.deepEqual([catalogView(convCat, { query: '> theme', contextOnly: true }).effectiveContextOnly, catalogView(convCat, { query: '#99', contextOnly: true }).rows[0]?.id], [false, 'conv:99'])

    const modelsCat = collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'models' }, providers: Array.from({ length: 26 }, (_, i) => ({ id: `gw-${i}`, label: `Gateway ${i}`, baseUrl: `https://gw-${i}.example.com/v1`, protocol: 'openai', models: [], enabled: true })), credentials: [{ id: 'gw-0', configured: true }] }))
    assert.deepEqual(catalogView(modelsCat).sections.slice(0, 2).map((s) => s.key), ['context', 'surface-context'])
    const mCtxOnly = catalogView(modelsCat, { contextOnly: true })
    assert.deepEqual([mCtxOnly.rows.length, mCtxOnly.rows.some((r) => r.id === 'builtin:new-conversation'), mCtxOnly.rows.some((r) => r.id === 'builtin:create-model-gateway')], [CONTEXT_ONLY_SYNC_LIMIT, false, true])

    // Recent conversations profile priority with urgent attention first
    const recCat = collectOmniboxDomainCatalog(makeDomainCtx({
      activeTarget: { kind: 'agent', profileId: 'coder' },
      conversations: [makeConv(1, { profileId: 'writer', status: 'error', updatedAt: 100 }), makeConv(2, { profileId: 'writer', status: 'idle', updatedAt: 5000 }), makeConv(3, { profileId: 'coder', status: 'idle', updatedAt: 2000 }), makeConv(4, { profileId: 'coder', status: 'idle', updatedAt: 3000 })],
      profiles: [{ id: 'coder', name: 'Coder' }, { id: 'writer', name: 'Writer' }],
    }))
    assert.deepEqual(recCat.recentConversationItems.map((i) => i.id), ['conv:1', 'conv:4', 'conv:3', 'conv:2'])

    // Regressions: empty-state frecency dedup, view:* swap on setting intent, strict #id FTS filter, prompt templates, screenIds command leak, disabled plugin hit drop
    const wfPlugin = mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' })
    const regCat = collectOmniboxDomainCatalog(makeDomainCtx({ profiles: [{ id: 'coder', name: 'Coder' }], plugins: [wfPlugin], groupedUi: { screens: [{ pluginId: 'builtin:workflow', spec: { id: 'library', label: { en: 'Workflow Library', 'zh-CN': '工作流库' }, keywords: ['workflow'] } }] } }))
    const emptyDedup = viewFor({ pageItems: regCat.pageItems, frecencyEntries: [{ id: 'builtin:open-overview', count: 5, lastUsedAt: 20_000 }, { id: 'view:builtin:workflow/library', count: 3, lastUsedAt: 10_000 }] })
    assert.equal(new Set(emptyDedup.rows.map((r) => r.id)).size, emptyDedup.rows.length)
    assert.equal(emptyDedup.sections.find((s) => s.key === 'quick')!.items.some((i) => i.id === 'builtin:open-overview' || i.id === 'view:builtin:workflow/library'), false)
    assert.deepEqual(viewFor({ query: 'workflow settings', pageItems: regCat.pageItems }).rows.find((r) => r.id === 'view:builtin:workflow/library')?.intent, { type: 'navigate', target: { kind: 'plugins', pluginId: 'builtin:workflow' } })
    assert.equal(viewFor({ query: 'workf', pageItems: regCat.pageItems, asyncPluginItems: buildAsyncPluginResourceItems([{ id: 'builtin:workflow/wf-1', pluginId: 'builtin:workflow', itemId: 'wf-1', kind: 'resource', title: 'Workflow Alpha', target: 'screen:builtin:workflow/library?wf=wf-1', score: 90 }], [], [wfPlugin], 'en') }).sections.find((s) => s.key === 'pages')?.viewAllScope, undefined)

    const pinConvs = [makeConv(42, { title: 'Target' }), makeConv(99, { title: 'Other' })]
    const pinMsgs = viewFor({ query: '#42', conversationItems: buildLocalConversationItems(pinConvs, tEn), asyncMessageItems: buildAsyncMessageItems([{ conversationId: 99, entryId: 101, title: 'Other', snippet: '42' }, { conversationId: 42, entryId: 102, title: 'Target', snippet: '42' }, { conversationId: 42, title: 'Target', snippet: 'title only' }], pinConvs, tEn) })
    assert.deepEqual([pinMsgs.rows.some((r) => r.id === 'msg:99:101'), pinMsgs.rows.some((r) => r.id === 'msg:42:102'), pinMsgs.rows.some((r) => r.id === 'msg:42:')], [false, true, false])

    const zhCat = collectOmniboxDomainCatalog(makeDomainCtx({ locale: 'zh-CN', templates: [{ id: 'daily-standup', label: 'Daily standup summary', prompt: 'Summarize.', model: 'openai/gpt-5', modelScope: 'nextTurn' }] }))
    assert.ok(viewFor({ query: '模板', pageItems: zhCat.pageItems, commandItems: zhCat.commandItems }).rows.some((r) => r.id === 'template:daily-standup'))
    assert.deepEqual(viewFor({ query: '新建模板', commandItems: zhCat.commandItems }).rows.find((r) => r.id === 'builtin:create-prompt-template')?.intent, { type: 'navigate', target: { kind: 'profiles', tab: 'templates', templateId: 'new' } })

    const notesPlugin = mkPlugin('builtin:notes', { en: 'Notes', 'zh-CN': '笔记' })
    const screenCmd: CommandSpec = { id: 'view-captures', title: { en: 'View Captures', 'zh-CN': '查看笔记' }, screenIds: ['library'], target: 'screen:builtin:notes/library?tab=captures' }
    const unrel = collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'overview' }, plugins: [notesPlugin], groupedUi: { commands: [{ pluginId: 'builtin:notes', spec: screenCmd }] } }))
    assert.deepEqual([catalogView(unrel).rows.some((r) => r.id === 'plugin:builtin:notes/view-captures'), catalogView(unrel, { query: 'captures' }).rows.some((r) => r.id === 'plugin:builtin:notes/view-captures')], [false, true])
    assert.ok(collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' }, plugins: [notesPlugin], groupedUi: { commands: [{ pluginId: 'builtin:notes', spec: screenCmd }] } })).contextItems.some((i) => i.id === 'plugin:builtin:notes/view-captures'))
    assert.deepEqual(buildAsyncPluginResourceItems([{ id: 'builtin:notes/ghost', pluginId: 'builtin:notes', itemId: 'ghost', title: 'Ghost', target: 'screen:builtin:notes/library', score: 90 }], [], [{ ...notesPlugin, enabled: false }], 'en'), [])
  })

  test('workspace tabs integration: MRU bounce, semantic groups, multi-doc dedup, status filter & closed surfacing', () => {
    const notesPlugin = mkPlugin('builtin:notes', { en: 'Notes', 'zh-CN': '笔记' })
    const notesSpec = { id: 'library', label: { en: 'Notes', 'zh-CN': '笔记' }, icon: 'file-text', workspaceTabs: { keyParams: ['note'], requiredKeyParams: ['note'], titleParam: 'note', itemIcon: 'file-text' } }
    const convs = [makeConv(10, { title: 'Deploy checklist' }), makeConv(11, { title: 'Deploy retro' }), makeConv(12, { title: 'Archived deploy', updatedAt: 999_999 })]
    const keyA = 'screen:builtin:notes/library?note=docs%2Fdeploy-guide.md'
    const keyB = 'screen:builtin:notes/library?note=docs%2Froadmap.md'

    const catalog = collectOmniboxDomainCatalog(makeDomainCtx({
      activeTarget: { kind: 'conversation', conversationId: 10 }, primaryTarget: { kind: 'conversation', conversationId: 10 },
      conversations: convs, plugins: [notesPlugin], groupedUi: { screens: [{ pluginId: 'builtin:notes', spec: notesSpec }] },
      workspaceTabs: {
        strip: {
          activeKey: 'c/10', mru: ['c/10', keyA, 'c/11', keyB, 'settings:models'],
          tabs: [
            { key: 'c/10', label: 'Deploy checklist', icon: 'message-square', preview: false, fixed: false },
            { key: keyA, label: 'deploy-guide.md', icon: 'file-text', preview: false, fixed: false, dirty: true },
            { key: 'c/11', label: 'Deploy retro', icon: 'message-square', preview: false, fixed: false, statusTone: 'blocked', statusLabel: 'Awaiting approval' },
            { key: keyB, label: 'roadmap.md', icon: 'file-text', preview: true, fixed: false },
            { key: 'settings:models', label: 'Models', icon: 'cpu', preview: true, fixed: false },
          ],
        },
        targetByKey: {
          'c/10': { kind: 'conversation', conversationId: 10 }, [keyA]: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'docs/deploy-guide.md' } },
          'c/11': { kind: 'conversation', conversationId: 11 }, [keyB]: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library', params: { note: 'docs/roadmap.md' } }, 'settings:models': { kind: 'models' },
        },
        persistedLabels: {}, conversationBaselines: {}, suppressedAutoPinKeys: [],
        recentlyClosed: [{ key: 'c/12', label: 'Archived deploy', target: { kind: 'conversation', conversationId: 12 } }],
      },
    }))

    const allEmpty = catalogView(catalog)
    assert.deepEqual([allEmpty.sections[0]?.key, allEmpty.sections[0]?.items[0]?.workspaceTabKey, allEmpty.sections[0]?.viewAllScope, allEmpty.scopeCounts.tabs], ['open-tabs', keyA, 'tabs', 5])
    assert.equal(allEmpty.sections[0]?.items.some((i) => i.workspaceTabKey === 'c/10'), false)
    assert.equal(allEmpty.sections.find((s) => s.key === 'recent')?.items.some((i) => i.workspaceTabKey === 'c/11'), false)

    const tabsEmpty = catalogView(catalog, { scope: 'tabs' })
    const openSecs = tabsEmpty.sections.filter((s) => s.key === 'open-tabs')
    assert.deepEqual(openSecs.map((s) => s.sectionId), ['open-tabs:conversations', 'open-tabs:screen:builtin:notes/library', 'open-tabs:settings'])
    assert.deepEqual(openSecs[1]?.items.map((i) => i.workspaceTabKey), [keyA, keyB])
    assert.deepEqual([openSecs[1]?.directoryAction?.target.kind, openSecs[1]?.items[0]?.subtitle], ['screen', 'docs'])
    assert.deepEqual(tabsEmpty.sections.find((s) => s.key === 'closed-tabs')?.items[0]?.intent, { type: 'reopen-closed-tab', tabKey: 'c/12', splitTarget: { kind: 'conversation', conversationId: 12 } })

    const asyncNoteHits = buildAsyncPluginResourceItems([
      { id: 'notes:deploy-guide', pluginId: 'builtin:notes', itemId: 'docs/deploy-guide.md', title: 'deploy-guide.md', target: 'screen:builtin:notes/library?note=docs%2Fdeploy-guide.md', score: 95 },
      { id: 'notes:deploy-legacy', pluginId: 'builtin:notes', itemId: 'docs/deploy-legacy.md', title: 'deploy-legacy.md', target: 'screen:builtin:notes/library?note=docs%2Fdeploy-legacy.md', score: 90 },
    ], convs, [notesPlugin], 'en', [{ pluginId: 'builtin:notes', spec: notesSpec }])
    const searchAll = catalogView(catalog, { query: 'deploy', asyncPluginItems: asyncNoteHits, asyncMessageItems: buildAsyncMessageItems([{ conversationId: 10, entryId: 501, title: 'Deploy checklist', snippet: 'run deploy script' }], convs, tEn, 10) })
    const guideHits = searchAll.rows.filter((r) => r.title === 'deploy-guide.md')
    assert.deepEqual([guideHits.length, guideHits[0]?.isAsync, searchAll.rows.some((r) => r.title === 'deploy-legacy.md' && r.isAsync === true), searchAll.rows.some((r) => r.id === 'msg:10:501')], [1, undefined, true, true])
    assert.ok(searchAll.sections.some((s) => s.key === 'closed-tabs' && s.items.some((i) => i.workspaceTabKey === 'c/12')))

    const tabFilter = (query: string) => viewFor({ query, scope: 'tabs', openTabItems: catalog.openTabItems, closedTabItems: catalog.closedTabItems, tabGroups: catalog.tabGroups }).rows.map((r) => r.workspaceTabKey)
    assert.deepEqual([tabFilter('unsaved'), tabFilter('待审批')], [[keyA], ['c/11']])
    assert.deepEqual(viewFor({ query: 'deploy', scope: 'conversations', openTabItems: catalog.openTabItems, closedTabItems: catalog.closedTabItems, conversationItems: catalog.conversationItems }).rows.slice(0, 3).map((r) => r.conv?.id), [10, 11, 12])
  })

  test('Chinese Pinyin, polyphones, UTF-16/subtitle highlights, UI corpus coverage, workspace-file search & preview stream cancel', async () => {
    const catalog = collectOmniboxDomainCatalog(makeDomainCtx({
      locale: 'zh-CN',
      conversations: [makeConv(1, { title: '部署流水线排障', profileId: 'coder' }), makeConv(2, { title: 'Port Forward Debug', profileId: 'coder' })],
      plugins: [mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' }), mkPlugin('builtin:port-forward', { en: 'Port Forward', 'zh-CN': '端口转发' })],
      groupedUi: { screens: [{ pluginId: 'builtin:workflow', spec: { id: 'runs', label: { en: 'Workflow Runs', 'zh-CN': '工作流运行' } } }, { pluginId: 'builtin:port-forward', spec: { id: 'tunnels', label: { en: 'Port Forward', 'zh-CN': '端口转发' }, description: { en: 'Manage TCP tunnels', 'zh-CN': '管理 TCP 端口映射' } } }] },
      profiles: [{ id: 'coder', name: '代码助手' }],
    }))
    const gzl = viewFor({ query: 'gzl', pageItems: catalog.pageItems }).rows.find((r) => r.id === 'view:builtin:workflow/runs')!
    assert.deepEqual(resolveTitleHighlightSegments(gzl.title, gzl.titleHighlights, 'gzl').filter((s) => s.highlighted).map((s) => s.text), ['工作流'])
    assert.ok(viewFor({ query: 'duankou', pageItems: catalog.pageItems }).rows.some((r) => r.id === 'view:builtin:port-forward/tunnels'))
    assert.ok(viewFor({ query: 'gzl yx', pageItems: catalog.pageItems }).rows.some((r) => r.id === 'view:builtin:workflow/runs'))
    for (const q of ['juese', 'jiaose', 'js']) assert.ok(viewFor({ query: q, pageItems: catalog.pageItems }).rows.some((r) => r.id === 'builtin:open-profile-editor'))
    const tcp = viewFor({ query: 'tcp', pageItems: catalog.pageItems }).rows.find((r) => r.id === 'view:builtin:port-forward/tunnels')!
    assert.deepEqual(resolveSubtitleHighlightSegments(tcp.subtitle!, tcp.subtitleHighlights, 'tcp').filter((s) => s.highlighted).map((s) => s.text), ['TCP'])
    for (const [q, id] of [['bushu', 'conv:1'], ['bslsx', 'conv:1'], ['pf', 'conv:2']] as const) {
      assert.ok(viewFor({ query: q, conversationItems: catalog.conversationItems }).rows.some((r) => r.id === id))
    }

    // Pinyin dictionary regressions + UI corpus coverage
    for (const [word, queries] of [
      ['失败', ['shibai', 'sb']], ['加载', ['jiazai', 'jz']], ['升级', ['shengji', 'sj']], ['层级', ['cengji', 'cj']],
      ['私有', ['siyou', 'sy']], ['左边', ['zuobian', 'zb']], ['注册', ['zhuce', 'zc']], ['地址', ['dizhi', 'dz']],
      ['了解', ['liaojie', 'lj']], ['地方', ['difang', 'df']], ['落地', ['luodi', 'ld']], ['好了', ['haole', 'hl']],
      ['明了', ['mingliao', 'ml']], ['点击', ['dianji', 'dj']], ['垃圾', ['laji', 'lj']], ['剔除', ['tichu', 'tc']],
      ['数据帧', ['shujuzhen', 'shujuzheng', 'sjz']], ['嗯好', ['enhao', 'eh']], ['工作流', ['gongzuoliu', 'gzl']],
      ['重命名', ['chongmingming', 'zhongmingming', 'cmm', 'zmm']],
    ] as Array<[string, string[]]>) {
      for (const q of queries) assert.ok(matchChinesePinyin(word, q) !== null, `${q} -> ${word}`)
    }
    for (const [ch, expected] of [['失', 'shi'], ['加', 'jia'], ['击', 'ji'], ['圾', 'ji'], ['哒', 'da'], ['剔', 'ti'], ['嗯', 'en']] as const) {
      assert.ok(getCharPinyins(ch).includes(expected))
    }
    assert.deepEqual([getCharPinyins('地').slice(0, 2), getCharPinyins('了').slice(0, 2)], [['di', 'de'], ['le', 'liao']])
    const seenChars = new Set<string>()
    for (const bundle of [modalsMessages, commonMessages, conversationMessages, shellMessages]) {
      for (const entry of Object.values(bundle)) {
        const zh = (entry as { 'zh-CN'?: string })['zh-CN']
        if (typeof zh === 'string') for (const m of zh.matchAll(/[\u4e00-\u9fff]/g)) seenChars.add(m[0])
      }
    }
    assert.ok(seenChars.size > 300)
    for (const ch of seenChars) assert.ok(getCharPinyins(ch).length > 0, `missing pinyin for ${ch}`)

    // Workspace files: unfiltered snapshots require query match, joint search + contextOnly isolation
    const wsConvs = [makeConv(1, { title: '失败处理记录', cwd: '/repo' }), makeConv(2, { title: '工具调用记录', cwd: '/other' })]
    const fileItems = buildAsyncWorkspaceFileItems([
      { id: 'AGENTS.md', label: 'AGENTS.md', conversationId: 1, serverQuery: '' },
      { id: 'README.md', label: 'README.md', conversationId: 1, serverQuery: '' },
      { id: 'docs/失败处理指南.md', label: '失败处理指南.md', conversationId: 1, serverQuery: '' },
      { id: 'docs/工具调用.md', label: '工具调用.md', conversationId: 1, serverQuery: '' },
      { id: 'src/server-result.ts', label: 'server-result.ts', conversationId: 1, serverQuery: 'shibai' },
      { id: 'packages/web/src/omnibox/matcher.ts', label: 'matcher.ts', icon: 'file-code', conversationId: 1, serverQuery: 'matcher' },
    ], wsConvs[0], tZh)
    const convSurf = { kind: 'conversation' as const, conversationId: 1, profileId: 'coder' }
    const idsFor = (query: string) => viewFor({ query, activeSurface: convSurf, asyncFileItems: fileItems, conversationItems: buildLocalConversationItems(wsConvs, tZh) }).rows.map((r) => r.id)
    for (const [q, cid, path] of [['shibai', 1, 'docs/失败处理指南.md'], ['gongju', 2, 'docs/工具调用.md'], ['gjdy', 2, 'docs/工具调用.md']] as const) {
      const ids = idsFor(q)
      assert.ok(!ids.includes('workspace-file:1:AGENTS.md') && !ids.includes('workspace-file:1:README.md') && ids.includes(`conv:${cid}`) && ids.includes(`workspace-file:1:${path}`))
    }
    assert.deepEqual([idsFor('shibai').includes('workspace-file:1:src/server-result.ts'), idsFor('shibaix').includes('workspace-file:1:src/server-result.ts')], [true, false])
    assert.equal(viewFor({ query: 'matcher', activeSurface: { kind: 'overview' }, contextOnly: true, asyncFileItems: fileItems }).rows.some((r) => r.id.startsWith('workspace-file:1:')), false)

    // resolveWorkspaceFileSearchProviders discovery without plugin-ID hardcoding
    const mkAct = (pluginId: string, id: string, idempotent: boolean): ActionManifest => ({
      id, pluginId, description: id, visibility: 'public', idempotent,
      inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } }, outputSchema: { type: 'object' },
    })
    assert.deepEqual(
      resolveWorkspaceFileSearchProviders({
        activeConversation: makeConv(1, { profileId: 'coder', nodeId: 'local' }),
        plugins: [makeBasePlugin({ id: 'custom:indexer', enabled: true }), makeBasePlugin({ id: 'custom:disabled', enabled: false })],
        actions: [mkAct('custom:indexer', 'search_files', true), mkAct('custom:disabled', 'search_files', true), mkAct('custom:indexer', 'mutating_action', false)],
        composerCompleters: [
          { pluginId: 'custom:indexer', spec: { id: 'ws', label: 'Files', trigger: '@', priority: 60, purpose: 'workspace-files', source: { kind: 'action', actionId: 'search_files' } } },
          { pluginId: 'custom:indexer', spec: { id: 'np', label: 'Other', trigger: '@', source: { kind: 'action', actionId: 'search_files' } } },
          { pluginId: 'custom:indexer', spec: { id: 'oos', label: 'Scoped', trigger: '@', scope: { profileIds: ['other'] }, purpose: 'workspace-files', source: { kind: 'action', actionId: 'search_files' } } },
          { pluginId: 'custom:indexer', spec: { id: 'mut', label: 'Bad', trigger: '@', purpose: 'workspace-files', source: { kind: 'action', actionId: 'mutating_action' } } },
          { pluginId: 'custom:disabled', spec: { id: 'dis', label: 'Dis', trigger: '@', purpose: 'workspace-files', source: { kind: 'action', actionId: 'search_files' } } },
        ],
      }),
      [{ pluginId: 'custom:indexer', actionId: 'search_files', priority: 60 }],
    )

    // fetchWorkspaceFilePreviewHead cancels oversized & binary streams
    let pulled = 0
    let cancelled = false
    const restore = stubFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('big.ts')) {
        return new Response(new ReadableStream<Uint8Array>({
          pull(ctrl) { if (++pulled > 10) { ctrl.close(); return } const c = new Uint8Array(32 * 1024); c.fill(65); ctrl.enqueue(c) },
          cancel() { cancelled = true },
        }), { status: 200, headers: { 'Content-Type': 'text/plain', 'Content-Length': String(320 * 1024) } })
      }
      return new Response(new ReadableStream<Uint8Array>({ pull() { pulled++ }, cancel() { cancelled = true } }), { status: 200, headers: { 'Content-Type': 'image/png', 'Content-Length': '524288' } })
    })
    try {
      const big = await fetchWorkspaceFilePreviewHead(1, 'big.ts')
      assert.equal(big.status, 'ready')
      if (big.status === 'ready') assert.deepEqual([big.truncated, big.text.length], [true, OMNIBOX_PREVIEW_MAX_FILE_BYTES])
      assert.ok(cancelled && pulled <= 3)

      pulled = 0; cancelled = false
      assert.deepEqual(await fetchWorkspaceFilePreviewHead(1, 'pic.png'), { status: 'binary', size: 524288 })
      assert.ok(cancelled && pulled <= 1)
    } finally {
      restore()
    }
  })
})
