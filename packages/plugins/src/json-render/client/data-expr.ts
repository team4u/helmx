/**
 * @json-render declarative data expressions (pure, no JS evaluation, zero React — safe for server-side validation).
 * Why: cards need conditional visibility, budget deltas, fallbacks and small aggregations without letting a
 * model-authored spec run code. Everything here is a closed, tiny grammar over already-resolved JSON values:
 * paths are read with own-property checks only, every walk is depth- and node-budgeted, and unknown operators
 * fail loudly (`ExprError`) instead of silently yielding a wrong number.
 *
 * Recognition is opt-in: only callers that read a *computed* prop (`visible`, `filter.where`, a declared
 * computed `value`) call `evaluateComputedValue` / `evaluateCondition`. Ordinary prop positions keep using
 * `evaluateSpecValue`, so a plain data object that merely has `op`/`value`/`default` fields passes through untouched.
 */
import {
  ARITH_OPS, COMPARE_OPS, MAX_AGGREGATE_ROWS, MAX_EXPR_DEPTH, MAX_EXPR_NODES,
  isAggregateOp, isArithOp, isCompareOp, type AggregateOp, type ArithOp, type CompareOp,
} from '../data-contract.js'
import { type EvalScope, evaluateSpecValue } from './evaluator.ts'

// Limits and enums are re-exported for callers that already import everything from here (single source: data-contract.ts).
export { ARITH_OPS, COMPARE_OPS, MAX_AGGREGATE_ROWS, MAX_EXPR_DEPTH, MAX_EXPR_NODES, isAggregateOp, isArithOp, isCompareOp, type AggregateOp, type ArithOp, type CompareOp }

export class ExprError extends Error {
  constructor(message: string) { super(message); this.name = 'ExprError' }
}

// ---------------------------------------------------------------------------
// Comparison operands
// ---------------------------------------------------------------------------

export interface CompareExpr {
  op: CompareOp
  /** Left operand: literal or `{ $ref: '<path>' }` (the path is any evaluator expression like `$state.filter.status`). */
  left?: unknown
  /** Right operand (not used by `isEmpty` / `notEmpty`). */
  right?: unknown
  /** Logical negation of the whole comparison (sugar for `not`). */
  not?: boolean
}

export type ConditionExpr = boolean | string | CompareExpr | { and: ConditionExpr[] } | { or: ConditionExpr[] } | { not: ConditionExpr }

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

// ---------------------------------------------------------------------------
// Arithmetic
// ---------------------------------------------------------------------------

/** `{ op:'sub', args:[{$ref:'$data.budget'}, {$ref:'$data.spent'}] }` — the canonical "budget delta" expression. */
export interface ArithExpr {
  op: ArithOp
  args: unknown[]
}

// ---------------------------------------------------------------------------
// Filter / aggregate over row arrays
// ---------------------------------------------------------------------------

export interface AggregateExpr {
  /** Path to an array of objects (or a literal array). */
  data: unknown
  op: AggregateOp
  /** Numeric field read from each row (dot path inside the row). Required unless op is `count`. */
  field?: string
  /** Optional row predicate applied before aggregating. */
  where?: ConditionExpr
  /** Empty result (no rows / no numeric values) renders as this literal instead of an error. */
  empty?: unknown
}

export const isAggregateExpr = (v: unknown): v is AggregateExpr =>
  isRecord(v) && isAggregateOp(v['op']) && 'data' in v

export interface FilterExpr {
  data: unknown
  where: ConditionExpr
  /** Keep only these fields in each output row. */
  select?: string[]
  limit?: number
}

export const isFilterExpr = (v: unknown): v is FilterExpr => isRecord(v) && 'data' in v && 'where' in v

// ---------------------------------------------------------------------------
// Shared evaluation budget
// ---------------------------------------------------------------------------

class Budget {
  constructor(private remaining: number = MAX_EXPR_NODES) {}
  claim(): void {
    if (--this.remaining < 0) throw new ExprError(`expression exceeds the maximum node budget (${MAX_EXPR_NODES})`)
  }
}

const unwrapRef = (operand: unknown, scope: EvalScope, budget: Budget, depth: number): unknown => {
  budget.claim()
  if (depth > MAX_EXPR_DEPTH) throw new ExprError(`expression exceeds the maximum nesting depth (${MAX_EXPR_DEPTH})`)
  if (isRecord(operand) && typeof operand['$ref'] === 'string' && Object.keys(operand).length === 1) {
    const ref = operand['$ref']
    if (!ref.trim().startsWith('$')) throw new ExprError(`$ref must name a scope root ($data/$state/$result/...), got "${ref}"`)
    return evaluateSpecValue(`{${ref}}`, scope)
  }
  if (isRecord(operand) && isArithOp(operand['op']) && Array.isArray(operand['args'])) return evalArith(operand as unknown as ArithExpr, scope, budget, depth + 1)
  if (isAggregateExpr(operand)) return evalAggregate(operand, scope, budget, depth + 1)
  return operand
}

/** Literal-or-`$ref` operand with a default: missing/null/undefined resolves to `fallback` (never throws). */
export function resolveOperand(operand: unknown, scope: EvalScope, fallback?: unknown): unknown {
  const value = unwrapRef(operand, scope, new Budget(), 0)
  return value === undefined || value === null ? fallback : value
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

const EMPTY_LIKE = new Set(['', '—', '-', 'null', 'N/A', 'n/a'])

const isEmptyValue = (v: unknown): boolean => {
  if (v === undefined || v === null) return true
  if (typeof v === 'string') return v.trim() === ''
  if (Array.isArray(v)) return v.length === 0
  if (isRecord(v)) return Object.keys(v).length === 0
  return false
}

const toNumberOrNull = (v: unknown): number | null => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '' && !EMPTY_LIKE.has(v.trim())) { const n = Number(v); return Number.isFinite(n) ? n : null }
  return null
}

/** Loose equality: numbers compare numerically across string/number, booleans compare as booleans, otherwise strict. */
export function looseEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b
  const na = toNumberOrNull(a)
  const nb = toNumberOrNull(b)
  if (na !== null && nb !== null) return na === nb
  return false
}

function compareOrdered(a: unknown, b: unknown): number | null {
  const na = toNumberOrNull(a)
  const nb = toNumberOrNull(b)
  if (na !== null && nb !== null) return na - nb
  if (typeof a === 'string' && typeof b === 'string') {
    const ta = Date.parse(a)
    const tb = Date.parse(b)
    if (Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb
    return a < b ? -1 : a > b ? 1 : 0
  }
  return null
}

export function evalCompare(expr: CompareExpr, scope: EvalScope, budget: Budget, depth: number): boolean {
  const { op } = expr
  const left = expr.left === undefined ? undefined : unwrapRef(expr.left, scope, budget, depth + 1)
  const right = expr.right === undefined ? undefined : unwrapRef(expr.right, scope, budget, depth + 1)
  let result: boolean
  switch (op) {
    case 'eq': result = looseEquals(left, right); break
    case 'ne': result = !looseEquals(left, right); break
    case 'gt': case 'gte': case 'lt': case 'lte': {
      const ord = compareOrdered(left, right)
      if (ord === null) throw new ExprError(`cannot order operands for "${op}" (${JSON.stringify(left)} vs ${JSON.stringify(right)})`)
      result = op === 'gt' ? ord > 0 : op === 'gte' ? ord >= 0 : op === 'lt' ? ord < 0 : ord <= 0
      break
    }
    case 'in': case 'notIn': {
      if (!Array.isArray(right)) throw new ExprError(`"${op}" requires right to be an array`)
      result = right.some((item) => looseEquals(left, item))
      if (op === 'notIn') result = !result
      break
    }
    case 'contains': {
      if (Array.isArray(left)) result = left.some((item) => looseEquals(item, right))
      else if (typeof left === 'string') result = typeof right === 'string' ? left.includes(right) : false
      else if (isRecord(left)) result = Object.prototype.hasOwnProperty.call(left, String(right))
      else result = false
      break
    }
    case 'isEmpty': result = isEmptyValue(left); break
    case 'notEmpty': result = !isEmptyValue(left); break
    default: throw new ExprError(`unknown comparison operator: ${String(op)}`)
  }
  return expr.not === true ? !result : result
}

export function evalCondition(expr: ConditionExpr, scope: EvalScope, budget: Budget = new Budget(), depth = 0): boolean {
  budget.claim()
  if (depth > MAX_EXPR_DEPTH) throw new ExprError(`condition exceeds the maximum nesting depth (${MAX_EXPR_DEPTH})`)
  if (typeof expr === 'boolean') return expr
  if (typeof expr === 'string') {
    // String form: a scope path (`$state.filter`, `$data.rows`) or a brace/pointer expression is evaluated then
    // truthy-checked; any other literal string is truthy unless blank.
    const trimmed = expr.trim()
    const pathLike = trimmed.startsWith('/$') || trimmed.startsWith('{$')
    const value = pathLike ? evaluateSpecValue(trimmed, scope) : /^\$[\w$]*(\.|\[|$)/.test(trimmed) ? evaluateSpecValue(`{${trimmed}}`, scope) : expr
    if (typeof value === 'boolean') return value
    if (value === undefined || value === null) return false
    if (typeof value === 'string') return value.trim() !== ''
    if (typeof value === 'number') return value !== 0
    if (Array.isArray(value)) return value.length > 0
    return true
  }
  if (isRecord(expr)) {
    if ('and' in expr) {
      const list = expr['and']
      if (!Array.isArray(list)) throw new ExprError('"and" requires an array')
      return list.every((item) => evalCondition(item as ConditionExpr, scope, budget, depth + 1))
    }
    if ('or' in expr) {
      const list = expr['or']
      if (!Array.isArray(list)) throw new ExprError('"or" requires an array')
      return list.some((item) => evalCondition(item as ConditionExpr, scope, budget, depth + 1))
    }
    if ('not' in expr) return !evalCondition(expr['not'] as ConditionExpr, scope, budget, depth + 1)
    if (isCompareOp(expr['op'])) return evalCompare(expr as unknown as CompareExpr, scope, budget, depth)
  }
  throw new ExprError(`invalid condition: ${JSON.stringify(expr)}`)
}

/** Public: evaluate a `visible`/`where` condition; invalid shapes throw `ExprError` for the caller to surface. */
export function evaluateCondition(expr: ConditionExpr, scope: EvalScope): boolean {
  return evalCondition(expr, scope)
}

// ---------------------------------------------------------------------------
// Arithmetic
// ---------------------------------------------------------------------------

function numericArgs(expr: ArithExpr, scope: EvalScope, budget: Budget, depth: number): number[] {
  return expr.args.map((arg, i) => {
    const v = unwrapRef(arg, scope, budget, depth)
    const n = toNumberOrNull(v)
    if (n === null) throw new ExprError(`"${expr.op}" argument #${i + 1} is not numeric (${JSON.stringify(v)})`)
    return n
  })
}

export function evalArith(expr: ArithExpr, scope: EvalScope, budget: Budget = new Budget(), depth = 0): number {
  budget.claim()
  if (depth > MAX_EXPR_DEPTH) throw new ExprError(`arithmetic exceeds the maximum nesting depth (${MAX_EXPR_DEPTH})`)
  const a = numericArgs(expr, scope, budget, depth)
  switch (expr.op) {
    case 'add': return a.reduce((x, y) => x + y, 0)
    case 'sub': if (a.length < 2) throw new ExprError('"sub" requires at least 2 args'); return a.reduce((x, y) => x - y)
    case 'mul': return a.reduce((x, y) => x * y, 1)
    case 'div': if (a.length !== 2) throw new ExprError('"div" requires exactly 2 args'); if (a[1] === 0) throw new ExprError('division by zero'); return a[0]! / a[1]!
    case 'mod': if (a.length !== 2) throw new ExprError('"mod" requires exactly 2 args'); if (a[1] === 0) throw new ExprError('modulo by zero'); return a[0]! % a[1]!
    case 'min': return Math.min(...a)
    case 'max': return Math.max(...a)
    case 'clamp': if (a.length !== 3) throw new ExprError('"clamp" requires exactly 3 args (value, min, max)'); return Math.min(a[2]!, Math.max(a[1]!, a[0]!))
    case 'abs': if (a.length !== 1) throw new ExprError('"abs" requires exactly 1 arg'); return Math.abs(a[0]!)
    case 'round': if (a.length < 1 || a.length > 2) throw new ExprError('"round" requires 1 or 2 args (value, digits)'); const d = a[1] ?? 0; const f = 10 ** Math.min(10, Math.max(0, Math.round(d))); return Math.round(a[0]! * f) / f
    default: throw new ExprError(`unknown arithmetic operator: ${String(expr.op)}`)
  }
}

// ---------------------------------------------------------------------------
// Row helpers shared by filter / aggregate / table summary
// ---------------------------------------------------------------------------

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

const toRowArray = (data: unknown): Array<Record<string, unknown>> => {
  if (!Array.isArray(data)) throw new ExprError('filter/aggregate "data" must resolve to an array')
  if (data.length > MAX_AGGREGATE_ROWS) throw new ExprError(`aggregate input exceeds the row limit (${MAX_AGGREGATE_ROWS})`)
  const rows: Array<Record<string, unknown>> = []
  for (const item of data) {
    if (isRecord(item)) rows.push(item)
    else throw new ExprError('filter/aggregate rows must be objects')
  }
  return rows
}

/** Rows scoped for `where` evaluation: the row itself is exposed as `$row` (and `$item` for chart parity). */
export const rowScope = (scope: EvalScope, row: Record<string, unknown>): EvalScope => ({ ...scope, $row: row, $item: row })

export function filterRows(data: unknown, where: ConditionExpr, scope: EvalScope): Array<Record<string, unknown>> {
  const rows = toRowArray(data)
  const budget = new Budget()
  return rows.filter((row) => evalCondition(where, rowScope(scope, row), budget))
}

export function applyFilterExpr(expr: FilterExpr, scope: EvalScope): Array<Record<string, unknown>> {
  const data = unwrapRef(expr.data, scope, new Budget(), 0)
  const rows = filterRows(data, expr.where, scope)
  const limited = typeof expr.limit === 'number' && Number.isInteger(expr.limit) && expr.limit >= 0 ? rows.slice(0, expr.limit) : rows
  const select = expr.select
  if (!Array.isArray(select) || select.length === 0) return limited
  return limited.map((row) => {
    const out: Record<string, unknown> = {}
    for (const field of select) if (typeof field === 'string') out[field] = readRowField(row, field)
    return out
  })
}

export type AggregateResult = { ok: true; value: number; matched: number; numeric: number } | { ok: false; reason: 'empty' | 'no_numeric'; matched: number; numeric: number }

export function evalAggregate(expr: AggregateExpr, scope: EvalScope, budget: Budget = new Budget(), depth = 0): unknown {
  budget.claim()
  if (depth > MAX_EXPR_DEPTH) throw new ExprError(`aggregate exceeds the maximum nesting depth (${MAX_EXPR_DEPTH})`)
  const data = unwrapRef(expr.data, scope, budget, depth)
  const rows = expr.where === undefined ? toRowArray(data) : filterRows(data, expr.where, scope)
  if (expr.op === 'count') return rows.length

  const field = expr.field
  if (typeof field !== 'string' || field === '') throw new ExprError(`aggregate "${expr.op}" requires a numeric "field"`)
  const values: number[] = []
  for (const row of rows) {
    const n = toNumberOrNull(readRowField(row, field))
    if (n !== null) values.push(n)
  }
  if (values.length === 0) return expr.empty !== undefined ? expr.empty : 0
  switch (expr.op) {
    case 'sum': return values.reduce((x, y) => x + y, 0)
    case 'avg': return values.reduce((x, y) => x + y, 0) / values.length
    case 'min': return Math.min(...values)
    case 'max': return Math.max(...values)
    default: throw new ExprError(`unknown aggregate operator: ${String(expr.op)}`)
  }
}

/** Summary statistics used by Table footers: count / sum / avg / min / max over one numeric column, all at once. */
export function summarizeColumn(rows: ReadonlyArray<Record<string, unknown>>, field: string): { count: number; sum: number; avg: number | null; min: number | null; max: number | null } {
  let sum = 0
  let min: number | null = null
  let max: number | null = null
  let n = 0
  for (const row of rows) {
    const v = toNumberOrNull(readRowField(row, field))
    if (v === null) continue
    n++; sum += v
    if (min === null || v < min) min = v
    if (max === null || v > max) max = v
  }
  return { count: n, sum, avg: n === 0 ? null : sum / n, min, max }
}

// ---------------------------------------------------------------------------
// Unified computed-value evaluation (opt-in): literal | path string | { $ref } | arithmetic | aggregate | filter | { value, default }
// ---------------------------------------------------------------------------

export interface DefaultExpr { value: unknown; default?: unknown }
export const isDefaultExpr = (v: unknown): v is DefaultExpr => isRecord(v) && 'value' in v && 'default' in v && Object.keys(v).length === 2

/**
 * Evaluate a *computed* prop (`visible`, `filter.where`, a declared computed `value`). Callers reading ordinary props
 * must keep using `evaluateSpecValue`: recognition here is opt-in and shape-strict so a plain data object that
 * merely carries `op`/`value`/`default` keys passes through untouched (unknown operator, non-array `args`, or
 * extra keys beside `value`/`default` all fall through to the ordinary evaluator).
 */
export function evaluateComputedValue(template: unknown, scope: EvalScope): unknown {
  if (template === null || typeof template !== 'object' || Array.isArray(template)) return evaluateSpecValue(template, scope)
  const keys = Object.keys(template)
  if (keys.length > 0 && keys.every((k) => k === '$ref')) return unwrapRef(template, scope, new Budget(), 0)
  if (isArithOp((template as Record<string, unknown>)['op']) && Array.isArray((template as Record<string, unknown>)['args'])) {
    return evalArith(template as unknown as ArithExpr, scope)
  }
  if (isAggregateExpr(template)) return evalAggregate(template, scope)
  if (isFilterExpr(template)) return applyFilterExpr(template, scope)
  if (isDefaultExpr(template)) {
    const { value, default: fallback } = template
    const resolved = evaluateComputedValue(value, scope)
    return resolved === undefined || resolved === null ? evaluateComputedValue(fallback, scope) : resolved
  }
  return evaluateSpecValue(template, scope)
}
