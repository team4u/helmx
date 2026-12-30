/**
 * Browser-safe, zero-heavy-dependency pure TS decoders, text helpers, and bounded LRU cache helpers
 * shared by plugin `client/` modules.
 */
import { isRecord } from '@helmx/protocol/browser'

export { isRecord }

export function newConversationRequestId(): string {
  // Web Crypto exposes randomUUID only on secure origins. LAN deployments also need UUID v4.
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export const formatErrorMessage = (error: unknown, fallback?: string): string =>
  error instanceof Error ? error.message : fallback !== undefined ? fallback : String(error)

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

/** Reject the whole array as soon as one item fails to decode. */
export function parseStrictArray<T>(raw: unknown, parse: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: T[] = []
  for (const item of raw) {
    const parsed = parse(item)
    if (parsed === undefined) return undefined
    items.push(parsed)
  }
  return items
}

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
