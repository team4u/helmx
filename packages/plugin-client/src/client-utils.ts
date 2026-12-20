/**
 * Browser-safe, zero-heavy-dependency pure TS decoders, text helpers, and bounded LRU cache helpers
 * shared by plugin `client/` modules.
 */
import { isRecord } from '@helmx/protocol/browser'

export { isRecord }

export const formatErrorMessage = (error: unknown, fallback?: string): string =>
  error instanceof Error ? error.message : fallback !== undefined ? fallback : String(error)

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export const asPlainRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

export const dOptionalTrimmedString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

export const dFiniteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

export const dNonNegInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined

export const isPosInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export function readString(rec: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = rec[key]
  return typeof value === 'string' ? value : undefined
}

export function readNonEmptyString(rec: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = rec[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function readTrimmedString(rec: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = rec[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : undefined
}

export function readTrimmedStrings<K extends string>(
  rec: Readonly<Record<string, unknown>>,
  keys: readonly K[],
): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {}
  for (const key of keys) {
    const value = readTrimmedString(rec, key)
    if (value !== undefined) out[key] = value
  }
  return out
}

export const readEnumValue = <T extends string>(value: unknown, allowed: ReadonlySet<T>): T | undefined =>
  typeof value === 'string' && allowed.has(value as T) ? (value as T) : undefined

/** Exact UTF-8 byte length matching `TextEncoder().encode(text).length` (lone surrogates count as 3 bytes). */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    i += cp > 0xffff ? 2 : 1
  }
  return bytes
}

export function truncateText(text: string, maxChars: number, options?: { trimEnd?: boolean }): string {
  if (text.length <= maxChars) return text
  const head = text.slice(0, Math.max(1, maxChars - 1))
  return `${options?.trimEnd ? head.trimEnd() : head}…`
}

export const pad2 = (value: number): string => String(value).padStart(2, '0')

export function getBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const existing = cache.get(key)
  if (existing === undefined) return undefined
  cache.delete(key)
  cache.set(key, existing)
  return existing
}

export function putBoundedCacheEntry<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (maxEntries <= 0) return
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > maxEntries) {
    const first = cache.keys().next()
    if (first.done) break
    cache.delete(first.value)
  }
}
