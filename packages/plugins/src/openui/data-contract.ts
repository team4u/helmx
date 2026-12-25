/**
 * @json-render shared data contract (pure constants + closed enums, zero imports; lives at the plugin root so the
 * server-side validate_spec and the client bundle import the same file — client reaches it via the plugin-level
 * shared-contract containment rule).
 * Why: validate_spec runs on the server (no React) while display formatting runs in the client bundle, so the
 * enums/limits both sides must agree on live in a module that imports nothing — not even `@helmx/ui`, whose root
 * pulls in React. Display-only helpers (`data-format.ts`) re-export from here; never duplicate these lists.
 */

// ---------------------------------------------------------------------------
// Value formats (single source for Table columns, chart axes, export and validate_spec)
// ---------------------------------------------------------------------------

export type SpecValueFormat = 'text' | 'number' | 'integer' | 'currency' | 'percent' | 'date' | 'datetime' | 'bytes' | 'duration' | 'compact'
export const SPEC_VALUE_FORMATS: readonly SpecValueFormat[] = Object.freeze([
  'text', 'number', 'integer', 'currency', 'percent', 'date', 'datetime', 'bytes', 'duration', 'compact',
])
const SPEC_VALUE_FORMAT_SET: ReadonlySet<string> = new Set(SPEC_VALUE_FORMATS)
export const isSpecValueFormat = (v: unknown): v is SpecValueFormat => typeof v === 'string' && SPEC_VALUE_FORMAT_SET.has(v)

/** Formats whose raw value is expected to be numeric (CSV export keeps these cells computable). */
export const NUMERIC_VALUE_FORMATS: ReadonlySet<SpecValueFormat> = new Set<SpecValueFormat>(['number', 'integer', 'currency', 'percent', 'compact', 'bytes', 'duration'])

// ---------------------------------------------------------------------------
// Declarative expression grammar (evaluated by data-expr.ts; validated by validate_spec)
// ---------------------------------------------------------------------------

export type CompareOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'notIn' | 'contains' | 'isEmpty' | 'notEmpty'
export const COMPARE_OPS: readonly CompareOp[] = Object.freeze(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'contains', 'isEmpty', 'notEmpty'])
const COMPARE_OP_SET: ReadonlySet<string> = new Set(COMPARE_OPS)
export const isCompareOp = (v: unknown): v is CompareOp => typeof v === 'string' && COMPARE_OP_SET.has(v)

export type ArithOp = 'add' | 'sub' | 'mul' | 'div' | 'mod' | 'min' | 'max' | 'clamp' | 'abs' | 'round'
export const ARITH_OPS: readonly ArithOp[] = Object.freeze(['add', 'sub', 'mul', 'div', 'mod', 'min', 'max', 'clamp', 'abs', 'round'])
const ARITH_OP_SET: ReadonlySet<string> = new Set(ARITH_OPS)
export const isArithOp = (v: unknown): v is ArithOp => typeof v === 'string' && ARITH_OP_SET.has(v)

export type AggregateOp = 'sum' | 'avg' | 'count' | 'min' | 'max'
export const AGGREGATE_OPS: readonly AggregateOp[] = Object.freeze(['sum', 'avg', 'count', 'min', 'max'])
const AGGREGATE_OP_SET: ReadonlySet<string> = new Set(AGGREGATE_OPS)
export const isAggregateOp = (v: unknown): v is AggregateOp => typeof v === 'string' && AGGREGATE_OP_SET.has(v)

// ---------------------------------------------------------------------------
// Resource limits (surface in validate_spec diagnostics; enforced in data-expr.ts / data-export.ts)
// ---------------------------------------------------------------------------

export const MAX_EXPR_DEPTH = 8
export const MAX_EXPR_NODES = 128
export const MAX_AGGREGATE_ROWS = 20_000
export const MAX_EXPORT_CELLS = 200_000
export const MAX_EXPORT_CELL_LENGTH = 10_000
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024

// ---------------------------------------------------------------------------
// Scope roots and state-key rule
// ---------------------------------------------------------------------------

/**
 * Scope roots the runtime may provision. `$selection`/`$rows`/`$filter` are injected by Table for batch/filter
 * directives; `$category`/`$series`/`$item` by chart `onSelect`. Unknown roots simply resolve to `undefined`.
 */
export const SCOPE_ROOTS = [
  '$data', '$state', '$result', '$row', '$item', '$value', '$form', '$category', '$series',
  '$selection', '$rows', '$filter', '$docs', '$sessionDocs',
] as const
export type ScopeRoot = (typeof SCOPE_ROOTS)[number]
const SCOPE_ROOT_SET: ReadonlySet<string> = new Set(SCOPE_ROOTS)
export const isScopeRoot = (key: string): key is ScopeRoot => SCOPE_ROOT_SET.has(key)

/** Top-level state key rule for `bind` / `state:set`: identifier-like, never a prototype hazard. */
export const STATE_KEY_RE = /^[A-Za-z_][\w-]{0,63}$/
export const STATE_KEY_FORBIDDEN: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
export function isSafeStateKey(key: unknown): key is string {
  return typeof key === 'string' && STATE_KEY_RE.test(key) && !STATE_KEY_FORBIDDEN.has(key)
}

// ---------------------------------------------------------------------------
// Export contract
// ---------------------------------------------------------------------------

export type ExportFormat = 'csv' | 'json' | 'markdown'
export const EXPORT_FORMATS: readonly ExportFormat[] = Object.freeze(['csv', 'json', 'markdown'])
const EXPORT_FORMAT_SET: ReadonlySet<string> = new Set(EXPORT_FORMATS)
export const isExportFormat = (v: unknown): v is ExportFormat => typeof v === 'string' && EXPORT_FORMAT_SET.has(v)
export const extensionFor = (format: ExportFormat): string => (format === 'csv' ? '.csv' : format === 'markdown' ? '.md' : '.json')
export const mimeTypeFor = (format: ExportFormat): string =>
  format === 'csv' ? 'text/csv;charset=utf-8' : format === 'markdown' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8'
