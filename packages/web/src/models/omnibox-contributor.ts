/**
 * Models & Credentials domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Models center + global defaults sub-tab (`models:defaults`)
 * - Merged model providers with child-model reverse lookup hints
 * - Add custom model gateway command (context command when on `models`)
 * - Models active-surface spec (curating defaults + configured providers in empty state)
 */
import type { ModelProviderSummary } from '@helmx/protocol/browser'
import type { ModelDescriptor } from '../lib/api.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { buildDefaultProviders, buildMergedProviders } from './model-center-model.js'

const MODELS_EMPTY_STATE_PROVIDERS_LIMIT = 5

function buildSyntheticCatalogFromModels(
  models: ReadonlyArray<ModelDescriptor>,
): ModelProviderSummary[] {
  const seen = new Map<string, number>()
  for (const m of models) {
    const key = m.provider.trim()
    if (key === '') continue
    seen.set(key, (seen.get(key) ?? 0) + 1)
  }
  return [...seen.entries()].map(([id, modelCount]) => ({
    id,
    name: id,
    modelCount,
    authMethods: [],
  }))
}

function buildCreateGatewayCommand(
  ctx: OmniboxDomainBuildContext,
  asContext: boolean,
): OmniboxItem {
  const { t } = ctx
  return {
    id: 'builtin:create-model-gateway',
    kind: 'command',
    scope: 'commands',
    group: asContext ? 'context' : 'commands',
    title: t('modals.omnibox.cmd.createGateway'),
    breadcrumb: [t('shell.center.models')],
    icon: 'plus',
    emptyStateVisible: asContext,
    affinity: { surfaces: ['models'] },
    searchTerms: {
      primary: dedupeStrings([t('modals.omnibox.cmd.createGateway'), 'Add custom model gateway', '添加自定义模型网关']),
      breadcrumb: [t('shell.center.models'), 'Models', '模型'],
      aliases: ['create', 'new', 'add', 'provider', 'gateway', 'model', 'models/new', '新建', '添加', '网关', '供应商'],
    },
    intent: { type: 'navigate', target: { kind: 'models', providerId: 'new' } },
  }
}

function buildModelsPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { providers, credentials, models, t } = ctx
  const modelsCrumb = t('shell.center.models')
  const items: OmniboxItem[] = [
    {
      id: 'builtin:open-provider-auth',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: t('modals.palette.cmd.openModels'),
      icon: 'key',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: { surfaces: ['models'] },
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.openModels'), 'Models & Credentials', '模型与凭证中心', '模型与凭据']),
        aliases: ['model', 'models', 'provider', 'providers', 'key', 'api key', 'credentials', 'gateway', '模型', '凭证', '凭据', '供应商', '网关'],
        exactTokens: ['models'],
      },
      intent: { type: 'navigate', target: { kind: 'models' } },
    },
    {
      id: 'builtin:open-models-defaults',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: t('modals.omnibox.page.modelsDefaults'),
      breadcrumb: [modelsCrumb],
      subtitle: t('modals.omnibox.subtitle.modelsDefaults'),
      icon: 'sliders',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: { surfaces: ['models'] },
      searchTerms: {
        primary: dedupeStrings([
          t('modals.omnibox.page.modelsDefaults'),
          'Models Defaults',
          'Global Model Defaults',
          'models/defaults',
          '全局默认模型',
        ]),
        breadcrumb: dedupeStrings([modelsCrumb, 'Models', '模型']),
        aliases: [
          'models:defaults',
          'models/defaults',
          'default model',
          'compaction',
          'thinking level',
          '默认模型',
          '压缩模型',
          '思考档位',
          '全局默认',
        ],
        exactTokens: ['models:defaults', 'models/defaults'],
      },
      intent: { type: 'navigate', target: { kind: 'models', tab: 'defaults' }, focusAnchor: 'models:defaults' },
    },
  ]

  const syntheticCatalog = buildSyntheticCatalogFromModels(models)
  const mergedProviders = buildMergedProviders(
    buildDefaultProviders(t),
    [...credentials],
    [...providers],
    [...models],
    syntheticCatalog,
    t,
  )
  for (const provider of mergedProviders) {
    const providerModels = (provider.models ?? []).map((m) => ({ id: m.id, name: m.name }))
    const modelAliases: string[] = []
    for (const m of provider.models ?? []) {
      modelAliases.push(m.id, `${provider.id}/${m.id}`, m.name, ...(m.tags ?? []))
    }
    items.push({
      id: `provider:${provider.id}`,
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: provider.name || provider.id,
      breadcrumb: [modelsCrumb],
      subtitle: provider.description || provider.baseUrl || provider.id,
      icon: 'cpu',
      statusBadge: provider.configured
        ? { label: t('models.configured'), tone: 'ok' }
        : undefined,
      emptyStateVisible: false,
      recentEligible: true,
      providerModels,
      affinity: {
        surfaces: ['models'],
        entityId: provider.id,
      },
      searchTerms: {
        primary: dedupeStrings([provider.name, provider.id]),
        breadcrumb: dedupeStrings([modelsCrumb, 'Models', 'Provider', '模型', '供应商']),
        aliases: dedupeStrings([
          provider.description,
          provider.baseUrl,
          provider.protocol,
          provider.pluginId,
          ...modelAliases,
          'provider',
          'model',
          'api key',
          '模型',
          '供应商',
          '网关',
        ]),
        exactTokens: dedupeStrings([provider.id]),
      },
      intent: { type: 'navigate', target: { kind: 'models', providerId: provider.id } },
    })
  }

  return items
}

function describeModelsSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  if (ctx.activeSurface.kind !== 'models') return null
  const isDefaultsTab = ctx.activeSurface.params?.tab === 'defaults'
  const pages = buildModelsPageItems(ctx)
  const providerItems = pages.filter((item) => item.id.startsWith('provider:'))
  const configuredProviders = providerItems.filter((item) => item.statusBadge !== undefined)
  const curatedProviders = (configuredProviders.length > 0 ? configuredProviders : providerItems).slice(
    0,
    MODELS_EMPTY_STATE_PROVIDERS_LIMIT,
  )

  const defaultsItem = pages.find((item) => item.id === 'builtin:open-models-defaults')
  const emptyStateItems: OmniboxItem[] = []
  if (defaultsItem !== undefined && !isDefaultsTab) {
    emptyStateItems.push(defaultsItem)
  }
  emptyStateItems.push(...curatedProviders)

  return {
    surface: ctx.activeSurface,
    label: isDefaultsTab ? ctx.t('modals.omnibox.page.modelsDefaults') : ctx.t('shell.center.models'),
    icon: 'key',
    sectionOrder: ['pages', 'commands', 'resources', 'conversations', 'messages'],
    emptyStateItems,
  }
}

export const modelsOmniboxModule: OmniboxDomainModule = {
  id: 'models',
  buildPageItems: buildModelsPageItems,
  buildContextCommands: (ctx) =>
    ctx.activeSurface.kind === 'models' ? [buildCreateGatewayCommand(ctx, true)] : [],
  buildCommandItems: (ctx) => [buildCreateGatewayCommand(ctx, false)],
  describeActiveSurface: describeModelsSurface,
}
