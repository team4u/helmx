import {
  isPluginSummaryActive, resolveLocalizedText,
  type HelmxLocale, type HostModelEntry, type PluginConfigFieldSchema,
  type PluginConfigFieldSource, type PluginManifestProjection, type PluginSummary, type Profile,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PluginConfigResponse } from '../../lib/api.js'
import { secretConfigured } from '../../modals/plugin-config-form-model.js'
import { isNodeOnline, type NodeInfo } from '../../nodes/node-center-model.js'

export interface PluginDependencyStatusItem { id: string; name: string; state: 'active' | 'disabled' | 'failed' | 'missing'; errorMessage?: string }
export interface PluginDependentItem { id: string; name: string; active: boolean }
export interface PluginDependencyAnalysis { dependencies: PluginDependencyStatusItem[]; dependents: PluginDependentItem[]; hasBlockedDependency: boolean }
export interface PluginReadinessCheckItem { id: string; label: string; tone: 'ok' | 'warn' | 'err'; detail?: string }

export interface PluginExposureAnalysis {
  executionScope: 'builtin' | 'managed' | 'local-external'
  hasHumanChannel: boolean
  hasInputHook: boolean
  hooks: string[]
  publicRoutes: Array<{ method: string; path: string }>
  protectedRouteCount: number
  mutatingActionCount?: number
  idempotentActionCount?: number
  unsafeToolCount?: number
  secretCount: number
  configuredSecretCount: number
  services: string[]
  providers: Array<{ id: string; name: string }>
}

export function analyzePluginDependencies(plugin: PluginSummary, allPlugins: ReadonlyArray<PluginSummary>, locale: HelmxLocale): PluginDependencyAnalysis {
  const byId = new Map(allPlugins.map((p) => [p.id, p] as const))
  const dependencies: PluginDependencyStatusItem[] = (plugin.dependencies ?? []).map((depId) => {
    const dep = byId.get(depId)
    if (dep === undefined) return { id: depId, name: depId, state: 'missing' }
    const name = resolveLocalizedText(dep.name, locale) || dep.id
    if (dep.status === 'failed' || dep.error !== undefined) {
      return { id: depId, name, state: 'failed', ...(dep.error?.message ? { errorMessage: dep.error.message } : {}) }
    }
    return { id: depId, name, state: isPluginSummaryActive(dep) ? 'active' : 'disabled' }
  })
  const dependents = allPlugins
    .filter((o) => o.id !== plugin.id && (o.dependencies ?? []).includes(plugin.id))
    .map((o) => ({ id: o.id, name: resolveLocalizedText(o.name, locale) || o.id, active: isPluginSummaryActive(o) }))
  return { dependencies, dependents, hasBlockedDependency: dependencies.some((d) => d.state !== 'active') }
}

export function analyzePluginExposure(
  plugin: PluginSummary,
  manifest: PluginManifestProjection | null | undefined,
  config: (PluginConfigResponse & { pluginId?: string }) | null | undefined,
): PluginExposureAnalysis {
  const executionScope = plugin.id.startsWith('builtin:') ? 'builtin' : plugin.managed !== undefined ? 'managed' : 'local-external'
  const routes = manifest?.routes ?? []
  const publicRoutes = routes.filter((r) => r.public).map((r) => ({ method: r.method, path: r.path }))
  const schemaEntries = Object.entries(config?.schema ?? {})
  let secretCount = 0
  let configuredSecretCount = 0
  if (schemaEntries.length > 0) {
    for (const [key, field] of schemaEntries) {
      if (!field.secret) continue
      secretCount += 1
      if (config?.sources?.[key] === 'configured' || secretConfigured(config?.values?.[key])) configuredSecretCount += 1
    }
  } else if (manifest?.configFields) {
    secretCount = manifest.configFields.filter((f) => f.secret).length
  }
  return {
    executionScope,
    hasHumanChannel: plugin.humanChannel !== undefined,
    hasInputHook: plugin.hooks.includes('input'),
    hooks: [...plugin.hooks],
    publicRoutes,
    protectedRouteCount: routes.length - publicRoutes.length,
    mutatingActionCount: manifest ? manifest.actions.filter((a) => !a.idempotent).length : undefined,
    idempotentActionCount: manifest ? manifest.actions.filter((a) => a.idempotent === true).length : undefined,
    unsafeToolCount: manifest ? manifest.tools.filter((tl) => tl.replay === 'unsafe').length : undefined,
    secretCount, configuredSecretCount,
    services: manifest?.services ?? [],
    providers: manifest?.providers ?? [],
  }
}

function isFieldConfigured(key: string, schema: PluginConfigFieldSchema, values: Record<string, unknown>, sources?: Record<string, PluginConfigFieldSource>): boolean {
  if (schema.secret === true) return sources?.[key] === 'configured' || secretConfigured(values[key])
  const val = values[key]
  if (val !== undefined && val !== null) return typeof val === 'string' ? val.trim() !== '' : Array.isArray(val) ? val.length > 0 : true
  return schema.default !== undefined
}

export function evaluatePluginReadinessChecks(input: {
  plugin: PluginSummary; allPlugins: ReadonlyArray<PluginSummary>; manifest: PluginManifestProjection | null
  config: PluginConfigResponse | null; nodes: ReadonlyArray<NodeInfo>; profiles: ReadonlyArray<Profile>
  models: ReadonlyArray<HostModelEntry>; locale: HelmxLocale; t: WebMessageTranslator
}): PluginReadinessCheckItem[] {
  const { plugin, allPlugins, manifest, config, nodes, profiles, models, locale, t } = input
  const checks: PluginReadinessCheckItem[] = []

  if (plugin.status === 'failed' || plugin.error !== undefined) {
    checks.push({
      id: 'runtime-status', label: t('plugins.check.runtimeStatus'), tone: 'err',
      detail: plugin.error ? `${plugin.error.code} (${plugin.error.stage}): ${plugin.error.message}` : t('plugins.status.error'),
    })
  } else {
    const active = isPluginSummaryActive(plugin)
    checks.push({ id: 'runtime-status', label: t('plugins.check.runtimeStatus'), tone: active ? 'ok' : 'warn', detail: t(active ? 'common.enabled' : 'plugins.check.runtimeDisabled') })
  }

  const deps = analyzePluginDependencies(plugin, allPlugins, locale)
  if (deps.dependencies.length > 0) {
    const blocked = deps.dependencies.filter((d) => d.state !== 'active')
    checks.push({
      id: 'dependencies', label: t('plugins.check.dependencies'), tone: blocked.length === 0 ? 'ok' : 'err',
      detail: blocked.length === 0
        ? t('plugins.check.dependenciesOk', { count: deps.dependencies.length })
        : t('plugins.check.dependenciesBlocked', { ids: blocked.map((d) => d.id).join(', ') }),
    })
  }

  if (config !== null) {
    const entries = Object.entries(config.schema ?? {})
    const missingRequired: string[] = []
    const referenceWarnings: string[] = []
    for (const [key, field] of entries) {
      const title = field.label !== undefined ? resolveLocalizedText(field.label, locale) || key : key
      if (field.required === true && !isFieldConfigured(key, field, config.values ?? {}, config.sources)) missingRequired.push(title)
      if (field.secret === true) continue
      const strVal = typeof config.values?.[key] === 'string' ? (config.values[key] as string).trim() : ''
      if (strVal === '') continue
      if (field.format === 'node') {
        const node = nodes.find((n) => n.id === strVal)
        if (!node) referenceWarnings.push(`${title}: ${t('plugins.config.referenceNotFound', { value: strVal })}`)
        else if (!isNodeOnline(node)) referenceWarnings.push(`${title}: ${t('plugins.config.nodeOffline', { node: strVal })}`)
      } else if (field.format === 'profile' && !profiles.some((p) => p.id === strVal)) {
        referenceWarnings.push(`${title}: ${t('plugins.config.referenceNotFound', { value: strVal })}`)
      } else if (field.format === 'model' && models.length > 0 && !strVal.startsWith('tier/')) {
        const found = models.find((m) => m.id === strVal)
        if (!found || !found.available || found.disabled === true) referenceWarnings.push(`${title}: ${t('plugins.config.referenceNotFound', { value: strVal })}`)
      }
    }
    if (entries.length > 0) {
      checks.push({
        id: 'required-config', label: t('plugins.check.requiredConfig'), tone: missingRequired.length === 0 ? 'ok' : 'err',
        detail: missingRequired.length === 0 ? t('plugins.check.requiredConfigOk') : t('plugins.check.requiredConfigMissing', { fields: missingRequired.join(', ') }),
      })
    }
    if (referenceWarnings.length > 0) {
      checks.push({ id: 'references', label: t('plugins.check.references'), tone: 'warn', detail: referenceWarnings.join('; ') })
    }
  }

  if (manifest !== null) {
    checks.push({
      id: 'manifest', label: t('plugins.check.manifestContract'), tone: 'ok',
      detail: t('plugins.check.manifestSummary', { actions: manifest.actions.length, tools: manifest.tools.length, routes: manifest.routes.length }),
    })
  }
  return checks
}
