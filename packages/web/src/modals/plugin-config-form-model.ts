/**
 * Pure data model for the plugin config form (consumed by PluginDetailDrawer
 * / PluginCenter).
 *
 * Server contract for secret fields: GET config only returns the '******'
 * mask (configured) or an empty string (unconfigured); plaintext never leaves
 * the server. The form side therefore obeys two hard rules:
 * 1. The mask must never be poured into the form as a real value — one
 *    unchanged save would write six asterisks into credentials.json,
 *    overwriting the real key;
 * 2. On save, an empty secret string means "unchanged, keep the stored key";
 *    the field is only submitted when the user types a new value.
 */

import type {
  PluginConfigFieldSchema,
  PluginConfigFieldSource,
  PluginConfigFieldValue,
} from '@helmx/protocol/browser'
import { cleanStringListValues, type SchemaFieldSpec } from '@helmx/plugin-client'

export type ConfigValue = PluginConfigFieldValue

/** Parse multiline textarea text into trimmed non-empty string[] entries. */
export function parseStringArrayInput(raw: string): string[] {
  return cleanStringListValues(raw)
}

/** Convert a `PluginConfigFieldSchema` entry into the shared `<SchemaFieldControl />` spec. */
export function pluginConfigFieldToSchemaSpec(schema: PluginConfigFieldSchema): SchemaFieldSpec {
  if (schema.type === 'boolean') return { kind: 'boolean' }
  if (schema.type === 'string[]' && schema.enum !== undefined) {
    return {
      kind: 'multi-select',
      options: schema.enum.map((entry) => ({ value: String(entry), label: String(entry) })),
    }
  }
  if (schema.type === 'string[]') {
    return { kind: 'string-list', rows: 3 }
  }
  if (schema.enum !== undefined) {
    return {
      kind: 'select',
      options: schema.enum.map((entry) => ({ value: String(entry), label: String(entry) })),
    }
  }
  if (schema.type === 'number') {
    return {
      kind: 'number',
      minimum: schema.minimum,
      maximum: schema.maximum,
      integer: schema.integer,
    }
  }
  if (schema.format === 'model') return { kind: 'model' }
  if (schema.format === 'node') return { kind: 'node' }
  if (schema.format === 'profile') return { kind: 'profile' }
  if (schema.format === 'directory') return { kind: 'directory' }
  if (schema.format === 'file') return { kind: 'file' }
  return {
    kind: 'text',
    secret: schema.secret === true,
    mono: schema.secret === true,
  }
}

/** Initial form values: secrets always empty; non-secrets echo the server value or the schema default. */
export function configFieldInitialValue(
  schemaField: Pick<PluginConfigFieldSchema, 'default' | 'type' | 'secret'>,
  raw: unknown,
): ConfigValue {
  if (schemaField.secret === true) return ''
  if (schemaField.type === 'string[]') {
    if (Array.isArray(raw)) {
      return raw.map((item) => (typeof item === 'string' ? item : String(item)))
    }
    if (Array.isArray(schemaField.default)) return [...schemaField.default]
    return []
  }
  if (raw !== undefined && raw !== null) {
    if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw
    return String(raw)
  }
  if (schemaField.default !== undefined) {
    return Array.isArray(schemaField.default) ? [...schemaField.default] : schemaField.default
  }
  return schemaField.type === 'boolean' ? false : schemaField.type === 'number' ? 0 : ''
}

/** Server-side mask ('******'): the fixed GET config echo for a configured secret. */
export const SECRET_MASK = '******'
export function secretConfigured(raw: unknown): boolean {
  return typeof raw === 'string' && raw.length > 0
}

/**
 * Save payload: non-secret fields are submitted in full (existing merge
 * semantics preserved); secret fields are submitted only when the user typed
 * a non-empty new value. Masks and empty strings never enter the payload.
 */
export function buildPluginConfigPayload(
  schema: Record<string, PluginConfigFieldSchema>,
  values: Record<string, ConfigValue>,
): Record<string, ConfigValue> {
  const payload: Record<string, ConfigValue> = {}
  for (const [key, field] of Object.entries(schema)) {
    const value = values[key]
    if (field.secret === true) {
      // Mask and blank both count as "unchanged": even if an abnormal path
      // poured the mask into the form, it must never reach the credential store.
      const trimmed = typeof value === 'string' ? value.trim() : ''
      if (trimmed.length > 0 && trimmed !== SECRET_MASK) payload[key] = trimmed
      continue
    }
    if (value === undefined) continue
    if (field.type === 'string[]') {
      if (Array.isArray(value)) {
        payload[key] =
          field.enum !== undefined
            ? [...value]
            : value.map((item) => item.trim()).filter((item) => item.length > 0)
      } else {
        payload[key] = parseStringArrayInput(String(value))
      }
      continue
    }
    if (field.type === 'number') {
      if (typeof value === 'number') {
        if (Number.isFinite(value)) payload[key] = value
      } else if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value.trim())
        if (Number.isFinite(parsed)) payload[key] = parsed
      }
      continue
    }
    payload[key] = value
  }
  return payload
}

/**
 * Whether a single field can be reset:
 * - source === 'configured': an explicit user override key exists on disk;
 *   sending null clears it;
 * - without `sources` (the hub-http plugin routes port still accepts a host
 *   that does not expose `getConfigSources`; tightening it is a separate
 *   design), a configured secret field (mask echo non-empty) is also
 *   resettable so credentials can be revoked.
 */
export function canResetConfigField(
  fieldSchema: PluginConfigFieldSchema,
  source?: PluginConfigFieldSource,
  rawValue?: unknown,
): boolean {
  if (source === 'configured') return true
  if (source !== undefined) return false
  return fieldSchema.secret === true && secretConfigured(rawValue)
}

/** Reset payload for a single field: send { [key]: null } to clear the explicit override and fall back to schema.default. */
export function buildResetFieldPayload(key: string): Record<string, null> {
  return { [key]: null }
}
