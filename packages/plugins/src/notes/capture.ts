/**
 * Silent Conversation -> Note distillation (`/capture`) and stateless AI selection
 * rewrite (`rewrite_selection`) helpers for `builtin:notes`.
 */
import { HelmxError, isPlainObject, type ConversationEntry } from '@helmx/protocol'
import { lastAssistantText } from '../entry-text.js'
import type { RewriteSelectionInput, RewriteSelectionPreset } from './contracts.js'
import { normalizeVaultIdParam } from './sources.js'

export interface ParsedCaptureArgs { vault?: string; hint?: string }
export interface BuildCapturedNoteMarkdownInput { title: string; conversationId: number; summaryBody: string }
export interface PreparedCaptureTranscript { transcript: string; turnCount: number; lastEntryId?: number }
export interface ParsedCaptureModelOutput { title: string; summaryBody: string }

const VAULT_PREFIX_RE = /^(?:--vault=|--vault\s+|vault:)([^\s]+)(?:\s+([\s\S]*))?$/
const DEFAULT_CAPTURE_TRANSCRIPT_MAX_CHARS = 48_000
const MAX_TITLE_CODE_POINTS = 60
const TRAILING_CAPTURE_COMMAND_RE = /^\/capture(?:\s+[\s\S]*)?$/i

export const CAPTURE_MAX_TOKENS = 4_096
export const CAPTURE_DISTILL_SYSTEM_PROMPT = [
  'You are a personal knowledge archivist distilling a conversation into a concise, high-signal standard Markdown note.',
  'Return ONLY a valid JSON object matching this exact shape (no commentary before or after):',
  '{"title":"Short specific title","summaryBody":"Clean standard Markdown body without YAML frontmatter"}',
  'Rules:',
  '- Match the primary language of the conversation.',
  '- Keep concrete decisions, conclusions, commands, code snippets, file paths, and key facts from across the entire conversation (head, middle, and tail).',
  '- Never include conversational filler, greetings, or boilerplate headings.',
  '- If a Focus Hint is provided, prioritize and organize the note around that semantic focus.',
].join('\n')

const AI_FLUFF_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:好的|当然|没问题|明白了|收到|很高兴为您解答|非常乐意)[，,！!。.\s]*/u,
  /^(?:以下是|下面为你整理|下面为您整理|这里为你总结|这里为您总结|我为你整理了|我为你整理了)[^：:\n]*[：:]\s*/u,
  /^(?:Sure|Certainly|Of course|Absolutely|Great question|Happy to help|Here(?:'s| is) (?:a |the )?(?:summary|overview|answer|breakdown)[^:\n]*)[!.,:\s]*/i,
]

export function parseCaptureArgs(rawArgs?: string): ParsedCaptureArgs {
  if (typeof rawArgs !== 'string') return {}
  const trimmed = rawArgs.trim()
  if (!trimmed) return {}
  const m = VAULT_PREFIX_RE.exec(trimmed)
  if (m) {
    const hint = (m[2] ?? '').trim()
    return { vault: normalizeVaultIdParam(m[1]), ...(hint ? { hint } : {}) }
  }
  return { hint: trimmed }
}

function stripAiFluff(text: string): string {
  let out = text.trim()
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false
    for (const pat of AI_FLUFF_PREFIX_PATTERNS) {
      const next = out.replace(pat, '').trim()
      if (next !== out) { out = next; changed = true }
    }
    if (!changed) break
  }
  return out
}

export function buildCapturedNoteMarkdown(input: BuildCapturedNoteMarkdownInput): string {
  if (typeof input.conversationId !== 'number' || !Number.isSafeInteger(input.conversationId) || input.conversationId < 1) {
    throw new HelmxError('validation_error', 'conversationId must be a positive safe integer', 400, { conversationId: input.conversationId })
  }
  const body = stripAiFluff(input.summaryBody.replace(/\r\n?/g, '\n'))
  const sourceLine = `> 来源：[对话 #${input.conversationId}](conversation:${input.conversationId})`
  return body ? `${body}\n\n${sourceLine}\n` : `${sourceLine}\n`
}

function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, Math.max(1, max - 1)).join('').trimEnd()}…`
}

const collapseWhitespace = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()

function parseOptionalNumericEntryId(rawId: unknown): number | undefined {
  if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 1) return rawId
  if (typeof rawId === 'string' && /^[1-9]\d*$/.test(rawId.trim())) {
    const n = Number(rawId.trim())
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined
  }
  return undefined
}

export function prepareConversationTranscriptForCapture(
  entries: ReadonlyArray<Pick<ConversationEntry, 'id' | 'kind' | 'data' | 'model'>>,
  options: { redact?: (text: string) => string; maxChars?: number } = {},
): PreparedCaptureTranscript {
  const redact = options.redact ?? ((t: string) => t)
  const maxChars = Math.max(1_000, Math.floor(options.maxChars ?? DEFAULT_CAPTURE_TRANSCRIPT_MAX_CHARS))
  let resetIdx = -1
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.kind === 'pi.reset') { resetIdx = i; break }
  }

  const turns: Array<{ role: 'user' | 'assistant'; text: string; entryId?: number }> = []
  for (const entry of resetIdx >= 0 ? entries.slice(resetIdx + 1) : entries) {
    const entryId = parseOptionalNumericEntryId(entry.id)
    if (entry.kind === 'helmx.input' && isPlainObject(entry.data)) {
      const text = collapseWhitespace(redact(typeof entry.data.text === 'string' ? entry.data.text : ''))
      if (text) turns.push({ role: 'user', text, ...(entryId !== undefined ? { entryId } : {}) })
    } else if (entry.kind === 'pi.assistant') {
      const text = collapseWhitespace(redact(lastAssistantText([entry as ConversationEntry])))
      if (text) turns.push({ role: 'assistant', text, ...(entryId !== undefined ? { entryId } : {}) })
    }
  }
  while (turns.length > 0 && turns[turns.length - 1]!.role === 'user' && TRAILING_CAPTURE_COMMAND_RE.test(turns[turns.length - 1]!.text)) {
    turns.pop()
  }
  if (turns.length === 0) return { transcript: '', turnCount: 0 }

  const lastEntryId = [...turns].reverse().find((t) => t.entryId !== undefined)?.entryId
  const meta = { turnCount: turns.length, ...(lastEntryId !== undefined ? { lastEntryId } : {}) }
  const formatTurn = (t: typeof turns[number], idx: number, cap?: number) =>
    `[Turn ${idx + 1} - ${t.role === 'user' ? 'User' : 'Assistant'}]\n${cap !== undefined && t.text.length > cap ? truncateCodePoints(t.text, cap) : t.text}`

  const fullBlocks = turns.map((t, i) => formatTurn(t, i))
  const fullJoined = fullBlocks.join('\n\n')
  if (fullJoined.length <= maxChars) return { transcript: fullJoined, ...meta }

  const perTurnCap = Math.max(400, Math.min(4_000, Math.floor(maxChars / 8)))
  const clippedBlocks = turns.map((t, i) => formatTurn(t, i, perTurnCap))
  const selected = new Set<number>()
  let usedChars = 0
  const tryAdd = (idx: number, limit: number): boolean => {
    if (idx < 0 || idx >= turns.length || selected.has(idx)) return false
    const cost = clippedBlocks[idx]!.length + (selected.size > 0 ? 2 : 0)
    if (usedChars + cost > limit) return false
    selected.add(idx)
    usedChars += cost
    return true
  }

  const effectiveBudget = Math.max(400, maxChars - 120)
  for (let i = 0; i < turns.length; i += 1) if (!tryAdd(i, Math.floor(effectiveBudget * 0.25))) break
  const tailLimit = usedChars + Math.floor(effectiveBudget * 0.4)
  for (let i = turns.length - 1; i >= 0; i -= 1) if (selected.has(i) || !tryAdd(i, tailLimit)) break

  const unselected = turns.map((_, i) => i).filter((i) => !selected.has(i))
  const mid = Math.floor(unselected.length / 2)
  for (let off = 0; off <= unselected.length; off += 1) {
    if (mid + off < unselected.length) tryAdd(unselected[mid + off]!, effectiveBudget)
    if (off > 0 && mid - off >= 0) tryAdd(unselected[mid - off]!, effectiveBudget)
  }
  if (selected.size === 0) return { transcript: truncateCodePoints(fullBlocks[fullBlocks.length - 1]!, maxChars), ...meta }

  const ordered = [...selected].sort((a, b) => a - b)
  const outParts: string[] = []
  for (let i = 0; i < ordered.length; i += 1) {
    const idx = ordered[i]!
    if (i > 0 && idx > ordered[i - 1]! + 1) outParts.push(`[... ${idx - ordered[i - 1]! - 1} turn(s) omitted ...]`)
    outParts.push(clippedBlocks[idx]!)
  }
  return { transcript: outParts.join('\n\n'), ...meta }
}

export function parseCaptureModelOutput(rawText: string): ParsedCaptureModelOutput {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    throw new HelmxError('invalid_model_output', 'Model returned empty output for conversation capture', 502)
  }
  const trimmed = rawText.trim()
  const fence = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(trimmed)
  let parsed: unknown
  try {
    parsed = JSON.parse(fence ? fence[1]!.trim() : trimmed)
  } catch (err) {
    throw new HelmxError('invalid_model_output', `Model returned invalid JSON for conversation capture: ${err instanceof Error ? err.message : String(err)}`, 502)
  }
  if (!isPlainObject(parsed)) throw new HelmxError('invalid_model_output', 'Model output for conversation capture must be a JSON object', 502)
  const rawTitle = typeof parsed.title === 'string' ? parsed.title.replace(/[\r\n]+/g, ' ').trim() : ''
  const rawBody = typeof parsed.summaryBody === 'string' ? parsed.summaryBody.trim() : ''
  if (!rawTitle || !rawBody) {
    throw new HelmxError('invalid_model_output', 'Model output for conversation capture requires non-empty "title" and "summaryBody" strings', 502)
  }
  return { title: truncateCodePoints(rawTitle, MAX_TITLE_CODE_POINTS), summaryBody: rawBody }
}

export const formatDefaultInboxFolder = (date: Date): string =>
  `inbox/${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`

// Stateless AI selection rewrite helpers
export const REWRITE_MAX_INPUT_CHARS = 32_000
export const REWRITE_MAX_TOKENS = 2_048
export const REWRITE_SYSTEM_PROMPT = [
  'You are a precise Markdown editor helping a user revise a selected passage inside their personal notes.',
  'Return ONLY the rewritten Markdown replacement text for the selected passage.',
  'Do NOT wrap the response in outer code fences, greetings, commentary, or explanations.',
  'Preserve existing Markdown links, code spans, factual accuracy, and the language of the original text unless explicitly asked to change it.',
].join('\n')

const REWRITE_PRESET_INSTRUCTIONS: Readonly<Record<RewriteSelectionPreset, string>> = {
  concise: 'Make this passage significantly more concise by removing filler and redundancy while keeping every key fact.',
  polish: 'Polish this passage into clear, natural, direct prose with zero AI cliches or marketing fluff.',
  bullets: 'Restructure this passage into a clean, scannable Markdown bullet list preserving all key points.',
}

export function resolveRewriteInstruction(input: RewriteSelectionInput): string {
  const presetText = input.preset !== undefined ? REWRITE_PRESET_INSTRUCTIONS[input.preset] : undefined
  const customText = typeof input.instruction === 'string' ? input.instruction.trim() : ''
  if (presetText && customText) return `${presetText}\nAdditional instruction: ${customText}`
  if (presetText) return presetText
  if (customText) return customText
  throw new HelmxError('validation_error', 'Either "preset" or a non-empty "instruction" is required for rewrite_selection', 400)
}

export function stripAccidentalOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim()
  const fence = /^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed)
  return fence ? fence[1]!.trim() : trimmed
}
