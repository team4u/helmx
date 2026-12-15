import {
  resolveLocalizedText, type HelmxLocale, type PluginConfigFieldSchema, type PluginConfigFieldSource,
} from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import type { PluginConfigResponse } from '../../lib/api.js'
import {
  canResetConfigField, configFieldInitialValue, parseStringArrayInput, secretConfigured, type ConfigValue,
} from '../../modals/plugin-config-form-model.js'
import { matchesNormalizedQuery } from '../../ui/resource-center-model.js'

export function initialPluginConfigValues(config: PluginConfigResponse): Record<string, ConfigValue> {
  const init: Record<string, ConfigValue> = {}
  for (const [key, schema] of Object.entries(config.schema ?? {})) init[key] = configFieldInitialValue(schema, config.values?.[key])
  return init
}

export const pluginConfigFieldId = (pluginId: string, key: string): string => `helmx-plugin-config-${pluginId}-${key}`
export const resolveConfigFieldTitle = (schema: PluginConfigFieldSchema, key: string, locale: HelmxLocale): string =>
  schema.label !== undefined ? resolveLocalizedText(schema.label, locale) || key : key
export const resolveConfigFieldDescription = (schema: PluginConfigFieldSchema, locale: HelmxLocale): string | undefined =>
  schema.description !== undefined ? resolveLocalizedText(schema.description, locale) : undefined
export const canResetPluginConfigField = (schema: PluginConfigFieldSchema, source: PluginConfigFieldSource | undefined, savedValue: unknown): boolean =>
  !(schema.required === true && schema.default === undefined) && canResetConfigField(schema, source, savedValue)

export interface PluginConfigValidationResult { fieldErrors: Record<string, string>; firstError: string | null }

export function validatePluginConfigValues(
  config: PluginConfigResponse,
  values: Record<string, ConfigValue>,
  locale: HelmxLocale,
  t: WebMessageTranslator,
): PluginConfigValidationResult {
  const fieldErrors: Record<string, string> = {}
  let firstError: string | null = null
  for (const [key, schema] of Object.entries(config.schema ?? {})) {
    const field = resolveConfigFieldTitle(schema, key, locale)
    const raw = values[key]
    const enumStrings = schema.enum?.map(String)
    let msg: string | null = null

    if (schema.secret === true) {
      if (schema.required === true && (typeof raw !== 'string' || !raw.trim()) && !secretConfigured(config.values?.[key])) {
        msg = t('plugins.config.error.required', { field })
      }
    } else if (schema.type === 'number') {
      const num = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN
      if (raw === '' || raw === undefined) msg = t(schema.required ? 'plugins.config.error.required' : 'plugins.config.error.numberInvalid', { field })
      else if (!Number.isFinite(num)) msg = t('plugins.config.error.numberInvalid', { field })
      else if (schema.integer === true && !Number.isInteger(num)) msg = t('plugins.config.error.integerRequired', { field })
      else if (schema.minimum !== undefined && num < schema.minimum) msg = t('plugins.config.error.minValue', { field, min: schema.minimum })
      else if (schema.maximum !== undefined && num > schema.maximum) msg = t('plugins.config.error.maxValue', { field, max: schema.maximum })
      else if (schema.enum !== undefined && !schema.enum.includes(num)) msg = t('plugins.config.error.enumInvalid', { field })
    } else if (schema.type === 'string[]') {
      const arr = Array.isArray(raw) ? raw : parseStringArrayInput(String(raw ?? ''))
      if (schema.required === true && arr.length === 0) msg = t('plugins.config.error.required', { field })
      else if (enumStrings && arr.some((item) => !enumStrings.includes(item))) msg = t('plugins.config.error.enumInvalid', { field })
    } else if (schema.type === 'string') {
      const str = typeof raw === 'string' ? raw.trim() : ''
      if (schema.required === true && str === '') msg = t('plugins.config.error.required', { field })
      else if (str !== '' && enumStrings && !enumStrings.includes(str)) msg = t('plugins.config.error.enumInvalid', { field })
    }

    if (msg !== null) {
      fieldErrors[key] = msg
      if (firstError === null) firstError = msg
    }
  }
  return { fieldErrors, firstError }
}

export function isPluginConfigFieldModified(schema: PluginConfigFieldSchema, currentValue: ConfigValue | undefined, initialValue: ConfigValue | undefined): boolean {
  if (schema.secret === true) return typeof currentValue === 'string' && currentValue.trim() !== ''
  if (Array.isArray(currentValue) || Array.isArray(initialValue)) {
    const a = Array.isArray(currentValue) ? currentValue : []
    const b = Array.isArray(initialValue) ? initialValue : []
    return a.length !== b.length || a.some((v, i) => v !== b[i])
  }
  return currentValue !== initialValue
}

export const matchesPluginConfigSearch = (query: string, key: string, schema: PluginConfigFieldSchema, locale: HelmxLocale): boolean =>
  query.trim() === '' || matchesNormalizedQuery(query, [key, resolveConfigFieldTitle(schema, key, locale), resolveConfigFieldDescription(schema, locale)])
