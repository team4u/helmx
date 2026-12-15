/**
 * Pure control model for builtin:json-render interactive primitives (no React/DOM):
 * bind-name validation, numeric input parsing, danger-confirm detection, checkbox submit mode,
 * and optimistic-update rollback bookkeeping. Shared by primitives and tests.
 */
import type { EvalScope } from './evaluator.ts'

/**
 * Result of evaluating the universal `visible` prop.
 * - `visible: true|false` — the predicate resolved.
 * - `visible: false` + `error` — the predicate **threw** (malformed condition object, unknown operator, bad
 *   `$ref`). The caller must degrade the node to a local diagnostic: a failed predicate can neither be trusted
 *   to show the node (it may be an action that should be hidden) nor silently hide content without a reason.
 */
export type VisibleResult = { visible: boolean; error?: string }

/**
 * Evaluate `visible`. Absent / `null` → visible.
 * Strings are split by shape: a path/binding (`$state.x`, `{$data.y}`, `/$...`) resolves through the shared
 * evaluator; anything else ("false", "0", "off") is a boolean literal for explicitness. Condition objects
 * (`{op:'eq',...}`, `{and|or|not}`) are evaluated by the shared `evaluateCondition` so `visible` and
 * `validate_spec` agree on the same predicate semantics.
 */
export function evalVisibleProp(
  raw: unknown,
  scope: EvalScope,
  evaluate: (expr: unknown, scope: EvalScope) => unknown,
  evaluateCondition?: (expr: unknown, scope: EvalScope) => boolean,
): VisibleResult {
  if (raw === undefined || raw === null) return { visible: true }
  if (typeof raw === 'boolean') return { visible: raw }
  if (typeof raw === 'string') {
    const t = raw.trim()
    if (t === '') return { visible: false }
    if (t.startsWith('$') || t.startsWith('{') || t.startsWith('/$')) {
      const value = evaluate(t, scope)
      return { visible: value === undefined || value === null ? true : Boolean(value) }
    }
    const lower = t.toLowerCase()
    return { visible: !(lower === 'false' || lower === '0' || lower === 'no' || lower === 'off') }
  }
  if (typeof raw === 'number') return { visible: raw !== 0 }
  if (Array.isArray(raw)) return { visible: raw.length > 0 }
  if (evaluateCondition === undefined) return { visible: true }
  try {
    return { visible: evaluateCondition(raw, scope) }
  } catch (error) {
    // Report the failure to the caller: it degrades this node instead of guessing (never silently hide content,
    // never show an action whose predicate could not be evaluated).
    return { visible: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export interface NumericInputSpec {
  min?: number
  max?: number
  step?: number
  unit?: string
  integer?: boolean
}

export type ParsedNumericInput =
  | { ok: true; value: number }
  | { ok: false; reason: 'empty' | 'nan' | 'integer' | 'min' | 'max' | 'step'; message: string }

export function parseNumericInput(raw: string, spec: NumericInputSpec, messages: NumericInputMessages): ParsedNumericInput {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: false, reason: 'empty', message: messages.required }
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return { ok: false, reason: 'nan', message: messages.nan }
  if (spec.integer === true && !Number.isInteger(num)) return { ok: false, reason: 'integer', message: messages.integer }
  if (spec.min !== undefined && num < spec.min) return { ok: false, reason: 'min', message: messages.min(spec.min, spec.unit ?? '') }
  if (spec.max !== undefined && num > spec.max) return { ok: false, reason: 'max', message: messages.max(spec.max, spec.unit ?? '') }
  if (spec.step !== undefined && spec.step > 0) {
    const base = spec.min ?? 0
    const steps = (num - base) / spec.step
    if (Math.abs(steps - Math.round(steps)) > 1e-9) return { ok: false, reason: 'step', message: messages.step(spec.step, spec.unit ?? '') }
  }
  return { ok: true, value: num }
}

export interface NumericInputMessages {
  required: string
  nan: string
  integer: string
  min: (min: number, unit: string) => string
  max: (max: number, unit: string) => string
  step: (step: number, unit: string) => string
}

export type CheckboxSubmitMode = 'change' | 'deferred'

/** `submitOn: 'change'` → fire on each toggle; otherwise defer to an explicit submit (batched). */
export function resolveCheckboxSubmitMode(raw: unknown): CheckboxSubmitMode {
  return raw === 'change' ? 'change' : 'deferred'
}

/**
 * Danger gating. `confirm` may be declared at the **descriptor level** (`Button.props.confirm`,
 * `ActionBar.actions[].confirm`, `Table.rowActions[].confirm`) — the shape the shared contract registers — or on
 * the action directive itself (`action.confirm` / `action.dangerConfirm`). The descriptor wins, and an explicit
 * `false` at either level turns the gate off. Without any `confirm`, only `variant === 'danger'` gates.
 * Resolving all four entry points through this one function is what keeps a user-declared confirmation from
 * being silently ignored (AGENTS §3: no silent degradation).
 */
export function resolveDangerConfirm(
  input: { variant?: unknown; action?: unknown; label?: string; confirm?: unknown },
  fallbackTitle: string,
): { title: string; description?: string } | undefined {
  const action = input.action
  const actionRecord = action !== null && typeof action === 'object' && !Array.isArray(action) ? (action as Record<string, unknown>) : undefined
  const descriptorConfirm = input.confirm
  const actionConfirm = actionRecord?.['confirm'] ?? actionRecord?.['dangerConfirm']
  const isDangerVariant = input.variant === 'danger'
  // An explicit `false` at either level disables the gate (even for a danger variant).
  if (descriptorConfirm === false || actionConfirm === false) return undefined
  const confirmRaw = descriptorConfirm !== undefined ? descriptorConfirm : actionConfirm
  if (confirmRaw === undefined && !isDangerVariant) return undefined
  if (typeof confirmRaw === 'string' && confirmRaw.trim() !== '') {
    return { title: fallbackTitle, description: confirmRaw.trim() }
  }
  return { title: fallbackTitle }
}

export interface OptimisticToggleState<T> {
  readonly committed: T
  readonly pending: boolean
  readonly error: string | undefined
}

/** Classify the next optimistic state for a toggle-like control after a user gesture. */
export function nextOptimisticToggle<T>(committed: T, next: T, areEqual: (a: T, b: T) => boolean): { changed: boolean; next: T } {
  return { changed: !areEqual(committed, next), next }
}
