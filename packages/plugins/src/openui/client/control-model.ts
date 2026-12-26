import type { ComponentProps } from '../library.js'
import { buttonVariants } from '../data-contract.js'
import { str } from './data-format.ts'
import { eventValues } from './events.ts'
import type { EvalScope } from './primitive-context.ts'

export type NumericInputSpec = NonNullable<ComponentProps<'TextInput'>['config']>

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

const variants = new Set<string>(buttonVariants)

/** Resolve only the button presentation. The action still needs the actual gesture at dispatch. */
export function actionButton(raw: Record<string, unknown>, scope: EvalScope, fallback: string, title: string, row = false) {
  const style = eventValues(raw.variant ?? (row ? raw.tone : undefined), scope)
  const variant = row && style === 'err' ? 'danger' : row && style === 'accent' ? 'primary' : style
  const prompt = eventValues(raw.confirm, scope)
  return {
    label: str(eventValues(raw.label, scope), fallback),
    icon: str(eventValues(raw.icon, scope)) || undefined,
    variant: typeof variant === 'string' && variants.has(variant) ? variant as typeof buttonVariants[number] : 'secondary' as const,
    confirm: style === 'danger' || prompt ? { title, description: typeof prompt === 'string' ? prompt : undefined } : undefined,
  }
}
