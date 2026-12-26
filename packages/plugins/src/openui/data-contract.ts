/**
 * @openui shared data contract (pure constants + closed enums, zero imports; lives at the plugin root so the
 * server-side validate_spec and the client bundle import the same file — client reaches it via the plugin-level
 * shared-contract containment rule).
 * Why: validate_spec runs on the server (no React) while display formatting runs in the client bundle, so the
 * enums/limits both sides must agree on live in a module that imports nothing — not even `@helmx/ui`, whose root
 * pulls in React. Display-only helpers (`data-format.ts`) re-export from here; never duplicate these lists.
 */

// ---------------------------------------------------------------------------
// Value formats (single source for Table columns, chart axes, export and validate_spec)
// ---------------------------------------------------------------------------

export const SPEC_VALUE_FORMATS = Object.freeze([
  'text', 'number', 'integer', 'currency', 'percent', 'date', 'datetime', 'bytes', 'duration', 'compact',
] as const)
export type SpecValueFormat = typeof SPEC_VALUE_FORMATS[number]
const SPEC_VALUE_FORMAT_SET: ReadonlySet<string> = new Set(SPEC_VALUE_FORMATS)
export const isSpecValueFormat = (v: unknown): v is SpecValueFormat => typeof v === 'string' && SPEC_VALUE_FORMAT_SET.has(v)

/** Formats whose raw value is expected to be numeric (CSV export keeps these cells computable). */
export const NUMERIC_VALUE_FORMATS: ReadonlySet<SpecValueFormat> = new Set<SpecValueFormat>(['number', 'integer', 'currency', 'percent', 'compact', 'bytes', 'duration'])

// ---------------------------------------------------------------------------
export const MAX_EXPORT_CELLS = 200_000
export const MAX_EXPORT_CELL_LENGTH = 10_000
export const MAX_EXPORT_BYTES = 4 * 1024 * 1024

// ---------------------------------------------------------------------------
/** Top-level state key rule for `bind` / `state:set`: identifier-like, never a prototype hazard. */
export const STATE_KEY_RE = /^[A-Za-z_][\w-]{0,63}$/
export const STATE_KEY_FORBIDDEN: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
export function isSafeStateKey(key: unknown): key is string {
  return typeof key === 'string' && STATE_KEY_RE.test(key) && !STATE_KEY_FORBIDDEN.has(key)
}

// ---------------------------------------------------------------------------
// Export contract
// ---------------------------------------------------------------------------

export const EXPORT_FORMATS = Object.freeze(['csv', 'json', 'markdown'] as const)
export type ExportFormat = typeof EXPORT_FORMATS[number]
const EXPORT_FORMAT_SET: ReadonlySet<string> = new Set(EXPORT_FORMATS)
export const isExportFormat = (v: unknown): v is ExportFormat => typeof v === 'string' && EXPORT_FORMAT_SET.has(v)
export const extensionFor = (format: ExportFormat): string => (format === 'csv' ? '.csv' : format === 'markdown' ? '.md' : '.json')
export const mimeTypeFor = (format: ExportFormat): string =>
  format === 'csv' ? 'text/csv;charset=utf-8' : format === 'markdown' ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8'

export const tones = ['accent', 'ok', 'warn', 'err'] as const
export const badgeTones = ['neutral', ...tones] as const
export const buttonVariants = ['primary', 'secondary', 'ghost', 'danger', 'inline'] as const
export const filterOps = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in'] as const
export const aggregates = ['sum', 'count', 'avg', 'min', 'max'] as const

// A private marker keeps event values out of ordinary strings and model-authored data.
export const EVENT = Symbol('card-event')

// The action key returned by run_action discovery has a single dot. Colons belong to the plugin ID.
export const ACTION_KEY = /^([\w-]+(?::[\w-]+)*)\.([\w-]+)$/
export const ACTION_KEY_HINT = 'Use pluginId.actionId as in run_action (for example, core:nodes.list)'
export const actionKey = (manifest: { pluginId: string; id: string }) => `${manifest.pluginId}.${manifest.id}`
