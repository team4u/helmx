/**
 * Pure unit tests for the context-aware, domain-autonomous Helmx Omnibox engine (zero DOM):
 * - Query prefix parsing (`>` / `#`, `#id` pin, never hijacking `:` or `@`), scope cycling & 6-layer Escape
 * - Surface protocol resolution (`resolveOmniboxSurfaceContext`, `isSurfaceSuggestEligible`)
 * - Bilingual matching, acronym & fuzzy scoring, accurate UTF-16 highlight spans, shared quota/dedup pipeline
 * - Bounded localStorage frecency LRU & in-memory query history
 * - Autonomous 8-domain contributor assembly, context affinity, workspace tabs, and secondary actions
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
import {
  buildAsyncWorkspaceFileItems,
  resolveWorkspaceFileSearchProviders,
} from '../src/omnibox/workspace-files.js'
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
import {
  isSurfaceSuggestEligible,
  resolveOmniboxSurfaceContext,
} from '../src/omnibox/surface-protocol.js'
import type { OmniboxItem } from '../src/omnibox/types.js'
import { createMemoryStorage } from './helpers/dom-harness.js'
import { makeConversation, makePlugin as makeBasePlugin } from './helpers/fixtures.js'

const tEn = createWebTranslator('en')
const tZh = createWebTranslator('zh-CN')

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation(id, {
    title: `Topic ${id}`,
    profileId: 'coder',
    cwd: '/work',
    model: 'faux/model',
    completionSeq: 0,
    createdAt: id * 1000,
    updatedAt: id * 1000,
    ...overrides,
  })

const mkPlugin = (
  id: string,
  name: { en: string; 'zh-CN': string },
  enabled = true,
): PluginSummary => makeBasePlugin({ id, name, version: '0.1.0', enabled })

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
  const conversations = opts.conversations ?? []
  const activeTarget: ResolvedTarget = opts.activeTarget ?? { kind: 'overview' }
  const activeConversation =
    opts.activeConversation ??
    (activeTarget.kind === 'conversation'
      ? conversations.find((c) => c.id === activeTarget.conversationId)
      : undefined)
  const plugins = opts.plugins ?? []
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
    enabledPluginIds: opts.enabledPluginIds ?? new Set(plugins.filter((p) => p.enabled).map((p) => p.id)),
    actions: opts.actions ?? [],
    pluginConfigCatalog: opts.pluginConfigCatalog ?? [],
    groupedUi,
    scopedPluginCommands: opts.scopedPluginCommands ?? groupedUi.commands,
    ...(opts.workspaceTabs !== undefined ? { workspaceTabs: opts.workspaceTabs } : {}),
    ...(opts.primaryTarget !== undefined ? { primaryTarget: opts.primaryTarget } : {}),
    locale,
    t: locale === 'zh-CN' ? tZh : tEn,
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

type BuildViewInput = Parameters<typeof buildOmniboxView>[0]
const viewFor = (overrides: Partial<BuildViewInput> = {}) =>
  buildOmniboxView({
    query: '',
    scope: 'all',
    contextItems: [],
    recentConversationItems: [],
    pageItems: [],
    commandItems: [],
    conversationItems: [],
    asyncPluginItems: [],
    asyncMessageItems: [],
    ...overrides,
  })

const catalogView = (
  catalog: ReturnType<typeof collectOmniboxDomainCatalog>,
  overrides: Partial<BuildViewInput> = {},
) =>
  viewFor({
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
    ...overrides,
  })

describe('omnibox-model', () => {
  test('prefix parsing honors > and # ONLY and never hijacks : or @', () => {
    const cases: Array<[string, string | null, string, string, number | null]> = [
      ['> theme dark', '>', 'commands', 'theme dark', null],
      ['# deploy', '#', 'conversations', 'deploy', null],
      ['#42', '#', 'conversations', '42', 42],
      ['builtin:workflow', null, 'all', 'builtin:workflow', null],
      ['@gpu-1', null, 'all', '@gpu-1', null],
    ]
    for (const [raw, prefixMode, effectiveScope, searchText, exactConversationId] of cases) {
      const parsed = parseOmniboxQuery(raw, 'all')
      assert.equal(parsed.prefixMode, prefixMode)
      assert.equal(parsed.effectiveScope, effectiveScope)
      assert.equal(parsed.searchText, searchText)
      assert.equal(parsed.exactConversationId, exactConversationId)
    }
  })

  test('scope cycling (with optional availableScopes) and 6-layer Escape action (including homeScope) cover all states', () => {
    for (const [from, dir, expected] of [
      ['all', 1, 'activity'],
      ['activity', 1, 'tabs'],
      ['tabs', 1, 'conversations'],
      ['conversations', 1, 'pages'],
      ['pages', 1, 'commands'],
      ['commands', 1, 'all'],
      ['all', -1, 'commands'],
      ['commands', -1, 'pages'],
    ] as const) {
      assert.equal(resolveNextOmniboxScope(from, dir), expected)
    }

    // Dynamic scope omission when `activity` has 0 items
    const withoutActivity = ['all', 'tabs', 'conversations', 'pages', 'commands'] as const
    assert.equal(resolveNextOmniboxScope('all', 1, withoutActivity), 'tabs')
    assert.equal(resolveNextOmniboxScope('tabs', -1, withoutActivity), 'all')

    const escCases: Array<[Parameters<typeof resolveOmniboxEscapeAction>[0], string]> = [
      [{ isComposing: true, isRenaming: true, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }, 'ignore-ime'],
      [{ isComposing: false, isRenaming: true, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }, 'cancel-rename'],
      [{ isComposing: false, hasPreview: true, query: 'x', contextOnly: true, scope: 'pages' }, 'close-preview'],
      [{ isComposing: false, hasPreview: false, query: 'x', contextOnly: true, scope: 'pages' }, 'clear-query'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: true, scope: 'pages' }, 'clear-context-only'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'pages' }, 'reset-scope'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'all' }, 'close-modal'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'activity', homeScope: 'activity' }, 'close-modal'],
      [{ isComposing: false, hasPreview: false, query: '', contextOnly: false, scope: 'tabs', homeScope: 'activity' }, 'reset-scope'],
    ]
    for (const [state, expected] of escCases) assert.equal(resolveOmniboxEscapeAction(state), expected)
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
    assert.deepEqual(
      resolveOmniboxSurfaceContext({
        kind: 'screen',
        pluginId: 'bad\nplugin',
        screenId: 'x'.repeat(257),
        params: { ok: 'clean', 'bad\tkey': 'val', badVal: 'line1\r\nline2', ctrlVal: 'nul\x00byte' },
      }),
      { kind: 'screen', params: { ok: 'clean' } },
    )
    assert.deepEqual(resolveOmniboxSurfaceContext({ kind: 'models', providerId: 'bad\x7fprovider' }),
      { kind: 'models' })
    assert.deepEqual(resolveOmniboxSurfaceContext({ kind: 'agent', profileId: 'p'.repeat(129) }), { kind: 'agent' })

    for (const [kind, eligible] of [
      ['models', true],
      ['nodes', true],
      ['plugins', true],
      ['overview', false],
      ['profiles', false],
      ['skills', false],
    ] as const) {
      assert.equal(isSurfaceSuggestEligible({ kind }), eligible)
    }
  })

  test('bilingual matching, acronym scoring (pf / md), and honest snippet highlights', () => {
    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        plugins: [mkPlugin('builtin:port-forward', { en: 'Port Forward', 'zh-CN': '端口转发' })],
        enabledPluginIds: new Set(['builtin:port-forward']),
        groupedUi: {
          screens: [
            {
              pluginId: 'builtin:port-forward',
              spec: {
                id: 'tunnels',
                label: { en: 'Port Forward', 'zh-CN': '端口转发' },
                description: { en: 'Manage TCP tunnels', 'zh-CN': '管理 TCP 端口映射' },
                keywords: ['tunnel', 'tcp'],
              },
            },
          ],
        },
      }),
    )

    const pfHit = viewFor({ query: 'pf', pageItems: catalog.pageItems }).rows.find(
      (r) => r.id === 'view:builtin:port-forward/tunnels',
    )
    assert.ok(pfHit !== undefined, 'pf acronym must match Port Forward screen')
    assert.deepEqual(
      resolveTitleHighlightSegments(pfHit.title, pfHit.titleHighlights, 'pf')
        .filter((s) => s.highlighted)
        .map((s) => s.text),
      ['P', 'F'],
    )

    assert.ok(
      viewFor({ query: '端口转发', pageItems: catalog.pageItems }).rows.some(
        (r) => r.id === 'view:builtin:port-forward/tunnels',
      ),
    )
    assert.ok(
      viewFor({ query: 'md', scope: 'pages', pageItems: catalog.pageItems }).rows.some(
        (r) => r.id === 'builtin:open-models-defaults',
      ),
    )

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
    const storage = createMemoryStorage()
    let entries = loadFrecencyEntries(storage)
    assert.deepEqual(entries, [])

    const DAY_MS = 24 * 60 * 60 * 1000
    for (let i = 1; i <= 40; i += 1) entries = recordFrecencyUse(entries, `item:${i}`, i * DAY_MS, storage)
    assert.equal(entries.length, MAX_OMNIBOX_FRECENCY_ENTRIES)
    assert.equal(entries[0]?.id, 'item:40')
    assert.equal(entries.some((e) => e.id === 'item:1'), false)

    const raw = JSON.parse(storage.data.get(OMNIBOX_FRECENCY_STORAGE_KEY) ?? '[]') as Array<Record<string, unknown>>
    assert.equal(raw.length, MAX_OMNIBOX_FRECENCY_ENTRIES)
    for (const row of raw) assert.deepEqual(Object.keys(row).sort(), ['count', 'id', 'lastUsedAt'])

    const reloaded = loadFrecencyEntries(storage)
    assert.equal(reloaded.length, MAX_OMNIBOX_FRECENCY_ENTRIES)
    assert.ok(computeFrecencyBonus(reloaded[0], 40 * DAY_MS) > computeFrecencyBonus(reloaded.at(-1), 40 * DAY_MS))
  })

  test('all 8 autonomous domain modules assemble 0ms sources cleanly (centers, dedup, providers, skills, nodes, plugins, workbench, templates)', () => {
    assert.deepEqual(
      OMNIBOX_DOMAIN_MODULES.map((m) => m.id),
      ['conversation', 'overview', 'profiles', 'models', 'skills', 'nodes', 'plugins', 'shell'],
    )

    const activeConv = makeConv(7)
    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'conversation', conversationId: 7 },
        activeConversation: activeConv,
        conversations: [activeConv],
        profiles: [{ id: 'coder', name: 'Coder', model: 'anthropic/claude-sonnet-4' }],
        plugins: [
          mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' }, true),
          mkPlugin('builtin:memory', { en: 'Memory', 'zh-CN': '记忆' }, false),
        ],
        enabledPluginIds: new Set(['builtin:workflow']),
        providers: [
          {
            id: 'my-gateway',
            label: 'My Gateway',
            baseUrl: 'https://gw.example.com/v1',
            protocol: 'openai',
            models: ['claude-3-7-sonnet'],
            enabled: true,
          },
        ],
        models: [
          {
            id: 'my-gateway/claude-3-7-sonnet',
            provider: 'my-gateway',
            modelId: 'claude-3-7-sonnet',
            label: 'Claude 3.7 Sonnet',
            available: true,
            thinkingLevels: [],
          },
        ],
        skills: [
          {
            id: 'deploy-runbook',
            name: 'Deploy Runbook',
            description: 'Production rollout checklist',
            source: 'data',
            references: [],
          },
        ],
        nodes: [{ id: 'gpu-1', hostname: 'gpu-box', platform: 'linux', kind: 'byom', online: false }],
        actions: [{ pluginId: 'core:host', id: 'info', description: 'Inspect hub status', inputSchema: {},
          outputSchema: {} }],
        pluginConfigCatalog: [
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
        ],
        sidebarCollapsed: true,
        quietNotifyEnabled: true,
        groupedUi: {
          screens: [
            {
              pluginId: 'builtin:workflow',
              spec: {
                id: 'runs',
                label: { en: 'Workflow Runs', 'zh-CN': '工作流运行' },
                description: { en: 'Inspect workflow runs', 'zh-CN': '查看工作流运行状态' },
                keywords: ['pipeline', 'dag'],
              },
            },
          ],
          settingsPanels: [
            {
              pluginId: 'builtin:memory',
              spec: {
                id: 'index-stats',
                label: { en: 'Memory Index Stats', 'zh-CN': '记忆索引统计' },
                description: { en: 'Inspect vector index health', 'zh-CN': '查看记忆向量索引状态' },
                keywords: ['fts', 'embeddings'],
              },
            },
          ],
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

    assert.ok(pageItems.some((i) => i.id === 'builtin:overview-archived'))
    const defaultsItem = pageItems.find((i) => i.id === 'builtin:open-models-defaults')
    assert.ok(defaultsItem?.intent.type === 'navigate' && defaultsItem.intent.focusAnchor === 'models:defaults')
    assert.ok(pageItems.some((i) => i.id === 'builtin:open-plugins-core'))

    const coderAll = viewFor({ query: 'coder', pageItems }).rows.find((r) => r.id === 'profile:coder')
    assert.deepEqual(coderAll?.intent, { type: 'navigate', target: { kind: 'agent', profileId: 'coder' } })
    assert.deepEqual(coderAll?.secondaryAction?.intent,
      { type: 'navigate', target: { kind: 'profiles', profileId: 'coder' } })

    const coderPages = viewFor({ query: 'coder', scope: 'pages', pageItems }).rows.find((r) => r.id === 'profile:coder')
    assert.deepEqual(coderPages?.intent, { type: 'navigate', target: { kind: 'profiles', profileId: 'coder' } })
    assert.deepEqual(coderPages?.secondaryAction?.intent,
      { type: 'navigate', target: { kind: 'agent', profileId: 'coder' } })

    const coderSettingQuery = viewFor({ query: 'coder settings', pageItems }).rows.find((r) => r.id === 'profile:coder')
    assert.deepEqual(coderSettingQuery?.intent, { type: 'navigate', target: { kind: 'profiles', profileId: 'coder' } })

    assert.equal(pageItems.some((i) => i.id === 'plugin-detail:builtin:workflow'), false)
    assert.deepEqual(pageItems.find((i) => i.id === 'view:builtin:workflow/runs')?.secondaryAction?.intent, {
      type: 'navigate',
      target: { kind: 'plugins', pluginId: 'builtin:workflow' },
    })
    assert.equal(pageItems.find((i) => i.id === 'plugin-detail:builtin:memory')?.statusBadge?.label, 'Disabled')

    const gwHit = viewFor({
      query: 'claude-3-7',
      pageItems,
      formatMatchedModelSubtitle: (modelName, sub) => `Model: ${modelName}${sub ? ` · ${sub}` : ''}`,
    }).rows.find((r) => r.id === 'provider:my-gateway')
    assert.ok(gwHit?.subtitle?.includes('Model: Claude 3.7 Sonnet'))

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

    assert.deepEqual(
      commandItems.filter((c) => c.id.startsWith('workbench:')).map((i) => i.intent),
      [
        { type: 'workbench', tab: 'artifacts', conversationId: 7 },
        { type: 'workbench', tab: 'plugin:builtin:changes/diff', conversationId: 7 },
      ],
    )
    assert.equal(
      collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'overview' } })).commandItems.some((c) =>
        c.id.startsWith('workbench:'),
      ),
      false,
    )
    assert.deepEqual(commandItems.find((c) => c.id === 'plugin:builtin:workflow/open-runs')?.intent, {
      type: 'navigate',
      target: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs', params: { tab: 'active' } },
    })
    assert.equal(commandItems.find((c) => c.id === 'builtin:toggle-sidebar')?.statusBadge?.label, 'Collapsed')
    assert.equal(commandItems.find((c) => c.id === 'builtin:toggle-quiet-notify')?.statusBadge?.label, 'On')
    for (const id of ['builtin:create-profile', 'builtin:create-model-gateway', 'builtin:create-node']) {
      assert.ok(commandItems.some((c) => c.id === id))
    }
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

    const emptyView = viewFor({
      contextItems: overviewCatalog.contextItems,
      recentConversationItems: recentConvs,
      pageItems: [visiblePage, ...manyPages],
      conversationItems: localConvs,
      frecencyEntries: [{ id: 'skill:deploy-3', count: 2, lastUsedAt: 9999 }],
    })
    assert.deepEqual(emptyView.sections.map((s) => s.key), ['context', 'recent', 'quick'])
    assert.ok(emptyView.sections[1]!.items.some((i) => i.id === 'skill:deploy-3'),
      'recent section recalls recently visited setting/skill via frecency')
    assert.equal(emptyView.rows.filter((r) => r.id.startsWith('skill:deploy-')).length, 1,
      'empty state must never dump all hidden skills')

    const pluginHits: OmniboxPluginHit[] = [
      ...Array.from({ length: 6 }, (_, idx) => ({
        id: `builtin:workflow/run-${idx}`,
        pluginId: 'builtin:workflow',
        itemId: `run-${idx}`,
        kind: 'resource' as const,
        title: { en: `Deploy Run ${idx}`, 'zh-CN': `部署运行 ${idx}` },
        target: `screen:builtin:workflow/runs?runId=run-${idx}`,
        score: 90 - idx,
      })),
      {
        id: 'builtin:workflow/bad',
        pluginId: 'builtin:workflow',
        itemId: 'bad',
        title: 'Broken target',
        target: 'javascript:alert(1)',
        score: 100,
      },
    ]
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

    const searchView = viewFor({
      query: 'deploy',
      recentConversationItems: recentConvs,
      pageItems: [visiblePage, ...manyPages],
      conversationItems: localConvs,
      asyncPluginItems,
      asyncMessageItems,
    })
    assert.deepEqual(searchView.sections.map((s) => s.key), ['pages', 'conversations', 'resources', 'messages'])
    assert.equal(searchView.sections.find((s) => s.key === 'pages')!.items.length, ALL_SCOPE_QUOTAS.pages)
    assert.equal(searchView.sections.find((s) => s.key === 'pages')!.viewAllScope, 'pages')
    assert.equal(searchView.sections.find((s) => s.key === 'conversations')!.items.length,
      ALL_SCOPE_QUOTAS.conversations)
    assert.equal(searchView.sections.find((s) => s.key === 'resources')!.items.length, ALL_SCOPE_QUOTAS.resources)
    assert.equal(searchView.sections.find((s) => s.key === 'messages')!.items.length, ALL_SCOPE_QUOTAS.messages)

    const firstAsyncIdx = searchView.rows.findIndex((r) => r.isAsync === true)
    const lastSyncIdx = searchView.rows.map((r) => r.isAsync !== true).lastIndexOf(true)
    assert.ok(firstAsyncIdx > lastSyncIdx)

    const pinView = viewFor({ query: '#3', recentConversationItems: recentConvs, conversationItems: localConvs })
    assert.equal(pinView.effectiveScope, 'conversations')
    assert.equal(pinView.rows[0]?.id, 'conv:3')

    const exactTitleView = viewFor({ query: 'Deploy Skill 2', pageItems: manyPages })
    assert.equal(exactTitleView.sections[0]?.key, 'top-hit')
    assert.equal(exactTitleView.sections[0]?.items[0]?.id, 'skill:deploy-2')
    assert.equal(tZh('modals.omnibox.scope.all'), '全部')
  })

  test('context-aware affinity: bounded boosts never beat Tier 0 Top Hit, surface-context promotes & deduplicates, and sectionOrder adapts per surface', () => {
    assert.equal(computeAffinityBonus('primary'), OMNIBOX_PRIMARY_AFFINITY_BONUS)
    assert.equal(computeAffinityBonus('domain'), OMNIBOX_DOMAIN_AFFINITY_BONUS)
    assert.equal(computeAffinityBonus('none'), 0)

    const plugins = [
      mkPlugin('ext:notes', { en: 'Notes', 'zh-CN': '笔记' }),
      mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' }),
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
        { id: 'deploy-helper', name: 'Deploy Helper', description: 'Global deploy helper', source: 'data',
          references: [] },
      ],
      conversations: [makeConv(1, { title: 'Deploy standup' })],
      groupedUi: {
        screens: [
          { pluginId: 'ext:notes',
            spec: { id: 'library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' } },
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
    assert.equal(screenCatalog.activeSurfaceSpec.label, 'Notes Library')
    assert.equal(screenCatalog.activeSurfaceSpec.icon, 'book-open')
    assert.ok(screenCatalog.contextItems.some((i) => i.id === 'plugin:ext:notes/new-deploy-note'))
    assert.equal(screenCatalog.contextItems.some((i) => i.id === 'plugin:ext:notes/settings-only-cmd'), false)
    assert.equal(screenCatalog.contextItems.some((i) => i.id === 'plugin:builtin:workflow/tiers-deploy'), false)

    const findCmd = (id: string) => screenCatalog.commandItems.find((i) => i.id === id)!
    assert.equal(computeItemSurfaceAffinity(findCmd('plugin:ext:notes/new-deploy-note'), screenCtx.activeSurface),
      'primary')
    assert.equal(computeItemSurfaceAffinity(findCmd('plugin:ext:notes/settings-only-cmd'), screenCtx.activeSurface),
      'none')
    assert.equal(computeItemSurfaceAffinity(findCmd('plugin:builtin:workflow/tiers-deploy'), screenCtx.activeSurface),
      'none')
    assert.equal(computeItemSurfaceAffinity(findCmd('plugin:builtin:workflow/tiers-deploy'), { kind: 'models' }),
      'domain')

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

    const view = catalogView(screenCatalog, {
      query: 'deploy',
      asyncPluginItems,
      formatSurfaceSectionTitle: (label) => `In ${label}`,
      formatFilterToSurfaceLabel: (label) => `Filter to ${label}`,
    })
    assert.equal(view.sections[0]?.key, 'top-hit')
    assert.equal(view.sections[0]?.items[0]?.id, 'skill:deploy')

    const ctxSec = view.sections[1]
    assert.equal(ctxSec?.key, 'surface-context')
    assert.equal(ctxSec?.title, 'In Notes Library')
    assert.equal(ctxSec?.filterToSurfaceAction?.label, 'Filter to Notes Library')
    assert.ok(ctxSec?.items.some((i) => i.id === 'plugin:ext:notes/new-deploy-note'))
    assert.ok(ctxSec?.items.some((i) => i.id === 'plugin-hit:ext:notes/note-deploy'))

    const allRowIds = view.rows.map((r) => r.id)
    assert.equal(new Set(allRowIds).size, allRowIds.length,
      'surface-context items must be deduplicated from lower sections')
    assert.deepEqual(view.sections.find((s) => s.key === 'resources')?.items.map((i) => i.id),
      ['plugin-hit:builtin:workflow/wf-deploy'])

    const convs = [makeConv(10, { title: 'Alpha thread' })]
    const skillsList: SkillSummary[] = [
      { id: 'alpha-skill', name: 'Alpha skill', description: 'Alpha helper', source: 'data', references: [] },
    ]
    const alphaAsync = {
      asyncPluginItems: buildAsyncPluginResourceItems(
        [{ id: 'builtin:workflow/alpha', pluginId: 'builtin:workflow', itemId: 'alpha', title: 'Alpha wf',
          target: 'overview', score: 80 }],
        convs,
        plugins,
        'en',
      ),
      asyncMessageItems: buildAsyncMessageItems(
        [{ conversationId: 99, entryId: 1, title: 'Other', snippet: 'alpha message' }],
        convs,
        tEn,
      ),
    }

    const overviewKeys = catalogView(
      collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'overview' }, conversations: convs,
        skills: skillsList })),
      { query: 'alpha', ...alphaAsync },
    ).sections.map((s) => s.key)
    assert.ok(overviewKeys.indexOf('conversations') < overviewKeys.indexOf('pages'))
    assert.ok(overviewKeys.indexOf('messages') < overviewKeys.indexOf('resources'))

    const modelsKeys = catalogView(
      collectOmniboxDomainCatalog(makeDomainCtx({ activeTarget: { kind: 'models' }, conversations: convs,
        skills: skillsList })),
      { query: 'alpha', ...alphaAsync },
    ).sections.map((s) => s.key)
    assert.ok(modelsKeys.indexOf('pages') < modelsKeys.indexOf('conversations'))
    assert.ok(modelsKeys.indexOf('resources') < modelsKeys.indexOf('messages'))
  })

  test('contextOnly mode strictly filters to active surface (up to 24 sync + 24 async, honest counts) and > / # prefixes suspend it', () => {
    const conv12 = makeConv(12, { title: 'Release checklist', profileId: 'coder' })
    const conv99 = makeConv(99, { title: 'Release unrelated', profileId: 'writer' })
    const convCatalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'conversation', conversationId: 12 },
        activeConversation: conv12,
        conversations: [conv12, conv99],
        skills: [{ id: 'release-skill', name: 'Release skill', description: 'Unrelated global skill', source: 'data',
          references: [] }],
      }),
    )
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

    const scopedView = catalogView(convCatalog, { query: 'release', contextOnly: true, asyncMessageItems: messages })
    assert.equal(scopedView.effectiveContextOnly, true)
    assert.equal(scopedView.rows.some((r) => r.id === 'skill:release-skill'), false,
      'global skill excluded in conversation contextOnly')
    assert.equal(scopedView.rows.some((r) => r.id === 'conv:99'), false,
      'other conversation excluded in conversation contextOnly')
    assert.equal(scopedView.rows.some((r) => r.id === 'msg:99:1'), false,
      'other conversation message excluded in conversation contextOnly')
    const msgSection = scopedView.sections.find((s) => s.key === 'messages')!
    assert.equal(msgSection.items.length, CONTEXT_ONLY_ASYNC_LIMIT, 'contextOnly caps async messages at 24')
    assert.equal(msgSection.totalCount, msgSection.items.length,
      'contextOnly reports honest count with no fake global total')
    assert.equal(msgSection.viewAllScope, undefined)

    const prefixOverride = catalogView(convCatalog, { query: '> theme', contextOnly: true })
    assert.equal(prefixOverride.effectiveContextOnly, false)
    assert.equal(prefixOverride.effectiveScope, 'commands')
    assert.ok(prefixOverride.rows.some((r) => r.id === 'builtin:toggle-theme'))

    const hashOverride = catalogView(convCatalog, { query: '#99', contextOnly: true })
    assert.equal(hashOverride.effectiveContextOnly, false)
    assert.equal(hashOverride.effectiveScope, 'conversations')
    assert.equal(hashOverride.rows[0]?.id, 'conv:99')

    const manyProviders: ProviderConfig[] = Array.from({ length: 26 }, (_, idx) => ({
      id: `gw-${idx}`,
      label: `Gateway ${idx}`,
      baseUrl: `https://gw-${idx}.example.com/v1`,
      protocol: 'openai',
      models: [],
      enabled: true,
    }))
    const modelsCatalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'models' },
        providers: manyProviders,
        credentials: [{ id: 'gw-0', configured: true }],
      }),
    )
    assert.ok(modelsCatalog.contextItems.some((c) => c.id === 'builtin:create-model-gateway'))
    const modelsEmpty = catalogView(modelsCatalog)
    assert.equal(modelsEmpty.sections[0]?.key, 'context')
    assert.equal(modelsEmpty.sections[1]?.key, 'surface-context')
    assert.ok(modelsEmpty.sections[1]!.items.some((i) => i.id === 'builtin:open-models-defaults'))
    assert.ok(modelsEmpty.sections[1]!.items.some((i) => i.id === 'provider:gw-0'))

    const modelsContextOnlyEmpty = catalogView(modelsCatalog, { contextOnly: true })
    assert.equal(modelsContextOnlyEmpty.rows.length, CONTEXT_ONLY_SYNC_LIMIT)
    assert.equal(modelsContextOnlyEmpty.rows.some((r) => r.id === 'builtin:new-conversation'), false,
      'global non-models context command excluded in models contextOnly')
    assert.ok(modelsContextOnlyEmpty.rows.some((r) => r.id === 'builtin:create-model-gateway'))
  })

  test('recent conversations prioritize same profile on standby/conversation while keeping urgent attention first', () => {
    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'agent', profileId: 'coder' },
        conversations: [
          makeConv(1, { title: 'Writer error', profileId: 'writer', status: 'error', updatedAt: 100 }),
          makeConv(2, { title: 'Writer newer idle', profileId: 'writer', status: 'idle', updatedAt: 5000 }),
          makeConv(3, { title: 'Coder older idle', profileId: 'coder', status: 'idle', updatedAt: 2000 }),
          makeConv(4, { title: 'Coder newest idle', profileId: 'coder', status: 'idle', updatedAt: 3000 }),
        ],
        profiles: [{ id: 'coder', name: 'Coder' }, { id: 'writer', name: 'Writer' }],
      }),
    )
    assert.deepEqual(catalog.recentConversationItems.map((i) => i.id), ['conv:1', 'conv:4', 'conv:3', 'conv:2'])
  })

  test('regressions: empty-state frecency dedup, view:* swap only on setting intent, no false View-all, strict #id FTS filter, prompt templates', () => {
    const plugins = [mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' })]
    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        profiles: [{ id: 'coder', name: 'Coder' }],
        plugins,
        enabledPluginIds: new Set(['builtin:workflow']),
        groupedUi: {
          screens: [
            {
              pluginId: 'builtin:workflow',
              spec: {
                id: 'library',
                label: { en: 'Workflow Library', 'zh-CN': '工作流库' },
                description: { en: 'Browse saved workflows', 'zh-CN': '浏览已保存工作流' },
                keywords: ['workflow', 'pipeline'],
              },
            },
          ],
        },
      }),
    )
    const { pageItems } = catalog

    const emptyDedup = viewFor({
      pageItems,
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

    const wfSettingsIntent = viewFor({ query: 'workflow settings', pageItems }).rows.find(
      (r) => r.id === 'view:builtin:workflow/library',
    )
    assert.deepEqual(wfSettingsIntent?.intent, {
      type: 'navigate',
      target: { kind: 'plugins', pluginId: 'builtin:workflow' },
    })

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
    assert.equal(viewFor({ query: 'workf', pageItems,
      asyncPluginItems }).sections.find((s) => s.key === 'pages')?.viewAllScope, undefined)

    const convs = [makeConv(42, { title: 'Target thread' }), makeConv(99, { title: 'Other thread' })]
    const pinWithMessages = viewFor({
      query: '#42',
      conversationItems: buildLocalConversationItems(convs, tEn),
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
    const tplMatch = viewFor({ query: '模板', pageItems: zhCatalog.pageItems, commandItems: zhCatalog.commandItems })
    assert.ok(tplMatch.rows.some((r) => r.id === 'builtin:open-prompt-templates'))
    assert.ok(tplMatch.rows.some((r) => r.id === 'template:daily-standup'))
    assert.deepEqual(
      viewFor({ query: '新建模板',
        commandItems: zhCatalog.commandItems }).rows.find((r) => r.id === 'builtin:create-prompt-template')?.intent,
      { type: 'navigate', target: { kind: 'profiles', tab: 'templates', templateId: 'new' } },
    )

    const notesPlugin = mkPlugin('builtin:notes', { en: 'Notes', 'zh-CN': '笔记' })
    const screenOnlyCmd: CommandSpec = {
      id: 'view-captures',
      title: { en: 'View Captures', 'zh-CN': '查看笔记' },
      screenIds: ['library'],
      target: 'screen:builtin:notes/library?tab=captures',
    }
    const unrelatedCatalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'overview' },
        plugins: [notesPlugin],
        groupedUi: { commands: [{ pluginId: 'builtin:notes', spec: screenOnlyCmd }] },
      }),
    )
    assert.equal(
      catalogView(unrelatedCatalog).rows.some((r) => r.id === 'plugin:builtin:notes/view-captures'),
      false,
      'screenIds-scoped command must not leak into empty-state Quick Actions on unrelated surfaces',
    )
    assert.ok(catalogView(unrelatedCatalog,
      { query: 'captures' }).rows.some((r) => r.id === 'plugin:builtin:notes/view-captures'))
    const notesScreenCatalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'library' },
        plugins: [notesPlugin],
        groupedUi: { commands: [{ pluginId: 'builtin:notes', spec: screenOnlyCmd }] },
      }),
    )
    assert.ok(notesScreenCatalog.contextItems.some((i) => i.id === 'plugin:builtin:notes/view-captures'))

    assert.deepEqual(
      buildAsyncPluginResourceItems(
        [{ id: 'builtin:notes/ghost', pluginId: 'builtin:notes', itemId: 'ghost', title: 'Ghost Note',
          target: 'screen:builtin:notes/library', score: 90 }],
        [],
        [{ ...notesPlugin, enabled: false }],
        'en',
      ),
      [],
    )
  })

  test('workspace tabs integration: empty-state MRU bounce, semantic tab groups, 0ms multi-doc dedup, bounded open-tab boost, and status filtering', () => {
    const notesPlugin = mkPlugin('builtin:notes', { en: 'Notes', 'zh-CN': '笔记' })
    const notesScreenSpec = {
      id: 'library',
      label: { en: 'Notes', 'zh-CN': '笔记' },
      icon: 'file-text',
      workspaceTabs: { keyParams: ['note'], requiredKeyParams: ['note'], titleParam: 'note', itemIcon: 'file-text' },
    }
    const convs = [
      makeConv(10, { title: 'Deploy checklist' }),
      makeConv(11, { title: 'Deploy retro' }),
      makeConv(12, { title: 'Archived deploy', updatedAt: 999_999 }),
    ]
    const openKeyNoteA = 'screen:builtin:notes/library?note=docs%2Fdeploy-guide.md'
    const openKeyNoteB = 'screen:builtin:notes/library?note=docs%2Froadmap.md'

    const workspaceTabs = {
      strip: {
        activeKey: 'c/10',
        mru: ['c/10', openKeyNoteA, 'c/11', openKeyNoteB, 'settings:models'],
        tabs: [
          { key: 'c/10', label: 'Deploy checklist', icon: 'message-square' as const, preview: false, fixed: false },
          { key: openKeyNoteA, label: 'deploy-guide.md', icon: 'file-text' as const, preview: false, fixed: false,
            dirty: true },
          { key: 'c/11', label: 'Deploy retro', icon: 'message-square' as const, preview: false, fixed: false,
            statusTone: 'blocked' as const, statusLabel: 'Awaiting approval' },
          { key: openKeyNoteB, label: 'roadmap.md', icon: 'file-text' as const, preview: true, fixed: false },
          { key: 'settings:models', label: 'Models', icon: 'cpu' as const, preview: true, fixed: false },
        ],
      },
      targetByKey: {
        'c/10': { kind: 'conversation' as const, conversationId: 10 },
        [openKeyNoteA]: { kind: 'screen' as const, pluginId: 'builtin:notes', screenId: 'library',
          params: { note: 'docs/deploy-guide.md' } },
        'c/11': { kind: 'conversation' as const, conversationId: 11 },
        [openKeyNoteB]: { kind: 'screen' as const, pluginId: 'builtin:notes', screenId: 'library',
          params: { note: 'docs/roadmap.md' } },
        'settings:models': { kind: 'models' as const },
      },
      persistedLabels: {},
      conversationBaselines: {},
      suppressedAutoPinKeys: [],
      recentlyClosed: [
        { key: 'c/12', label: 'Archived deploy', target: { kind: 'conversation' as const, conversationId: 12 },
          closedAt: 1000 },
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

    const allEmpty = catalogView(catalog)
    assert.equal(allEmpty.sections[0]?.key, 'open-tabs')
    assert.equal(allEmpty.sections[0]?.items[0]?.workspaceTabKey, openKeyNoteA)
    assert.equal(allEmpty.sections[0]?.items.some((i) => i.workspaceTabKey === 'c/10'), false)
    assert.equal(allEmpty.sections[0]?.viewAllScope, 'tabs')
    assert.equal(allEmpty.scopeCounts.tabs, 5)
    assert.equal(allEmpty.scopeCounts.all, allEmpty.rows.length)
    assert.equal(allEmpty.sections.find((s) => s.key === 'recent')?.items.some((i) => i.workspaceTabKey === 'c/11'),
      false)

    const tabsEmpty = catalogView(catalog, { scope: 'tabs' })
    const openSections = tabsEmpty.sections.filter((s) => s.key === 'open-tabs')
    assert.equal(openSections.length, 3, '5 tabs across Conversations, Notes, and Settings must group into 3 sections')
    assert.deepEqual(
      openSections.map((s) => s.sectionId),
      ['open-tabs:conversations', 'open-tabs:screen:builtin:notes/library', 'open-tabs:settings'],
    )
    assert.deepEqual(openSections[0]?.items.map((i) => i.workspaceTabKey), ['c/10', 'c/11'])
    const notesGroupSec = openSections.find((s) => s.sectionId === 'open-tabs:screen:builtin:notes/library')!
    assert.deepEqual(notesGroupSec.items.map((i) => i.workspaceTabKey), [openKeyNoteA, openKeyNoteB])
    assert.equal(notesGroupSec.directoryAction?.target.kind, 'screen')
    assert.equal(notesGroupSec.items[0]?.subtitle, 'docs')
    const closedSec = tabsEmpty.sections.find((s) => s.key === 'closed-tabs')
    assert.equal(closedSec?.items.length, 1)
    assert.deepEqual(closedSec?.items[0]?.intent, {
      type: 'reopen-closed-tab',
      tabKey: 'c/12',
      splitTarget: { kind: 'conversation', conversationId: 12 },
    })

    const asyncNoteHits = buildAsyncPluginResourceItems(
      [
        { id: 'notes:deploy-guide', pluginId: 'builtin:notes', itemId: 'docs/deploy-guide.md', title: 'deploy-guide.md',
          target: 'screen:builtin:notes/library?note=docs%2Fdeploy-guide.md', score: 95 },
        { id: 'notes:deploy-legacy', pluginId: 'builtin:notes', itemId: 'docs/deploy-legacy.md',
          title: 'deploy-legacy.md', target: 'screen:builtin:notes/library?note=docs%2Fdeploy-legacy.md', score: 90 },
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
    const searchAll = catalogView(catalog,
      { query: 'deploy', asyncPluginItems: asyncNoteHits, asyncMessageItems: asyncMessages })
    const guideMatches = searchAll.rows.filter((r) => r.title === 'deploy-guide.md')
    assert.equal(guideMatches.length, 1)
    assert.equal(guideMatches[0]?.isAsync, undefined)
    assert.ok(searchAll.rows.some((r) => r.title === 'deploy-legacy.md' && r.isAsync === true))
    assert.ok(searchAll.rows.some((r) => r.id === 'msg:10:501'))
    assert.equal(catalog.pageItems.find((i) => i.id === 'view:builtin:notes/library')?.workspaceTabKey, undefined)

    const tabFilter = (query: string) =>
      viewFor({
        query,
        scope: 'tabs',
        openTabItems: catalog.openTabItems,
        closedTabItems: catalog.closedTabItems,
        tabGroups: catalog.tabGroups,
      }).rows.map((r) => r.workspaceTabKey)
    assert.deepEqual(tabFilter('unsaved'), [openKeyNoteA])
    assert.deepEqual(tabFilter('待审批'), ['c/11'])

    const convSearch = viewFor({
      query: 'deploy',
      scope: 'conversations',
      openTabItems: catalog.openTabItems,
      closedTabItems: catalog.closedTabItems,
      conversationItems: catalog.conversationItems,
    })
    assert.deepEqual(convSearch.rows.slice(0, 3).map((r) => r.conv?.id), [10, 11, 12])
  })

  test('buildAsyncPluginResourceItems maps declarative secondaryAction (navigate & plugin-action) and drops invalid targets', () => {
    const plugins = [mkPlugin('builtin:workflow', { en: 'Workflows', 'zh-CN': '工作流' })]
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
          secondaryAction: { label: 'Run', target: 'javascript:alert(1)' },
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
        confirm: { title: '确认运行预设', description: '发布到生产环境', confirmText: '确认运行' },
      },
    })
    assert.deepEqual(items[1]?.secondaryAction, {
      label: '运行记录',
      icon: 'git-branch',
      intent: {
        type: 'navigate',
        target: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'library', params: { tab: 'runs' } },
      },
    })
    assert.equal(items[2]?.secondaryAction, undefined)
  })

  test('quoted exact phrase parsing, dedicated-scope Load More expansion, overview jump action, and in-memory query history', () => {
    assert.deepEqual(parseOmniboxQuery('"port forward" builtin:notes', 'all').tokens, ['port forward', 'builtin:notes'])
    assert.deepEqual(parseOmniboxQuery('"port forward', 'all').tokens, ['"port', 'forward'])
    assert.deepEqual(
      resolveTitleHighlightSegments('Open Port Forward Rules', undefined, '"port forward"')
        .filter((s) => s.highlighted)
        .map((s) => s.text),
      ['Port Forward'],
    )

    const manyConvs = Array.from({ length: 35 },
      (_, idx) => makeConv(idx + 1, { title: `Deploy checklist ${idx + 1}` }))
    const convItems = buildLocalConversationItems(manyConvs, tEn)

    const initialView = viewFor({
      query: 'Deploy',
      scope: 'conversations',
      conversationItems: convItems,
      formatOverviewFilterLabel: () => 'Filter in overview',
    })
    assert.equal(initialView.sections[0]?.items.length, DEDICATED_SCOPE_SYNC_LIMIT)
    assert.equal(initialView.hasMoreLocal, true)
    assert.deepEqual(initialView.sections[0]?.directoryAction, {
      label: 'Filter in overview',
      target: { kind: 'overview', params: { q: 'Deploy' } },
    })

    const expandedView = viewFor({
      query: 'Deploy',
      scope: 'conversations',
      expanded: true,
      conversationItems: convItems,
      formatOverviewFilterLabel: () => 'Filter in overview',
    })
    assert.equal(expandedView.sections[0]?.items.length, Math.min(35, EXPANDED_SCOPE_SYNC_LIMIT))
    assert.equal(expandedView.hasMoreLocal, false)

    clearOmniboxQueryHistory()
    assert.deepEqual(getOmniboxQueryHistory(), [])
    recordOmniboxQueryHistory('   ')
    assert.deepEqual(getOmniboxQueryHistory(), [])
    for (let i = 1; i <= MAX_OMNIBOX_QUERY_HISTORY + 2; i += 1) recordOmniboxQueryHistory(`query-${i}`)
    assert.equal(getOmniboxQueryHistory().length, MAX_OMNIBOX_QUERY_HISTORY)
    assert.equal(getOmniboxQueryHistory()[0], `query-${MAX_OMNIBOX_QUERY_HISTORY + 2}`)
    recordOmniboxQueryHistory('query-4')
    assert.equal(getOmniboxQueryHistory()[0], 'query-4')
    clearOmniboxQueryHistory()
    assert.deepEqual(getOmniboxQueryHistory(), [])
  })

  test('buildQuotaSection deduplicates against seenIds, records totalCount before Top-K truncation, enforces quota cap, and omits empty sections', () => {
    const makeItem = (id: string): OmniboxItem => ({
      id,
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: id,
      searchTerms: { primary: [id] },
      intent: { type: 'navigate', target: { kind: 'overview' } },
    })
    const seen = new Set<string>(['already'])
    const section = buildQuotaSection({
      key: 'pages',
      zone: 'sync',
      items: ['already', 'p1', 'p2', 'p3'].map(makeItem),
      quota: 2,
      seenIds: seen,
      viewAllScope: 'pages',
    })
    assert.ok(section !== null)
    assert.deepEqual(section.items.map((x) => x.id), ['p1', 'p2'])
    assert.equal(section.totalCount, 3)
    assert.equal(section.viewAllScope, 'pages')
    assert.equal(seen.has('p1'), true)
    assert.equal(seen.has('p2'), true)
    assert.equal(seen.has('p3'), false)

    assert.equal(
      buildQuotaSection({ key: 'commands', zone: 'sync', items: [makeItem('p1')], quota: 4, seenIds: seen }),
      null,
    )
  })

  test('Chinese Pinyin, initials, polyphones, UTF-16 highlights, subtitle highlights, and conversation fuzzy/pinyin matching', () => {
    const catalog = collectOmniboxDomainCatalog(
      makeDomainCtx({
        locale: 'zh-CN',
        conversations: [
          makeConv(1, { title: '部署流水线排障', profileId: 'coder' }),
          makeConv(2, { title: 'Port Forward Debug', profileId: 'coder' }),
        ],
        plugins: [
          mkPlugin('builtin:workflow', { en: 'Workflow', 'zh-CN': '工作流' }),
          mkPlugin('builtin:port-forward', { en: 'Port Forward', 'zh-CN': '端口转发' }),
        ],
        enabledPluginIds: new Set(['builtin:workflow', 'builtin:port-forward']),
        groupedUi: {
          screens: [
            {
              pluginId: 'builtin:workflow',
              spec: {
                id: 'runs',
                label: { en: 'Workflow Runs', 'zh-CN': '工作流运行' },
                description: { en: 'Inspect workflow runs', 'zh-CN': '查看工作流运行状态' },
              },
            },
            {
              pluginId: 'builtin:port-forward',
              spec: {
                id: 'tunnels',
                label: { en: 'Port Forward', 'zh-CN': '端口转发' },
                description: { en: 'Manage TCP tunnels', 'zh-CN': '管理 TCP 端口映射' },
              },
            },
          ],
        },
        profiles: [{ id: 'coder', name: '代码助手' }],
      }),
    )

    // Pinyin initials (`gzl` -> 工作流运行) + UTF-16 title highlights on Chinese chars
    const gzlHit = viewFor({ query: 'gzl', pageItems: catalog.pageItems }).rows.find(
      (r) => r.id === 'view:builtin:workflow/runs',
    )
    assert.ok(gzlHit !== undefined, 'gzl initials should match 工作流运行')
    assert.deepEqual(
      resolveTitleHighlightSegments(gzlHit.title, gzlHit.titleHighlights, 'gzl')
        .filter((s) => s.highlighted)
        .map((s) => s.text),
      ['工作流'],
    )

    // Full Pinyin (`duankou` -> 端口转发)
    assert.ok(
      viewFor({ query: 'duankou', pageItems: catalog.pageItems }).rows.some(
        (r) => r.id === 'view:builtin:port-forward/tunnels',
      ),
    )

    // Polyphone matching (`juese` and `jiaose` and `js` -> 角色中心)
    for (const q of ['juese', 'jiaose', 'js']) {
      assert.ok(
        viewFor({ query: q, pageItems: catalog.pageItems }).rows.some(
          (r) => r.id === 'builtin:open-profile-editor',
        ),
        `${q} should match 角色中心`,
      )
    }

    // Multi-token Pinyin (`gzl yx` -> 工作流运行)
    assert.ok(
      viewFor({ query: 'gzl yx', pageItems: catalog.pageItems }).rows.some(
        (r) => r.id === 'view:builtin:workflow/runs',
      ),
    )

    // Non-message subtitle highlights (matching `tcp` in `管理 TCP 端口映射`)
    const tcpHit = viewFor({ query: 'tcp', pageItems: catalog.pageItems }).rows.find(
      (r) => r.id === 'view:builtin:port-forward/tunnels',
    )
    assert.ok(tcpHit !== undefined)
    assert.deepEqual(
      resolveSubtitleHighlightSegments(tcpHit.subtitle!, tcpHit.subtitleHighlights, 'tcp')
        .filter((s) => s.highlighted)
        .map((s) => s.text),
      ['TCP'],
    )

    // Conversation Pinyin (`bushu` / `bslsx`) and ASCII acronym (`pf`)
    assert.ok(
      viewFor({ query: 'bushu', conversationItems: catalog.conversationItems }).rows.some(
        (r) => r.id === 'conv:1',
      ),
    )
    assert.ok(
      viewFor({ query: 'bslsx', conversationItems: catalog.conversationItems }).rows.some(
        (r) => r.id === 'conv:1',
      ),
    )
    assert.ok(
      viewFor({ query: 'pf', conversationItems: catalog.conversationItems }).rows.some(
        (r) => r.id === 'conv:2',
      ),
    )
  })

  test('unfiltered workspace snapshots require a current-query match while server hits retain fallback ranking', () => {
    const conversations = [
      makeConv(1, { title: '失败处理记录', profileId: 'coder' }),
      makeConv(2, { title: '工具调用记录', profileId: 'coder' }),
    ]
    const fileItems = buildAsyncWorkspaceFileItems(
      [
        { id: 'AGENTS.md', label: 'AGENTS.md', conversationId: 1, serverQuery: '' },
        { id: 'README.md', label: 'README.md', conversationId: 1, serverQuery: '' },
        { id: 'CHANGELOG.md', label: 'CHANGELOG.md', conversationId: 1, serverQuery: '' },
        { id: 'docs/失败处理指南.md', label: '失败处理指南.md', conversationId: 1, serverQuery: '' },
        { id: 'docs/工具调用.md', label: '工具调用.md', conversationId: 1, serverQuery: '' },
        { id: 'src/server-result.ts', label: 'server-result.ts', conversationId: 1, serverQuery: 'shibai' },
      ],
      conversations[0],
      tZh,
    )
    const conversationItems = buildLocalConversationItems(conversations, tZh)
    const activeSurface = { kind: 'conversation' as const, conversationId: 1, profileId: 'coder' }

    const resultIds = (query: string) =>
      viewFor({ query, activeSurface, asyncFileItems: fileItems, conversationItems }).rows.map((row) => row.id)

    for (const [query, conversationId, path] of [
      ['shibai', 1, 'docs/失败处理指南.md'],
      ['gongju', 2, 'docs/工具调用.md'],
      ['gjdy', 2, 'docs/工具调用.md'],
    ] as const) {
      const ids = resultIds(query)
      for (const name of ['AGENTS.md', 'README.md', 'CHANGELOG.md']) {
        assert.ok(!ids.includes(`workspace-file:1:${name}`), `${query} must not show the unrelated ${name}`)
      }
      assert.ok(ids.includes(`conv:${conversationId}`), `${query} keeps the matching conversation`)
      assert.ok(ids.includes(`workspace-file:1:${path}`), `${query} keeps the matching file`)
    }
    const fallbackId = 'workspace-file:1:src/server-result.ts'
    assert.ok(resultIds('shibai').includes(fallbackId))
    assert.ok(!resultIds('shibaix').includes(fallbackId), 'a carried prefix hit needs a match on extension')
  })

  test('workspace files joint search with messages, contextOnly scope isolation, and recently closed surfacing in All', () => {
    const conv1 = makeConv(1, { title: 'Omnibox Polish', profileId: 'coder', cwd: '/repo' })
    const conv2 = makeConv(2, { title: 'Other Thread', profileId: 'writer', cwd: '/other' })
    const fileItems = buildAsyncWorkspaceFileItems(
      [
        { id: 'packages/web/src/omnibox/matcher.ts', label: 'matcher.ts', icon: 'file-code', conversationId: 1, serverQuery: 'matcher' },
        { id: 'docs/设计文档.md', label: '设计文档.md', icon: 'file-text', conversationId: 1, serverQuery: '' },
      ],
      conv1,
      tZh,
    )
    const messageItems = buildAsyncMessageItems(
      [
        { conversationId: 1, entryId: 10, title: 'Omnibox Polish', snippet: 'update matcher rules' },
        { conversationId: 2, entryId: 20, title: 'Other Thread', snippet: 'matcher fallback' },
      ],
      [conv1, conv2],
      tZh,
      1,
    )

    const convSurface = { kind: 'conversation' as const, conversationId: 1, profileId: 'coder' }
    const jointView = viewFor({
      query: 'matcher',
      activeSurface: convSurface,
      asyncFileItems: fileItems,
      asyncMessageItems: messageItems,
      conversationItems: buildLocalConversationItems([conv1, conv2], tZh),
    })
    assert.ok(jointView.rows.some((r) => r.id === 'workspace-file:1:packages/web/src/omnibox/matcher.ts'))
    assert.ok(jointView.rows.some((r) => r.id === 'msg:1:10'))

    // Pinyin matches Chinese workspace filename (`sheji` -> `设计文档.md`)
    const pinyinFileView = viewFor({
      query: 'sheji',
      activeSurface: convSurface,
      asyncFileItems: fileItems,
    })
    assert.ok(pinyinFileView.rows.some((r) => r.id === 'workspace-file:1:docs/设计文档.md'))

    // contextOnly on unrelated surface (`overview`) excludes conv 1 workspace files
    const isolatedOverview = viewFor({
      query: 'matcher',
      activeSurface: { kind: 'overview' },
      contextOnly: true,
      asyncFileItems: fileItems,
      asyncMessageItems: messageItems,
    })
    assert.equal(
      isolatedOverview.rows.some((r) => r.id.startsWith('workspace-file:1:')),
      false,
      'conv 1 workspace files must not leak into overview contextOnly mode',
    )

    // Recently closed tabs surface in All search too
    const catalogWithClosed = collectOmniboxDomainCatalog(
      makeDomainCtx({
        activeTarget: { kind: 'overview' },
        conversations: [conv1, conv2],
        workspaceTabs: {
          strip: {
            activeKey: 'overview',
            mru: ['overview'],
            tabs: [{ key: 'overview', label: 'Overview', icon: 'activity', preview: false, fixed: false }],
          },
          targetByKey: { overview: { kind: 'overview' } },
          persistedLabels: {},
          conversationBaselines: {},
          suppressedAutoPinKeys: [],
          recentlyClosed: [
            {
              key: 'c/2',
              label: 'Other Thread',
              target: { kind: 'conversation', conversationId: 2 },
            },
          ],
        },
      }),
    )
    const closedSearch = catalogView(catalogWithClosed, { query: 'Other' })
    assert.ok(
      closedSearch.sections.some((s) => s.key === 'closed-tabs' && s.items.some((i) => i.workspaceTabKey === 'c/2')),
      'recently closed tabs should surface in All search results',
    )
  })

  test('Pinyin dictionary avoids ICU boundary shifts, covers #153 regressions + polyphones + UI corpus', () => {
    const regressions: Array<[word: string, queries: string[]]> = [
      ['失败', ['shibai', 'sb']],
      ['加载', ['jiazai', 'jz']],
      ['升级', ['shengji', 'sj']],
      ['层级', ['cengji', 'cj']],
      ['私有', ['siyou', 'sy']],
      ['左边', ['zuobian', 'zb']],
      ['注册', ['zhuce', 'zc']],
      ['地址', ['dizhi', 'dz']],
      ['了解', ['liaojie', 'lj']],
      ['地方', ['difang', 'df']],
      ['落地', ['luodi', 'ld']],
      ['好了', ['haole', 'hl']],
      ['明了', ['mingliao', 'ml']],
      ['点击', ['dianji', 'dj']],
      ['垃圾', ['laji', 'lj']],
      ['剔除', ['tichu', 'tc']],
      ['数据帧', ['shujuzhen', 'shujuzheng', 'sjz']],
      ['嗯好', ['enhao', 'eh']],
      ['工作流', ['gongzuoliu', 'gzl']],
      ['重命名', ['chongmingming', 'zhongmingming', 'cmm', 'zmm']],
    ]
    for (const [word, queries] of regressions) {
      for (const q of queries) {
        const hit = matchChinesePinyin(word, q)
        assert.ok(hit !== null, `expected "${q}" to match "${word}" (chars: ${[...word].map((c) => `${c}:${getCharPinyins(c).join('/')}`).join(', ')})`)
      }
    }

    assert.ok(getCharPinyins('失').includes('shi'))
    assert.ok(getCharPinyins('加').includes('jia'))
    assert.ok(getCharPinyins('击').includes('ji'))
    assert.ok(getCharPinyins('圾').includes('ji'))
    assert.ok(getCharPinyins('哒').includes('da'))
    assert.ok(getCharPinyins('剔').includes('ti'))
    assert.ok(getCharPinyins('嗯').includes('en'))
    assert.deepEqual(getCharPinyins('地').slice(0, 2), ['di', 'de'])
    assert.deepEqual(getCharPinyins('了').slice(0, 2), ['le', 'liao'])

    // Every CJK character used in core UI i18n bundles must resolve non-empty readings deterministically
    const bundles = [modalsMessages, commonMessages, conversationMessages, shellMessages]
    const seenChars = new Set<string>()
    for (const bundle of bundles) {
      for (const entry of Object.values(bundle)) {
        const zh = (entry as { 'zh-CN'?: string })['zh-CN']
        if (typeof zh !== 'string') continue
        for (const m of zh.matchAll(/[\u4e00-\u9fff]/g)) {
          seenChars.add(m[0])
        }
      }
    }
    assert.ok(seenChars.size > 300)
    for (const ch of seenChars) {
      assert.ok(getCharPinyins(ch).length > 0, `expected non-empty pinyin reading for UI char "${ch}"`)
    }
  })

  test('resolveWorkspaceFileSearchProviders discovers active in-scope purpose=workspace-files providers without plugin-ID hardcoding', () => {
    const conv = makeConv(1, { profileId: 'coder', nodeId: 'local' })
    const customPlugin = makeBasePlugin({ id: 'custom:indexer', name: { en: 'Indexer', 'zh-CN': '索引' }, enabled: true })
    const disabledPlugin = makeBasePlugin({ id: 'custom:disabled', name: { en: 'Disabled', 'zh-CN': '停用' }, enabled: false })
    const actions: ActionManifest[] = [
      {
        id: 'search_files',
        pluginId: 'custom:indexer',
        description: 'Search files',
        visibility: 'public',
        idempotent: true,
        inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } },
        outputSchema: { type: 'object' },
      },
      {
        id: 'search_files',
        pluginId: 'custom:disabled',
        description: 'Search files',
        visibility: 'public',
        idempotent: true,
        inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } },
        outputSchema: { type: 'object' },
      },
      {
        id: 'mutating_action',
        pluginId: 'custom:indexer',
        description: 'Mutate',
        visibility: 'public',
        idempotent: false,
        inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } },
        outputSchema: { type: 'object' },
      },
    ]

    const providers = resolveWorkspaceFileSearchProviders({
      activeConversation: conv,
      plugins: [customPlugin, disabledPlugin],
      actions,
      composerCompleters: [
        {
          pluginId: 'custom:indexer',
          spec: {
            id: 'ws-files',
            label: 'Files',
            trigger: '@',
            priority: 60,
            purpose: 'workspace-files',
            source: { kind: 'action', actionId: 'search_files' },
          },
        },
        {
          pluginId: 'custom:indexer',
          spec: {
            id: 'no-purpose',
            label: 'Other',
            trigger: '@',
            source: { kind: 'action', actionId: 'search_files' },
          },
        },
        {
          pluginId: 'custom:indexer',
          spec: {
            id: 'out-of-scope',
            label: 'Scoped',
            trigger: '@',
            scope: { profileIds: ['other'] },
            purpose: 'workspace-files',
            source: { kind: 'action', actionId: 'search_files' },
          },
        },
        {
          pluginId: 'custom:indexer',
          spec: {
            id: 'non-idempotent',
            label: 'Bad',
            trigger: '@',
            purpose: 'workspace-files',
            source: { kind: 'action', actionId: 'mutating_action' },
          },
        },
        {
          pluginId: 'custom:disabled',
          spec: {
            id: 'disabled-ws',
            label: 'Disabled',
            trigger: '@',
            purpose: 'workspace-files',
            source: { kind: 'action', actionId: 'search_files' },
          },
        },
      ],
    })

    assert.deepEqual(providers, [{ pluginId: 'custom:indexer', actionId: 'search_files', priority: 60 }])
  })

  test('fetchWorkspaceFilePreviewHead cancels streaming oversized files at byte cap and binary responses immediately', async () => {
    let pulledChunks = 0
    let cancelled = false
    const restore = stubFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('big.ts')) {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulledChunks += 1
            if (pulledChunks > 10) {
              controller.close()
              return
            }
            const chunk = new Uint8Array(32 * 1024)
            chunk.fill(65) // 'A'
            controller.enqueue(chunk)
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain',
            'Content-Length': String(320 * 1024),
          },
        })
      }
      const binStream = new ReadableStream<Uint8Array>({
        pull() {
          pulledChunks += 1
        },
        cancel() {
          cancelled = true
        },
      })
      return new Response(binStream, {
        status: 200,
        headers: {
          'Content-Type': 'image/png',
          'Content-Length': '524288',
        },
      })
    })
    try {
      const big = await fetchWorkspaceFilePreviewHead(1, 'big.ts')
      assert.equal(big.status, 'ready')
      if (big.status === 'ready') {
        assert.equal(big.truncated, true)
        assert.equal(big.text.length, OMNIBOX_PREVIEW_MAX_FILE_BYTES)
      }
      assert.equal(cancelled, true, 'oversized text stream must be cancelled at maxBytes')
      assert.ok(pulledChunks <= 3, `expected stream cancellation before draining 10 chunks (pulled ${pulledChunks})`)

      pulledChunks = 0
      cancelled = false
      const bin = await fetchWorkspaceFilePreviewHead(1, 'pic.png')
      assert.deepEqual(bin, { status: 'binary', size: 524288 })
      assert.equal(cancelled, true, 'binary response stream must be cancelled immediately')
      // Web Streams pre-invokes pull() once at construction time for HWM=1; no extra chunks are pulled.
      assert.ok(pulledChunks <= 1, `binary response body must not be drained (pulled ${pulledChunks})`)
    } finally {
      restore()
    }
  })
})
