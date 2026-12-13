/**
 * Deterministic UTF-8 JSON byte-budget compaction for `builtin:acp` public sessionDocs
 * (`acp_turns` and `acp_runtime`).
 *
 * Keeps both documents strictly below the kernel's `PLUGIN_DOC_MAX_JSON_BYTES` (2 MiB) ceiling so
 * heavy coding turns never hit 413 on archival or inflate multiplexed SSE snapshots, while preserving
 * `lastBinding`, turn metadata, touched-file diff counts (`addedLines` / `removedLines`), and the
 * newest tool steps at maximum fidelity.
 */
import { isJsonObject, type ExternalTurnToolStep } from '@helmx/protocol'
import type { AcpSessionRuntimeDoc, AcpTurnTrace, AcpTurnsSessionDoc } from './session-doc-types.js'

/** Durable `acp_turns` target budget (well below kernel's 2 MiB hard doc cap). */
export const ACP_TURNS_DOC_MAX_BYTES = 768 * 1024

/** Ephemeral `acp_runtime` target budget (single live turn). */
export const ACP_RUNTIME_DOC_MAX_BYTES = 512 * 1024

const TIER1_STRING_CHARS = 1_024
const TIER1_ARRAY_ITEMS = 8
const TIER1_OBJECT_KEYS = 24
const TIER1_MAX_DEPTH = 4
const TIER1_DIFF_MAX_ROWS = 24
const TIER1_DIFF_ROW_CHARS = 256

const TIER2_RESULT_CHARS = 256
const TIER2_COMMAND_CHARS = 256
const TIER2_SCALAR_CHARS = 128
const TIER2_PATH_CHARS = 1_024
const TIER2_MAX_FALLBACK_KEYS = 6

const TIER3_LABEL_CHARS = 256

const SCALAR_INPUT_KEEP_KEYS = new Set(['path', 'title', 'cwd', 'offset', 'limit'])
const SCALAR_META_KEEP_KEYS = new Set([
  'path',
  'nodeId',
  'replaced',
  'bytesWritten',
  'exitCode',
  'timedOut',
  'ok',
  'artifactId',
  'mimeType',
  'size',
])

type CompactionTier = 1 | 2 | 3

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function clampPreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return text.slice(0, Math.max(0, maxChars))
  return `${text.slice(0, maxChars - 1)}…`
}

function clampInputValueTier1(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return clampPreview(value, TIER1_STRING_CHARS)
  if (value === null || typeof value !== 'object') return value
  if (depth >= TIER1_MAX_DEPTH) return '[truncated]'
  if (Array.isArray(value)) {
    return value.slice(0, TIER1_ARRAY_ITEMS).map((item) => clampInputValueTier1(item, depth + 1))
  }
  if (!isJsonObject(value)) return value
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [k, v] of Object.entries(value)) {
    if (count >= TIER1_OBJECT_KEYS) break
    out[k] = clampInputValueTier1(v, depth + 1)
    count += 1
  }
  return out
}

function compactInputTier2(input: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const key of SCALAR_INPUT_KEEP_KEYS) {
    const val = input[key]
    if (typeof val === 'string') out[key] = clampPreview(val, TIER2_PATH_CHARS)
    else if (typeof val === 'number' || typeof val === 'boolean') out[key] = val
  }
  if (typeof input['command'] === 'string') {
    out['command'] = clampPreview(input['command'], TIER2_COMMAND_CHARS)
  }
  if (Object.keys(out).length === 0) {
    let added = 0
    for (const [key, val] of Object.entries(input)) {
      if (added >= TIER2_MAX_FALLBACK_KEYS) break
      if (typeof val === 'string') {
        out[key] = clampPreview(val, TIER2_SCALAR_CHARS)
        added += 1
      } else if (typeof val === 'number' || typeof val === 'boolean') {
        out[key] = val
        added += 1
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function compactInputTier3(input: Record<string, unknown>): Record<string, unknown> | undefined {
  if (typeof input['path'] === 'string') return { path: clampPreview(input['path'], TIER3_LABEL_CHARS) }
  if (typeof input['title'] === 'string') return { title: clampPreview(input['title'], TIER3_LABEL_CHARS) }
  if (typeof input['command'] === 'string') return { command: clampPreview(input['command'], TIER3_LABEL_CHARS) }
  return undefined
}

function compactPresentationMeta(
  meta: Record<string, unknown>,
  tier: CompactionTier,
): Record<string, unknown> | undefined {
  if (tier === 1) {
    const rawDiff = meta['diff']
    if (!isJsonObject(rawDiff) || !Array.isArray(rawDiff['rows'])) {
      return meta
    }
    const rawRows = rawDiff['rows']
    let modified = rawRows.length > TIER1_DIFF_MAX_ROWS
    const nextRows = rawRows.slice(0, TIER1_DIFF_MAX_ROWS).map((row) => {
      if (!isJsonObject(row) || typeof row['text'] !== 'string') return row
      if (row['text'].length <= TIER1_DIFF_ROW_CHARS) return row
      modified = true
      return { ...row, text: clampPreview(row['text'], TIER1_DIFF_ROW_CHARS) }
    })
    if (!modified) return meta
    return {
      ...meta,
      diff: {
        ...rawDiff,
        rows: nextRows,
        truncated: true,
      },
    }
  }

  // Tier 2 & 3 preserve lightweight scalar metadata + schema-valid EditToolResult diff counts (with empty rows).
  const out: Record<string, unknown> = {}
  for (const key of SCALAR_META_KEEP_KEYS) {
    const val = meta[key]
    if (typeof val === 'string') out[key] = clampPreview(val, tier === 2 ? TIER2_PATH_CHARS : TIER3_LABEL_CHARS)
    else if (typeof val === 'number' || typeof val === 'boolean' || val === null) out[key] = val
  }
  if (tier === 2 && isJsonObject(meta['diff'])) {
    const rawDiff = meta['diff']
    out['diff'] = {
      ...rawDiff,
      rows: [],
      truncated: true,
    }
  } else if (tier === 3) {
    // Without `diff`, drop `replaced` so `presentationMeta` never looks like a partial EditToolResult.
    delete out['replaced']
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function compactToolStep(step: ExternalTurnToolStep, tier: CompactionTier): ExternalTurnToolStep {
  const { resultText, input, presentationMeta, ...base } = step

  if (tier === 1) {
    const nextResult = resultText !== undefined ? clampPreview(resultText, TIER1_STRING_CHARS) : undefined
    const nextInput =
      input !== undefined && isJsonObject(input)
        ? (clampInputValueTier1(input, 0) as Record<string, unknown>)
        : input
    const nextMeta =
      presentationMeta !== undefined && isJsonObject(presentationMeta)
        ? compactPresentationMeta(presentationMeta, 1)
        : presentationMeta
    return {
      ...base,
      ...(nextInput !== undefined ? { input: nextInput } : {}),
      ...(nextResult !== undefined ? { resultText: nextResult } : {}),
      ...(nextMeta !== undefined ? { presentationMeta: nextMeta } : {}),
    }
  }

  if (tier === 2) {
    const nextResult = resultText !== undefined ? clampPreview(resultText, TIER2_RESULT_CHARS) : undefined
    const nextInput =
      input !== undefined && isJsonObject(input) ? compactInputTier2(input) : undefined
    const nextMeta =
      presentationMeta !== undefined && isJsonObject(presentationMeta)
        ? compactPresentationMeta(presentationMeta, 2)
        : undefined
    return {
      ...base,
      ...(nextInput !== undefined ? { input: nextInput } : {}),
      ...(nextResult !== undefined ? { resultText: nextResult } : {}),
      ...(nextMeta !== undefined ? { presentationMeta: nextMeta } : {}),
    }
  }

  const nextInput =
    input !== undefined && isJsonObject(input) ? compactInputTier3(input) : undefined
  const nextMeta =
    presentationMeta !== undefined && isJsonObject(presentationMeta)
      ? compactPresentationMeta(presentationMeta, 3)
      : undefined
  return {
    ...base,
    ...(nextInput !== undefined ? { input: nextInput } : {}),
    ...(nextMeta !== undefined ? { presentationMeta: nextMeta } : {}),
  }
}

function compactTurnSteps(turn: AcpTurnTrace, tier: CompactionTier): AcpTurnTrace {
  if (turn.toolSteps.length === 0) return turn
  return {
    ...turn,
    toolSteps: turn.toolSteps.map((step) => compactToolStep(step, tier)),
  }
}

/**
 * Compact `acp_turns` deterministically to stay within `maxBytes` UTF-8 JSON bytes:
 * 1. Gently shrink bulky `input` / `resultText` / `diff.rows` from oldest turn to newest (Tier 1);
 * 2. Strip bulk text bodies while preserving paths, statuses, and exact diff line counts (Tier 2);
 * 3. Evict oldest archived turns (always keeping the newest turn and `lastBinding`);
 * 4. Fall back to Tier 3 / oldest-step trimming on the single remaining turn if still over budget.
 */
export function compactAcpTurnsDoc(
  doc: AcpTurnsSessionDoc,
  maxBytes: number = ACP_TURNS_DOC_MAX_BYTES,
): AcpTurnsSessionDoc {
  if (jsonBytes(doc) <= maxBytes) return doc

  const turns = [...doc.turns]
  const build = (): AcpTurnsSessionDoc => ({
    ...doc,
    turns,
  })

  for (const tier of [1, 2] as const) {
    for (let i = 0; i < turns.length; i += 1) {
      const current = turns[i]!
      if (current.toolSteps.length === 0) continue
      turns[i] = compactTurnSteps(current, tier)
      const candidate = build()
      if (jsonBytes(candidate) <= maxBytes) return candidate
    }
  }

  while (turns.length > 1) {
    turns.shift()
    const candidate = build()
    if (jsonBytes(candidate) <= maxBytes) return candidate
  }

  if (turns.length === 1) {
    turns[0] = compactTurnSteps(turns[0]!, 3)
    let candidate = build()
    if (jsonBytes(candidate) <= maxBytes) return candidate

    const remainingSteps = [...turns[0]!.toolSteps]
    while (remainingSteps.length > 0) {
      remainingSteps.shift()
      turns[0] = { ...turns[0]!, toolSteps: [...remainingSteps] }
      candidate = build()
      if (jsonBytes(candidate) <= maxBytes) return candidate
    }
    return candidate
  }

  return build()
}

/**
 * Compact live ephemeral `acp_runtime` deterministically to stay within `maxBytes` UTF-8 JSON bytes.
 * Compacts oldest steps in `activeTurn.toolSteps` first so the currently running / latest tool calls
 * keep full detail.
 */
export function compactAcpRuntimeDoc(
  doc: AcpSessionRuntimeDoc,
  maxBytes: number = ACP_RUNTIME_DOC_MAX_BYTES,
): AcpSessionRuntimeDoc {
  if (jsonBytes(doc) <= maxBytes) return doc
  if (doc.activeTurn === null) return doc

  const steps = [...doc.activeTurn.toolSteps]
  const build = (): AcpSessionRuntimeDoc => ({
    ...doc,
    activeTurn: {
      ...doc.activeTurn!,
      toolSteps: [...steps],
    },
  })

  for (const tier of [1, 2, 3] as const) {
    for (let i = 0; i < steps.length; i += 1) {
      steps[i] = compactToolStep(steps[i]!, tier)
      const candidate = build()
      if (jsonBytes(candidate) <= maxBytes) return candidate
    }
  }

  while (steps.length > 0) {
    steps.shift()
    const candidate = build()
    if (jsonBytes(candidate) <= maxBytes) return candidate
  }

  return build()
}
