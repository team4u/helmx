import type { ModelProviderSummary } from '@helmx/protocol/browser'
import type { ModelDescriptor } from '../lib/api.js'
import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { defineOmniboxContributor, omniboxCenterCommands, omniboxCreateCommand, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { buildDefaultProviders, buildMergedProviders } from './model-center-model.js'

function buildSyntheticCatalogFromModels(models: ReadonlyArray<ModelDescriptor>): ModelProviderSummary[] {
  const seen = new Map<string, number>()
  for (const m of models) {
    const k = m.provider.trim()
    if (k) seen.set(k, (seen.get(k) ?? 0) + 1)
  }
  return [...seen.entries()].map(([id, modelCount]) => ({ id, name: id, modelCount, authMethods: [] }))
}

function buildModelsPageItems({ providers, credentials, models, t }: OmniboxDomainBuildContext): OmniboxItem[] {
  const crumb = t('shell.center.models')
  const merged = buildMergedProviders(buildDefaultProviders(t), [...credentials], [...providers], [...models], buildSyntheticCatalogFromModels(models), t)
  return [
    omniboxPageItem({
      id: 'builtin:open-provider-auth', surface: 'models', title: t('modals.palette.cmd.openModels'), icon: 'key', emptyStateVisible: true,
      search: {
        primary: [t('modals.palette.cmd.openModels'), 'Models & Credentials', '模型与凭证中心', '模型与凭据'],
        aliases: ['model', 'models', 'provider', 'providers', 'key', 'api key', 'credentials', 'gateway', '模型', '凭证', '凭据', '供应商', '网关'],
        exactTokens: ['models'],
      },
      target: { kind: 'models' },
    }),
    omniboxPageItem({
      id: 'builtin:open-models-defaults', surface: 'models', title: t('modals.omnibox.page.modelsDefaults'), breadcrumb: [crumb],
      subtitle: t('modals.omnibox.subtitle.modelsDefaults'), icon: 'sliders',
      search: {
        primary: [t('modals.omnibox.page.modelsDefaults'), 'Models Defaults', 'Global Model Defaults', 'models/defaults', '全局默认模型'],
        breadcrumb: [crumb, 'Models', '模型'],
        aliases: ['models:defaults', 'models/defaults', 'default model', 'compaction', 'thinking level', '默认模型', '压缩模型', '思考档位', '全局默认'],
        exactTokens: ['models:defaults', 'models/defaults'],
      },
      target: { kind: 'models', tab: 'defaults' }, focusAnchor: 'models:defaults',
    }),
    ...merged.map((p) => omniboxPageItem({
      id: `provider:${p.id}`, surface: 'models', title: p.name || p.id, breadcrumb: [crumb],
      subtitle: p.description || p.baseUrl || p.id, icon: 'cpu',
      statusBadge: p.configured ? { label: t('models.configured'), tone: 'ok' } : undefined,
      affinity: { entityId: p.id },
      search: {
        primary: [p.name, p.id], breadcrumb: [crumb, 'Models', 'Provider', '模型', '供应商'],
        aliases: [p.description, p.baseUrl, p.protocol, p.pluginId, ...(p.models ?? []).flatMap((m) => [m.id, `${p.id}/${m.id}`, m.name, ...(m.tags ?? [])]), 'provider', 'model', 'api key', '模型', '供应商', '网关'],
        exactTokens: [p.id],
      },
      target: { kind: 'models', providerId: p.id },
      extra: { providerModels: (p.models ?? []).map((m) => ({ id: m.id, name: m.name })) },
    })),
  ]
}

export const modelsOmniboxModule = defineOmniboxContributor({
  id: 'models',
  buildPageItems: buildModelsPageItems,
  ...omniboxCenterCommands('models', (ctx, asContext) => [
    omniboxCreateCommand({
      id: 'builtin:create-model-gateway', surface: 'models', title: ctx.t('modals.omnibox.cmd.createGateway'), crumb: ctx.t('shell.center.models'),
      primary: ['Add custom model gateway', '添加自定义模型网关'], breadcrumb: ['Models', '模型'],
      aliases: ['create', 'new', 'add', 'provider', 'gateway', 'model', 'models/new', '新建', '添加', '网关', '供应商'],
      target: { kind: 'models', providerId: 'new' },
    }, asContext),
  ]),
  describeActiveSurface: (ctx) => {
    if (ctx.activeSurface.kind !== 'models') return null
    const pages = buildModelsPageItems(ctx)
    const providerItems = pages.filter((i) => i.id.startsWith('provider:'))
    const configured = providerItems.filter((i) => i.statusBadge !== undefined)
    const isDefaults = ctx.activeSurface.params?.tab === 'defaults'
    const defaultsItem = !isDefaults ? pages.find((i) => i.id === 'builtin:open-models-defaults') : undefined
    return omniboxSurfaceSpec(ctx, 'models', {
      label: isDefaults ? ctx.t('modals.omnibox.page.modelsDefaults') : ctx.t('shell.center.models'),
      icon: 'key',
      emptyStateItems: [...(defaultsItem ? [defaultsItem] : []), ...(configured.length > 0 ? configured : providerItems).slice(0, 5)],
    })
  },
})
