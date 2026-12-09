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
import type { OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { omniboxCenterCommands, omniboxCreateCommand, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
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

function buildModelsPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { providers, credentials, models, t } = ctx
  const modelsCrumb = t('shell.center.models')
  const items: OmniboxItem[] = [
    omniboxPageItem({
      id: 'builtin:open-provider-auth',
      surface: 'models',
      title: t('modals.palette.cmd.openModels'),
      icon: 'key',
      emptyStateVisible: true,
      search: {
        primary: [t('modals.palette.cmd.openModels'), 'Models & Credentials', '模型与凭证中心', '模型与凭据'],
        aliases: [
          'model', 'models', 'provider', 'providers', 'key', 'api key', 'credentials', 'gateway',
          '模型', '凭证', '凭据', '供应商', '网关',
        ],
        exactTokens: ['models'],
      },
      target: { kind: 'models' },
    }),
    omniboxPageItem({
      id: 'builtin:open-models-defaults',
      surface: 'models',
      title: t('modals.omnibox.page.modelsDefaults'),
      breadcrumb: [modelsCrumb],
      subtitle: t('modals.omnibox.subtitle.modelsDefaults'),
      icon: 'sliders',
      search: {
        primary: [
          t('modals.omnibox.page.modelsDefaults'),
          'Models Defaults',
          'Global Model Defaults',
          'models/defaults',
          '全局默认模型',
        ],
        breadcrumb: [modelsCrumb, 'Models', '模型'],
        aliases: [
          'models:defaults', 'models/defaults', 'default model', 'compaction', 'thinking level',
          '默认模型', '压缩模型', '思考档位', '全局默认',
        ],
        exactTokens: ['models:defaults', 'models/defaults'],
      },
      target: { kind: 'models', tab: 'defaults' },
      focusAnchor: 'models:defaults',
    }),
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
    const modelAliases: string[] = []
    for (const m of provider.models ?? []) {
      modelAliases.push(m.id, `${provider.id}/${m.id}`, m.name, ...(m.tags ?? []))
    }
    items.push(
      omniboxPageItem({
        id: `provider:${provider.id}`,
        surface: 'models',
        title: provider.name || provider.id,
        breadcrumb: [modelsCrumb],
        subtitle: provider.description || provider.baseUrl || provider.id,
        icon: 'cpu',
        statusBadge: provider.configured ? { label: t('models.configured'), tone: 'ok' } : undefined,
        affinity: { entityId: provider.id },
        search: {
          primary: [provider.name, provider.id],
          breadcrumb: [modelsCrumb, 'Models', 'Provider', '模型', '供应商'],
          aliases: [
            provider.description, provider.baseUrl, provider.protocol, provider.pluginId,
            ...modelAliases, 'provider', 'model', 'api key', '模型', '供应商', '网关',
          ],
          exactTokens: [provider.id],
        },
        target: { kind: 'models', providerId: provider.id },
        extra: { providerModels: (provider.models ?? []).map((m) => ({ id: m.id, name: m.name })) },
      }),
    )
  }

  return items
}

export const modelsOmniboxModule: OmniboxDomainModule = {
  id: 'models',
  buildPageItems: buildModelsPageItems,
  ...omniboxCenterCommands('models', (ctx, asContext) => [
    omniboxCreateCommand(
      {
        id: 'builtin:create-model-gateway',
        surface: 'models',
        title: ctx.t('modals.omnibox.cmd.createGateway'),
        crumb: ctx.t('shell.center.models'),
        primary: ['Add custom model gateway', '添加自定义模型网关'],
        breadcrumb: ['Models', '模型'],
        aliases: ['create', 'new', 'add', 'provider', 'gateway', 'model', 'models/new', '新建', '添加', '网关', '供应商'],
        target: { kind: 'models', providerId: 'new' },
      },
      asContext,
    ),
  ]),
  describeActiveSurface: (ctx) => {
    if (ctx.activeSurface.kind !== 'models') return null
    const pages = buildModelsPageItems(ctx)
    const providerItems = pages.filter((item) => item.id.startsWith('provider:'))
    const configuredProviders = providerItems.filter((item) => item.statusBadge !== undefined)
    const curatedProviders = (configuredProviders.length > 0 ? configuredProviders : providerItems).slice(
      0,
      MODELS_EMPTY_STATE_PROVIDERS_LIMIT,
    )
    const defaultsItem = pages.find((item) => item.id === 'builtin:open-models-defaults')
    const emptyStateItems: OmniboxItem[] = []
    if (defaultsItem !== undefined && ctx.activeSurface.params?.tab !== 'defaults') {
      emptyStateItems.push(defaultsItem)
    }
    emptyStateItems.push(...curatedProviders)

    const isDefaultsTab = ctx.activeSurface.params?.tab === 'defaults'
    return omniboxSurfaceSpec(ctx, 'models', {
      label: isDefaultsTab ? ctx.t('modals.omnibox.page.modelsDefaults') : ctx.t('shell.center.models'),
      icon: 'key',
      emptyStateItems,
    })
  },
}
