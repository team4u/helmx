/**
 * Deterministic UTF-8 JSON byte-budget compaction for `builtin:acp` public sessionDocs (`acp_turns`, `acp_runtime`).
 */
import { isJsonObject, type ExternalTurnToolStep } from '@helmx/protocol'
import { inputReceiptHash, unavailableInput } from './tool-normalize.js'
import type { AcpSessionRuntimeDoc, AcpTurnTrace, AcpTurnsSessionDoc } from './session-doc-types.js'

export const ACP_TURNS_DOC_MAX_BYTES = 768 * 1024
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
const SCALAR_META_KEEP_KEYS = new Set(['path', 'nodeId', 'vault', 'replaced', 'bytesWritten', 'exitCode', 'timedOut', 'ok', 'artifactId', 'mimeType', 'size'])

type CompactionTier = 1 | 2 | 3

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')
const clampPreview = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : maxChars <= 1 ? text.slice(0, Math.max(0, maxChars)) : `${text.slice(0, maxChars - 1)}…`

function clampInputValueTier1(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return clampPreview(value, TIER1_STRING_CHARS)
  if (value === null || typeof value !== 'object') return value
  if (depth >= TIER1_MAX_DEPTH) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, TIER1_ARRAY_ITEMS).map((item) => clampInputValueTier1(item, depth + 1))
  if (!isJsonObject(value)) return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value).slice(0, TIER1_OBJECT_KEYS)) out[k] = clampInputValueTier1(v, depth + 1)
  return out
}

function compactInputTier2(input: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const key of SCALAR_INPUT_KEEP_KEYS) {
    const val = input[key]
    if (typeof val === 'string') out[key] = clampPreview(val, TIER2_PATH_CHARS)
    else if (typeof val === 'number' || typeof val === 'boolean') out[key] = val
  }
  if (typeof input['command'] === 'string') out['command'] = clampPreview(input['command'], TIER2_COMMAND_CHARS)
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
  for (const key of ['path', 'title', 'command'] as const) {
    if (typeof input[key] === 'string') return { [key]: clampPreview(input[key], TIER3_LABEL_CHARS) }
  }
  return undefined
}

function compactPresentationMeta(meta: Record<string, unknown>, tier: CompactionTier): Record<string, unknown> | undefined {
  if (tier === 1) {
    const rawDiff = meta['diff']
    if (!isJsonObject(rawDiff) || !Array.isArray(rawDiff['rows'])) return meta
    let modified = rawDiff['rows'].length > TIER1_DIFF_MAX_ROWS
    const nextRows = rawDiff['rows'].slice(0, TIER1_DIFF_MAX_ROWS).map((row) => {
      if (!isJsonObject(row) || typeof row['text'] !== 'string' || row['text'].length <= TIER1_DIFF_ROW_CHARS) return row
      modified = true
      return { ...row, text: clampPreview(row['text'], TIER1_DIFF_ROW_CHARS) }
    })
    return modified ? { ...meta, diff: { ...rawDiff, rows: nextRows, truncated: true } } : meta
  }

  const out: Record<string, unknown> = {}
  const limit = tier === 2 ? TIER2_PATH_CHARS : TIER3_LABEL_CHARS
  for (const key of SCALAR_META_KEEP_KEYS) {
    const val = meta[key]
    if (typeof val === 'string') out[key] = clampPreview(val, limit)
    else if (typeof val === 'number' || typeof val === 'boolean' || val === null) out[key] = val
  }
  if (tier === 2 && isJsonObject(meta['diff'])) {
    out['diff'] = { ...meta['diff'], rows: [], truncated: true }
  } else if (tier === 3) {
    delete out['replaced']
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function hasInputReceipt(step: ExternalTurnToolStep): boolean {
  return step.status === 'done' && inputReceiptHash(step.resultText) !== undefined
}

function compactToolStep(step: ExternalTurnToolStep, tier: CompactionTier): ExternalTurnToolStep {
  if (hasInputReceipt(step)) return step
  const { resultText, input, presentationMeta, ...base } = step
  const nextResult =
    resultText === undefined || tier === 3
      ? undefined
      : clampPreview(resultText, tier === 1 ? TIER1_STRING_CHARS : TIER2_RESULT_CHARS)
  const nextInput = isJsonObject(input)
    ? input._truncated === true ? unavailableInput(input) : tier === 1
      ? (clampInputValueTier1(input, 0) as Record<string, unknown>)
      : tier === 2
        ? compactInputTier2(input)
        : compactInputTier3(input)
    : tier === 1
      ? input
      : undefined
  const nextMeta = isJsonObject(presentationMeta)
    ? compactPresentationMeta(presentationMeta, tier)
    : tier === 1
      ? presentationMeta
      : undefined
  return {
    ...base,
    ...(nextInput !== undefined ? { input: nextInput } : {}),
    ...(nextResult !== undefined ? { resultText: nextResult } : {}),
    ...(nextMeta !== undefined ? { presentationMeta: nextMeta } : {}),
  }
}

// Once ordinary previews have been reduced, discard whole inputs oldest first, keeping action routing.
function discardReceiptedInputs(steps: ExternalTurnToolStep[], excessBytes: number): boolean {
  for (const [index, step] of steps.entries()) {
    if (!hasInputReceipt(step)) continue
    const { input, resultText: _result, ...base } = step
    steps[index] = { ...base, input: unavailableInput(input) }
    excessBytes -= jsonBytes(step) - jsonBytes(steps[index])
    if (excessBytes <= 0) return true
  }
  return false
}

const compactTurnSteps = (turn: AcpTurnTrace, tier: CompactionTier): AcpTurnTrace =>
  turn.toolSteps.length === 0 ? turn : { ...turn, toolSteps: turn.toolSteps.map((s) => compactToolStep(s, tier)) }

export function compactAcpTurnsDoc(doc: AcpTurnsSessionDoc, maxBytes: number = ACP_TURNS_DOC_MAX_BYTES): AcpTurnsSessionDoc {
  if (jsonBytes(doc) <= maxBytes) return doc
  const turns = [...doc.turns]
  const build = (): AcpTurnsSessionDoc => ({ ...doc, turns })

  for (const tier of [1, 2] as const) {
    for (let i = 0; i < turns.length; i += 1) {
      if (turns[i]!.toolSteps.length === 0) continue
      turns[i] = compactTurnSteps(turns[i]!, tier)
      const candidate = build()
      if (jsonBytes(candidate) <= maxBytes) return candidate
    }
  }
  while (turns.length > 1) {
    if (discardReceiptedInputs(turns[0]!.toolSteps, jsonBytes(build()) - maxBytes)) return build()
    turns.shift()
    const candidate = build()
    if (jsonBytes(candidate) <= maxBytes) return candidate
  }
  if (turns.length === 1) {
    turns[0] = compactTurnSteps(turns[0]!, 3)
    let candidate = build()
    if (jsonBytes(candidate) <= maxBytes) return candidate
    if (discardReceiptedInputs(turns[0]!.toolSteps, jsonBytes(build()) - maxBytes)) return build()
    const remaining = [...turns[0]!.toolSteps]
    while (remaining.length > 0) {
      remaining.shift()
      turns[0] = { ...turns[0]!, toolSteps: [...remaining] }
      candidate = build()
      if (jsonBytes(candidate) <= maxBytes) return candidate
    }
    return candidate
  }
  return build()
}

export function compactAcpRuntimeDoc(doc: AcpSessionRuntimeDoc, maxBytes: number = ACP_RUNTIME_DOC_MAX_BYTES): AcpSessionRuntimeDoc {
  if (jsonBytes(doc) <= maxBytes || doc.activeTurn === null) return doc
  const steps = [...doc.activeTurn.toolSteps]
  const build = (): AcpSessionRuntimeDoc => ({ ...doc, activeTurn: { ...doc.activeTurn!, toolSteps: [...steps] } })

  for (const tier of [1, 2, 3] as const) {
    for (let i = 0; i < steps.length; i += 1) {
      const next = compactToolStep(steps[i]!, tier)
      if (next === steps[i]) continue
      steps[i] = next
      const candidate = build()
      if (jsonBytes(candidate) <= maxBytes) return candidate
    }
  }
  if (discardReceiptedInputs(steps, jsonBytes(build()) - maxBytes)) return build()
  while (steps.length > 0) {
    steps.shift()
    const candidate = build()
    if (jsonBytes(candidate) <= maxBytes) return candidate
  }
  return build()
}
