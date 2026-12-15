/**
 * builtin:json-render pinned-card workspace model (pure logic, no React).
 *
 * Pinned entries persist ONLY the spec source plus user-bound `$state` parameters. They never
 * carry action results (`$result`), secrets, or `$data` snapshots, so reopening a historical card
 * is always a fresh render of the declared snapshot with no automatic side effects.
 */
import type { HelmxLocale } from '@helmx/ui'
import { isSafeStateKey } from '../primitive-context.ts'
import { shellTr } from '../shell-copy.ts'

export const PINNED_CARDS_PERSIST_KEY = 'jr-pinned-cards'
/** `ctx.ui.workbenchPanel` id registered by json-render.ts; `ctx.openWorkbench(id, { entryId })` deep-links a pin. */
export const PINNED_CARDS_PANEL_ID = 'pinned-cards'
export const PINNED_ENTRY_PARAM = 'entryId'
export const PINNED_CARD_TITLE_MAX_CHARS = 80
export const PINNED_CARDS_MAX_ENTRIES = 20
export const PINNED_CARDS_MAX_BYTES = 28 * 1024
export const PINNED_PARAMS_MAX_KEYS = 24
export const PINNED_PARAM_VALUE_MAX_CHARS = 2_000

const SECRET_KEY_RE = /(secret|password|passwd|token|credential|api[-_]?key|private[-_]?key|authorization)/i
const SECRET_VALUE_RE = /^\s*(sk|pk|ghp|gho|xox[abp]|AKIA|Bearer)\s*[-_:]?[A-Za-z0-9_\-]{8,}/

export interface PinnedCardEntry {
  id: string
  title: string
  /** Verbatim spec source (the ```ui block body) so the workbench can re-render the exact snapshot. */
  code: string
  /** Top-level `$state` subset captured from user-bound controls (never results, never secrets). */
  params: Readonly<Record<string, string | number | boolean>>
  createdAt: number
  /** Source conversation of the original card; entries are stored under the same `conv:<id>` scope. */
  conversationId?: number
}

export { isSafeStateKey }

export function isSecretParamKey(key: string): boolean {
  return SECRET_KEY_RE.test(key)
}

export function isSecretParamValue(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return SECRET_VALUE_RE.test(value)
}

/** Scalar-only parameter values; objects/arrays/undefined are dropped rather than stringified. */
export function sanitizeParamValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'string') {
    if (value.length > PINNED_PARAM_VALUE_MAX_CHARS || isSecretParamValue(value)) return undefined
    return value
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value
  return undefined
}

/**
 * Filter a runtime `$state` snapshot down to persistable parameters: safe top-level keys,
 * non-secret keys/values, scalars only, bounded key count (insertion order preserved).
 */
/**
 * Filter a runtime `$state` snapshot down to persistable parameters. `bindKeys` (from `collectBindKeys`)
 * restricts the result to user-bound controls; when omitted every safe, non-secret scalar key survives
 * (used when re-sanitising stored entries, whose keys were already bind-filtered at pin time).
 */
export function pickPinnableParams(
  state: Readonly<Record<string, unknown>> | undefined,
  bindKeys?: ReadonlySet<string>,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  if (state === null || typeof state !== 'object') return out
  for (const [key, raw] of Object.entries(state)) {
    if (Object.keys(out).length >= PINNED_PARAMS_MAX_KEYS) break
    if (!isSafeStateKey(key) || isSecretParamKey(key)) continue
    if (bindKeys !== undefined && !bindKeys.has(key)) continue
    const value = sanitizeParamValue(raw)
    if (value !== undefined) out[key] = value
  }
  return out
}

/**
 * Collect the top-level `$state` keys that the spec explicitly binds to a control (`bind: "<key>"`, safe
 * keys only). Pinning persists only these: values written by `state:set`/`$row`/`$selection` derivations
 * are runtime state, not user-authored parameters, so they never become reusable parameters.
 */
export function collectBindKeys(root: { props: Record<string, unknown>; children: readonly unknown[] } | null): Set<string> {
  const keys = new Set<string>()
  const walk = (node: unknown, depth: number): void => {
    if (node === null || typeof node !== 'object' || depth > 64) return
    const record = node as { props?: Record<string, unknown>; children?: readonly unknown[] }
    const bind = record.props?.['bind']
    if (isSafeStateKey(bind)) keys.add(bind)
    if (Array.isArray(record.children)) for (const child of record.children) walk(child, depth + 1)
  }
  walk(root, 0)
  return keys
}

/**
 * Stable card identity within a conversation: FNV-1a of the source text plus conversation scope. Two
 * identical blocks in one conversation intentionally share a pin (same snapshot, same parameters).
 */
export function computeCardId(code: string, conversationId: number | undefined): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < code.length; i++) {
    hash ^= code.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `jr-${conversationId !== undefined ? `${conversationId}-` : ''}${hash.toString(36)}`
}

export function derivePinnedTitle(spec: unknown, fallback: string): string {
  if (spec === null || typeof spec !== 'object') return fallback
  const record = spec as Record<string, unknown>
  const candidates: unknown[] = [record['title'], (record['props'] as Record<string, unknown> | undefined)?.['title'], record['label'], record['heading']]
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim()
      if (trimmed !== '') return trimmed.length > PINNED_CARD_TITLE_MAX_CHARS ? `${trimmed.slice(0, PINNED_CARD_TITLE_MAX_CHARS - 1)}…` : trimmed
    }
  }
  return fallback
}

export function createPinnedCardEntry(input: {
  id: string
  title: string
  code: string
  params: Readonly<Record<string, unknown>> | undefined
  /** Only these bound keys are persisted; omitted when re-sanitising an already bind-filtered entry. */
  bindKeys?: ReadonlySet<string>
  conversationId?: number
  createdAt: number
}): PinnedCardEntry {
  return {
    id: input.id,
    title: input.title,
    code: input.code,
    params: pickPinnableParams(input.params, input.bindKeys),
    createdAt: input.createdAt,
    ...(input.conversationId !== undefined ? { conversationId: input.conversationId } : {}),
  }
}

/** Serialized byte size of a list (what `usePersistedState` will write); 0 when non-serializable. */
export function pinnedCardsByteSize(entries: readonly PinnedCardEntry[]): number {
  try { return JSON.stringify({ v: entries, t: 0 }).length } catch { return Number.POSITIVE_INFINITY }
}

/**
 * Insert / move an entry to the top, then drop the oldest entries until both the count cap and the
 * storage byte budget are met. A single entry larger than the budget alone is rejected (returns the
 * input unchanged) so one huge card can never evict the whole workspace.
 */
export function upsertPinnedCard(entries: readonly PinnedCardEntry[], entry: PinnedCardEntry): PinnedCardEntry[] {
  if (pinnedCardsByteSize([entry]) > PINNED_CARDS_MAX_BYTES) return [...entries]
  const next = [entry, ...entries.filter((e) => e.id !== entry.id)].slice(0, PINNED_CARDS_MAX_ENTRIES)
  while (next.length > 1 && pinnedCardsByteSize(next) > PINNED_CARDS_MAX_BYTES) next.pop()
  return next
}

export function removePinnedCard(entries: readonly PinnedCardEntry[], id: string): PinnedCardEntry[] {
  return entries.filter((e) => e.id !== id)
}

export function isPinnedCardEntry(value: unknown): value is PinnedCardEntry {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record['id'] === 'string' && record['id'] !== ''
    && typeof record['title'] === 'string'
    && typeof record['code'] === 'string' && record['code'] !== ''
    && record['params'] !== null && typeof record['params'] === 'object' && !Array.isArray(record['params'])
    && typeof record['createdAt'] === 'number' && Number.isFinite(record['createdAt'])
    && (record['conversationId'] === undefined || (typeof record['conversationId'] === 'number' && Number.isSafeInteger(record['conversationId']) && record['conversationId'] > 0))
}

/** `usePersistedState` parse hook: rejects malformed entries and oversized payloads instead of silently trusting storage. */
export function parsePersistedPinnedCards(raw: unknown): PinnedCardEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: PinnedCardEntry[] = []
  for (const item of raw) {
    if (isPinnedCardEntry(item)) entries.push({ ...item, params: pickPinnableParams(item.params) })
  }
  const bounded = entries.slice(0, PINNED_CARDS_MAX_ENTRIES)
  while (bounded.length > 1 && pinnedCardsByteSize(bounded) > PINNED_CARDS_MAX_BYTES) bounded.pop()
  return bounded
}

export function pinnedCardsEqual(a: readonly PinnedCardEntry[], b: readonly PinnedCardEntry[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (x.id !== y.id || x.title !== y.title || x.code !== y.code || x.createdAt !== y.createdAt || x.conversationId !== y.conversationId) return false
    const xk = Object.keys(x.params), yk = Object.keys(y.params)
    if (xk.length !== yk.length) return false
    for (const k of xk) if (x.params[k] !== y.params[k as keyof typeof y.params]) return false
  }
  return true
}

export interface PinnedCardListCopy {
  emptyTitle: string
  emptyHint: string
  openAction: string
  deleteAction: string
  deleteConfirmTitle: string
  deleteConfirmDescription: string
  paramsCount: (count: number) => string
  noParams: string
  savedAt: (time: string) => string
  reopenLabel: string
  overviewLabel: string
}

export function pinnedCardListCopy(locale: HelmxLocale): PinnedCardListCopy {
  return {
    emptyTitle: shellTr(locale, 'pinnedEmptyTitle'),
    emptyHint: shellTr(locale, 'pinnedEmptyHint'),
    openAction: shellTr(locale, 'pinnedOpen'),
    deleteAction: shellTr(locale, 'pinnedDelete'),
    deleteConfirmTitle: shellTr(locale, 'pinnedDeleteConfirmTitle'),
    deleteConfirmDescription: shellTr(locale, 'pinnedDeleteConfirmDescription'),
    paramsCount: (count) => shellTr(locale, 'pinnedParamsCount', { count }),
    noParams: shellTr(locale, 'pinnedNoParams'),
    savedAt: (time) => `${shellTr(locale, 'pinnedSavedAt')} ${time}`,
    reopenLabel: shellTr(locale, 'pinnedReopen'),
    overviewLabel: shellTr(locale, 'pinnedOverview'),
  }
}
