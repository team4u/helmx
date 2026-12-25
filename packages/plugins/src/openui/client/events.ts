import { EVENT } from '../data-contract.js'
import type { EvalScope } from './primitive-context.ts'

/** Dot path inside one row with own-property checks; `length` works on arrays like the main evaluator. */
export function readRowField(row: unknown, path: string, arrayLength = true): unknown {
  if (typeof path !== 'string' || path === '') return undefined
  let current: unknown = row
  for (const seg of path.split('.')) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      if (arrayLength && seg === 'length') return current.length
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined
      current = current[idx]
    } else if (typeof current === 'object') {
      current = Object.prototype.hasOwnProperty.call(current, seg) ? (current as Record<string, unknown>)[seg] : undefined
    } else return undefined
  }
  return current
}

/** Only @Event creates the private marker. Literal text and returned data are never reinterpreted as code. */
export function eventValues(value: unknown, scope: EvalScope): unknown {
  if (Array.isArray(value)) return value.map(item => eventValues(item, scope))
  if (!value || typeof value !== 'object') return value
  if (EVENT in value && typeof value[EVENT] === 'string') {
    const field = value[EVENT]
    const result = readRowField(scope, `$${field}`)
    if (result === undefined) throw new Error(`Missing event field ${field}`)
    return result
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, eventValues(item, scope)]))
}
