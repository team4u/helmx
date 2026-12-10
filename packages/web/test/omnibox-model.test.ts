/**
 * Pure unit tests for the context-aware, domain-autonomous Helmx Omnibox engine (zero DOM):
 * - Query prefix parsing (`>` / `#`, `#id` pin, never hijacking `:` or `@`)
 * - Surface protocol resolution (`resolveOmniboxSurfaceContext`, `isSurfaceSuggestEligible`)
 * - Bilingual matching, acronym & fuzzy scoring, accurate UTF-16 highlight spans
 * - Bounded localStorage frecency LRU (max 32, zero sensitive text)
 * - Autonomous 8-domain contributor assembly (`OMNIBOX_DOMAIN_MODULES`, `collectOmniboxDomainCatalog`)
 * - Context affinity scoring (`primary +60`, `domain +30`, never overpowering Tier 0 Top Hit)
 * - `surface-context` promotion, deduplication, `sectionOrder`, `contextOnly` filtering, and empty-state curation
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
import type { StorageReader, StorageRemover, StorageWriter } from '../src/lib/storage.js'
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
  resolveTitleHighlightSegments,
} from '../src/omnibox/matcher.js'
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
  CONTEXT_ONLY_ASYNC_LIMIT,
  CONTEXT_ONLY_SYNC_LIMIT,
  DEDICATED_SCOPE_SYNC_LIMIT,
  EXPANDED_SCOPE_SYNC_LIMIT,
} from '../src/omnibox/ranker.js'
import {
  isSurfaceSuggestEligible,
  resolveOmniboxSurfaceContext,
} from '../src/omnibox/surface-protocol.js'
import type { OmniboxItem } from '../src/omnibox/types.js'

const tEn = createWebTranslator('en')
const tZh = createWebTranslator('zh-CN')

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Topic ${id}`,
    profileId: 'coder',
    tags: [],
    ownedBy: 'human',
    nodeId: 'local',
    cwd: '/work',
    model: 'faux/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id * 1000,
    updatedAt: id * 1000,
    ...overrides,
  }
}

function makeEmptyGroupedUi(overrides: Partial<GroupedUiSpecs> = {}): GroupedUiSpecs {
  return {
    sidebarItems: [],
    screens: [],
    timelineRenderers: [],
    markdownCodeBlocks: [],
    toolViews: [],
    composerCompleters: [],
    workbenchPanels: [],
    commands: [],
    settingsPanels: [],
    pluginSlots: [],
    ...overrides,
  }
}

interface MakeDomainCtxOptions {
  activeTarget?: ResolvedTarget
  activeConversation?: ConversationSummary
  conversations?: ReadonlyArray<ConversationSummary>
  profiles?: ReadonlyArray<Profile>
  templates?: ReadonlyArray<PromptTemplate>
  plugins?: ReadonlyArray<PluginSummary>
  enabledPluginIds?: ReadonlySet<string>
  providers?: ReadonlyArray<ProviderConfig>
  credentials?: ReadonlyArray<CredentialSummary>
  models?: ReadonlyArray<ModelDescriptor>
  skills?: ReadonlyArray<SkillSummary>
  nodes?: ReadonlyArray<NodeInfo>
  actions?: ReadonlyArray<ActionManifest>
  pluginConfigCatalog?: ReadonlyArray<PluginConfigCatalogEntry>
  groupedUi?: Partial<GroupedUiSpecs>
  scopedPluginCommands?: ReadonlyArray<QualifiedCommand>
  locale?: HelmxLocale
  sidebarCollapsed?: boolean
  themePreference?: 'system' | 'light' | 'dark'
  localePref?: 'auto' | HelmxLocale
  quietNotifyEnabled?: boolean
  workbenchOpen?: boolean
  rightOpen?: boolean
  workspaceTabs?: OmniboxDomainBuildContext['workspaceTabs']
  primaryTarget?: ResolvedTarget
}

function makeDomainCtx(opts: MakeDomainCtxOptions = {}): OmniboxDomainBuildContext {
  const locale = opts.locale ?? 'en'
  const t = locale === 'zh-CN' ? tZh : tEn
  const conversations = opts.conversations ?? []
  const activeTarget: ResolvedTarget = opts.activeTarget ?? { kind: 'overview' }
  const activeConversation =
    opts.activeConversation ??
    (activeTarget.kind === 'conversation'
      ? conversations.find((c) => c.id === activeTarget.conversationId)
      : undefined)
  const plugins = opts.plugins ?? []
  const enabledPluginIds =
    opts.enabledPluginIds ?? new Set(plugins.filter((p) => p.enabled).map((p) => p.id))
  const groupedUi = makeEmptyGroupedUi(opts.groupedUi)

  return {
    activeTarget,
    activePanel: 'primary',
    activeSurface: resolveOmniboxSurfaceContext(activeTarget, activeConversation),
    activeConversation,
    workbenchOpen: opts.workbenchOpen ?? false,
    rightOpen: opts.rightOpen ?? false,
    sidebarCollapsed: opts.sidebarCollapsed ?? false,
    themePreference: opts.themePreference ?? 'system',
    localePref: opts.localePref ?? 'auto',
    quietNotifyEnabled: opts.quietNotifyEnabled ?? false,
    conversations,
    background: new Map(),
    profiles: opts.profiles ?? [],
    templates: opts.templates ?? [],
    providers: opts.providers ?? [],
    credentials: opts.credentials ?? [],
    models: opts.models ?? [],
    skills: opts.skills ?? [],
    nodes: opts.nodes ?? [],
    plugins,
    enabledPluginIds,
    actions: opts.actions ?? [],
    pluginConfigCatalog: opts.pluginConfigCatalog ?? [],
    groupedUi,
    scopedPluginCommands: opts.scopedPluginCommands ?? groupedUi.commands,
    ...(opts.workspaceTabs !== undefined ? { workspaceTabs: opts.workspaceTabs } : {}),
    ...(opts.primaryTarget !== undefined ? { primaryTarget: opts.primaryTarget } : {}),
    locale,
    t,
    setWorkbenchOpen: () => {},
    closeRightStage: () => {},
    onInvokePluginCommand: () => {},
    openTargetRaw: () => {},
    openShortcuts: () => {},
    toggleTheme: () => {},
    setLocale: () => {},
    setQuietNotify: async () => {},
  }
}

type MemoryStorage = StorageReader & StorageWriter & StorageRemover & { store: Map<string, string> }

function makeMemoryStorage(): MemoryStorage {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
  }
}

describe('omnibox-model', () => {
  test('prefix parsing honors > and # ONLY and never hijacks : or @', () => {
    const cmd = parseOmniboxQuery('> theme dark', 'all')
    assert.equal(cmd.prefixMode, '>')
    assert.equal(cmd.effectiveScope, 'commands')
    assert.equal(cmd.searchText, 'theme dark')

    const conv = parseOmniboxQuery('# deploy', 'all')
    assert.equal(conv.prefixMode, '#')
    assert.equal(conv.effectiveScope, 'conversations')
    assert.equal(conv.searchText, 'deploy')
    assert.equal(conv.exactConversationId, null)

    const exactId = parseOmniboxQuery('#42', 'all')
    assert.equal(exactId.prefixMode, '#')
    assert.equal(exactId.effectiveScope, 'conversations')
    assert.equal(exactId.exactConversationId, 42)
    assert.equal(exactId.searchText, '42')

    const colonQuery = parseOmniboxQuery('builtin:workflow', 'all')
    assert.equal(colonQuery.prefixMode, null)
    assert.equal(colonQuery.effectiveScope, 'all')
    assert.equal(colonQuery.searchText, 'builtin:workflow')

    const atQuery = parseOmniboxQuery('@gpu-1', 'all')
    assert.equal(atQuery.prefixMode, null)
    assert.equal(atQuery.effectiveScope, 'all')
    assert.equal(atQuery.searchText, '@gpu-1')
  })

  test('scope cycling and 6-layer Escape action (including clear-context-only) cover all states', () => {
    assert.equal(resolveNextOmniboxScope('all', 1), 'tabs')
    assert.equal(resolveNextOmniboxScope('tabs', 1), 'conversations')
    assert.equal(resolveNextOmniboxScope('conversations', 1), 'pages')
    assert.equal(resolveNextOmniboxScope('pages', 1), 'commands')
    assert.equal(resolveNextOmniboxScope('commands', 1), 'all')
    assert.equal(resolveNextOmniboxScope('all', -1), 'commands')
    assert.equal(resolveNextOmniboxScope('commands', -1), 'pages')

    assert.equal(
      resolveOmniboxEscapeAction({ isComposing: true, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }),
      'ignore-ime',
    )
    assert.equal(
      resolveOmniboxEscapeAction({ isComposing: false, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }),
      'close-preview',
    )
    assert.equal(
      resolveOmniboxEscapeAction({ isComposing: false, hasPreview: false, query: 'x', contextOnly: true, scope: 'pages' }),
      'clear-query',
    )
    assert.equal(
      resolveOmniboxEscapeAction({ isComposing: false, hasPreview: false, query: '', contextOnly: true, scope: 'pages' }),
      'clear-context-only',
    )
    assert.equal(
      resolveOmniboxEscapeAction({ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'pages' }),
      'reset-scope',
    )
    assert.equal(
      resolveOmniboxEscapeAction({ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'all' }),
      'close-modal',
    )
  })

  test('resolveOmniboxSurfaceContext maps all 9 targets, sanitizes params, and gates suggest eligibility', () => {
    const convSurf = resolveOmniboxSurfaceContext(
      { kind: 'conversation', conversationId: 12 },
      makeConv(12, { profileId: 'coder' }),
    )
    assert.deepEqual(convSurf, { kind: 'conversation', conversationId: 12, profileId: 'coder' })
    assert.equal(isSurfaceSuggestEligible(convSurf), false)

    const agentSurf = resolveOmniboxSurfaceContext({ kind: 'agent', profileId: 'writer', nodeId: 'gpu-1' })
    assert.deepEqual(agentSurf, { kind: 'agent', profileId: 'writer', params: { nodeId: 'gpu-1' } })
    assert.equal(isSurfaceSuggestEligible(agentSurf), false)

    const screenSurf = resolveOmniboxSurfaceContext({
      kind: 'screen',
      pluginId: 'ext:notes',
      screenId: 'library',
      params: { folder: 'work', __proto__: 'bad', empty: '' } as Record<string, string>,
    })
    assert.deepEqual(screenSurf, {
      kind: 'screen',
      pluginId: 'ext:notes',
      screenId: 'library',
      params: { folder: 'work' },
    })
    assert.equal(isSurfaceSuggestEligible(screenSurf), true)

    assert.deepEqual(
      resolveOmniboxSurfaceContext({ kind: 'models', providerId: 'anthropic', tab: 'providers' }),
      { kind: 'models', entityId: 'anthropic', params: { tab: 'providers' } },
    )
    // Control chars & oversized crafted hash fields must be sanitized out so kernel never 400s
    assert.deepEqual(
      resolveOmniboxSurfaceContext({
        kind: 'screen',
        pluginId: 'bad\nplugin',
        screenId: 'x'.repeat(257),
        params: {
          ok: 'clean',
          'bad\tkey': 'val',
          badVal: 'line1\r\nline2',
          ctrlVal: 'nul\x00byte',
        },
      }),
      {
        kind: 'screen',
        params: { ok: 'clean' },
      },
    )
    assert.deepEqual(
      resolveOmniboxSurfaceContext({
        kind: 'models',
        providerId: 'bad\x7fprovider',
      }),
      { kind: 'models' },
    )
    assert.deepEqual(
      resolveOmniboxSurfaceContext({
        kind: 'agent',
        profileId: 'p'.repeat(129),
      }),
      { kind: 'agent' },
    )
    assert.equal(isSurfaceSuggestEligible({ kind: 'models' }), true)
    assert.equal(isSurfaceSuggestEligible({ kind: 'nodes' }), true)
    assert.equal(isSurfaceSuggestEligible({ kind: 'plugins' }), true)
    assert.equal(isSurfaceSuggestEligible({ kind: 'overview' }), false)
    assert.equal(isSurfaceSuggestEligible({ kind: 'profiles' }), false)
    assert.equal(isSurfaceSuggestEligible({ kind: 'skills' }), false)
  })

  test('bilingual matching, acronym scoring (pf / md), and honest snippet highlights', () => {
    const plugins: PluginSummary[] = [
      {
        id: 'builtin:port-forward',
        name: { en: 'Port Forward', 'zh-CN': '端口转发' },
        version: '0.1.0',
        enabled: true,
        hooks: [],
        actions: [],
        tools: [],
      },
    ]
    const screens: GroupedUiSpecs['screens'] = [
      {
        pluginId: 'builtin:port-forward',
        spec: {
          id: 'tunnels',
          label: { en: 'Port Forward', 'zh-CN': '端口转发' },
          description: { en: 'Manage TCP tunnels', 'zh-CN': '管理 TCP 端口映射' },
          keywords: ['tunnel', 'tcp'],
        },
      },
    ]

    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        plugins,
        enabledPluginIds: new Set(['builtin:port-forward']),
        groupedUi: { screens },
      }),
    )

    // Acronym `pf` matches Port Forward with exact character highlights on P and F
    const pfView = buildOmniboxView({
      query: 'pf',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems: catalog.pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    const pfHit = pfView.rows.find((row) => row.id === 'view:builtin:port-forward/tunnels')
    assert.ok(pfHit !== undefined, 'pf acronym must match Port Forward screen')
    const pfSegs = resolveTitleHighlightSegments(pfHit.title, pfHit.titleHighlights, 'pf')
    assert.deepEqual(
      pfSegs.filter((s) => s.highlighted).map((s) => s.text),
      ['P', 'F'],
    )

    // Bilingual query: Chinese query under English UI locale still finds Port Forward
    const zhUnderEn = buildOmniboxView({
      query: '端口转发',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems: catalog.pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.ok(zhUnderEn.rows.some((row) => row.id === 'view:builtin:port-forward/tunnels'))

    // Acronym `md` matches Models Defaults (`models/defaults`)
    const mdView = buildOmniboxView({
      query: 'md',
      scope: 'pages',
      contextItems: [],
      recentConversationItems: [],
      pageItems: catalog.pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.ok(mdView.rows.some((row) => row.id === 'builtin:open-models-defaults'))

    // Honest backend snippet highlights: empty array [] must NEVER fabricate highlights
    assert.deepEqual(resolveSnippetHighlightSegments('Title match only', [], 'title'), [
      { text: 'Title match only', highlighted: false },
    ])
    assert.deepEqual(resolveSnippetHighlightSegments('Deploy alpha now', [{ start: 7, end: 12 }], 'alpha'), [
      { text: 'Deploy ', highlighted: false },
      { text: 'alpha', highlighted: true },
      { text: ' now', highlighted: false },
    ])
  })

  test('frecency bounded LRU caps at 32 entries, stores only id/count/lastUsedAt, and boosts ranking', () => {
    const storage = makeMemoryStorage()
    let entries = loadFrecencyEntries(storage)
    assert.deepEqual(entries, [])

    const DAY_MS = 24 * 60 * 60 * 1000
    for (let i = 1; i <= 40; i += 1) {
      entries = recordFrecencyUse(entries, `item:${i}`, i * DAY_MS, storage)
    }
    assert.equal(entries.length, MAX_OMNIBOX_FRECENCY_ENTRIES)
    assert.equal(entries[0]?.id, 'item:40')
    assert.equal(entries.some((e) => e.id === 'item:1'), false)

    // Stored JSON contains ONLY { id, count, lastUsedAt } — zero titles or query text
    const raw = JSON.parse(storage.store.get(OMNIBOX_FRECENCY_STORAGE_KEY) ?? '[]') as Array<Record<string, unknown>>
    assert.equal(raw.length, MAX_OMNIBOX_FRECENCY_ENTRIES)
    for (const row of raw) {
      assert.deepEqual(Object.keys(row).sort(), ['count', 'id', 'lastUsedAt'])
    }

    // Reload round-trip and ranking bonus (newer entry decays less than 31-day-older entry)
    const reloaded = loadFrecencyEntries(storage)
    assert.equal(reloaded.length, MAX_OMNIBOX_FRECENCY_ENTRIES)
    assert.ok(
      computeFrecencyBonus(reloaded[0], 40 * DAY_MS) >
        computeFrecencyBonus(reloaded[reloaded.length - 1], 40 * DAY_MS),
    )
  })

  test('all 8 autonomous domain modules assemble 0ms sources cleanly (centers, dedup, providers, skills, nodes, plugins, workbench, templates)', () => {
    assert.deepEqual(
      OMNIBOX_DOMAIN_MODULES.map((m) => m.id),
      ['conversation', 'overview', 'profiles', 'models', 'skills', 'nodes', 'plugins', 'shell'],
    )

    const profiles: Profile[] = [{ id: 'coder', name: 'Coder', model: 'anthropic/claude-sonnet-4' }]
    const plugins: PluginSummary[] = [
      {
        id: 'builtin:workflow',
        name: { en: 'Workflow', 'zh-CN': '工作流' },
        version: '0.1.0',
        enabled: true,
        hooks: [],
        actions: [],
        tools: [],
      },
      {
        id: 'builtin:memory',
        name: { en: 'Memory', 'zh-CN': '记忆' },
        version: '0.1.0',
        enabled: false,
        hooks: [],
        actions: [],
        tools: [],
      },
    ]
    const screens: GroupedUiSpecs['screens'] = [
      {
        pluginId: 'builtin:workflow',
        spec: {
          id: 'runs',
          label: { en: 'Workflow Runs', 'zh-CN': '工作流运行' },
          description: { en: 'Inspect workflow runs', 'zh-CN': '查看工作流运行状态' },
          keywords: ['pipeline', 'dag'],
        },
      },
    ]
    const settingsPanels: GroupedUiSpecs['settingsPanels'] = [
      {
        pluginId: 'builtin:memory',
        spec: {
          id: 'index-stats',
          label: { en: 'Memory Index Stats', 'zh-CN': '记忆索引统计' },
          description: { en: 'Inspect vector index health', 'zh-CN': '查看记忆向量索引状态' },
          keywords: ['fts', 'embeddings'],
        },
      },
    ]
    const pluginConfigCatalog: PluginConfigCatalogEntry[] = [
      {
        pluginId: 'builtin:memory',
        pluginName: { en: 'Memory', 'zh-CN': '记忆' },
        enabled: false,
        fields: [
          {
            key: 'retentionDays',
            type: 'number',
            secret: false,
            required: false,
            label: { en: 'Retention Days', 'zh-CN': '保留天数' },
            description: { en: 'Days to keep daily memory notes', 'zh-CN': '每日记忆保留天数' },
          },
        ],
      },
    ]
    const providers: ProviderConfig[] = [
      {
        id: 'my-gateway',
        label: 'My Gateway',
        baseUrl: 'https://gw.example.com/v1',
        protocol: 'openai',
        models: ['claude-3-7-sonnet'],
        enabled: true,
      },
    ]
    const models: ModelDescriptor[] = [
      {
        id: 'my-gateway/claude-3-7-sonnet',
        provider: 'my-gateway',
        modelId: 'claude-3-7-sonnet',
        label: 'Claude 3.7 Sonnet',
        available: true,
        thinkingLevels: [],
      },
    ]
    const skills: SkillSummary[] = [
      {
        id: 'deploy-runbook',
        name: 'Deploy Runbook',
        description: 'Production rollout checklist',
        source: 'data',
        references: [],
      },
    ]
    const nodes: NodeInfo[] = [
      { id: 'gpu-1', hostname: 'gpu-box', platform: 'linux', kind: 'byom', online: false },
    ]
    const actions: ActionManifest[] = [
      {
        pluginId: 'core:host',
        id: 'info',
        description: 'Inspect hub status',
        inputSchema: {},
        outputSchema: {},
      },
    ]
    const activeConv = makeConv(7)
    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'conversation', conversationId: 7 },
        activeConversation: activeConv,
        conversations: [activeConv],
        profiles,
        plugins,
        enabledPluginIds: new Set(['builtin:workflow']),
        providers,
        models,
        skills,
        nodes,
        actions,
        pluginConfigCatalog,
        sidebarCollapsed: true,
        quietNotifyEnabled: true,
        groupedUi: {
          screens,
          settingsPanels,
          workbenchPanels: [
            { pluginId: 'builtin:changes', spec: { id: 'diff', label: { en: 'Changes', 'zh-CN': '变更' } } },
          ],
          commands: [
            {
              pluginId: 'builtin:workflow',
              spec: {
                id: 'open-runs',
                title: { en: 'Jump to Workflow Runs', 'zh-CN': '打开工作流运行' },
                target: 'screen:builtin:workflow/runs?tab=active',
              },
            },
          ],
        },
      }),
    )

    const { pageItems, commandItems } = catalog

    // 1) Overview archived + models defaults + plugins core present
    assert.ok(pageItems.some((i) => i.id === 'builtin:overview-archived'))
    const defaultsItem = pageItems.find((i) => i.id === 'builtin:open-models-defaults')
    assert.ok(defaultsItem?.intent.type === 'navigate' && defaultsItem.intent.focusAnchor === 'models:defaults')
    assert.ok(pageItems.some((i) => i.id === 'builtin:open-plugins-core'))

    // 2) Single-entity dedup on Profile: All scope primary = agent standby, secondary = profile settings;
    //    Pages scope or setting intent swaps primary to profile settings!
    const coderAll = buildOmniboxView({
      query: 'coder',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    }).rows.find((r) => r.id === 'profile:coder')
    assert.ok(coderAll !== undefined)
    assert.deepEqual(coderAll.intent, { type: 'navigate', target: { kind: 'agent', profileId: 'coder' } })
    assert.deepEqual(coderAll.secondaryAction?.intent, {
      type: 'navigate',
      target: { kind: 'profiles', profileId: 'coder' },
    })

    const coderPages = buildOmniboxView({
      query: 'coder',
      scope: 'pages',
      contextItems: [],
      recentConversationItems: [],
      pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    }).rows.find((r) => r.id === 'profile:coder')
    assert.deepEqual(coderPages?.intent, { type: 'navigate', target: { kind: 'profiles', profileId: 'coder' } })
    assert.deepEqual(coderPages?.secondaryAction?.intent, {
      type: 'navigate',
      target: { kind: 'agent', profileId: 'coder' },
    })

    const coderSettingQuery = buildOmniboxView({
      query: 'coder settings',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    }).rows.find((r) => r.id === 'profile:coder')
    assert.deepEqual(coderSettingQuery?.intent, {
      type: 'navigate',
      target: { kind: 'profiles', profileId: 'coder' },
    })

    // 3) Single-entity dedup on screen-bearing plugin
    assert.equal(pageItems.some((i) => i.id === 'plugin-detail:builtin:workflow'), false)
    const wfRow = pageItems.find((i) => i.id === 'view:builtin:workflow/runs')
    assert.deepEqual(wfRow?.secondaryAction?.intent, {
      type: 'navigate',
      target: { kind: 'plugins', pluginId: 'builtin:workflow' },
    })

    // 4) Non-screen disabled plugin carries Disabled badge
    const memRow = pageItems.find((i) => i.id === 'plugin-detail:builtin:memory')
    assert.equal(memRow?.statusBadge?.label, 'Disabled')

    // 5) Provider reverse model search enriches subtitle with matched model
    const providerView = buildOmniboxView({
      query: 'claude-3-7',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
      formatMatchedModelSubtitle: (modelName, sub) => `Model: ${modelName}${sub ? ` · ${sub}` : ''}`,
    })
    const gwHit = providerView.rows.find((r) => r.id === 'provider:my-gateway')
    assert.ok(gwHit !== undefined)
    assert.ok(gwHit.subtitle?.includes('Model: Claude 3.7 Sonnet'))

    // 6) Skill, offline Node, core:* action, settingsPanel focusAnchor, pluginConfigCatalog focusAnchor
    assert.ok(pageItems.some((i) => i.id === 'skill:deploy-runbook'))
    assert.equal(pageItems.find((i) => i.id === 'node:gpu-1')?.statusBadge?.label, 'Offline')
    assert.ok(pageItems.some((i) => i.id === 'core-action:core:host/info'))
    assert.deepEqual(pageItems.find((i) => i.id === 'settings-panel:builtin:memory/index-stats')?.intent, {
      type: 'navigate',
      target: { kind: 'plugins', pluginId: 'builtin:memory' },
      focusAnchor: 'panel:builtin:memory/index-stats',
    })
    assert.deepEqual(pageItems.find((i) => i.id === 'plugin-config:builtin:memory/retentionDays')?.intent, {
      type: 'navigate',
      target: { kind: 'plugins', pluginId: 'builtin:memory' },
      focusAnchor: 'config:builtin:memory/retentionDays',
    })

    // 7) Workbench panels scoped to active conversation + plugin command `target` navigation + shell utilities
    const wbItems = commandItems.filter((c) => c.id.startsWith('workbench:'))
    assert.deepEqual(
      wbItems.map((i) => i.intent),
      [
        { type: 'workbench', tab: 'artifacts', conversationId: 7 },
        { type: 'workbench', tab: 'plugin:builtin:changes/diff', conversationId: 7 },
      ],
    )
    const noConvCatalog = collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'overview' } }))
    assert.equal(noConvCatalog.commandItems.some((c) => c.id.startsWith('workbench:')), false)

    const targetCmd = commandItems.find((c) => c.id === 'plugin:builtin:workflow/open-runs')
    assert.deepEqual(targetCmd?.intent, {
      type: 'navigate',
      target: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs', params: { tab: 'active' } },
    })
    assert.equal(commandItems.find((c) => c.id === 'builtin:toggle-sidebar')?.statusBadge?.label, 'Collapsed')
    assert.equal(commandItems.find((c) => c.id === 'builtin:toggle-quiet-notify')?.statusBadge?.label, 'On')
    assert.ok(commandItems.some((c) => c.id === 'builtin:create-profile'))
    assert.ok(commandItems.some((c) => c.id === 'builtin:create-model-gateway'))
    assert.ok(commandItems.some((c) => c.id === 'builtin:create-node'))
  })

  test('anti-chaos ranking: empty state is curated, non-empty All enforces Top-K quotas & Sync-Upper / Async-Lower isolation', () => {
    const manyPages: OmniboxItem[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `skill:deploy-${idx}`,
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: `Deploy Skill ${idx}`,
      emptyStateVisible: false,
      recentEligible: true,
      searchTerms: { primary: [`Deploy Skill ${idx}`], aliases: ['deploy'] },
      intent: { type: 'navigate', target: { kind: 'skills', skillId: `deploy-${idx}` } },
    }))
    const visiblePage: OmniboxItem = {
      id: 'builtin:open-overview',
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: 'Open conversation overview',
      emptyStateVisible: true,
      recentEligible: true,
      searchTerms: { primary: ['Open conversation overview'] },
      intent: { type: 'navigate', target: { kind: 'overview' } },
    }
    const convs = Array.from({ length: 8 }, (_, idx) => makeConv(idx + 1, { title: `Deploy chat ${idx + 1}` }))
    const recentConvs = buildRecentConversationItems(convs, undefined, new Map(), tEn)
    const localConvs = buildLocalConversationItems(convs, tEn)

    const overviewCatalog = collectOmniboxDomainCatalog(
      makeDomainCtx({ activeTarget: { kind: 'overview' }, conversations: convs }),
    )

    // 1) Empty state NEVER dumps the 12 hidden skills, but recalls recent visited page via frecency!
    const emptyView = buildOmniboxView({
      query: '',
      scope: 'all',
      contextItems: overviewCatalog.contextItems,
      recentConversationItems: recentConvs,
      pageItems: [visiblePage, ...manyPages],
      commandItems: [],
      conversationItems: localConvs,
      asyncPluginItems: [],
      asyncMessageItems: [],
      frecencyEntries: [{ id: 'skill:deploy-3', count: 2, lastUsedAt: 9999 }],
    })
    assert.deepEqual(
      emptyView.sections.map((s) => s.key),
      ['context', 'recent', 'quick'],
    )
    assert.ok(
      emptyView.sections[1]!.items.some((i) => i.id === 'skill:deploy-3'),
      'recent section recalls recently visited setting/skill via frecency',
    )
    assert.equal(
      emptyView.rows.filter((r) => r.id.startsWith('skill:deploy-')).length,
      1,
      'empty state must never dump all hidden skills',
    )

    // 2) Non-empty All scope enforces Top-K quotas + View-All metadata + Sync-Upper / Async-Lower order
    const pluginHits: OmniboxPluginHit[] = Array.from({ length: 6 }, (_, idx) => ({
      id: `builtin:workflow/run-${idx}`,
      pluginId: 'builtin:workflow',
      itemId: `run-${idx}`,
      kind: 'resource',
      title: { en: `Deploy Run ${idx}`, 'zh-CN': `部署运行 ${idx}` },
      target: `screen:builtin:workflow/runs?runId=run-${idx}`,
      score: 90 - idx,
    }))
    // Invalid target must be dropped cleanly
    pluginHits.push({
      id: 'builtin:workflow/bad',
      pluginId: 'builtin:workflow',
      itemId: 'bad',
      title: 'Broken target',
      target: 'javascript:alert(1)',
      score: 100,
    })

    const asyncPluginItems = buildAsyncPluginResourceItems(pluginHits, convs, [], 'en')
    assert.equal(asyncPluginItems.length, 6)

    const asyncMessageItems = buildAsyncMessageItems(
      Array.from({ length: 6 }, (_, idx) => ({
        conversationId: 100 + idx,
        entryId: idx + 1,
        title: `Archive ${idx}`,
        snippet: `deploy pipeline log ${idx}`,
      })),
      convs,
      tEn,
    )
    assert.equal(asyncMessageItems[0]?.id, 'msg:100:1')

    const searchView = buildOmniboxView({
      query: 'deploy',
      scope: 'all',
      contextItems: [],
      recentConversationItems: recentConvs,
      pageItems: [visiblePage, ...manyPages],
      commandItems: [],
      conversationItems: localConvs,
      asyncPluginItems,
      asyncMessageItems,
    })

    assert.deepEqual(
      searchView.sections.map((s) => s.key),
      ['pages', 'conversations', 'resources', 'messages'],
    )
    assert.equal(searchView.sections.find((s) => s.key === 'pages')!.items.length, ALL_SCOPE_QUOTAS.pages)
    assert.equal(searchView.sections.find((s) => s.key === 'pages')!.viewAllScope, 'pages')
    assert.equal(searchView.sections.find((s) => s.key === 'conversations')!.items.length, ALL_SCOPE_QUOTAS.conversations)
    assert.equal(searchView.sections.find((s) => s.key === 'resources')!.items.length, ALL_SCOPE_QUOTAS.resources)
    assert.equal(searchView.sections.find((s) => s.key === 'messages')!.items.length, ALL_SCOPE_QUOTAS.messages)

    // All sync sections strictly precede async sections
    const firstAsyncIdx = searchView.rows.findIndex((r) => r.isAsync === true)
    const lastSyncIdx = searchView.rows.map((r) => r.isAsync !== true).lastIndexOf(true)
    assert.ok(firstAsyncIdx > lastSyncIdx)

    // 3) `#3` exact pin promotes conversation #3 to Top Hit
    const pinView = buildOmniboxView({
      query: '#3',
      scope: 'all',
      contextItems: [],
      recentConversationItems: recentConvs,
      pageItems: [],
      commandItems: [],
      conversationItems: localConvs,
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(pinView.effectiveScope, 'conversations')
    assert.equal(pinView.rows[0]?.id, 'conv:3')

    // Exact title match in `all` scope promotes Top Hit
    const exactTitleView = buildOmniboxView({
      query: 'Deploy Skill 2',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems: manyPages,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(exactTitleView.sections[0]?.key, 'top-hit')
    assert.equal(exactTitleView.sections[0]?.items[0]?.id, 'skill:deploy-2')
    assert.equal(tZh('modals.omnibox.scope.all'), '全部')
  })

  test('context-aware affinity: bounded boosts never beat Tier 0 Top Hit, surface-context promotes & deduplicates, and sectionOrder adapts per surface', () => {
    assert.equal(computeAffinityBonus('primary'), OMNIBOX_PRIMARY_AFFINITY_BONUS)
    assert.equal(computeAffinityBonus('domain'), OMNIBOX_DOMAIN_AFFINITY_BONUS)
    assert.equal(computeAffinityBonus('none'), 0)

    const plugins: PluginSummary[] = [
      {
        id: 'ext:notes',
        name: { en: 'Notes', 'zh-CN': '笔记' },
        version: '1.0.0',
        enabled: true,
        hooks: [],
        actions: [],
        tools: [],
      },
      {
        id: 'builtin:workflow',
        name: { en: 'Workflow', 'zh-CN': '工作流' },
        version: '1.0.0',
        enabled: true,
        hooks: [],
        actions: [],
        tools: [],
      },
    ]
    const noteCmd: CommandSpec = {
      id: 'new-deploy-note',
      title: { en: 'Create deploy note', 'zh-CN': '新建部署笔记' },
      surfaces: ['screen'],
      screenIds: ['library'],
      actionId: 'createNote',
    }
    const otherScreenCmd: CommandSpec = {
      id: 'settings-only-cmd',
      title: { en: 'Deploy archive cleanup', 'zh-CN': '清理部署归档' },
      surfaces: ['screen'],
      screenIds: ['archive'],
      actionId: 'cleanup',
    }
    const modelsCmd: CommandSpec = {
      id: 'tiers-deploy',
      title: { en: 'Configure deploy tier', 'zh-CN': '配置部署档位' },
      surfaces: ['models'],
      actionId: 'openTier',
    }

    const screenCtx = makeDomainCtx({
      activeTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      plugins,
      skills: [
        { id: 'deploy', name: 'deploy', description: 'Exact skill named deploy', source: 'data', references: [] },
        { id: 'deploy-helper', name: 'Deploy Helper', description: 'Global deploy helper', source: 'data', references: [] },
      ],
      conversations: [makeConv(1, { title: 'Deploy standup' })],
      groupedUi: {
        screens: [
          { pluginId: 'ext:notes', spec: { id: 'library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' } },
          { pluginId: 'ext:notes', spec: { id: 'archive', label: { en: 'Notes Archive', 'zh-CN': '笔记归档' } } },
        ],
        commands: [
          { pluginId: 'ext:notes', spec: noteCmd },
          { pluginId: 'ext:notes', spec: otherScreenCmd },
          { pluginId: 'builtin:workflow', spec: modelsCmd },
        ],
      },
    })
    const screenCatalog = collectOmniboxDomainCatalog(screenCtx)

    // Generic plugin screen surface spec resolves label & icon with zero plugin-ID hardcoding
    assert.equal(screenCatalog.activeSurfaceSpec.label, 'Notes Library')
    assert.equal(screenCatalog.activeSurfaceSpec.icon, 'book-open')
    // Only screenIds: ['library'] command promotes to contextItems (not `archive` or `models`)
    assert.ok(screenCatalog.contextItems.some((item) => item.id === 'plugin:ext:notes/new-deploy-note'))
    assert.equal(screenCatalog.contextItems.some((item) => item.id === 'plugin:ext:notes/settings-only-cmd'), false)
    assert.equal(screenCatalog.contextItems.some((item) => item.id === 'plugin:builtin:workflow/tiers-deploy'), false)

    // Affinity check on commands with surfaces/screenIds/pluginId
    const libCmdItem = screenCatalog.commandItems.find((i) => i.id === 'plugin:ext:notes/new-deploy-note')!
    const archCmdItem = screenCatalog.commandItems.find((i) => i.id === 'plugin:ext:notes/settings-only-cmd')!
    const modCmdItem = screenCatalog.commandItems.find((i) => i.id === 'plugin:builtin:workflow/tiers-deploy')!
    assert.equal(computeItemSurfaceAffinity(libCmdItem, screenCtx.activeSurface), 'primary')
    assert.equal(computeItemSurfaceAffinity(archCmdItem, screenCtx.activeSurface), 'none')
    assert.equal(computeItemSurfaceAffinity(modCmdItem, screenCtx.activeSurface), 'none')
    assert.equal(computeItemSurfaceAffinity(modCmdItem, { kind: 'models' }), 'domain')

    const asyncPluginItems = buildAsyncPluginResourceItems(
      [
        {
          id: 'ext:notes/note-deploy',
          pluginId: 'ext:notes',
          itemId: 'note-deploy',
          kind: 'resource',
          title: 'Deploy Runbook Note',
          target: 'screen:ext:notes/library?note=note-deploy',
          score: 92,
          contextMatch: 'primary',
        },
        {
          id: 'builtin:workflow/wf-deploy',
          pluginId: 'builtin:workflow',
          itemId: 'wf-deploy',
          kind: 'resource',
          title: 'Workflow Deploy Pipeline',
          target: 'screen:builtin:workflow/runs?runId=wf-deploy',
          score: 99,
        },
      ],
      [],
      plugins,
      'en',
    )

    const view = buildOmniboxView({
      query: 'deploy',
      scope: 'all',
      activeSurface: screenCtx.activeSurface,
      activeSurfaceSpec: screenCatalog.activeSurfaceSpec,
      contextItems: screenCatalog.contextItems,
      recentConversationItems: screenCatalog.recentConversationItems,
      pageItems: screenCatalog.pageItems,
      commandItems: screenCatalog.commandItems,
      conversationItems: screenCatalog.conversationItems,
      asyncPluginItems,
      asyncMessageItems: [],
      formatSurfaceSectionTitle: (label) => `In ${label}`,
      formatFilterToSurfaceLabel: (label) => `Filter to ${label}`,
    })

    // 1) Tier 0 exact Top Hit (`skill:deploy`) MUST stay #1 — bounded affinity NEVER overpowers Tier 0!
    assert.equal(view.sections[0]?.key, 'top-hit')
    assert.equal(view.sections[0]?.items[0]?.id, 'skill:deploy')

    // 2) `surface-context` sits right after `top-hit` with title "In Notes Library" & inline filter button,
    //    containing BOTH primary sync command (`plugin:ext:notes/new-deploy-note`) AND primary async hit (`plugin-hit:ext:notes/note-deploy`)!
    const ctxSec = view.sections[1]
    assert.equal(ctxSec?.key, 'surface-context')
    assert.equal(ctxSec?.title, 'In Notes Library')
    assert.equal(ctxSec?.filterToSurfaceAction?.label, 'Filter to Notes Library')
    assert.ok(ctxSec?.items.some((i) => i.id === 'plugin:ext:notes/new-deploy-note'))
    assert.ok(ctxSec?.items.some((i) => i.id === 'plugin-hit:ext:notes/note-deploy'))

    // 3) Zero duplicates across lower sections: promoted items MUST NOT reappear in `commands` or `resources`
    const allRowIds = view.rows.map((r) => r.id)
    assert.equal(new Set(allRowIds).size, allRowIds.length, 'surface-context items must be deduplicated from lower sections')
    const lowerResources = view.sections.find((s) => s.key === 'resources')
    assert.deepEqual(
      lowerResources?.items.map((i) => i.id),
      ['plugin-hit:builtin:workflow/wf-deploy'],
    )

    // 4) Section ordering: Overview prioritizes conversations/messages before pages/resources;
    //    Models center prioritizes pages/resources before conversations/messages!
    const convs = [makeConv(10, { title: 'Alpha thread' })]
    const skillsList: SkillSummary[] = [
      { id: 'alpha-skill', name: 'Alpha skill', description: 'Alpha helper', source: 'data', references: [] },
    ]
    const overviewCtx = makeDomainCtx({ activeTarget: { kind: 'overview' }, conversations: convs, skills: skillsList })
    const overviewCat = collectOmniboxDomainCatalog(overviewCtx)
    const overviewSearch = buildOmniboxView({
      query: 'alpha',
      scope: 'all',
      activeSurface: overviewCtx.activeSurface,
      activeSurfaceSpec: overviewCat.activeSurfaceSpec,
      contextItems: overviewCat.contextItems,
      recentConversationItems: overviewCat.recentConversationItems,
      pageItems: overviewCat.pageItems,
      commandItems: overviewCat.commandItems,
      conversationItems: overviewCat.conversationItems,
      asyncPluginItems: buildAsyncPluginResourceItems(
        [{ id: 'builtin:workflow/alpha', pluginId: 'builtin:workflow', itemId: 'alpha', title: 'Alpha wf', target: 'overview', score: 80 }],
        convs,
        plugins,
        'en',
      ),
      asyncMessageItems: buildAsyncMessageItems(
        [{ conversationId: 99, entryId: 1, title: 'Other', snippet: 'alpha message' }],
        convs,
        tEn,
      ),
    })
    const overviewKeys = overviewSearch.sections.map((s) => s.key)
    assert.ok(overviewKeys.indexOf('conversations') < overviewKeys.indexOf('pages'))
    assert.ok(overviewKeys.indexOf('messages') < overviewKeys.indexOf('resources'))

    const modelsCtx = makeDomainCtx({ activeTarget: { kind: 'models' }, conversations: convs, skills: skillsList })
    const modelsCat = collectOmniboxDomainCatalog(modelsCtx)
    const modelsSearch = buildOmniboxView({
      query: 'alpha',
      scope: 'all',
      activeSurface: modelsCtx.activeSurface,
      activeSurfaceSpec: modelsCat.activeSurfaceSpec,
      contextItems: modelsCat.contextItems,
      recentConversationItems: modelsCat.recentConversationItems,
      pageItems: modelsCat.pageItems,
      commandItems: modelsCat.commandItems,
      conversationItems: modelsCat.conversationItems,
      asyncPluginItems: buildAsyncPluginResourceItems(
        [{ id: 'builtin:workflow/alpha', pluginId: 'builtin:workflow', itemId: 'alpha', title: 'Alpha wf', target: 'overview', score: 80 }],
        convs,
        plugins,
        'en',
      ),
      asyncMessageItems: buildAsyncMessageItems(
        [{ conversationId: 99, entryId: 1, title: 'Other', snippet: 'alpha message' }],
        convs,
        tEn,
      ),
    })
    const modelsKeys = modelsSearch.sections.map((s) => s.key)
    assert.ok(modelsKeys.indexOf('pages') < modelsKeys.indexOf('conversations'))
    assert.ok(modelsKeys.indexOf('resources') < modelsKeys.indexOf('messages'))
  })

  test('contextOnly mode strictly filters to active surface (up to 24 sync + 24 async, honest counts) and > / # prefixes suspend it', () => {
    const conv12 = makeConv(12, { title: 'Release checklist', profileId: 'coder' })
    const conv99 = makeConv(99, { title: 'Release unrelated', profileId: 'writer' })
    const convCtx = makeDomainCtx({
      activeTarget: { kind: 'conversation', conversationId: 12 },
      activeConversation: conv12,
      conversations: [conv12, conv99],
      skills: [{ id: 'release-skill', name: 'Release skill', description: 'Unrelated global skill', source: 'data', references: [] }],
    })
    const convCatalog = collectOmniboxDomainCatalog(convCtx)
    const messages = buildAsyncMessageItems(
      [
        ...Array.from({ length: 26 }, (_, idx) => ({
          conversationId: 12,
          entryId: idx + 1,
          title: 'Release checklist',
          snippet: `release step ${idx + 1}`,
        })),
        { conversationId: 99, entryId: 1, title: 'Release unrelated', snippet: 'release in conv 99' },
      ],
      [conv12, conv99],
      tEn,
      12,
    )

    const scopedView = buildOmniboxView({
      query: 'release',
      scope: 'all',
      contextOnly: true,
      activeSurface: convCtx.activeSurface,
      activeSurfaceSpec: convCatalog.activeSurfaceSpec,
      contextItems: convCatalog.contextItems,
      recentConversationItems: convCatalog.recentConversationItems,
      pageItems: convCatalog.pageItems,
      commandItems: convCatalog.commandItems,
      conversationItems: convCatalog.conversationItems,
      asyncPluginItems: [],
      asyncMessageItems: messages,
    })

    assert.equal(scopedView.effectiveContextOnly, true)
    assert.equal(scopedView.rows.some((r) => r.id === 'skill:release-skill'), false, 'global skill excluded in conversation contextOnly')
    assert.equal(scopedView.rows.some((r) => r.id === 'conv:99'), false, 'other conversation excluded in conversation contextOnly')
    assert.equal(scopedView.rows.some((r) => r.id === 'msg:99:1'), false, 'other conversation message excluded in conversation contextOnly')
    const msgSection = scopedView.sections.find((s) => s.key === 'messages')!
    assert.equal(msgSection.items.length, CONTEXT_ONLY_ASYNC_LIMIT, 'contextOnly caps async messages at 24')
    assert.equal(msgSection.totalCount, msgSection.items.length, 'contextOnly reports honest count with no fake global total')
    assert.equal(msgSection.viewAllScope, undefined)

    // Explicit `>` prefix automatically suspends `contextOnly` cleanly
    const prefixOverride = buildOmniboxView({
      query: '> theme',
      scope: 'all',
      contextOnly: true,
      activeSurface: convCtx.activeSurface,
      activeSurfaceSpec: convCatalog.activeSurfaceSpec,
      contextItems: convCatalog.contextItems,
      recentConversationItems: convCatalog.recentConversationItems,
      pageItems: convCatalog.pageItems,
      commandItems: convCatalog.commandItems,
      conversationItems: convCatalog.conversationItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(prefixOverride.effectiveContextOnly, false)
    assert.equal(prefixOverride.effectiveScope, 'commands')
    assert.ok(prefixOverride.rows.some((r) => r.id === 'builtin:toggle-theme'))

    // Explicit `#` prefix also suspends `contextOnly` cleanly so `#99` finds conversation #99
    const hashOverride = buildOmniboxView({
      query: '#99',
      scope: 'all',
      contextOnly: true,
      activeSurface: convCtx.activeSurface,
      activeSurfaceSpec: convCatalog.activeSurfaceSpec,
      contextItems: convCatalog.contextItems,
      recentConversationItems: convCatalog.recentConversationItems,
      pageItems: convCatalog.pageItems,
      commandItems: convCatalog.commandItems,
      conversationItems: convCatalog.conversationItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(hashOverride.effectiveContextOnly, false)
    assert.equal(hashOverride.effectiveScope, 'conversations')
    assert.equal(hashOverride.rows[0]?.id, 'conv:99')

    // Models center empty-state curation & contextOnly (create gateway + defaults + configured providers; up to 24)
    const manyProviders: ProviderConfig[] = Array.from({ length: 26 }, (_, idx) => ({
      id: `gw-${idx}`,
      label: `Gateway ${idx}`,
      baseUrl: `https://gw-${idx}.example.com/v1`,
      protocol: 'openai',
      models: [],
      enabled: true,
    }))
    const modelsCtx = makeDomainCtx({
      activeTarget: { kind: 'models' },
      providers: manyProviders,
      credentials: [{ id: 'gw-0', configured: true }],
    })
    const modelsCatalog = collectOmniboxDomainCatalog(modelsCtx)
    assert.ok(modelsCatalog.contextItems.some((c) => c.id === 'builtin:create-model-gateway'))
    const modelsEmpty = buildOmniboxView({
      query: '',
      scope: 'all',
      activeSurface: modelsCtx.activeSurface,
      activeSurfaceSpec: modelsCatalog.activeSurfaceSpec,
      contextItems: modelsCatalog.contextItems,
      recentConversationItems: [],
      pageItems: modelsCatalog.pageItems,
      commandItems: modelsCatalog.commandItems,
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(modelsEmpty.sections[0]?.key, 'context')
    assert.equal(modelsEmpty.sections[1]?.key, 'surface-context')
    assert.ok(modelsEmpty.sections[1]!.items.some((i) => i.id === 'builtin:open-models-defaults'))
    assert.ok(modelsEmpty.sections[1]!.items.some((i) => i.id === 'provider:gw-0'))

    const modelsContextOnlyEmpty = buildOmniboxView({
      query: '',
      scope: 'all',
      contextOnly: true,
      activeSurface: modelsCtx.activeSurface,
      activeSurfaceSpec: modelsCatalog.activeSurfaceSpec,
      contextItems: modelsCatalog.contextItems,
      recentConversationItems: [],
      pageItems: modelsCatalog.pageItems,
      commandItems: modelsCatalog.commandItems,
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(modelsContextOnlyEmpty.rows.length, CONTEXT_ONLY_SYNC_LIMIT)
    assert.equal(modelsContextOnlyEmpty.rows.some((r) => r.id === 'builtin:new-conversation'), false, 'global non-models context command excluded in models contextOnly')
    assert.ok(modelsContextOnlyEmpty.rows.some((r) => r.id === 'builtin:create-model-gateway'))
  })

  test('recent conversations prioritize same profile on standby/conversation while keeping urgent attention first', () => {
    const convs = [
      makeConv(1, { title: 'Writer error', profileId: 'writer', status: 'error', updatedAt: 100 }),
      makeConv(2, { title: 'Writer newer idle', profileId: 'writer', status: 'idle', updatedAt: 5000 }),
      makeConv(3, { title: 'Coder older idle', profileId: 'coder', status: 'idle', updatedAt: 2000 }),
      makeConv(4, { title: 'Coder newest idle', profileId: 'coder', status: 'idle', updatedAt: 3000 }),
    ]
    const standbyCtx = makeDomainCtx({
      activeTarget: { kind: 'agent', profileId: 'coder' },
      conversations: convs,
      profiles: [{ id: 'coder', name: 'Coder' }, { id: 'writer', name: 'Writer' }],
    })
    const catalog = collectOmniboxDomainCatalog(standbyCtx)
    assert.deepEqual(
      catalog.recentConversationItems.map((i) => i.id),
      ['conv:1', 'conv:4', 'conv:3', 'conv:2'],
    )
  })

  test('regressions: empty-state frecency dedup, view:* swap only on setting intent, no false View-all, strict #id FTS filter, prompt templates', () => {
    const plugins: PluginSummary[] = [
      {
        id: 'builtin:workflow',
        name: { en: 'Workflow', 'zh-CN': '工作流' },
        version: '0.1.0',
        enabled: true,
        hooks: [],
        actions: [],
        tools: [],
      },
    ]
    const screens: GroupedUiSpecs['screens'] = [
      {
        pluginId: 'builtin:workflow',
        spec: {
          id: 'library',
          label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
          description: { en: 'Browse saved workflows', 'zh-CN': '浏览已保存工作流' },
          keywords: ['workflow', 'pipeline'],
        },
      },
    ]
    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        profiles: [{ id: 'coder', name: 'Coder' }],
        plugins,
        enabledPluginIds: new Set(['builtin:workflow']),
        groupedUi: { screens },
      }),
    )
    const { pageItems } = catalog

    // 1) Empty-state `all` dedup
    const emptyDedup = buildOmniboxView({
      query: '',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
      frecencyEntries: [
        { id: 'builtin:open-overview', count: 5, lastUsedAt: 20_000 },
        { id: 'view:builtin:workflow/library', count: 3, lastUsedAt: 10_000 },
      ],
    })
    const emptyIds = emptyDedup.rows.map((r) => r.id)
    assert.equal(new Set(emptyIds).size, emptyIds.length)
    assert.equal(emptyDedup.scopeCounts.all, emptyDedup.rows.length)
    const recentSec = emptyDedup.sections.find((s) => s.key === 'recent')!
    const quickSec = emptyDedup.sections.find((s) => s.key === 'quick')!
    assert.ok(recentSec.items.some((i) => i.id === 'builtin:open-overview'))
    assert.ok(recentSec.items.some((i) => i.id === 'view:builtin:workflow/library'))
    assert.equal(quickSec.items.some((i) => i.id === 'builtin:open-overview'), false)
    assert.equal(quickSec.items.some((i) => i.id === 'view:builtin:workflow/library'), false)

    // 2) Plugin Screen `view:*` swaps ONLY on explicit setting intent
    const wfSettingsIntent = buildOmniboxView({
      query: 'workflow settings',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    }).rows.find((r) => r.id === 'view:builtin:workflow/library')
    assert.deepEqual(wfSettingsIntent?.intent, {
      type: 'navigate',
      target: { kind: 'plugins', pluginId: 'builtin:workflow' },
    })

    // 3) No false "View all" when sync section is NOT truncated
    const asyncPluginItems = buildAsyncPluginResourceItems(
      [
        {
          id: 'builtin:workflow/wf-1',
          pluginId: 'builtin:workflow',
          itemId: 'wf-1',
          kind: 'resource',
          title: 'Workflow Alpha',
          target: 'screen:builtin:workflow/library?wf=wf-1',
          score: 90,
        },
      ],
      [],
      plugins,
      'en',
    )
    const nonTruncatedView = buildOmniboxView({
      query: 'workf',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems,
      commandItems: [],
      conversationItems: [],
      asyncPluginItems,
      asyncMessageItems: [],
    })
    const pagesSec = nonTruncatedView.sections.find((s) => s.key === 'pages')
    assert.equal(pagesSec?.viewAllScope, undefined)

    // 4) Strict `#42` pin excludes unrelated FTS messages
    const convs = [makeConv(42, { title: 'Target thread' }), makeConv(99, { title: 'Other thread' })]
    const pinWithMessages = buildOmniboxView({
      query: '#42',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems: [],
      commandItems: [],
      conversationItems: buildLocalConversationItems(convs, tEn),
      asyncPluginItems: [],
      asyncMessageItems: buildAsyncMessageItems(
        [
          { conversationId: 99, entryId: 101, title: 'Other thread', snippet: 'mentions 42' },
          { conversationId: 42, entryId: 102, title: 'Target thread', snippet: 'inside 42' },
          { conversationId: 42, title: 'Target thread', snippet: 'title only hit' },
        ],
        convs,
        tEn,
      ),
    })
    assert.equal(pinWithMessages.rows.some((r) => r.id === 'msg:99:101'), false)
    assert.ok(pinWithMessages.rows.some((r) => r.id === 'msg:42:102'))
    assert.equal(pinWithMessages.rows.some((r) => r.id === 'msg:42:'), false)

    // 5) Prompt templates indexed bilingually + create-prompt-template action
    const zhCatalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        locale: 'zh-CN',
        templates: [
          {
            id: 'daily-standup',
            label: 'Daily standup summary',
            prompt: 'Summarize yesterday and today priorities.',
            model: 'openai/gpt-5',
            modelScope: 'nextTurn',
          },
        ],
      }),
    )
    const tplMatch = buildOmniboxView({
      query: '模板',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems: zhCatalog.pageItems,
      commandItems: zhCatalog.commandItems,
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.ok(tplMatch.rows.some((r) => r.id === 'builtin:open-prompt-templates'))
    assert.ok(tplMatch.rows.some((r) => r.id === 'template:daily-standup'))
    const createTpl = buildOmniboxView({
      query: '新建模板',
      scope: 'all',
      contextItems: [],
      recentConversationItems: [],
      pageItems: [],
      commandItems: zhCatalog.commandItems,
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    }).rows.find((r) => r.id === 'builtin:create-prompt-template')
    assert.deepEqual(createTpl?.intent, {
      type: 'navigate',
      target: { kind: 'profiles', tab: 'templates', templateId: 'new' },
    })

    // 6) `screenIds`-scoped commands (without explicit `surfaces`) must NOT leak into global empty-state Quick Actions
    const notesPlugin: PluginSummary = {
      id: 'builtin:notes',
      name: { en: 'Notes', 'zh-CN': '笔记' },
      version: '1.0.0',
      enabled: true,
      hooks: [],
      actions: [],
      tools: [],
    }
    const screenOnlyCmd: CommandSpec = {
      id: 'view-captures',
      title: { en: 'View Captures', 'zh-CN': '查看笔记' },
      screenIds: ['library'],
      target: 'screen:builtin:notes/library?tab=captures',
    }
    const unrelatedOverviewCtx = makeDomainCtx({
      activeTarget: { kind: 'overview' },
      plugins: [notesPlugin],
      groupedUi: { commands: [{ pluginId: 'builtin:notes', spec: screenOnlyCmd }] },
    })
    const unrelatedCatalog = collectOmniboxDomainCatalog(unrelatedOverviewCtx)
    const unrelatedEmpty = buildOmniboxView({
      query: '',
      scope: 'all',
      activeSurface: unrelatedOverviewCtx.activeSurface,
      activeSurfaceSpec: unrelatedCatalog.activeSurfaceSpec,
      contextItems: unrelatedCatalog.contextItems,
      recentConversationItems: unrelatedCatalog.recentConversationItems,
      pageItems: unrelatedCatalog.pageItems,
      commandItems: unrelatedCatalog.commandItems,
      conversationItems: unrelatedCatalog.conversationItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(
      unrelatedEmpty.rows.some((r) => r.id === 'plugin:builtin:notes/view-captures'),
      false,
      'screenIds-scoped command must not leak into empty-state Quick Actions on unrelated surfaces',
    )
    // Still searchable at 0ms globally and promoted to `context` on its own screen
    const globalSearch = buildOmniboxView({
      query: 'captures',
      scope: 'all',
      activeSurface: unrelatedOverviewCtx.activeSurface,
      activeSurfaceSpec: unrelatedCatalog.activeSurfaceSpec,
      contextItems: unrelatedCatalog.contextItems,
      recentConversationItems: [],
      pageItems: unrelatedCatalog.pageItems,
      commandItems: unrelatedCatalog.commandItems,
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.ok(globalSearch.rows.some((r) => r.id === 'plugin:builtin:notes/view-captures'))
    const notesScreenCatalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
        plugins: [notesPlugin],
        groupedUi: { commands: [{ pluginId: 'builtin:notes', spec: screenOnlyCmd }] },
      }),
    )
    assert.ok(notesScreenCatalog.contextItems.some((i) => i.id === 'plugin:builtin:notes/view-captures'))

    // 7) `buildAsyncPluginResourceItems` drops hits from plugins known to be disabled
    const disabledPlugin: PluginSummary = { ...notesPlugin, enabled: false }
    const filteredHits = buildAsyncPluginResourceItems(
      [
        {
          id: 'builtin:notes/ghost',
          pluginId: 'builtin:notes',
          itemId: 'ghost',
          title: 'Ghost Note',
          target: 'screen:builtin:notes/library',
          score: 90,
        },
      ],
      [],
      [disabledPlugin],
      'en',
    )
    assert.deepEqual(filteredHits, [])
  })

  test('workspace tabs integration: empty-state MRU bounce, semantic tab groups, 0ms multi-doc dedup, bounded open-tab boost, and status filtering', () => {
    const notesPlugin: PluginSummary = {
      id: 'builtin:notes',
      name: { en: 'Notes', 'zh-CN': '笔记' },
      version: '1.0.0',
      enabled: true,
      hooks: [],
      actions: [],
      tools: [],
    }
    const notesScreenSpec = {
      id: 'library',
      label: { en: 'Notes', 'zh-CN': '笔记' },
      icon: 'file-text',
      workspaceTabs: {
        keyParams: ['note'],
        requiredKeyParams: ['note'],
        titleParam: 'note',
        itemIcon: 'file-text',
      },
    }
    const convs = [
      makeConv(10, { title: 'Deploy checklist' }),
      makeConv(11, { title: 'Deploy retro' }),
      makeConv(12, { title: 'Archived deploy', updatedAt: 999_999 }),
    ]
    const openKeyNoteA = 'screen:builtin:notes/library?note=docs%2Fdeploy-guide.md'
    const openKeyNoteB = 'screen:builtin:notes/library?note=docs%2Froadmap.md'
    const closedKeyConv12 = 'c/12'

    const workspaceTabs = {
      strip: {
        activeKey: 'c/10',
        mru: ['c/10', openKeyNoteA, 'c/11', openKeyNoteB, 'settings:models'],
        tabs: [
          { key: 'c/10', label: 'Deploy checklist', icon: 'message-square' as const, preview: false, fixed: false },
          {
            key: openKeyNoteA,
            label: 'deploy-guide.md',
            icon: 'file-text' as const,
            preview: false,
            fixed: false,
            dirty: true,
          },
          {
            key: 'c/11',
            label: 'Deploy retro',
            icon: 'message-square' as const,
            preview: false,
            fixed: false,
            statusTone: 'blocked' as const,
            statusLabel: 'Awaiting approval',
          },
          { key: openKeyNoteB, label: 'roadmap.md', icon: 'file-text' as const, preview: true, fixed: false },
          { key: 'settings:models', label: 'Models', icon: 'cpu' as const, preview: true, fixed: false },
        ],
      },
      targetByKey: {
        'c/10': { kind: 'conversation' as const, conversationId: 10 },
        [openKeyNoteA]: {
          kind: 'screen' as const,
          pluginId: 'builtin:notes',
          screenId: 'library',
          params: { note: 'docs/deploy-guide.md' },
        },
        'c/11': { kind: 'conversation' as const, conversationId: 11 },
        [openKeyNoteB]: {
          kind: 'screen' as const,
          pluginId: 'builtin:notes',
          screenId: 'library',
          params: { note: 'docs/roadmap.md' },
        },
        'settings:models': { kind: 'models' as const },
      },
      persistedLabels: {},
      conversationBaselines: {},
      suppressedAutoPinKeys: [],
      recentlyClosed: [
        {
          key: closedKeyConv12,
          label: 'Archived deploy',
          target: { kind: 'conversation' as const, conversationId: 12 },
          closedAt: 1000,
        },
      ],
    }

    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'conversation', conversationId: 10 },
        primaryTarget: { kind: 'conversation', conversationId: 10 },
        conversations: convs,
        plugins: [notesPlugin],
        groupedUi: { screens: [{ pluginId: 'builtin:notes', spec: notesScreenSpec }] },
        workspaceTabs,
      }),
    )

    // 1) All empty state: row 0 is previous MRU background tab (active c/10 excluded), capped at 4, deduped from `recent`
    const allEmpty = buildOmniboxView({
      query: '',
      scope: 'all',
      activeSurface: catalog.activeSurfaceSpec.surface,
      activeSurfaceSpec: catalog.activeSurfaceSpec,
      openTabItems: catalog.openTabItems,
      closedTabItems: catalog.closedTabItems,
      tabGroups: catalog.tabGroups,
      contextItems: catalog.contextItems,
      recentConversationItems: catalog.recentConversationItems,
      pageItems: catalog.pageItems,
      commandItems: catalog.commandItems,
      conversationItems: catalog.conversationItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.equal(allEmpty.sections[0]?.key, 'open-tabs')
    assert.equal(allEmpty.sections[0]?.items[0]?.workspaceTabKey, openKeyNoteA)
    assert.equal(allEmpty.sections[0]?.items.some((i) => i.workspaceTabKey === 'c/10'), false)
    assert.equal(allEmpty.sections[0]?.viewAllScope, 'tabs')
    assert.equal(allEmpty.scopeCounts.tabs, 5)
    assert.equal(allEmpty.scopeCounts.all, allEmpty.rows.length)
    // Open tab `c/11` shown in `open-tabs` must NOT repeat inside `recent`
    const recentSection = allEmpty.sections.find((s) => s.key === 'recent')
    assert.equal(recentSection?.items.some((i) => i.workspaceTabKey === 'c/11'), false)

    // 2) Tabs empty state: 5 open tabs across 3 semantic groups -> canonical stable group sections + deduplicated subtitles + Recently closed
    const tabsEmpty = buildOmniboxView({
      query: '',
      scope: 'tabs',
      activeSurface: catalog.activeSurfaceSpec.surface,
      activeSurfaceSpec: catalog.activeSurfaceSpec,
      openTabItems: catalog.openTabItems,
      closedTabItems: catalog.closedTabItems,
      tabGroups: catalog.tabGroups,
      contextItems: catalog.contextItems,
      recentConversationItems: catalog.recentConversationItems,
      pageItems: catalog.pageItems,
      commandItems: catalog.commandItems,
      conversationItems: catalog.conversationItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    const openSections = tabsEmpty.sections.filter((s) => s.key === 'open-tabs')
    assert.equal(openSections.length, 3, '5 tabs across Conversations, Notes, and Settings must group into 3 sections')
    assert.deepEqual(
      openSections.map((s) => s.sectionId),
      ['open-tabs:conversations', 'open-tabs:screen:builtin:notes/library', 'open-tabs:settings'],
    )
    assert.deepEqual(
      openSections[0]?.items.map((i) => i.workspaceTabKey),
      ['c/10', 'c/11'],
    )
    const notesGroupSec = openSections.find((s) => s.sectionId === 'open-tabs:screen:builtin:notes/library')
    assert.ok(notesGroupSec !== undefined)
    assert.deepEqual(
      notesGroupSec.items.map((i) => i.workspaceTabKey),
      [openKeyNoteA, openKeyNoteB],
    )
    assert.equal(notesGroupSec.directoryAction?.target.kind, 'screen')
    // Deduplicated subtitle omits redundant "Notes · " prefix inside the Notes group
    assert.equal(notesGroupSec.items[0]?.subtitle, 'docs')
    const closedSec = tabsEmpty.sections.find((s) => s.key === 'closed-tabs')
    assert.equal(closedSec?.items.length, 1)
    assert.deepEqual(closedSec?.items[0]?.intent, {
      type: 'reopen-closed-tab',
      tabKey: 'c/12',
      splitTarget: { kind: 'conversation', conversationId: 12 },
    })

    // 3) 0ms multi-doc dedup against async plugin hits (passes `screens` so sibling closed doc is NOT suppressed!)
    const asyncNoteHits = buildAsyncPluginResourceItems(
      [
        {
          id: 'notes:deploy-guide',
          pluginId: 'builtin:notes',
          itemId: 'docs/deploy-guide.md',
          title: 'deploy-guide.md',
          target: 'screen:builtin:notes/library?note=docs%2Fdeploy-guide.md',
          score: 95,
        },
        {
          id: 'notes:deploy-legacy',
          pluginId: 'builtin:notes',
          itemId: 'docs/deploy-legacy.md',
          title: 'deploy-legacy.md',
          target: 'screen:builtin:notes/library?note=docs%2Fdeploy-legacy.md',
          score: 90,
        },
      ],
      convs,
      [notesPlugin],
      'en',
      [{ pluginId: 'builtin:notes', spec: notesScreenSpec }],
    )
    assert.equal(asyncNoteHits.length, 2)
    assert.equal(asyncNoteHits[0]?.workspaceTabKey, openKeyNoteA)
    assert.notEqual(asyncNoteHits[1]?.workspaceTabKey, openKeyNoteA)
    const asyncMessages = buildAsyncMessageItems(
      [{ conversationId: 10, entryId: 501, title: 'Deploy checklist', snippet: 'run deploy script' }],
      convs,
      tEn,
      10,
    )
    const searchAll = buildOmniboxView({
      query: 'deploy',
      scope: 'all',
      activeSurface: catalog.activeSurfaceSpec.surface,
      activeSurfaceSpec: catalog.activeSurfaceSpec,
      openTabItems: catalog.openTabItems,
      closedTabItems: catalog.closedTabItems,
      tabGroups: catalog.tabGroups,
      contextItems: catalog.contextItems,
      recentConversationItems: catalog.recentConversationItems,
      pageItems: catalog.pageItems,
      commandItems: catalog.commandItems,
      conversationItems: catalog.conversationItems,
      asyncPluginItems: asyncNoteHits,
      asyncMessageItems: asyncMessages,
    })
    // Open note `deploy-guide.md` appears once in 0ms `open-tabs` and is deduplicated from async `resources`
    const guideMatches = searchAll.rows.filter((r) => r.title === 'deploy-guide.md')
    assert.equal(guideMatches.length, 1)
    assert.equal(guideMatches[0]?.isAsync, undefined)
    // Closed sibling note `deploy-legacy.md` is NOT falsely deduplicated and appears in `resources`
    assert.ok(searchAll.rows.some((r) => r.title === 'deploy-legacy.md' && r.isAsync === true))
    // FTS5 message hit inside open conversation #10 is preserved!
    assert.ok(searchAll.rows.some((r) => r.id === 'msg:10:501'))
    // Base Notes screen page item is NOT falsely marked Open when only child doc tabs are open
    const baseNotesPage = catalog.pageItems.find((i) => i.id === 'view:builtin:notes/library')
    assert.equal(baseNotesPage?.workspaceTabKey, undefined)

    // 4) Status keyword filtering inside `tabs` scope (`unsaved` / `blocked`)
    const dirtyFilter = buildOmniboxView({
      query: 'unsaved',
      scope: 'tabs',
      openTabItems: catalog.openTabItems,
      closedTabItems: catalog.closedTabItems,
      tabGroups: catalog.tabGroups,
      contextItems: [],
      recentConversationItems: [],
      pageItems: [],
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.deepEqual(dirtyFilter.rows.map((r) => r.workspaceTabKey), [openKeyNoteA])

    const blockedFilter = buildOmniboxView({
      query: '待审批',
      scope: 'tabs',
      openTabItems: catalog.openTabItems,
      closedTabItems: catalog.closedTabItems,
      tabGroups: catalog.tabGroups,
      contextItems: [],
      recentConversationItems: [],
      pageItems: [],
      commandItems: [],
      conversationItems: [],
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    assert.deepEqual(blockedFilter.rows.map((r) => r.workspaceTabKey), ['c/11'])

    // 5) Open-tab boost promotes open conversation over newer closed conversation of same tier
    const convSearch = buildOmniboxView({
      query: 'deploy',
      scope: 'conversations',
      openTabItems: catalog.openTabItems,
      closedTabItems: catalog.closedTabItems,
      contextItems: [],
      recentConversationItems: [],
      pageItems: [],
      commandItems: [],
      conversationItems: catalog.conversationItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
    })
    // Both #10 and #11 start with 'deploy' (Tier 1) and are open; closed #12 only contains 'deploy' (Tier 2).
    assert.equal(convSearch.rows[0]?.conv?.id, 10)
    assert.equal(convSearch.rows[1]?.conv?.id, 11)
    assert.equal(convSearch.rows[2]?.conv?.id, 12)
  })

  test('buildAsyncPluginResourceItems maps declarative secondaryAction (navigate & plugin-action) and drops invalid targets', () => {
    const plugins: PluginSummary[] = [
      {
        id: 'builtin:workflow',
        name: { en: 'Workflows', 'zh-CN': '工作流' },
        version: '0.1.0',
        enabled: true,
        hooks: [],
        actions: [],
        tools: [],
      },
    ]
    const items = buildAsyncPluginResourceItems(
      [
        {
          pluginId: 'builtin:workflow',
          itemId: 'preset:deploy',
          id: 'builtin:workflow/preset:deploy',
          kind: 'resource',
          title: 'Deploy API',
          target: 'screen:builtin:workflow/library?preset=deploy',
          secondaryAction: {
            label: { en: 'Run', 'zh-CN': '运行' },
            icon: 'play',
            actionId: 'run',
            input: { preset: 'deploy' },
            confirm: {
              title: { en: 'Confirm preset run', 'zh-CN': '确认运行预设' },
              description: { en: 'Deploy to prod', 'zh-CN': '发布到生产环境' },
              confirmText: { en: 'Run preset', 'zh-CN': '确认运行' },
            },
          },
          score: 96,
        },
        {
          pluginId: 'builtin:workflow',
          itemId: 'preset:nav-secondary',
          id: 'builtin:workflow/preset:nav-secondary',
          kind: 'resource',
          title: 'Open Runs',
          target: 'screen:builtin:workflow/library?preset=nav',
          secondaryAction: {
            label: { en: 'Runs', 'zh-CN': '运行记录' },
            icon: 'git-branch',
            target: 'screen:builtin:workflow/library?tab=runs',
          },
          score: 90,
        },
        {
          pluginId: 'builtin:workflow',
          itemId: 'preset:bad-secondary',
          id: 'builtin:workflow/preset:bad-secondary',
          kind: 'resource',
          title: 'Bad Secondary',
          target: 'screen:builtin:workflow/library?preset=bad',
          secondaryAction: {
            label: 'Run',
            target: 'javascript:alert(1)',
          },
          score: 80,
        },
      ],
      [],
      plugins,
      'zh-CN',
    )

    assert.equal(items.length, 3)
    assert.deepEqual(items[0]?.secondaryAction, {
      label: '运行',
      icon: 'play',
      intent: {
        type: 'plugin-action',
        pluginId: 'builtin:workflow',
        actionId: 'run',
        input: { preset: 'deploy' },
        confirm: {
          title: '确认运行预设',
          description: '发布到生产环境',
          confirmText: '确认运行',
        },
      },
    })
    assert.deepEqual(items[1]?.secondaryAction, {
      label: '运行记录',
      icon: 'git-branch',
      intent: {
        type: 'navigate',
        target: {
          kind: 'screen',
          pluginId: 'builtin:workflow',
          screenId: 'library',
          params: { tab: 'runs' },
        },
      },
    })
    assert.equal(items[2]?.secondaryAction, undefined)
  })

  test('quoted exact phrase parsing, dedicated-scope Load More expansion, overview jump action, and in-memory query history', () => {
    // 1. Paired quotes parse as a single contiguous phrase token without hijacking colons/hyphens
    const parsedPhrase = parseOmniboxQuery('"port forward" builtin:notes', 'all')
    assert.deepEqual(parsedPhrase.tokens, ['port forward', 'builtin:notes'])
    const unclosedPhrase = parseOmniboxQuery('"port forward', 'all')
    assert.deepEqual(unclosedPhrase.tokens, ['"port', 'forward'])

    const phraseHl = resolveTitleHighlightSegments('Open Port Forward Rules', undefined, '"port forward"')
    assert.deepEqual(
      phraseHl.filter((s) => s.highlighted).map((s) => s.text),
      ['Port Forward'],
    )

    // 2. Dedicated scope signals hasMoreLocal when pool exceeds 24, expands up to 100, and exposes Overview jump
    const manyConvs = Array.from({ length: 35 }, (_, idx) =>
      makeConv(idx + 1, { title: `Deploy checklist ${idx + 1}` }),
    )
    const convItems = buildLocalConversationItems(manyConvs, tEn)

    const initialView = buildOmniboxView({
      query: 'Deploy',
      scope: 'conversations',
      contextItems: [],
      recentConversationItems: [],
      pageItems: [],
      commandItems: [],
      conversationItems: convItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
      formatOverviewFilterLabel: () => 'Filter in overview',
    })
    assert.equal(initialView.sections[0]?.items.length, DEDICATED_SCOPE_SYNC_LIMIT)
    assert.equal(initialView.hasMoreLocal, true)
    assert.deepEqual(initialView.sections[0]?.directoryAction, {
      label: 'Filter in overview',
      target: { kind: 'overview', params: { q: 'Deploy' } },
    })

    const expandedView = buildOmniboxView({
      query: 'Deploy',
      scope: 'conversations',
      expanded: true,
      contextItems: [],
      recentConversationItems: [],
      pageItems: [],
      commandItems: [],
      conversationItems: convItems,
      asyncPluginItems: [],
      asyncMessageItems: [],
      formatOverviewFilterLabel: () => 'Filter in overview',
    })
    assert.equal(expandedView.sections[0]?.items.length, Math.min(35, EXPANDED_SCOPE_SYNC_LIMIT))
    assert.equal(expandedView.hasMoreLocal, false)

    // 3. Strictly in-memory bounded MRU query history
    clearOmniboxQueryHistory()
    assert.deepEqual(getOmniboxQueryHistory(), [])
    recordOmniboxQueryHistory('   ')
    assert.deepEqual(getOmniboxQueryHistory(), [])
    for (let i = 1; i <= MAX_OMNIBOX_QUERY_HISTORY + 2; i += 1) {
      recordOmniboxQueryHistory(`query-${i}`)
    }
    assert.equal(getOmniboxQueryHistory().length, MAX_OMNIBOX_QUERY_HISTORY)
    assert.equal(getOmniboxQueryHistory()[0], `query-${MAX_OMNIBOX_QUERY_HISTORY + 2}`)
    recordOmniboxQueryHistory('query-4')
    assert.equal(getOmniboxQueryHistory()[0], 'query-4')
    clearOmniboxQueryHistory()
    assert.deepEqual(getOmniboxQueryHistory(), [])
  })
})
