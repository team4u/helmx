import type {
  PluginConfigFieldSchema, PluginConfigFieldSource, PluginConfigFieldValue,
} from '@helmx/protocol/browser'
import { cleanStringListValues, type SchemaFieldSpec } from '@helmx/plugin-client'

export type ConfigValue = PluginConfigFieldValue
export const SECRET_MASK = '******'
export const parseStringArrayInput = (raw: string): string[] => cleanStringListValues(raw)
export const secretConfigured = (raw: unknown): boolean => typeof raw === 'string' && raw.length > 0
export const buildResetFieldPayload = (key: string): Record<string, null> => ({ [key]: null })

const FORMAT_KIND = new Set(['model', 'node', 'profile', 'directory', 'file'] as const)

export function pluginConfigFieldToSchemaSpec(schema: PluginConfigFieldSchema): SchemaFieldSpec {
  if (schema.type === 'boolean') return { kind: 'boolean' }
  if (schema.type === 'string[]') {
    return schema.enum !== undefined
      ? { kind: 'multi-select', options: schema.enum.map((e) => ({ value: String(e), label: String(e) })) }
      : { kind: 'string-list', rows: 3 }
  }
  if (schema.enum !== undefined) {
    return { kind: 'select', options: schema.enum.map((e) => ({ value: String(e), label: String(e) })) }
  }
  if (schema.type === 'number') {
    return { kind: 'number', minimum: schema.minimum, maximum: schema.maximum, integer: schema.integer }
  }
  if (schema.format && FORMAT_KIND.has(schema.format as 'model')) {
    return { kind: schema.format as 'model' | 'node' | 'profile' | 'directory' | 'file' }
  }
  return { kind: 'text', secret: schema.secret === true, mono: schema.secret === true }
}

/** Initial values: secrets always start empty so masked echoes are never written back. */
export function configFieldInitialValue(
  schemaField: Pick<PluginConfigFieldSchema, 'default' | 'type' | 'secret'>,
  raw: unknown,
): ConfigValue {
  if (schemaField.secret === true) return ''
  if (schemaField.type === 'string[]') {
    if (Array.isArray(raw)) return raw.map((item) => (typeof item === 'string' ? item : String(item)))
    return Array.isArray(schemaField.default) ? [...schemaField.default] : []
  }
  if (raw !== undefined && raw !== null) {
    return typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? raw : String(raw)
  }
  if (schemaField.default !== undefined) {
    return Array.isArray(schemaField.default) ? [...schemaField.default] : schemaField.default
  }
  return schemaField.type === 'boolean' ? false : schemaField.type === 'number' ? 0 : ''
}

/** Save payload: non-secrets submit in full; secrets submit only when non-empty and unmasked. */
export function buildPluginConfigPayload(
  schema: Record<string, PluginConfigFieldSchema>,
  values: Record<string, ConfigValue>,
): Record<string, ConfigValue> {
  const payload: Record<string, ConfigValue> = {}
  for (const [key, field] of Object.entries(schema)) {
    const value = values[key]
    if (field.secret === true) {
      const trimmed = typeof value === 'string' ? value.trim() : ''
      if (trimmed.length > 0 && trimmed !== SECRET_MASK) payload[key] = trimmed
      continue
    }
    if (value === undefined) continue
    if (field.type === 'string[]') {
      payload[key] = Array.isArray(value)
        ? (field.enum !== undefined ? [...value] : value.map((s) => s.trim()).filter(Boolean))
        : parseStringArrayInput(String(value))
      continue
    }
    if (field.type === 'number') {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value.trim()) : Number.NaN
      if (Number.isFinite(n)) payload[key] = n
      continue
    }
    payload[key] = value
  }
  return payload
}

export function canResetConfigField(
  fieldSchema: PluginConfigFieldSchema,
  source?: PluginConfigFieldSource,
  rawValue?: unknown,
): boolean {
  if (source === 'configured') return true
  if (source !== undefined) return false
  return fieldSchema.secret === true && secretConfigured(rawValue)
}
