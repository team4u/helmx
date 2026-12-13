import {
  isPluginSummaryActive,
  resolveLocalizedText,
  type HelmxLocale,
  type HostModelEntry,
  type PluginConfigFieldSchema,
  type PluginConfigFieldSource,
  type PluginManifestProjection,
  type PluginSummary,
  type Profile,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PluginConfigResponse } from '../../lib/api.js'
import { secretConfigured } from '../../modals/plugin-config-form-model.js'
import { isNodeOnline, type NodeInfo } from '../../nodes/node-center-model.js'

export interface PluginDependencyStatusItem {
  id: string
  name: string
  state: 'active' | 'disabled' | 'failed' | 'missing'
  errorMessage?: string
}

export interface PluginDependentItem {
  id: string
  name: string
  active: boolean
}

export interface PluginDependencyAnalysis {
  dependencies: PluginDependencyStatusItem[]
  dependents: PluginDependentItem[]
  hasBlockedDependency: boolean
}

export function analyzePluginDependencies(
  plugin: PluginSummary,
  allPlugins: ReadonlyArray<PluginSummary>,
  locale: HelmxLocale,
): PluginDependencyAnalysis {
  const byId = new Map(allPlugins.map((p) => [p.id, p] as const))
  const dependencies: PluginDependencyStatusItem[] = (plugin.dependencies ?? []).map((depId) => {
    const dep = byId.get(depId)
    if (dep === undefined) {
      return { id: depId, name: depId, state: 'missing' }
    }
    const name = resolveLocalizedText(dep.name, locale) || dep.id
    if (dep.status === 'failed' || dep.error !== undefined) {
      return {
        id: depId,
        name,
        state: 'failed',
        ...(dep.error?.message ? { errorMessage: dep.error.message } : {}),
      }
    }
    if (isPluginSummaryActive(dep)) {
      return { id: depId, name, state: 'active' }
    }
    return { id: depId, name, state: 'disabled' }
  })

  const dependents: PluginDependentItem[] = allPlugins
    .filter((other) => other.id !== plugin.id && (other.dependencies ?? []).includes(plugin.id))
    .map((other) => ({
      id: other.id,
      name: resolveLocalizedText(other.name, locale) || other.id,
      active: isPluginSummaryActive(other),
    }))

  const hasBlockedDependency = dependencies.some((d) => d.state !== 'active')
  return { dependencies, dependents, hasBlockedDependency }
}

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

export function analyzePluginExposure(
  plugin: PluginSummary,
  manifest: PluginManifestProjection | null | undefined,
  config: (PluginConfigResponse & { pluginId?: string }) | null | undefined,
): PluginExposureAnalysis {
  const executionScope: PluginExposureAnalysis['executionScope'] = plugin.id.startsWith('builtin:')
    ? 'builtin'
    : plugin.managed !== undefined
      ? 'managed'
      : 'local-external'

  const routes = manifest?.routes ?? []
  const publicRoutes = routes.filter((r) => r.public).map((r) => ({ method: r.method, path: r.path }))
  const protectedRouteCount = routes.length - publicRoutes.length

  const mutatingActionCount = manifest ? manifest.actions.filter((a) => !a.idempotent).length : undefined
  const idempotentActionCount = manifest ? manifest.actions.filter((a) => a.idempotent === true).length : undefined
  const unsafeToolCount = manifest ? manifest.tools.filter((tl) => tl.replay === 'unsafe').length : undefined

  const schemaEntries = Object.entries(config?.schema ?? {})
  let secretCount = 0
  let configuredSecretCount = 0
  if (schemaEntries.length > 0) {
    for (const [key, field] of schemaEntries) {
      if (field.secret === true) {
        secretCount += 1
        if (config?.sources?.[key] === 'configured' || secretConfigured(config?.values?.[key])) {
          configuredSecretCount += 1
        }
      }
    }
  } else if (manifest?.configFields) {
    for (const field of manifest.configFields) {
      if (field.secret) secretCount += 1
    }
  }

  return {
    executionScope,
    hasHumanChannel: plugin.humanChannel !== undefined,
    hasInputHook: plugin.hooks.includes('input'),
    hooks: [...plugin.hooks],
    publicRoutes,
    protectedRouteCount,
    mutatingActionCount,
    idempotentActionCount,
    unsafeToolCount,
    secretCount,
    configuredSecretCount,
    services: manifest?.services ?? [],
    providers: manifest?.providers ?? [],
  }
}

export interface PluginReadinessCheckItem {
  id: string
  label: string
  tone: 'ok' | 'warn' | 'err'
  detail?: string
}

function isFieldConfigured(
  key: string,
  schema: PluginConfigFieldSchema,
  values: Record<string, unknown>,
  sources?: Record<string, PluginConfigFieldSource>,
): boolean {
  if (schema.secret === true) {
    return sources?.[key] === 'configured' || secretConfigured(values[key])
  }
  const val = values[key]
  if (val !== undefined && val !== null) {
    if (typeof val === 'string') return val.trim() !== ''
    if (Array.isArray(val)) return val.length > 0
    return true
  }
  return schema.default !== undefined
}

export function evaluatePluginReadinessChecks(input: {
  plugin: PluginSummary
  allPlugins: ReadonlyArray<PluginSummary>
  manifest: PluginManifestProjection | null
  config: PluginConfigResponse | null
  nodes: ReadonlyArray<NodeInfo>
  profiles: ReadonlyArray<Profile>
  models: ReadonlyArray<HostModelEntry>
  locale: HelmxLocale
  t: WebMessageTranslator
}): PluginReadinessCheckItem[] {
  const { plugin, allPlugins, manifest, config, nodes, profiles, models, locale, t } = input
  const checks: PluginReadinessCheckItem[] = []

  // 1. Runtime status
  if (plugin.status === 'failed' || plugin.error !== undefined) {
    checks.push({
      id: 'runtime-status',
      label: t('plugins.check.runtimeStatus'),
      tone: 'err',
      detail: plugin.error
        ? `${plugin.error.code} (${plugin.error.stage}): ${plugin.error.message}`
        : t('plugins.status.error'),
    })
  } else if (isPluginSummaryActive(plugin)) {
    checks.push({
      id: 'runtime-status',
      label: t('plugins.check.runtimeStatus'),
      tone: 'ok',
      detail: t('common.enabled'),
    })
  } else {
    checks.push({
      id: 'runtime-status',
      label: t('plugins.check.runtimeStatus'),
      tone: 'warn',
      detail: t('plugins.check.runtimeDisabled'),
    })
  }

  // 2. Dependencies
  const deps = analyzePluginDependencies(plugin, allPlugins, locale)
  if (deps.dependencies.length > 0) {
    const blocked = deps.dependencies.filter((d) => d.state !== 'active')
    checks.push(
      blocked.length === 0
        ? {
            id: 'dependencies',
            label: t('plugins.check.dependencies'),
            tone: 'ok',
            detail: t('plugins.check.dependenciesOk', { count: deps.dependencies.length }),
          }
        : {
            id: 'dependencies',
            label: t('plugins.check.dependencies'),
            tone: 'err',
            detail: t('plugins.check.dependenciesBlocked', {
              ids: blocked.map((d) => d.id).join(', '),
            }),
          },
    )
  }

  // 3. Required config & secret readiness + reference validity
  if (config !== null) {
    const entries = Object.entries(config.schema ?? {})
    const missingRequired: string[] = []
    const referenceWarnings: string[] = []

    for (const [key, field] of entries) {
      const title = field.label !== undefined ? resolveLocalizedText(field.label, locale) || key : key
      if (field.required === true && !isFieldConfigured(key, field, config.values ?? {}, config.sources)) {
        missingRequired.push(title)
      }
      if (field.secret === true) continue
      const raw = config.values?.[key]
      const strVal = typeof raw === 'string' ? raw.trim() : ''
      if (strVal === '') continue
      if (field.format === 'node') {
        const node = nodes.find((n) => n.id === strVal)
        if (node === undefined) referenceWarnings.push(`${title}: ${t('plugins.config.referenceNotFound', { value: strVal })}`)
        else if (!isNodeOnline(node)) {
          referenceWarnings.push(`${title}: ${t('plugins.config.nodeOffline', { node: strVal })}`)
        }
      } else if (field.format === 'profile') {
        if (!profiles.some((p) => p.id === strVal)) {
          referenceWarnings.push(`${title}: ${t('plugins.config.referenceNotFound', { value: strVal })}`)
        }
      } else if (field.format === 'model') {
        if (models.length > 0 && !strVal.startsWith('tier/')) {
          const found = models.find((m) => m.id === strVal)
          if (found === undefined || !found.available || found.disabled === true) {
            referenceWarnings.push(`${title}: ${t('plugins.config.referenceNotFound', { value: strVal })}`)
          }
        }
      }
    }

    if (entries.length > 0) {
      checks.push(
        missingRequired.length === 0
          ? {
              id: 'required-config',
              label: t('plugins.check.requiredConfig'),
              tone: 'ok',
              detail: t('plugins.check.requiredConfigOk'),
            }
          : {
              id: 'required-config',
              label: t('plugins.check.requiredConfig'),
              tone: 'err',
              detail: t('plugins.check.requiredConfigMissing', { fields: missingRequired.join(', ') }),
            },
      )
    }

    if (referenceWarnings.length > 0) {
      checks.push({
        id: 'references',
        label: t('plugins.check.references'),
        tone: 'warn',
        detail: referenceWarnings.join('; '),
      })
    }
  }

  // 4. Contract / manifest projection
  if (manifest !== null) {
    checks.push({
      id: 'manifest',
      label: t('plugins.check.manifestContract'),
      tone: 'ok',
      detail: t('plugins.check.manifestSummary', {
        actions: manifest.actions.length,
        tools: manifest.tools.length,
        routes: manifest.routes.length,
      }),
    })
  }

  return checks
}
