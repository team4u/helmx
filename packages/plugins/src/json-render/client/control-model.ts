/**
 * Pure control model for builtin:json-render interactive primitives (no React/DOM):
 * bind-name validation, numeric input parsing, danger-confirm detection, checkbox submit mode,
 * and optimistic-update rollback bookkeeping. Shared by primitives and tests.
 */
import type { EvalScope } from './evaluator.ts'

/**
 * Whether `visible` evaluates truthy. Absent / `true` → visible.
 * A string is treated as an expression only when it is a bindable `{$...}` / `/$...` template;
 * any other string ("false", "0", "") is parsed as a boolean literal for explicitness.
 */
export function evalVisibleProp(raw: unknown, scope: EvalScope, evaluate: (expr: unknown, scope: EvalScope) => unknown): boolean {
  if (raw === undefined) return true
  const value = evaluate(raw, scope)
  if (value === undefined || value === null) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase()
    if (t === '' || t === 'false' || t === '0' || t === 'no' || t === 'off') return false
    return true
  }
  if (Array.isArray(value)) return value.length > 0
  return true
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
 * Danger gating: `variant: "danger"` on Button/ActionBar or `confirm: "<text>"` (or `confirm: true`) on
 * the action directive. Returns the confirmation copy to show, or `undefined` when no confirmation is needed.
 */
export function resolveDangerConfirm(input: { variant?: unknown; action?: unknown; label?: string }, fallbackTitle: string): { title: string; description?: string } | undefined {
  const action = input.action
  const actionRecord = action !== null && typeof action === 'object' && !Array.isArray(action) ? (action as Record<string, unknown>) : undefined
  const confirmRaw = actionRecord?.['confirm'] ?? actionRecord?.['dangerConfirm']
  const isDangerVariant = input.variant === 'danger'
  if (confirmRaw === undefined && !isDangerVariant) return undefined
  if (confirmRaw === false) return undefined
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
