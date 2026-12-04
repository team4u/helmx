/**
 * Silent Conversation -> Note distillation helpers for `builtin:notes`.
 *
 * Responsibilities:
 * - Parse and format canonical `helmx://conversation/<id>[#entry-<entryId>]`
 *   provenance URLs stored in note frontmatter `source` fields;
 * - Parse `/capture [hint]` slash command arguments (with optional vault prefix);
 * - Build clean, anti-AI-fluff Markdown notes with YAML frontmatter and optional
 *   trailing `### 原始记录` section;
 * - Deterministic conversation transcript distillation fallback producing
 *   bounded, noise-free structured drafts ready for redaction and atomic persistence.
 */
import { HelmxError, isPlainObject, type ConversationEntry } from '@helmx/protocol'
import { lastAssistantText } from '../entry-text.js'
import type { NoteMetadataField } from './contracts.js'
import { normalizeVaultIdParam } from './sources.js'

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

export interface ExtractDistilledDraftOptions {
  redact?: (text: string) => string
  maxTurns?: number
  maxBodyChars?: number
  maxRawChars?: number
}

export interface DistilledConversationDraft {
  title: string
  summaryBody: string
  rawTranscriptExcerpt: string
  tags: string[]
  turnCount: number
  lastEntryId?: number
}

const SOURCE_CONV_URL_RE = /^helmx:\/\/conversation\/([1-9]\d*)(?:#entry-([1-9]\d*))?$/
const DEFAULT_MAX_TURNS = 12
const DEFAULT_MAX_BODY_CHARS = 2_400
const DEFAULT_MAX_RAW_CHARS = 2_400
const MAX_TITLE_CODE_POINTS = 60

const AI_FLUFF_PREFIX_PATTERNS: readonly RegExp[] = [
  /^(?:好的|当然|没问题|明白了|收到|很高兴为您解答|非常乐意)[，,！!。.\s]*/u,
  /^(?:以下是|下面为你整理|下面为您整理|这里为你总结|这里为您总结|我为你整理了|我为您整理了)[^：:\n]*[：:]\s*/u,
  /^(?:Sure|Certainly|Of course|Absolutely|Great question|Happy to help|Here(?:'s| is) (?:a |the )?(?:summary|overview|answer|breakdown)[^:\n]*)[!.,:\s]*/i,
]

function assertPositiveSafeInt(value: number, name: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new HelmxError('validation_error', `${name} must be a positive safe integer`, 400, {
      [name]: value,
    })
  }
}

/**
 * Parse a canonical `helmx://conversation/<id>[#entry-<entryId>]` provenance URL
 * from a frontmatter `source` value. Returns `undefined` for non-matching values.
 */
export function parseSourceConversationUrl(raw: unknown): NoteSourceConversation | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const match = SOURCE_CONV_URL_RE.exec(trimmed)
  if (match === null) return undefined

  const conversationId = Number(match[1])
  if (!Number.isSafeInteger(conversationId) || conversationId < 1) return undefined

  if (match[2] === undefined) {
    return { conversationId }
  }
  const entryId = Number(match[2])
  if (!Number.isSafeInteger(entryId) || entryId < 1) return undefined
  return { conversationId, entryId }
}

/**
 * Extract `NoteSourceConversation` from parsed frontmatter `extraFields`
 * (`source: helmx://conversation/<id>`).
 */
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

/**
 * Format canonical `helmx://conversation/<id>` (or `#entry-<entryId>`) source URL.
 */
export function formatSourceConversationUrl(conversationId: number, entryId?: number): string {
  assertPositiveSafeInt(conversationId, 'conversationId')
  if (entryId !== undefined) {
    assertPositiveSafeInt(entryId, 'entryId')
    return `helmx://conversation/${conversationId}#entry-${entryId}`
  }
  return `helmx://conversation/${conversationId}`
}

/**
 * Parse optional vault prefix (`--vault <id>`, `--vault=<id>`, or `vault:<id>`)
 * and remaining hint text from `/capture [hint]`.
 */
export function parseCaptureArgs(rawArgs?: string): ParsedCaptureArgs {
  if (typeof rawArgs !== 'string') return {}
  const trimmed = rawArgs.trim()
  if (trimmed === '') return {}

  const eqVaultMatch = /^--vault=([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (eqVaultMatch !== null) {
    const vault = normalizeVaultIdParam(eqVaultMatch[1])
    const hint = (eqVaultMatch[2] ?? '').trim()
    return {
      vault,
      ...(hint !== '' ? { hint } : {}),
    }
  }

  const flagVaultMatch = /^--vault\s+([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (flagVaultMatch !== null) {
    const vault = normalizeVaultIdParam(flagVaultMatch[1])
    const hint = (flagVaultMatch[2] ?? '').trim()
    return {
      vault,
      ...(hint !== '' ? { hint } : {}),
    }
  }

  const colonVaultMatch = /^vault:([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (colonVaultMatch !== null) {
    const vault = normalizeVaultIdParam(colonVaultMatch[1])
    const hint = (colonVaultMatch[2] ?? '').trim()
    return {
      vault,
      ...(hint !== '' ? { hint } : {}),
    }
  }

  return { hint: trimmed }
}

function dedupeCleanTags(tags?: readonly string[]): string[] {
  if (!Array.isArray(tags)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tags) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '' || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function formatLocalIsoTimestamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absOffset = Math.abs(offsetMin)
  const offH = pad(Math.floor(absOffset / 60))
  const offM = pad(absOffset % 60)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${offH}:${offM}`
  )
}

/**
 * Strip common conversational filler openings so distilled notes remain concise
 * and immediately scannable.
 */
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

/**
 * Build a clean, anti-AI-fluff Markdown note with YAML frontmatter (`title`,
 * `capturedAt`, `tags`, `source: helmx://conversation/<id>`), body, and optional
 * trailing `### 原始记录` section when a raw transcript excerpt is supplied.
 */
export function buildCapturedNoteMarkdown(input: BuildCapturedNoteMarkdownInput): string {
  const sourceUrl = formatSourceConversationUrl(input.conversationId, input.entryId)
  const cleanTitle = input.title.replace(/[\r\n]+/g, ' ').trim() || `对话摘录 #${input.conversationId}`
  const capturedAt =
    typeof input.capturedAt === 'string' && input.capturedAt.trim() !== ''
      ? input.capturedAt.trim()
      : formatLocalIsoTimestamp(new Date())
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
  if (body !== '') {
    sections.push(body)
  }
  if (rawExcerpt !== '') {
    sections.push(`---\n\n### 原始记录\n\n${rawExcerpt}`)
  }

  return `${sections.join('\n\n')}\n`
}

function truncateCodePoints(text: string, maxCodePoints: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxCodePoints) return text
  return `${chars.slice(0, Math.max(1, maxCodePoints - 1)).join('').trimEnd()}…`
}

function collapseWhitespace(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

function extractConciseKeyLines(text: string, maxChars: number): string {
  const cleaned = stripAiFluff(collapseWhitespace(text))
  if (cleaned === '') return ''
  if (cleaned.length <= maxChars) return cleaned
  const lines = cleaned.split('\n').map((l) => l.trim()).filter((l) => l !== '')
  const kept: string[] = []
  let len = 0
  for (const line of lines) {
    const nextCost = len === 0 ? line.length : line.length + 1
    if (kept.length > 0 && len + nextCost > maxChars) break
    kept.push(line)
    len += nextCost
  }
  const joined = kept.join('\n')
  return joined.length <= maxChars ? joined : truncateCodePoints(joined, maxChars)
}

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

/**
 * Deterministic fallback / base extractor turning recent conversation human +
 * assistant turns into a concise, noise-free structured note draft.
 *
 * Strictly ignores entries before the latest `pi.reset` as well as tool results,
 * system markers, and empty turns. Applies optional `redact` callback when supplied.
 */
export function extractDistilledConversationDraft(
  entries: ReadonlyArray<Pick<ConversationEntry, 'id' | 'kind' | 'data' | 'model'>>,
  conversationTitle?: string,
  hint?: string,
  options: ExtractDistilledDraftOptions = {},
): DistilledConversationDraft {
  const redact = options.redact ?? ((text: string) => text)
  const maxTurns = Math.max(1, Math.min(50, Math.floor(options.maxTurns ?? DEFAULT_MAX_TURNS)))
  const maxBodyChars = Math.max(
    200,
    Math.min(16_000, Math.floor(options.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS)),
  )
  const maxRawChars = Math.max(
    200,
    Math.min(16_000, Math.floor(options.maxRawChars ?? DEFAULT_MAX_RAW_CHARS)),
  )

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
    if (entry.kind === 'helmx.input') {
      if (!isPlainObject(entry.data)) continue
      const rawText = typeof entry.data.text === 'string' ? entry.data.text : ''
      const text = collapseWhitespace(redact(rawText))
      if (text === '') continue
      turns.push({ role: 'user', text, ...(entryId !== undefined ? { entryId } : {}) })
      continue
    }
    if (entry.kind === 'pi.assistant') {
      const assistantRaw = lastAssistantText([entry as ConversationEntry])
      const text = collapseWhitespace(redact(assistantRaw))
      if (text === '') continue
      turns.push({ role: 'assistant', text, ...(entryId !== undefined ? { entryId } : {}) })
    }
  }

  const recentTurns = turns.slice(-maxTurns)
  const lastEntryId = [...recentTurns].reverse().find((t) => t.entryId !== undefined)?.entryId

  const cleanHint = typeof hint === 'string' ? collapseWhitespace(redact(hint)).replace(/\n+/g, ' ') : ''
  const cleanConvTitle =
    typeof conversationTitle === 'string'
      ? collapseWhitespace(redact(conversationTitle)).replace(/\n+/g, ' ')
      : ''
  const firstUserLine = recentTurns.find((t) => t.role === 'user')?.text.split('\n')[0]?.trim() ?? ''

  const rawTitle =
    cleanHint !== '' && Array.from(cleanHint).length <= MAX_TITLE_CODE_POINTS
      ? cleanHint
      : cleanConvTitle !== ''
        ? cleanConvTitle
        : firstUserLine !== ''
          ? firstUserLine
          : '对话摘录'
  const title = truncateCodePoints(rawTitle, MAX_TITLE_CODE_POINTS)

  // Build concise structured summary body.
  const assistantTurns = recentTurns.filter((t) => t.role === 'assistant')
  const userTurns = recentTurns.filter((t) => t.role === 'user')
  const summaryParts: string[] = []

  if (cleanHint !== '' && cleanHint !== title) {
    summaryParts.push(`## 摘录重点\n\n${cleanHint}`)
  }

  if (assistantTurns.length > 0) {
    const latestAssistant = assistantTurns[assistantTurns.length - 1]!
    const distilledAnswer = extractConciseKeyLines(
      latestAssistant.text,
      Math.floor(maxBodyChars * 0.65),
    )
    if (distilledAnswer !== '') {
      summaryParts.push(`## 核心结论\n\n${distilledAnswer}`)
    }
  }

  if (userTurns.length > 0) {
    const questionBullets: string[] = []
    const seenQ = new Set<string>()
    for (const turn of userTurns.slice(-4)) {
      const oneLine = truncateCodePoints(turn.text.replace(/\s+/g, ' ').trim(), 140)
      if (oneLine === '' || seenQ.has(oneLine)) continue
      seenQ.add(oneLine)
      questionBullets.push(`- ${oneLine}`)
    }
    if (questionBullets.length > 0) {
      summaryParts.push(`## 讨论问题\n\n${questionBullets.join('\n')}`)
    }
  }

  let summaryBody = summaryParts.join('\n\n').trim()
  if (summaryBody === '') {
    summaryBody = cleanHint !== '' ? cleanHint : '（当前对话暂无可提炼正文）'
  }
  if (summaryBody.length > maxBodyChars) {
    summaryBody = truncateCodePoints(summaryBody, maxBodyChars)
  }

  // Build bounded raw transcript excerpt (newest turns preferred while preserving chronological order).
  const rawBlocksReverse: string[] = []
  let rawBudget = maxRawChars
  for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
    const turn = recentTurns[i]!
    const speaker = turn.role === 'user' ? '用户' : '助手'
    const clippedText = truncateCodePoints(turn.text, 600)
    const block = `**${speaker}**：${clippedText}`
    const cost = block.length + (rawBlocksReverse.length > 0 ? 2 : 0)
    if (rawBlocksReverse.length > 0 && cost > rawBudget) break
    rawBlocksReverse.push(
      rawBlocksReverse.length === 0 && block.length > maxRawChars
        ? truncateCodePoints(block, maxRawChars)
        : block,
    )
    rawBudget -= cost
    if (rawBudget <= 0) break
  }
  const rawTranscriptExcerpt = rawBlocksReverse.reverse().join('\n\n')

  return {
    title,
    summaryBody,
    rawTranscriptExcerpt,
    tags: ['capture'],
    turnCount: recentTurns.length,
    ...(lastEntryId !== undefined ? { lastEntryId } : {}),
  }
}
