import {
  resolveLocalizedText,
  type HelmxLocale,
  type PluginConfigFieldSchema,
  type PluginConfigFieldSource,
} from '@helmx/protocol/browser'
import type { PluginConfigResponse } from '../../lib/api.js'
import { canResetConfigField, configFieldInitialValue, type ConfigValue } from '../../modals/plugin-config-form-model.js'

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
