import {
  resolveLocalizedText,
  type HelmxLocale,
  type PluginConfigFieldSchema,
  type PluginConfigFieldSource,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PluginConfigResponse } from '../../lib/api.js'
import {
  canResetConfigField,
  configFieldInitialValue,
  parseStringArrayInput,
  secretConfigured,
  type ConfigValue,
} from '../../modals/plugin-config-form-model.js'
import { matchesNormalizedQuery } from '../../ui/resource-center-model.js'

/** Derive initial form values from schema (secrets stay empty so masked values are never written back). */
export function initialPluginConfigValues(config: PluginConfigResponse): Record<string, ConfigValue> {
  const init: Record<string, ConfigValue> = {}
  for (const [key, schema] of Object.entries(config.schema ?? {})) {
    init[key] = configFieldInitialValue(schema, config.values?.[key])
  }
  return init
}

export const pluginConfigFieldId = (pluginId: string, key: string): string => `helmx-plugin-config-${pluginId}-${key}`

export const resolveConfigFieldTitle = (schema: PluginConfigFieldSchema, key: string, locale: HelmxLocale): string =>
  schema.label !== undefined ? resolveLocalizedText(schema.label, locale) || key : key

/** Required fields with no default have nothing to fall back to, so reset is disallowed (backend rejects it too). */
export const canResetPluginConfigField = (
  schema: PluginConfigFieldSchema,
  source: PluginConfigFieldSource | undefined,
  savedValue: unknown,
): boolean =>
  !(schema.required === true && schema.default === undefined) && canResetConfigField(schema, source, savedValue)

export const resolveConfigFieldDescription = (
  schema: PluginConfigFieldSchema,
  locale: HelmxLocale,
): string | undefined =>
  schema.description !== undefined ? resolveLocalizedText(schema.description, locale) : undefined

export interface PluginConfigValidationResult {
  fieldErrors: Record<string, string>
  firstError: string | null
}

export function validatePluginConfigValues(
  config: PluginConfigResponse,
  values: Record<string, ConfigValue>,
  locale: HelmxLocale,
  t: WebMessageTranslator,
): PluginConfigValidationResult {
  const fieldErrors: Record<string, string> = {}
  let firstError: string | null = null
  for (const [key, schema] of Object.entries(config.schema ?? {})) {
    const label = resolveConfigFieldTitle(schema, key, locale)
    const raw = values[key]
    const saved = config.values?.[key]

    let msg: string | null = null
    if (schema.secret === true) {
      const entered = typeof raw === 'string' ? raw.trim() : ''
      if (schema.required === true && entered === '' && !secretConfigured(saved)) {
        msg = t('plugins.config.error.required', { field: label })
      }
    } else if (schema.type === 'number') {
      const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
      if (raw === '' || raw === undefined) {
        msg =
          schema.required === true
            ? t('plugins.config.error.required', { field: label })
            : t('plugins.config.error.numberInvalid', { field: label })
      } else if (!Number.isFinite(num)) {
        msg = t('plugins.config.error.numberInvalid', { field: label })
      } else if (schema.integer === true && !Number.isInteger(num)) {
        msg = t('plugins.config.error.integerRequired', { field: label })
      } else if (schema.minimum !== undefined && num < schema.minimum) {
        msg = t('plugins.config.error.minValue', { field: label, min: schema.minimum })
      } else if (schema.maximum !== undefined && num > schema.maximum) {
        msg = t('plugins.config.error.maxValue', { field: label, max: schema.maximum })
      } else if (schema.enum !== undefined && !schema.enum.includes(num)) {
        msg = t('plugins.config.error.enumInvalid', { field: label })
      }
    } else if (schema.type === 'string[]') {
      const arr = Array.isArray(raw) ? raw : parseStringArrayInput(String(raw ?? ''))
      if (schema.required === true && arr.length === 0) {
        msg = t('plugins.config.error.required', { field: label })
      } else if (schema.enum !== undefined && arr.some((item) => !schema.enum!.map(String).includes(item))) {
        msg = t('plugins.config.error.enumInvalid', { field: label })
      }
    } else if (schema.type === 'string') {
      const str = typeof raw === 'string' ? raw.trim() : ''
      if (schema.required === true && str === '') {
        msg = t('plugins.config.error.required', { field: label })
      } else if (str !== '' && schema.enum !== undefined && !schema.enum.map(String).includes(str)) {
        msg = t('plugins.config.error.enumInvalid', { field: label })
      }
    }

    if (msg !== null) {
      fieldErrors[key] = msg
      if (firstError === null) firstError = msg
    }
  }
  return { fieldErrors, firstError }
}

export function isPluginConfigFieldModified(
  schema: PluginConfigFieldSchema,
  currentValue: ConfigValue | undefined,
  initialValue: ConfigValue | undefined,
): boolean {
  if (schema.secret === true) {
    return typeof currentValue === 'string' && currentValue.trim() !== ''
  }
  if (Array.isArray(currentValue) || Array.isArray(initialValue)) {
    const a = Array.isArray(currentValue) ? currentValue : []
    const b = Array.isArray(initialValue) ? initialValue : []
    return a.length !== b.length || a.some((v, idx) => v !== b[idx])
  }
  return currentValue !== initialValue
}

export function matchesPluginConfigSearch(
  query: string,
  key: string,
  schema: PluginConfigFieldSchema,
  locale: HelmxLocale,
): boolean {
  if (query.trim() === '') return true
  return matchesNormalizedQuery(query, [
    key,
    resolveConfigFieldTitle(schema, key, locale),
    resolveConfigFieldDescription(schema, locale),
  ])
}
