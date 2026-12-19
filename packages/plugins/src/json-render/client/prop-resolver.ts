/**
 * Contract-driven prop & action-descriptor resolver for builtin:json-render (pure TS, zero React).
 *
 * Why: `SPEC_COMPONENTS` in `../spec-contract.ts` already declares which props accept `computed` objects,
 * binding `expr` strings, or deferred actions. Driving render-time evaluation from that same table eliminates
 * contract/runtime drift (missing `computed` evaluation, diverged `confirm` parsing across Button/ActionBar/Table).
 */
import type { ButtonVariant } from '@helmx/ui'
import { lookupPropRule, type PropRule } from '../spec-contract.js'
import { evaluateCondition, evaluateComputedValue, type ConditionExpr } from './data-expr.ts'
import { evaluateSpecValue, type EvalScope } from './evaluator.ts'
import { evalVisibleProp, resolveDangerConfirm } from './control-model.ts'
import { asPlainObject, ownProp, str } from './primitive-context.ts'

/** Props whose templates must stay raw at render time (evaluated at dispatch with `$value`/`$row`/`$category`, or normalized as subtrees). */
const DEFERRED_PROPS: ReadonlySet<string> = new Set([
  'action', 'actions', 'onSelect', 'rowActions', 'batchActions', 'onFilterChange', 'onSelectionChange',
  'visible', 'bind', 'expandable', 'tabs',
])

const BUTTON_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  primary: 'primary', secondary: 'secondary', danger: 'danger', ghost: 'ghost', inline: 'inline',
}
const TONE_ACTION_VARIANTS: Readonly<Record<string, ButtonVariant>> = {
  ...BUTTON_VARIANTS, err: 'danger', accent: 'primary',
}

function ruleAcceptsComputed(rule: PropRule | undefined): boolean {
  if (!rule) return false
  return Array.isArray(rule.kind) ? rule.kind.includes('computed') : rule.kind === 'computed'
}

// These table parsers already accept computed values as a render-time recovery path.
const TABLE_RECOVERABLE_PROPS = new Set([
  'columns', 'sortable', 'defaultSort', 'searchable', 'searchKeys', 'selectable', 'pagination',
  'summary', 'exportable', 'dense', 'loading', 'filter', 'rowActionsExpanded', 'selectedKeys', 'filters',
])

/** Evaluate a single prop value according to its `SPEC_COMPONENTS` contract (`computed` vs `expr` vs literal). */
export function evalPropByContract(component: string, key: string, raw: unknown, scope: EvalScope): unknown {
  if (raw === undefined || raw === null) return raw
  const rule = lookupPropRule(component, key)
  const computed = ruleAcceptsComputed(rule) || (component === 'Table' && TABLE_RECOVERABLE_PROPS.has(key))
  return computed ? evaluateComputedValue(raw, scope) : evaluateSpecValue(raw, scope)
}

/**
 * Resolve all eager props of a component node using `SPEC_COMPONENTS` as the single source of truth.
 * Deferred props (actions, `visible`, `bind`, nested child subtrees) pass through untouched.
 */
export function resolveComponentProps(
  component: string,
  rawProps: Readonly<Record<string, unknown>>,
  scope: EvalScope,
  previous?: { raw: Readonly<Record<string, unknown>>; resolved: Record<string, unknown> },
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(rawProps)) {
    out[key] = DEFERRED_PROPS.has(key) ? raw
      : previous && Object.hasOwn(previous.raw, key) && previous.raw[key] === raw ? previous.resolved[key]
      : evalPropByContract(component, key, raw, scope)
  }
  return out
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
  const label = str(evaluateSpecValue(raw['label'], scope), opts.fallbackLabel)
  const iconStr = str(evaluateSpecValue(raw['icon'], scope))
  const rawVariantExpr = opts.allowToneAlias ? (raw['variant'] ?? raw['tone']) : raw['variant']
  const rawVariant = evaluateSpecValue(rawVariantExpr, scope)
  const variantTable = opts.allowToneAlias ? TONE_ACTION_VARIANTS : BUTTON_VARIANTS
  const variant = (typeof rawVariant === 'string' ? ownProp(variantTable as Record<string, ButtonVariant>, rawVariant) : undefined)
    ?? opts.defaultVariant
    ?? 'secondary'
  const confirmRaw = evaluateSpecValue(raw['confirm'] ?? raw['dangerConfirm'], scope)
  const confirm = resolveDangerConfirm(
    { variant: rawVariant, action: raw['action'], label, confirm: confirmRaw },
    opts.confirmFallbackTitle,
  )
  const vis = evalVisibleProp(raw['visible'], scope, evaluateSpecValue, (expr, s) => evaluateCondition(expr as ConditionExpr, s))
  return {
    label,
    icon: iconStr || undefined,
    variant,
    rawVariant,
    action: raw['action'],
    confirm,
    visible: vis.visible && vis.error === undefined,
    raw: raw as Record<string, unknown>,
  }
}

/** Resolve an action-descriptor list (accepts literal array or binding expression); skips non-object or hidden entries. */
export function resolveActionList(
  rawList: unknown,
  scope: EvalScope,
  opts: ActionDescriptorOptions & { maxItems?: number },
): ResolvedActionDescriptor[] {
  const evaluated = typeof rawList === 'string' ? evaluateSpecValue(rawList, scope) : rawList
  if (!Array.isArray(evaluated)) return []
  const items = evaluated.map(asPlainObject).filter((entry): entry is Record<string, unknown> => entry !== null)
  const bounded = opts.maxItems !== undefined ? items.slice(0, opts.maxItems) : items
  return bounded
    .map((entry) => resolveActionDescriptor(entry, scope, opts))
    .filter((desc) => desc.visible)
}
