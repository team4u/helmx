/**
 * Silent Conversation -> Note distillation helpers for `builtin:notes`.
 */
import { HelmxError, isPlainObject, type ConversationEntry } from '@helmx/protocol'
import { lastAssistantText } from '../entry-text.js'
import type { NoteMetadataField } from './contracts.js'
import { normalizeVaultIdParam } from './sources.js'
import { formatLocalIsoTimestamp } from './vault.js'

export interface NoteSourceConversation {
  conversationId: number
  entryId?: number
}

export interface ParsedCaptureArgs {
  vault?: string
  hint?: string
}

export interface BuildCapturedNoteMarkdownInput {
  title: string
  conversationId: number
  entryId?: number
  summaryBody: string
  rawTranscriptExcerpt?: string
  tags?: readonly string[]
  capturedAt?: string
}

export interface PreparedCaptureTranscript {
  transcript: string
  turnCount: number
  lastEntryId?: number
}

export interface ParsedCaptureModelOutput {
  title: string
  tags: string[]
  summaryBody: string
}

const SOURCE_CONV_URL_RE = /^helmx:\/\/conversation\/([1-9]\d*)(?:#entry-([1-9]\d*))?$/
const VAULT_PREFIX_RE = /^(?:--vault=|--vault\s+|vault:)([^\s]+)(?:\s+([\s\S]*))?$/
const DEFAULT_CAPTURE_TRANSCRIPT_MAX_CHARS = 48_000
const MAX_TITLE_CODE_POINTS = 60
const TRAILING_CAPTURE_COMMAND_RE = /^\/capture(?:\s+[\s\S]*)?$/i

export const CAPTURE_MAX_TOKENS = 4_096

export const CAPTURE_DISTILL_SYSTEM_PROMPT = [
  'You are a personal knowledge archivist distilling a conversation into a concise, high-signal Markdown note.',
  'Return ONLY a valid JSON object matching this exact shape (no commentary before or after):',
  '{"title":"Short specific title","tags":["tag1","tag2"],"summaryBody":"Clean Markdown body without YAML frontmatter"}',
  'Rules:',
  '- Match the primary language of the conversation.',
  '- Keep concrete decisions, conclusions, commands, code snippets, file paths, and key facts from across the entire conversation (head, middle, and tail).',
  '- Never include conversational filler, greetings, or boilerplate headings.',
  '- If a Focus Hint is provided, prioritize and organize the note around that semantic focus.',
  '- Use 1 to 5 concise tags.',
].join('\n')

const AI_FLUFF_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:好的|当然|没问题|明白了|收到|很高兴为您解答|非常乐意)[，,！!。.\s]*/u,
  /^(?:以下是|下面为你整理|下面为您整理|这里为你总结|这里为您总结|我为你整理了|我为您整理了)[^：:\n]*[：:]\s*/u,
  /^(?:Sure|Certainly|Of course|Absolutely|Great question|Happy to help|Here(?:'s| is) (?:a |the )?(?:summary|overview|answer|breakdown)[^:\n]*)[!.,:\s]*/i,
]

function assertPositiveSafeInt(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `${name} must be a positive safe integer`, 400, { [name]: value })
  }
}

export function parseSourceConversationUrl(raw: unknown): NoteSourceConversation | undefined {
  if (typeof raw !== 'string') return undefined
  const match = SOURCE_CONV_URL_RE.exec(raw.trim())
  if (match === null) return undefined
  const conversationId = Number(match[1])
  if (!Number.isSafeInteger(conversationId) || conversationId < 1) return undefined
  if (match[2] === undefined) return { conversationId }
  const entryId = Number(match[2])
  return Number.isSafeInteger(entryId) && entryId >= 1 ? { conversationId, entryId } : undefined
}

export function extractSourceConversationFromFields(
  extraFields?: ReadonlyArray<NoteMetadataField>,
): NoteSourceConversation | undefined {
  if (!Array.isArray(extraFields)) return undefined
  for (const field of extraFields) {
    if (field.key.toLowerCase() === 'source' && field.value !== undefined) {
      const parsed = parseSourceConversationUrl(field.value)
      if (parsed !== undefined) return parsed
    }
  }
  return undefined
}

export function formatSourceConversationUrl(conversationId: number, entryId?: number): string {
  assertPositiveSafeInt(conversationId, 'conversationId')
  if (entryId !== undefined) {
    assertPositiveSafeInt(entryId, 'entryId')
    return `helmx://conversation/${conversationId}#entry-${entryId}`
  }
  return `helmx://conversation/${conversationId}`
}

export function parseCaptureArgs(rawArgs?: string): ParsedCaptureArgs {
  if (typeof rawArgs !== 'string') return {}
  const trimmed = rawArgs.trim()
  if (trimmed === '') return {}
  const vaultMatch = VAULT_PREFIX_RE.exec(trimmed)
  if (vaultMatch !== null) {
    const vault = normalizeVaultIdParam(vaultMatch[1])
    const hint = (vaultMatch[2] ?? '').trim()
    return { vault, ...(hint !== '' ? { hint } : {}) }
  }
  return { hint: trimmed }
}

const dedupeCleanTags = (tags?: readonly string[]): string[] =>
  Array.isArray(tags)
    ? [...new Set(tags.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean))]
    : []

function stripAiFluff(text: string): string {
  let out = text.trim()
  for (let pass = 0; pass < 2; pass += 1) {
    let changed = false
    for (const pattern of AI_FLUFF_PREFIX_PATTERNS) {
      const next = out.replace(pattern, '').trim()
      if (next !== out) {
        out = next
        changed = true
      }
    }
    if (!changed) break
  }
  return out
}

export function buildCapturedNoteMarkdown(input: BuildCapturedNoteMarkdownInput): string {
  const sourceUrl = formatSourceConversationUrl(input.conversationId, input.entryId)
  const cleanTitle = input.title.replace(/[\r\n]+/g, ' ').trim() || `对话摘录 #${input.conversationId}`
  const capturedAt = input.capturedAt?.trim() || formatLocalIsoTimestamp(new Date())
  const tags = dedupeCleanTags(input.tags)
  const body = stripAiFluff(input.summaryBody.replace(/\r\n?/g, '\n'))
  const rawExcerpt =
    typeof input.rawTranscriptExcerpt === 'string'
      ? input.rawTranscriptExcerpt.replace(/\r\n?/g, '\n').trim()
      : ''

  const fmLines = [
    '---',
    `title: ${JSON.stringify(cleanTitle)}`,
    `capturedAt: ${JSON.stringify(capturedAt)}`,
    ...(tags.length > 0 ? [`tags: ${JSON.stringify(tags)}`] : []),
    `source: ${JSON.stringify(sourceUrl)}`,
    '---',
  ]
  const sections: string[] = [fmLines.join('\n')]
  if (body !== '') sections.push(body)
  if (rawExcerpt !== '') sections.push(`---\n\n### 原始记录\n\n${rawExcerpt}`)
  return `${sections.join('\n\n')}\n`
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = Array.from(text)
  return chars.length <= maxCodePoints ? text : `${chars.slice(0, Math.max(1, maxCodePoints - 1)).join('').trimEnd()}…`
}

const collapseWhitespace = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()

function parseOptionalNumericEntryId(rawId: unknown): number | undefined {
  if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 1) return rawId
  if (typeof rawId === 'string' && /^[1-9]\d*$/.test(rawId.trim())) {
    const parsed = Number(rawId.trim())
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined
  }
  return undefined
}

interface ExtractedTurn {
  role: 'user' | 'assistant'
  text: string
  entryId?: number
}

function formatTranscriptTurn(turn: ExtractedTurn, index: number, maxTurnChars?: number): string {
  const body =
    maxTurnChars !== undefined && turn.text.length > maxTurnChars
      ? truncateCodePoints(turn.text, maxTurnChars)
      : turn.text
  return `[Turn ${index + 1} - ${turn.role === 'user' ? 'User' : 'Assistant'}]\n${body}`
}

export function prepareConversationTranscriptForCapture(
  entries: ReadonlyArray<Pick<ConversationEntry, 'id' | 'kind' | 'data' | 'model'>>,
  options: { redact?: (text: string) => string; maxChars?: number } = {},
): PreparedCaptureTranscript {
  const redact = options.redact ?? ((text: string) => text)
  const maxChars = Math.max(1_000, Math.floor(options.maxChars ?? DEFAULT_CAPTURE_TRANSCRIPT_MAX_CHARS))

  let resetIdx = -1
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.kind === 'pi.reset') {
      resetIdx = i
      break
    }
  }
  const activeEntries = resetIdx >= 0 ? entries.slice(resetIdx + 1) : entries

  const turns: ExtractedTurn[] = []
  for (const entry of activeEntries) {
    const entryId = parseOptionalNumericEntryId(entry.id)
    if (entry.kind === 'helmx.input' && isPlainObject(entry.data)) {
      const text = collapseWhitespace(redact(typeof entry.data.text === 'string' ? entry.data.text : ''))
      if (text !== '') turns.push({ role: 'user', text, ...(entryId !== undefined ? { entryId } : {}) })
    } else if (entry.kind === 'pi.assistant') {
      const text = collapseWhitespace(redact(lastAssistantText([entry as ConversationEntry])))
      if (text !== '') turns.push({ role: 'assistant', text, ...(entryId !== undefined ? { entryId } : {}) })
    }
  }

  while (
    turns.length > 0 &&
    turns[turns.length - 1]!.role === 'user' &&
    TRAILING_CAPTURE_COMMAND_RE.test(turns[turns.length - 1]!.text)
  ) {
    turns.pop()
  }

  if (turns.length === 0) return { transcript: '', turnCount: 0 }

  const lastEntryId = [...turns].reverse().find((t) => t.entryId !== undefined)?.entryId
  const meta = { turnCount: turns.length, ...(lastEntryId !== undefined ? { lastEntryId } : {}) }
  const fullBlocks = turns.map((turn, idx) => formatTranscriptTurn(turn, idx))
  const fullJoined = fullBlocks.join('\n\n')
  if (fullJoined.length <= maxChars) return { transcript: fullJoined, ...meta }

  const perTurnCap = Math.max(400, Math.min(4_000, Math.floor(maxChars / 8)))
  const clippedBlocks = turns.map((turn, idx) => formatTranscriptTurn(turn, idx, perTurnCap))
  const selectedIndices = new Set<number>()
  let usedChars = 0

  const tryAdd = (idx: number, budgetLimit: number): boolean => {
    if (idx < 0 || idx >= turns.length || selectedIndices.has(idx)) return false
    const cost = clippedBlocks[idx]!.length + (selectedIndices.size > 0 ? 2 : 0)
    if (usedChars + cost > budgetLimit) return false
    selectedIndices.add(idx)
    usedChars += cost
    return true
  }

  const effectiveBudget = Math.max(400, maxChars - 120)
  const headBudget = Math.floor(effectiveBudget * 0.25)
  const tailBudget = Math.floor(effectiveBudget * 0.4)

  for (let i = 0; i < turns.length; i += 1) {
    if (!tryAdd(i, headBudget)) break
  }
  const tailLimit = usedChars + tailBudget
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (selectedIndices.has(i) || !tryAdd(i, tailLimit)) break
  }

  const unselected = turns.map((_, i) => i).filter((i) => !selectedIndices.has(i))
  if (unselected.length > 0) {
    const midCenter = Math.floor(unselected.length / 2)
    for (let offset = 0; offset <= unselected.length; offset += 1) {
      if (midCenter + offset < unselected.length) tryAdd(unselected[midCenter + offset]!, effectiveBudget)
      if (offset > 0 && midCenter - offset >= 0) tryAdd(unselected[midCenter - offset]!, effectiveBudget)
    }
  }

  if (selectedIndices.size === 0) {
    return { transcript: truncateCodePoints(fullBlocks[fullBlocks.length - 1]!, maxChars), ...meta }
  }

  const ordered = [...selectedIndices].sort((a, b) => a - b)
  const outParts: string[] = []
  for (let i = 0; i < ordered.length; i += 1) {
    const idx = ordered[i]!
    if (i > 0 && idx > ordered[i - 1]! + 1) {
      outParts.push(`[... ${idx - ordered[i - 1]! - 1} turn(s) omitted ...]`)
    }
    outParts.push(clippedBlocks[idx]!)
  }
  return { transcript: outParts.join('\n\n'), ...meta }
}

export function parseCaptureModelOutput(rawText: string): ParsedCaptureModelOutput {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    throw new HelmxError('invalid_model_output', 'Model returned empty output for conversation capture', 502)
  }
  const trimmed = rawText.trim()
  const fenceMatch = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(trimmed)
  const unwrapped = fenceMatch !== null ? fenceMatch[1]!.trim() : trimmed

  let parsed: unknown
  try {
    parsed = JSON.parse(unwrapped)
  } catch (err) {
    throw new HelmxError(
      'invalid_model_output',
      `Model returned invalid JSON for conversation capture: ${err instanceof Error ? err.message : String(err)}`,
      502,
    )
  }
  if (!isPlainObject(parsed)) {
    throw new HelmxError('invalid_model_output', 'Model output for conversation capture must be a JSON object', 502)
  }

  const rawTitle = typeof parsed.title === 'string' ? parsed.title.replace(/[\r\n]+/g, ' ').trim() : ''
  const rawBody = typeof parsed.summaryBody === 'string' ? parsed.summaryBody.trim() : ''
  if (rawTitle === '' || rawBody === '') {
    throw new HelmxError(
      'invalid_model_output',
      'Model output for conversation capture requires non-empty "title" and "summaryBody" strings',
      502,
    )
  }

  let tags: string[] = []
  if (parsed.tags !== undefined) {
    if (!Array.isArray(parsed.tags) || !parsed.tags.every((item) => typeof item === 'string')) {
      throw new HelmxError(
        'invalid_model_output',
        'Model output "tags" for conversation capture must be an array of strings',
        502,
      )
    }
    tags = dedupeCleanTags(parsed.tags)
  }

  return { title: truncateCodePoints(rawTitle, MAX_TITLE_CODE_POINTS), tags, summaryBody: rawBody }
}

export function formatDefaultInboxFolder(date: Date): string {
  return `inbox/${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}
