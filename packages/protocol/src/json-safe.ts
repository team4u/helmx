/** Strict plain-JSON boundary validation, redaction, and deep-cloning without `JSON.stringify` (browser-safe). */
import { HelmxError } from './error.js'
import { isPlainObject } from './utils.js'

export const FORBIDDEN_JSON_KEYS = ['__proto__', 'constructor', 'prototype'] as const
export const FORBIDDEN_JSON_KEY_SET: ReadonlySet<string> = new Set<string>(FORBIDDEN_JSON_KEYS)

export interface PlainJsonGuardOptions {
  makeError: (reason: string, extra?: Record<string, unknown>) => HelmxError
  redactText?: (text: string) => string
  sparseHoleReason?: string
}

export function definePlainJsonProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
}

/** Compare JSON values as sent over the wire. Undefined object fields are omitted. */
export function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameJsonValue(a[i], b[i])) return false
    return true
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  let remaining = 0
  for (const k of Object.keys(recA)) {
    const va = recA[k]
    if (va === undefined) continue
    remaining += 1
    if (!Object.hasOwn(recB, k) || recB[k] === undefined || !sameJsonValue(va, recB[k])) return false
  }
  for (const k of Object.keys(recB)) if (recB[k] !== undefined) remaining--
  return remaining === 0
}

/** Shallow projection of plain DTO fields. Do not forward unchecked input through this helper. */
export function omitUndefined<T extends object>(source: T): T {
  const fields: Record<string, unknown> = {}
  for (const key of Object.keys(source)) {
    const value = source[key as keyof T]
    if (value === undefined) continue
    if (key === '__proto__') definePlainJsonProperty(fields, key, value)
    else fields[key] = value
  }
  return fields as T
}

/** Project only named fields, omitting undefined without dropping false, zero or null. */
export function pickDefinedFields<T extends object, K extends keyof T & string>(source: T, ...keys: K[]): Partial<Pick<T, K>> {
  const result: Record<string, unknown> = {}
  for (const key of keys) {
    const value = source[key]
    if (value !== undefined) definePlainJsonProperty(result, key, value)
  }
  return result as Partial<Pick<T, K>>
}

export function assertNoForbiddenJsonKeys(target: object, path: string, opts: PlainJsonGuardOptions): void {
  for (const forbidden of FORBIDDEN_JSON_KEYS) {
    if (Object.hasOwn(target, forbidden)) {
      throw opts.makeError(`contains forbidden prototype key "${forbidden}" at ${path}`, { path, key: forbidden })
    }
  }
}

export function readOwnEnumerableDataProperty(
  target: object,
  rawKey: string | symbol,
  path: string,
  opts: PlainJsonGuardOptions,
): { rawKey: string; value: unknown } {
  const redact = opts.redactText ?? ((t: string) => t)
  if (typeof rawKey !== 'string') throw opts.makeError(`contains a symbol key (${redact(String(rawKey))}) at ${path}`, { path })
  const desc = Object.getOwnPropertyDescriptor(target, rawKey)
  if (!desc || !desc.enumerable) {
    const safeKey = redact(rawKey)
    throw opts.makeError(`contains a non-enumerable property "${safeKey}" at ${path}`, { path, key: safeKey })
  }
  if (desc.get !== undefined || desc.set !== undefined) {
    const safeKey = redact(rawKey)
    throw opts.makeError(`contains an accessor property "${safeKey}" at ${path}`, { path, key: safeKey })
  }
  if (FORBIDDEN_JSON_KEY_SET.has(rawKey)) {
    throw opts.makeError(`contains forbidden prototype key "${rawKey}" at ${path}`, { path, key: rawKey })
  }
  return { rawKey, value: desc.value }
}

export function readPlainArrayElements(current: unknown[], path: string, opts: PlainJsonGuardOptions): unknown[] {
  const redact = opts.redactText ?? ((t: string) => t)
  if (Object.getPrototypeOf(current) !== Array.prototype) throw opts.makeError(`contains a non-plain array at ${path}`, { path })
  assertNoForbiddenJsonKeys(current, path, opts)
  const elements: unknown[] = []
  for (let i = 0; i < current.length; i += 1) {
    const desc = Object.getOwnPropertyDescriptor(current, i)
    const itemPath = `${path}[${i}]`
    if (!desc) throw opts.makeError(opts.sparseHoleReason ? `${itemPath} ${opts.sparseHoleReason}` : `contains a sparse array hole at ${itemPath}`, { path: itemPath })
    if (!desc.enumerable) throw opts.makeError(`contains a non-enumerable array element at ${itemPath}`, { path: itemPath })
    if (desc.get !== undefined || desc.set !== undefined) throw opts.makeError(`contains an accessor array element at ${itemPath}`, { path: itemPath })
    elements.push(desc.value)
  }
  for (const rawKey of Reflect.ownKeys(current)) {
    if (rawKey === 'length') continue
    if (typeof rawKey !== 'string') throw opts.makeError(`contains a symbol key (${redact(String(rawKey))}) on array at ${path}`, { path })
    if (FORBIDDEN_JSON_KEY_SET.has(rawKey)) throw opts.makeError(`contains forbidden prototype key "${rawKey}" at ${path}`, { path, key: rawKey })
    const idx = Number(rawKey)
    if (!Number.isInteger(idx) || idx < 0 || idx >= current.length || String(idx) !== rawKey) {
      const safeKey = redact(rawKey)
      throw opts.makeError(`contains an extra own property "${safeKey}" on array at ${path}`, { path, key: safeKey })
    }
  }
  return elements
}

export interface AssertJsonSafeOptions {
  path?: string
  label?: string
  requirePlainObject?: boolean
  redact?: (text: string) => string
  /** Override redaction for string values. Object keys always use redact. */
  redactValue?: (text: string, parent: object | undefined, key: string | undefined) => string
  maxDepth?: number
  maxNodes?: number
  maxStringUnits?: number
  code?: string
  status?: number
}

export function assertJsonSafe(value: unknown, options: AssertJsonSafeOptions & { requirePlainObject: true }): Record<string, unknown>
export function assertJsonSafe(value: unknown, options?: AssertJsonSafeOptions): unknown
export function assertJsonSafe(value: unknown, options?: AssertJsonSafeOptions): unknown {
  const rootPath = options?.path ?? 'value'
  const subject = options?.label !== undefined ? `${options.label} ${rootPath}` : rootPath
  const { maxDepth, maxNodes, maxStringUnits, redact, redactValue } = options ?? {}
  const code = options?.code ?? 'validation_error'
  const status = options?.status ?? 400
  const redactText = (text: string): string => (redact ? redact(text) : text)

  if (maxDepth !== undefined && (!Number.isInteger(maxDepth) || maxDepth < 1)) {
    throw new HelmxError('validation_error', `invalid maxDepth bound: ${String(maxDepth)}`, 400)
  }
  if (maxNodes !== undefined && (!Number.isInteger(maxNodes) || maxNodes < 1)) {
    throw new HelmxError('validation_error', `invalid maxNodes bound: ${String(maxNodes)}`, 400)
  }
  if (options?.requirePlainObject === true && !isPlainObject(value)) {
    throw new HelmxError(code, `${subject} must be a plain JSON object`, status)
  }

  const visiting = new WeakSet<object>()
  let nodes = 0
  let stringUnits = 0
  function countText(text: string): void {
    stringUnits += text.length
    if (maxStringUnits !== undefined && stringUnits > maxStringUnits) {
      throw new HelmxError(code, `${subject} exceeds the text size limit (${maxStringUnits})`, status)
    }
  }
  const guardOpts = (path: string): PlainJsonGuardOptions => ({
    redactText,
    makeError: (reason, extra) => new HelmxError(code, `${subject} ${reason}`, status, extra ?? { path }),
  })

  function visitObject(current: object, path: string, depth: number): Record<string, unknown> {
    if (!isPlainObject(current)) throw new HelmxError(code, `${subject} contains a non-plain object at ${path}`, status, { path })
    const opts = guardOpts(path)
    assertNoForbiddenJsonKeys(current, path, opts)
    const out: Record<string, unknown> = {}
    const seenKeys = new Set<string>()
    for (const rawOwnKey of Reflect.ownKeys(current)) {
      const { rawKey, value: rawValue } = readOwnEnumerableDataProperty(current, rawOwnKey, path, opts)
      countText(rawKey)
      const key = redactText(rawKey)
      if (FORBIDDEN_JSON_KEY_SET.has(key)) throw new HelmxError(code, `${subject} contains forbidden prototype key "${key}" at ${path}`, status, { path, key })
      if (seenKeys.has(key)) throw new HelmxError('redacted_key_conflict', `${subject} redacted fields collide at ${path}.${key}`, 500, { path, key })
      seenKeys.add(key)
      definePlainJsonProperty(out, key, visit(rawValue, `${path}.${key}`, depth + 1, current, rawKey))
    }
    return out
  }

  function visit(current: unknown, path: string, depth: number, parent?: object, key?: string): unknown {
    if (maxNodes !== undefined && ++nodes > maxNodes) {
      throw new HelmxError(code, `${subject} exceeds max node count (${maxNodes}) at ${path}`, status, { maxNodes, path })
    }
    if (current === null || typeof current === 'boolean') return current
    if (typeof current === 'string') { countText(current); return redactValue ? redactValue(current, parent, key) : redactText(current) }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new HelmxError(code, `${subject} contains a non-finite number at ${path}`, status, { path })
      return current
    }
    if (typeof current !== 'object') throw new HelmxError(code, `${subject} contains a non-JSON value (${typeof current}) at ${path}`, status, { path })
    if (visiting.has(current)) throw new HelmxError(code, `${subject} contains a circular reference at ${path}`, status, { path })
    if (maxDepth !== undefined && depth > maxDepth) {
      throw new HelmxError(code, `${subject} exceeds max nesting depth (${maxDepth}) at ${path}`, status, { maxDepth, path })
    }
    if (Array.isArray(current) && maxNodes !== undefined && current.length > maxNodes - nodes) {
      throw new HelmxError(code, `${subject} exceeds max node count (${maxNodes}) at ${path}`, status, { maxNodes, path })
    }
    visiting.add(current)
    try {
      return Array.isArray(current)
        ? readPlainArrayElements(current, path, guardOpts(path)).map((el, i) => visit(el, `${path}[${i}]`, depth + 1, current, String(i)))
        : visitObject(current, path, depth)
    } finally {
      visiting.delete(current)
    }
  }

  return visit(value, rootPath, 1)
}
