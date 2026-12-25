import type { ButtonVariant } from '@helmx/ui'
import { ownProp, str, type EvalScope } from './primitive-context.ts'
import { eventValues } from './events.ts'

const BUTTON_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  primary: 'primary', secondary: 'secondary', danger: 'danger', ghost: 'ghost', inline: 'inline',
}
const TONE_ACTION_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  ...BUTTON_VARIANTS, err: 'danger', accent: 'primary',
}

export const readStr = (props: Readonly<Record<string, unknown>>, key: string, fallback = ''): string =>
  str(props[key], fallback)

export const readBool = (props: Readonly<Record<string, unknown>>, key: string, fallback = false): boolean => {
  const v = props[key]
  return typeof v === 'boolean' ? v : fallback
}

export const readNum = (props: Readonly<Record<string, unknown>>, key: string): number | undefined => {
  const v = props[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

export const readEnum = <T extends string>(
  props: Readonly<Record<string, unknown>>,
  key: string,
  allowed: Readonly<Record<string, T>>,
  fallback: T,
): T => {
  const raw = props[key]
  return typeof raw === 'string' ? (ownProp(allowed as Record<string, T>, raw) ?? fallback) : fallback
}

export interface ResolvedActionDescriptor {
  readonly label: string
  readonly icon: string | undefined
  readonly variant: ButtonVariant
  readonly rawVariant: unknown
  readonly action: unknown
  readonly confirm: { title: string; description?: string } | undefined
  readonly visible: boolean
  readonly raw: Record<string, unknown>
}

export interface ActionDescriptorOptions {
  /** Fallback label when `label` evaluates to empty. */
  fallbackLabel: string
  /** Fallback confirmation dialog title when `confirm` has no custom text. */
  confirmFallbackTitle: string
  /** Allow `tone` as an alias for `variant` (used by `Table.rowActions`). */
  allowToneAlias?: boolean
  /** Default button variant when unset or unrecognized. */
  defaultVariant?: ButtonVariant
}

/**
 * Single parser for action descriptors across `Button`, `ActionBar.actions`, `Table.rowActions`,
 * and `Table.batchActions`. Resolves `label`, `icon`, `variant`, `visible`, and danger `confirm`
 * (descriptor-level `confirm` winning over directive-level `action.confirm`).
 */
export function resolveActionDescriptor(
  raw: Readonly<Record<string, unknown>>,
  scope: EvalScope,
  opts: ActionDescriptorOptions,
): ResolvedActionDescriptor {
  const label = str(eventValues(raw['label'], scope), opts.fallbackLabel)
  const iconStr = str(eventValues(raw['icon'], scope))
  const rawVariantExpr = opts.allowToneAlias ? (raw['variant'] ?? raw['tone']) : raw['variant']
  const rawVariant = eventValues(rawVariantExpr, scope)
  const variantTable = opts.allowToneAlias ? TONE_ACTION_VARIANTS : BUTTON_VARIANTS
  const variant = (typeof rawVariant === 'string' ? ownProp(variantTable as Record<string, ButtonVariant>, rawVariant) : undefined)
    ?? opts.defaultVariant
    ?? 'secondary'
  const confirmation = eventValues(raw['confirm'], scope)
  const confirm = rawVariant === 'danger' || confirmation
    ? { title: opts.confirmFallbackTitle, ...(typeof confirmation === 'string' ? { description: confirmation } : {}) }
    : undefined
  return {
    label,
    icon: iconStr || undefined,
    variant,
    rawVariant,
    action: raw['action'],
    confirm,
    visible: raw['visible'] !== false,
    raw: raw as Record<string, unknown>,
  }
}

