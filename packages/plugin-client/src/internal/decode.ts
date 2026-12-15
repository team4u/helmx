/**
 * Default-safe declarative boundary decoders & error formatting (pure TS, zero React/DOM).
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export const asPlainRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

export type FieldDecoder<T> = (value: unknown) => T

export const dTrimmedString = (fallback = ''): FieldDecoder<string> => (v) =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback

export const dOptionalTrimmedString: FieldDecoder<string | undefined> = (v) =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined

export const dFiniteNumber: FieldDecoder<number | undefined> = (v) =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

export const dNonNegInt: FieldDecoder<number | undefined> = (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined

export function decodeObject<T extends Record<string, unknown>>(
  raw: unknown,
  spec: { readonly [K in keyof T]: FieldDecoder<T[K]> },
): T {
  const rec = asPlainRecord(raw)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(spec) as Array<keyof T & string>) out[key] = spec[key](rec?.[key])
  return out as T
}

export const formatErrorMessage = (error: unknown, fallback?: string): string =>
  error instanceof Error ? error.message : fallback !== undefined ? fallback : String(error)

export const isAbortError = (error: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError')
