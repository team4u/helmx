/**
 * Pure card runtime model for builtin:json-render (no React): initial scope assembly, safe state writes,
 * secret scrubbing, and late-result ordering. Consumed by card-view.tsx; unit-tested without DOM.
 */
import type { EvalScope } from './evaluator.ts'
import { isSafeStateKey, type SpecActionOutcome } from './primitive-context.ts'
import type { ResolvedSpecDirective } from './spec-action.ts'

export const STATE_SCOPE_KEY = '$state'
export const RESULT_SCOPE_KEY = '$result'
export const DATA_SCOPE_KEY = '$data'

export const SECRET_VALUE_PLACEHOLDER = '[secret]'

/** Snapshot provenance for `snapshotAt`: the initial snapshot is the message emit time (unknown to the client). */
export const INITIAL_SNAPSHOT_AT: string | undefined = undefined

export type StateMap = Readonly<Record<string, unknown>>

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Accepts only plain objects; arrays, null and primitives become `{}`. */
export const asRecord = (v: unknown): Record<string, unknown> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return {}
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null) return {}
  return v as Record<string, unknown>
}

/**
 * Keeps only safe top-level keys whose values are JSON-serializable. Used for the root `state` / `result`
 * objects (model-authored, untrusted) and for workbench `initialState` injection, so a hostile key can never
 * reach the prototype chain and a cyclic value can never crash the evaluator.
 */
export function sanitizeStateObject(raw: unknown, depthBudget = 16): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const root = asRecord(raw)
  // Seed the cycle set with the root so a top-level self-reference (`state.self = state`) is dropped, not copied.
  const seen = new Set<object>([root])
  for (const [key, value] of Object.entries(root)) {
    if (!isSafeStateKey(key) || UNSAFE_KEYS.has(key)) continue
    const safe = toSafeValue(value, depthBudget, seen)
    if (safe !== undefined) out[key] = safe
  }
  return out
}

/** Max array length kept in `$state`/`$result`; larger results are refused (never silently truncated). */
export const MAX_RESULT_ARRAY_ITEMS = 10_000

/** True when any array inside `value` exceeds `MAX_RESULT_ARRAY_ITEMS` (first offending path recorded for the diagnostic). */
export function findOversizedArray(value: unknown, path = '$', depth = 24): { path: string; length: number } | null {
  if (value === null || typeof value !== 'object' || depth <= 0) return null
  if (Array.isArray(value)) {
    if (value.length > MAX_RESULT_ARRAY_ITEMS) return { path, length: value.length }
    for (let i = 0; i < value.length; i += 1) {
      const hit = findOversizedArray(value[i], `${path}[${i}]`, depth - 1)
      if (hit !== null) return hit
    }
    return null
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(k)) continue
    const hit = findOversizedArray(v, `${path}.${k}`, depth - 1)
    if (hit !== null) return hit
  }
  return null
}

/** Deep-clones JSON-like values, dropping functions / cyclic refs / prototype hazards beyond the budget. */
function toSafeValue(value: unknown, depth: number, seen: Set<object> = new Set()): unknown {
  if (value === null) return null
  switch (typeof value) {
    case 'string': case 'boolean': return value
    case 'number': return Number.isFinite(value) ? value : undefined
    case 'bigint': return value.toString()
    case 'undefined': case 'function': case 'symbol': return undefined
    default: break
  }
  if (depth <= 0) return undefined
  if (seen.has(value as object)) return undefined
  seen.add(value as object)
  try {
    if (Array.isArray(value)) {
      const arr: unknown[] = []
      for (const item of value.slice(0, 10_000)) {
        const safe = toSafeValue(item, depth - 1, seen)
        arr.push(safe === undefined ? null : safe)
      }
      return arr
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return undefined
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(k)) continue
      const safe = toSafeValue(v, depth - 1, seen)
      if (safe !== undefined) out[k] = safe
    }
    return out
  } finally {
    seen.delete(value as object)
  }
}

/** Root `data` must be a plain object; it is immutable for the lifetime of the card (never written by actions). */
export function buildInitialScope(spec: Record<string, unknown>, initialState?: Record<string, unknown>): EvalScope {
  const stateFromSpec = sanitizeStateObject(spec['state'])
  const stateFromHost = sanitizeStateObject(initialState)
  return {
    [DATA_SCOPE_KEY]: sanitizeStateObject(spec['data']),
    [STATE_SCOPE_KEY]: Object.freeze({ ...stateFromSpec, ...stateFromHost }),
    [RESULT_SCOPE_KEY]: Object.freeze(sanitizeStateObject(spec['result'])),
  }
}

export type StateWrite =
  | { ok: true; state: StateMap }
  | { ok: false; reason: 'unsafe_key' | 'readonly' | 'too_large'; message?: string }

/** Apply a `state:set` write immutably. The caller enforces `readOnly` *before* reaching here. */
export function writeState(prev: StateMap, key: unknown, value: unknown): StateWrite {
  if (!isSafeStateKey(key)) return { ok: false, reason: 'unsafe_key' }
  const safe = toSafeValue(value, 16)
  if (safe === undefined) return { ok: true, state: prev }
  return { ok: true, state: Object.freeze({ ...prev, [key]: safe }) }
}

/** `state:reset` without a key restores every key to its initial value; with a key, only that key. */
export function resetState(prev: StateMap, initial: StateMap, key: unknown): StateMap {
  if (key === undefined || key === null) return initial
  if (!isSafeStateKey(key)) return prev
  return Object.prototype.hasOwnProperty.call(initial, key)
    ? Object.freeze({ ...prev, [key]: initial[key] })
    : Object.freeze(Object.fromEntries(Object.entries(prev).filter(([k]) => k !== key)))
}

/** Write a host action result under `$result.<key>` (validated key, safe value). */
export function writeResult(prev: StateMap, key: unknown, value: unknown): StateWrite {
  if (!isSafeStateKey(key)) return { ok: false, reason: 'unsafe_key' }
  // Never truncate silently: an oversized result is refused so the user sees why, instead of exporting a
  // partial file that claims completeness (禁静默降级).
  const oversized = findOversizedArray(value)
  if (oversized !== null) return { ok: false, reason: 'too_large', message: `${oversized.path} has ${oversized.length} items (max ${MAX_RESULT_ARRAY_ITEMS})` }
  const safe = toSafeValue(value, 24)
  return { ok: true, state: Object.freeze({ ...prev, [key]: safe === undefined ? null : safe }) }
}

/** Rebuild the scope after a state/result change, preserving the data root. */
export function scopeWith(data: StateMap, state: StateMap, result: StateMap): EvalScope {
  return { [DATA_SCOPE_KEY]: data, [STATE_SCOPE_KEY]: state, [RESULT_SCOPE_KEY]: result }
}

// ---------------------------------------------------------------------------
// Secret handling (#38): a secret control's value must never leak into state/results/notices.
// ---------------------------------------------------------------------------

/** Keys that are commonly produced by secret-bearing fields; matched case-insensitively. */
const SECRET_KEY_RE = /(secret|password|passwd|token|api[_-]?key|credential|private[_-]?key|access[_-]?key|client[_-]?secret|pin|otp)/i
const SECRET_MAX_SCAN_DEPTH = 6

/**
 * Replaces secret-looking string values anywhere inside a payload with a placeholder. Used for anything that is
 * persisted or displayed (notices, `$result`, workbench params). It is a best-effort redaction by key name:
 * the only hard guarantee is that a `secret: true` control value is never written by the runtime itself.
 */
export function redactSecrets<T>(value: T, depth = SECRET_MAX_SCAN_DEPTH, keyHint = false): T {
  if (value === null) return value
  if (typeof value === 'string') return (keyHint && value !== '' ? SECRET_VALUE_PLACEHOLDER : value) as T
  if (typeof value !== 'object') return value
  if (depth <= 0) return value
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth - 1, keyHint)) as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecrets(v, depth - 1, SECRET_KEY_RE.test(k))
  }
  return out as T
}

/** Whether a raw action's evaluated `input` contains a secret control value under the given key names. */
export const secretInputKeys = (secretFields: ReadonlySet<string>): ReadonlySet<string> => secretFields

// ---------------------------------------------------------------------------
// Late-result ordering: each dispatch gets a monotonically increasing sequence; results older than the
// latest applied sequence for the same result key are dropped so a slow earlier request never overwrites
// a newer one.
// ---------------------------------------------------------------------------

export class SequenceGate {
  private next = 1
  private readonly latest = new Map<string, number>()

  issue(): number {
    return this.next++
  }

  /** Returns true when `seq` is the newest for `slot` and should be applied. */
  claim(slot: string, seq: number): boolean {
    const current = this.latest.get(slot)
    if (current !== undefined && seq < current) return false
    this.latest.set(slot, seq)
    return true
  }

  release(slot: string): void {
    this.latest.delete(slot)
  }
}

/** Error message safe to show for a failed dispatch whose input carried a secret: never echoes the payload. */
export function safeActionError(error: unknown, carriesSecret: boolean, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const text = raw.trim() || fallback
  if (!carriesSecret) return text
  // Host validation errors may quote the offending value; drop anything after a quote/colon boundary
  // that could carry the payload and keep only the leading diagnostic sentence.
  const sentence = text.split(/\r?\n/)[0] ?? text
  const redacted = sentence
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, `"${SECRET_VALUE_PLACEHOLDER}"`)
    .replace(/:\s*\S[\s\S]*$/, `: ${SECRET_VALUE_PLACEHOLDER}`)
  return redacted.trim() || fallback
}

// ---------------------------------------------------------------------------
// Dispatch folding (pure): ordering, state/result writes, snapshot timestamp.
// ---------------------------------------------------------------------------

export interface ControlStatus {
  pending: boolean
  succeeded: boolean
  error?: string
}

export type StatusMap = Readonly<Record<string, ControlStatus>>

export const setStatus = (prev: StatusMap, key: string, patch: Partial<ControlStatus> | null): StatusMap => {
  if (patch === null) {
    if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev
    const next = { ...prev }
    delete next[key]
    return next
  }
  return { ...prev, [key]: { pending: false, succeeded: false, ...(prev[key] ?? {}), ...patch } }
}

/**
 * Fold a finished dispatch into runtime state. Pure so the ordering / secret rules are unit-testable.
 * `seq` is claimed against `slot` so an older response never overwrites a newer one (#35).
 */
export function applyDispatchOutcome(input: {
  directive: ResolvedSpecDirective
  outcome: SpecActionOutcome
  seq: number
  slot: string
  state: StateMap
  result: StateMap
  initialState: StateMap
  gate: SequenceGate
  now?: () => string
}): { state: StateMap; result: StateMap; snapshotAt: string | undefined; applied: boolean; error?: string } {
  const { directive, outcome, seq, slot, state, result, initialState, gate } = input
  if (!outcome.ok) return { state, result, snapshotAt: undefined, applied: false, error: outcome.error }
  if (!gate.claim(slot, seq)) return { state, result, snapshotAt: undefined, applied: false }
  switch (directive.kind) {
    case 'state:set': {
      const written = writeState(state, directive.key, directive.value)
      return { state: written.ok ? written.state : state, result, snapshotAt: undefined, applied: written.ok }
    }
    case 'state:reset':
      return { state: resetState(state, initialState, directive.key), result, snapshotAt: undefined, applied: true }
    case 'action':
      if (directive.resultKey === undefined) return { state, result, snapshotAt: undefined, applied: true }
      {
        const written = writeResult(result, directive.resultKey, outcome.result)
        // A refused result write (oversized array) surfaces its reason instead of silently dropping the value.
        return {
          state, result: written.ok ? written.state : result,
          snapshotAt: written.ok ? (input.now ?? (() => new Date().toISOString()))() : undefined,
          applied: written.ok,
          ...(written.ok ? {} : { error: written.message ?? 'result was not stored' }),
        }
      }
    default:
      return { state, result, snapshotAt: undefined, applied: true }
  }
}
