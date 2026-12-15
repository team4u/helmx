/** Local defensive JSON readers confined strictly inside `terminal/client/` (zero containment escape). */

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

export const readStr = (rec: Record<string, unknown>, key: string): string | undefined =>
  typeof rec[key] === 'string' ? (rec[key] as string) : undefined

export const readTrimmed = (rec: Record<string, unknown>, key: string): string | undefined => {
  const v = rec[key]
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t !== '' ? t : undefined
}

/** Return the raw string only when non-blank (preserves leading/trailing whitespace unlike `readTrimmed`). */
export const readNonBlank = (rec: Record<string, unknown>, key: string): string | undefined =>
  typeof rec[key] === 'string' && (rec[key] as string).trim() !== '' ? (rec[key] as string) : undefined

export function parseRecordList<T>(raw: unknown, key: string, parseItem: (item: Record<string, unknown>) => T | undefined): T[] {
  const rec = asRecord(raw)
  if (!rec || !Array.isArray(rec[key])) return []
  const out: T[] = []
  for (const entry of rec[key]) {
    const item = asRecord(entry)
    const parsed = item ? parseItem(item) : undefined
    if (parsed !== undefined) out.push(parsed)
  }
  return out
}

export const readFiniteNum = (rec: Record<string, unknown>, key: string, fallback: number): number =>
  isNum(rec[key]) ? rec[key] : fallback

export const readOptFiniteNum = (rec: Record<string, unknown>, key: string): number | undefined =>
  isNum(rec[key]) ? rec[key] : undefined

export const readNonNegInt = (rec: Record<string, unknown>, key: string, fallback = 0): number =>
  isNum(rec[key]) ? Math.max(0, Math.floor(rec[key])) : fallback

export const readSafeInt = (rec: Record<string, unknown>, key: string): number | undefined =>
  typeof rec[key] === 'number' && Number.isSafeInteger(rec[key]) ? (rec[key] as number) : undefined

export const readBool = (rec: Record<string, unknown>, key: string, fallback = false): boolean =>
  typeof rec[key] === 'boolean' ? (rec[key] as boolean) : fallback

export const readOptBool = (rec: Record<string, unknown>, key: string): boolean | undefined =>
  typeof rec[key] === 'boolean' ? (rec[key] as boolean) : undefined

export const readEnum = <T extends string>(rec: Record<string, unknown>, key: string, allowed: ReadonlySet<T>, fallback: T): T =>
  typeof rec[key] === 'string' && allowed.has(rec[key] as T) ? (rec[key] as T) : fallback

export const readOptEnum = <T extends string>(rec: Record<string, unknown>, key: string, allowed: ReadonlySet<T>): T | undefined =>
  typeof rec[key] === 'string' && allowed.has(rec[key] as T) ? (rec[key] as T) : undefined

export function readUniqueStringList(rec: Record<string, unknown>, key: string, maxItems?: number): string[] {
  const v = rec[key]
  if (!Array.isArray(v)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== 'string') continue
    const t = item.trim()
    if (t === '' || seen.has(t)) continue
    seen.add(t)
    out.push(t)
    if (maxItems !== undefined && out.length >= maxItems) break
  }
  return out
}

export const opt = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value !== undefined ? ({ [key]: value } as Record<K, V>) : {}

/** Strip `undefined` entries from an object so optional keys stay omitted. */
export function compactObj<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as T
}

export function readTrimmedFields<K extends string>(rec: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {}
  for (const k of keys) {
    const v = readTrimmed(rec, k)
    if (v !== undefined) out[k] = v
  }
  return out
}

/** True when `el` is connected and not hidden by `hidden`, `inert`, `aria-hidden`, or CSS display/visibility. */
export function isTerminalElementVisible(el: Element | null): boolean {
  if (el === null || !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  for (let cur: Element | null = el; cur !== null; cur = cur.parentElement) {
    if (
      (cur as HTMLElement).hidden === true ||
      cur.getAttribute('aria-hidden') === 'true' ||
      cur.hasAttribute('inert') ||
      (cur as HTMLElement).style?.display === 'none'
    ) return false
    if (typeof win?.getComputedStyle === 'function') {
      try {
        const s = win.getComputedStyle(cur)
        if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
      } catch {
        // Ignore detached or cross-realm elements.
      }
    }
  }
  return true
}
