/** Shared state record validation. Keep the two existing diagnostic formats distinct. */
import { isJsonObject } from '@helmx/protocol'

export function stateObject(value: unknown) {
  if (!isJsonObject(value)) throw new Error('expected JSON object')
  return value
}

export function requiredText(record: Record<string, unknown>, key: string, release = false): string {
  const value = record[key]
  if (typeof value === 'string' && value) return value
  throw new Error(release ? `field ${key} is missing or not a non-empty string` : `expected field "${key}" to be a non-empty string`)
}

export function releaseEntries(raw: unknown): Record<string, string> {
  if (!isJsonObject(raw)) throw new Error('field entries is missing or not an object')
  const entries: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || !value) throw new Error(`field entries.${key} is missing or not a non-empty string`)
    entries[key] = value
  }
  return entries
}
