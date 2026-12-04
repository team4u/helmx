/**
 * Unified `@` Context References helpers shared across Composer drafting,
 * StandbyComposer drafting, completion validation, and Timeline capsule rendering
 * (pure functions, zero React/DOM deps).
 */
import {
  CORE_WORKSPACE_REF_PROVIDER,
  MAX_CONTEXT_REFERENCES_PER_INPUT,
  type ContextReference,
} from '@helmx/protocol/browser'

export { CORE_WORKSPACE_REF_PROVIDER, MAX_CONTEXT_REFERENCES_PER_INPUT }
export type { ContextReference }

export interface ParsedWorkspaceReferenceTarget {
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WORKSPACE_LINE_SUFFIX_RE = /#L(\d+)(?:-L?(\d+))?$/i

const MAX_PROVIDER_CHARS = 128
const MAX_ID_CHARS = 1024
const MAX_LABEL_CHARS = 256
const MAX_HINT_CHARS = 512
const MAX_ICON_CHARS = 64
const MAX_TARGET_CHARS = 512

/** Canonical deduplication key for a context reference (`${provider}\u0000${id}`). */
export function contextReferenceKey(ref: Pick<ContextReference, 'provider' | 'id'>): string {
  return `${ref.provider}\u0000${ref.id}`
}

function readRequiredField(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  if (CONTROL_CHAR_RE.test(value)) return null
  const trimmed = value.trim()
  if (trimmed === '' || trimmed.length > maxLength) return null
  return trimmed
}

function readOptionalField(value: unknown, maxLength: number): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string') return { ok: false }
  if (CONTROL_CHAR_RE.test(value)) return { ok: false }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) return { ok: false }
  return trimmed === '' ? { ok: true } : { ok: true, value: trimmed }
}

/**
 * Validate and normalize an untrusted `ContextReference` object at UI/API boundaries.
 * Rejects control characters, empty required fields, wrong field types, and length overflows.
 */
export function normalizeContextReference(raw: unknown): ContextReference | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>

  const provider = readRequiredField(r['provider'], MAX_PROVIDER_CHARS)
  if (provider === null) return null
  const id = readRequiredField(r['id'], MAX_ID_CHARS)
  if (id === null) return null
  const label = readRequiredField(r['label'], MAX_LABEL_CHARS)
  if (label === null) return null

  const hint = readOptionalField(r['hint'], MAX_HINT_CHARS)
  if (!hint.ok) return null
  const icon = readOptionalField(r['icon'], MAX_ICON_CHARS)
  if (!icon.ok) return null
  const target = readOptionalField(r['target'], MAX_TARGET_CHARS)
  if (!target.ok) return null

  return {
    provider,
    id,
    label,
    ...(hint.value !== undefined ? { hint: hint.value } : {}),
    ...(icon.value !== undefined ? { icon: icon.value } : {}),
    ...(target.value !== undefined ? { target: target.value } : {}),
  }
}

/**
 * Merge incoming context references onto an existing list:
 * - validates each item via `normalizeContextReference`;
 * - deduplicates by `${provider}\u0000${id}` preserving first-seen order;
 * - enforces `max` cap (`MAX_CONTEXT_REFERENCES_PER_INPUT` by default).
 */
export function mergeContextReferences(
  existing: ReadonlyArray<ContextReference>,
  incoming: ReadonlyArray<ContextReference>,
  max: number = MAX_CONTEXT_REFERENCES_PER_INPUT,
): { references: ContextReference[]; changed: boolean } {
  const cap = Math.max(0, Math.trunc(max))
  const next: ContextReference[] = []
  const seen = new Set<string>()

  for (const raw of existing) {
    if (next.length >= cap) break
    const item = normalizeContextReference(raw)
    if (item === null) continue
    const key = contextReferenceKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(item)
  }

  let changed = false
  for (const raw of incoming) {
    if (next.length >= cap) break
    const item = normalizeContextReference(raw)
    if (item === null) continue
    const key = contextReferenceKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(item)
    changed = true
  }

  return { references: next, changed }
}

/** Remove one reference matching `${provider}\u0000${id}` from a list. */
export function removeContextReference(
  existing: ReadonlyArray<ContextReference>,
  target: Pick<ContextReference, 'provider' | 'id'>,
): ContextReference[] {
  const targetKey = contextReferenceKey(target)
  return existing.filter((item) => contextReferenceKey(item) !== targetKey)
}

/** Build the hover tooltip for a rendered context reference capsule. */
export function contextReferenceTooltip(ref: Pick<ContextReference, 'id' | 'label' | 'hint'>): string {
  return ref.hint !== undefined && ref.hint !== '' ? `${ref.label} — ${ref.hint}` : ref.id
}

/**
 * Parse a `core:workspace` reference `id` with an optional trailing `#L<start>(-L?<end>)?` suffix
 * into `{ path, startLine?, endLine? }` for `openFilePreview`.
 */
export function parseWorkspaceReferenceTarget(refId: string): ParsedWorkspaceReferenceTarget | null {
  const trimmed = typeof refId === 'string' ? refId.trim() : ''
  if (trimmed === '' || CONTROL_CHAR_RE.test(trimmed)) return null

  const match = WORKSPACE_LINE_SUFFIX_RE.exec(trimmed)
  if (match === null) {
    return { path: trimmed }
  }

  const path = trimmed.slice(0, match.index).trim()
  if (path === '') return null

  const startLine = Number(match[1])
  if (!Number.isSafeInteger(startLine) || startLine <= 0) {
    return { path }
  }
  if (match[2] === undefined) {
    return { path, startLine }
  }
  const endLine = Number(match[2])
  if (!Number.isSafeInteger(endLine) || endLine < startLine) {
    return { path, startLine }
  }
  return { path, startLine, endLine }
}
