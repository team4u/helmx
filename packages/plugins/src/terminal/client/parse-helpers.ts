/** Local defensive JSON readers confined strictly inside `terminal/client/` (zero containment escape). */

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function readStr(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === 'string' ? v : undefined
}

export function readTrimmed(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  return t !== '' ? t : undefined
}

export function readFiniteNum(rec: Record<string, unknown>, key: string, fallback: number): number {
  const v = rec[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

export function readOptFiniteNum(rec: Record<string, unknown>, key: string): number | undefined {
  const v = rec[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

export function readNonNegInt(rec: Record<string, unknown>, key: string, fallback = 0): number {
  const v = rec[key]
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : fallback
}

export function readSafeInt(rec: Record<string, unknown>, key: string): number | undefined {
  const v = rec[key]
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined
}

export function readBool(rec: Record<string, unknown>, key: string, fallback = false): boolean {
  const v = rec[key]
  return typeof v === 'boolean' ? v : fallback
}

export function readOptBool(rec: Record<string, unknown>, key: string): boolean | undefined {
  const v = rec[key]
  return typeof v === 'boolean' ? v : undefined
}

export function readEnum<T extends string>(
  rec: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  const v = rec[key]
  return typeof v === 'string' && allowed.has(v as T) ? (v as T) : fallback
}

export function readOptEnum<T extends string>(
  rec: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<T>,
): T | undefined {
  const v = rec[key]
  return typeof v === 'string' && allowed.has(v as T) ? (v as T) : undefined
}

export function readStringList(rec: Record<string, unknown>, key: string, maxItems?: number): string[] {
  const v = rec[key]
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t !== '') {
        out.push(t)
        if (maxItems !== undefined && out.length >= maxItems) break
      }
    }
  }
  return out
}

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

/** Return `[key]: value` object fragment only when `value !== undefined`. */
export function opt<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value !== undefined ? ({ [key]: value } as Record<K, V>) : {}
}

export interface ImeComposingEventLike {
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly nativeEvent?: {
    readonly isComposing?: boolean
    readonly keyCode?: number
  }
}

/** True while an IME composition session is active (covering `isComposing` and WebKit/Safari `keyCode === 229`). */
export function isImeComposingEvent(event: ImeComposingEventLike | null | undefined): boolean {
  if (event == null) return false
  return (
    event.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.isComposing === true ||
    event.nativeEvent?.keyCode === 229
  )
}

/**
 * True when `el` is connected and not hidden inside `<Activity mode="hidden">`,
 * `hidden`, `inert`, `aria-hidden="true"`, or `display: none` / `visibility: hidden`.
 */
export function isTerminalElementVisible(el: Element | null): boolean {
  if (el === null || !el.isConnected) return false
  const win = el.ownerDocument?.defaultView
  let cur: Element | null = el
  while (cur !== null) {
    if ((cur as HTMLElement).hidden === true) return false
    if (cur.getAttribute('aria-hidden') === 'true') return false
    if (cur.hasAttribute('inert')) return false
    if ((cur as HTMLElement).style?.display === 'none') return false
    if (win !== null && win !== undefined && typeof win.getComputedStyle === 'function') {
      try {
        const computed = win.getComputedStyle(cur)
        if (
          computed.display === 'none' ||
          computed.visibility === 'hidden' ||
          computed.visibility === 'collapse'
        ) {
          return false
        }
      } catch {
        // Ignore detached or cross-realm elements.
      }
    }
    cur = cur.parentElement
  }
  return true
}
