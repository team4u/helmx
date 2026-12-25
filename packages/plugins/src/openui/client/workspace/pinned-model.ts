import { truncateText } from '@helmx/plugin-client'
import { inspectProgram } from '../../program.js'
import { isSafeStateKey } from '../primitive-context.ts'

export const PINNED_CARDS_PERSIST_KEY = 'openui-pinned-cards'
export const PINNED_CARDS_PANEL_ID = 'pinned-cards'
export const PINNED_ENTRY_PARAM = 'entryId'
export const PINNED_CARD_TITLE_MAX_CHARS = 80
export const PINNED_CARDS_MAX_ENTRIES = 20
export const PINNED_CARDS_MAX_BYTES = 28 * 1024
const PINNED_PARAMS_MAX_KEYS = 24
export const PINNED_PARAM_VALUE_MAX_CHARS = 2_000

const SECRET_KEY_RE = /(secret|password|passwd|pwd|token|credential|api[-_]?key|private[-_]?key|authorization|cookie)/i
const SECRET_VALUE_RE = /\b(?:sk[-_]|pk[-_]|gh[pousr]_|github_pat_|xox[abp]-|AKIA|Bearer\s+)[\w-]{8,}|-----BEGIN [\w ]*PRIVATE KEY-----/i

export type CardParams = Readonly<Record<string, string | number | boolean>>

export interface PinnedCardEntry {
  id: string
  title: string
  code: string
  params: CardParams
  createdAt: number
  conversationId: number
}

export function pickPinnableParams(
  state: Readonly<Record<string, unknown>> | undefined,
  bindKeys: ReadonlySet<string>,
): CardParams {
  const out: Record<string, string | number | boolean> = {}
  if (!state || typeof state !== 'object' || Array.isArray(state)) return out
  let count = 0
  for (const [key, value] of Object.entries(state)) {
    if (!bindKeys.has(key) || !isSafeStateKey(key) || SECRET_KEY_RE.test(key)) continue
    if (typeof value === 'string') {
      if (value.length > PINNED_PARAM_VALUE_MAX_CHARS || SECRET_VALUE_RE.test(value)) continue
    } else if (typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) continue
    out[key] = value
    if (++count === PINNED_PARAMS_MAX_KEYS) break
  }
  return out
}

/** Identical programs in the same conversation intentionally share a pin. */
export function computeCardId(code: string, conversationId: number | undefined): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < code.length; i++) {
    hash ^= code.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `openui-${conversationId ?? 'preview'}-${hash.toString(36)}`
}

export function pinnedTitle(title: string, fallback: string): string {
  return truncateText(title.trim() || fallback, PINNED_CARD_TITLE_MAX_CHARS)
}

export function containsCredential(value: string): boolean {
  return SECRET_VALUE_RE.test(value)
}

/** Reserve enough bytes for the host's timestamp in the actual UTF-8 storage envelope. */
export function pinnedCardsByteSize(entries: readonly PinnedCardEntry[]): number {
  return new TextEncoder().encode(JSON.stringify({ v: entries, t: Number.MAX_SAFE_INTEGER })).byteLength
}

export function upsertPinnedCard(entries: readonly PinnedCardEntry[], entry: PinnedCardEntry): readonly PinnedCardEntry[] {
  if (pinnedCardsByteSize([entry]) > PINNED_CARDS_MAX_BYTES) return entries
  const next = [entry, ...entries.filter((e) => e.id !== entry.id)].slice(0, PINNED_CARDS_MAX_ENTRIES)
  while (next.length > 1 && pinnedCardsByteSize(next) > PINNED_CARDS_MAX_BYTES) next.pop()
  return next
}

// Re-inspect the source on every persistence boundary. Never accept a stored list of binding keys,
// runtime results or other arbitrary fields, even when they arrived in a valid storage envelope.
export function createPinnedCardEntry(input: Omit<PinnedCardEntry, 'id' | 'params'> & {
  params: Readonly<Record<string, unknown>>
}): PinnedCardEntry | undefined {
  const { code, title, conversationId, createdAt, params } = input
  if (!Number.isSafeInteger(conversationId) || conversationId <= 0 || containsCredential(code) || containsCredential(title)) return undefined
  const program = inspectProgram(code)
  if (!program.ok) return undefined
  return {
    id: computeCardId(code, conversationId), code, conversationId, createdAt,
    title: pinnedTitle(title, program.title || 'OpenUI'), params: pickPinnableParams(params, program.bindKeys),
  }
}

export function parsePersistedPinnedCards(raw: unknown, conversationId: number): PinnedCardEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: PinnedCardEntry[] = []
  for (const item of raw.slice(0, PINNED_CARDS_MAX_ENTRIES)) {
    if (!item || typeof item !== 'object') continue
    const { id, title, code, conversationId: scope, createdAt, params } = item as Partial<PinnedCardEntry>
    if (scope !== conversationId || typeof title !== 'string' || typeof code !== 'string' || !code || code.length > PINNED_CARDS_MAX_BYTES
      || typeof createdAt !== 'number' || !Number.isFinite(createdAt) || !params || typeof params !== 'object' || Array.isArray(params)
      || id !== computeCardId(code, conversationId) || entries.some((e) => e.id === id)) continue
    const entry = createPinnedCardEntry({ title, code, conversationId, createdAt, params })
    if (entry && pinnedCardsByteSize([...entries, entry]) <= PINNED_CARDS_MAX_BYTES) entries.push(entry)
  }
  return entries
}
