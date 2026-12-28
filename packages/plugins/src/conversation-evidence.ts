/**
 * Shared bounded conversation-evidence selection for LLM distillation (`/capture` notes, `/handoff` drafts).
 *
 * Pure and plugin-agnostic: turns chronological `ConversationEntry` records into redacted, locatable evidence
 * units under a budget, so every distiller sees the
 * same honest slice of the post-`/clear` history:
 * - cuts at the latest `pi.reset`, drops rewound and host-marked quiet entries, and keeps published reply text;
 * - never emits thinking blocks or full tool logs (tool call + result merged by `toolCallId`, clipped head+tail,
 *   rendered where the result appears so entry anchors stay chronological);
 * - selects per input turn (block): the latest input block always survives, tools inside a block
 *   are bounded by a per-turn allowance (most recent first, the rest fold into one gap), then head (early
 *   constraints), tail (late corrections/reversals win over earlier claims) and middle blocks fill the budget;
 *   omission markers are few and part of the budget, so the rendered selection never exceeds `maxChars`;
 * - flags a pending/failed tail (open calls, abandoned calls, announcements that are not final replies) so an
 *   unanswered question is never distilled as a conclusion.
 */
import { isPlainObject, parseInputOrigin, redactJsonValue, type ConversationEntry, type InputOrigin } from '@helmx/protocol'

type EvidenceInputRole = 'user' | Exclude<InputOrigin, 'human'> | 'input'
export type ConversationEvidenceRole = EvidenceInputRole | 'assistant' | 'tool'

export function evidenceInputRole(entry: ConversationEntry): EvidenceInputRole {
  const origin = (entry.kind === 'helmx.input' || entry.kind === 'pi.user') && isPlainObject(entry.data)
    ? parseInputOrigin(entry.data.origin)
    : undefined
  return origin === 'human' ? 'user' : origin ?? 'input'
}

export const isVisibleEvidenceEntry = (entry: ConversationEntry): boolean =>
  (entry.kind === 'pi.assistant' && entry.replySource !== undefined) ||
  (entry.quiet !== true && !(entry.kind === 'helmx.input' && isPlainObject(entry.data) && entry.data.quiet === true))

export function evidenceEntryModel(entry: ConversationEntry): ReadonlyArray<unknown> {
  const model = Array.isArray(entry.model) ? entry.model : []
  // An entry can carry both a published answer and internal material.
  return model.filter(msg => isPlainObject(msg) && msg.helmxQuiet !== true &&
    (entry.replySource === undefined || msg.role === 'assistant'))
}

export function evidenceReplySource(entry: ConversationEntry, redact: (text: string) => string): string | undefined {
  if (entry.kind === 'pi.assistant' && entry.replySource !== undefined) {
    return redact(entry.replySource.label).replace(/\s+/g, ' ').trim()
  }
}

export function formatEvidenceSpeaker(role: Exclude<ConversationEvidenceRole, 'tool'>, replySource?: string): string {
  const label = role.charAt(0).toUpperCase() + role.slice(1)
  return replySource === undefined ? label : `${label} (public background reply: ${replySource})`
}

export const describeEvidenceInput = (role: EvidenceInputRole): string =>
  role === 'user' ? 'user message' : role === 'input' ? 'input' : `${role} input`

const isInputUnit = (unit: ConversationEvidenceUnit): unit is ConversationEvidenceUnit & { role: EvidenceInputRole } =>
  unit.role !== 'assistant' && unit.role !== 'tool'

export interface ConversationEvidenceUnit {
  /** 0-based ordinal among all extracted post-reset units (chronological; `gaps` refer to it). */
  index: number
  /** 1-based input-turn ordinal the unit belongs to. */
  turn: number
  /** Anchor entry: the result entry for a merged tool unit, otherwise the entry the text came from. */
  entryId?: number
  /** Entry that issued the tool call (merged units only). */
  callEntryId?: number
  role: ConversationEvidenceRole
  /** Host-provided label of a published background reply. */
  replySource?: string
  text: string
  toolName?: string
  isError?: boolean
  truncated?: boolean
  /** Tool output the kernel had already truncated; the full result had this many characters. */
  sourceChars?: number
  /** Tool call whose result has not arrived by the end of the history (turn still running or blocked on an ask). */
  pending?: boolean
  /** Tool call whose run ended (final reply or failure) before any result arrived; never citable evidence. */
  abandoned?: boolean
  /** Assistant message that ended with `error` / `aborted`; `text` is a placeholder, never a reply. */
  failed?: boolean
  /** Assistant text that preceded a tool call in the same message (an announcement, not the turn's final reply). */
  interim?: boolean
}

/** `count` units right before `beforeIndex` are not in the selection (`beforeIndex === totalUnits` for a trailing gap). */
export interface ConversationEvidenceGap { beforeIndex: number; count: number }

export type ConversationEvidencePending =
  | { kind: 'unanswered_input'; role: EvidenceInputRole }
  | { kind: 'pending_tool_call'; toolName: string }

export interface ConversationEvidenceSelection {
  /** Selected units in chronological order. */
  units: ConversationEvidenceUnit[]
  gaps: ConversationEvidenceGap[]
  totalUnits: number
  omittedUnits: number
  /** Measured size of the selection as rendered by `renderEvidenceTranscript` (headers, texts, omission markers, separators). */
  chars: number
  /** `pi.compaction` boundaries inside the post-reset window (earlier context was summarized there). */
  compactions: number
  /** Trailing state that must not be distilled as a conclusion. */
  pending?: ConversationEvidencePending
}

export interface SelectConversationEvidenceOptions {
  /** Chronological (oldest → newest) visible entries; pre-reset, rewound and `pi.system` entries are dropped here. */
  entries: ReadonlyArray<ConversationEntry>
  redact: (text: string) => string
  /** Total budget for the rendered selection: canonical headers + texts + separators + omission markers (default 48_000). */
  maxChars?: number
  /** Keep only the most recent N input turns (default: all). */
  maxTurns?: number
  /** Merge tool calls with their results as `tool` units (default false: input and assistant text only). */
  includeToolEvidence?: boolean
  unitMaxChars?: number
  toolUnitMaxChars?: number
  /** Budget unit (default string length); pass `Buffer.byteLength` for byte budgets. */
  measure?: (text: string) => number
}

export const CONVERSATION_EVIDENCE_DEFAULT_MAX_CHARS = 48_000
export const CONVERSATION_EVIDENCE_MEASURE_CHARS = (text: string): number => text.length

const DEFAULT_UNIT_MAX_CHARS = 4_000
const DEFAULT_TOOL_UNIT_MAX_CHARS = 600
const TOOL_ARGS_MAX_CHARS = 240
const MIN_BUDGET = 200
/** Smallest room worth clipping a final reply into. */
const MIN_UNIT_ROOM = 80
const HEAD_SHARE = 0.25
const TAIL_SHARE = 0.4
/** Room left for the few omission markers between runs so trimming never has to drop the middle run in normal cases. */
const GAP_RESERVE_MAX_CHARS = 160
/** Share of the budget one turn may spend on tool results; older tools of that turn fold into a single gap. */
const BLOCK_TOOL_SHARE = 0.1
const KERNEL_TRUNCATION_MARKER_RE = /\n\n\.\.\.\[helmx truncate: omitted \d+ characters \((\d+) chars \/ \d+ lines;[^\n]*\)\]\.\.\.\n\n/g

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

export function parseNumericEntryId(rawId: unknown): number | undefined {
  if (typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 1) return rawId
  if (typeof rawId === 'string' && /^[1-9]\d*$/.test(rawId.trim())) {
    const n = Number(rawId.trim())
    return Number.isSafeInteger(n) && n >= 1 ? n : undefined
  }
  return undefined
}

const collapseMessageWhitespace = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
const collapseToolWhitespace = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()

/** Clip `text` to `cap` measured units keeping `headShare` of the body from the head and the rest from the tail. */
function clipMeasured(text: string, cap: number, measure: (text: string) => number, headShare: number): { text: string; truncated: boolean } {
  if (measure(text) <= cap) return { text, truncated: false }
  const marker = '\n…[truncated]…\n'
  const bodyCap = Math.max(1, cap - measure(marker))
  const points = Array.from(text)
  let headCount = 0
  let used = 0
  const headBudget = Math.floor(bodyCap * headShare)
  while (headCount < points.length && used + measure(points[headCount]!) <= headBudget) { used += measure(points[headCount]!); headCount += 1 }
  let tailCount = 0
  while (tailCount < points.length - headCount && used + measure(points[points.length - 1 - tailCount]!) <= bodyCap) {
    used += measure(points[points.length - 1 - tailCount]!)
    tailCount += 1
  }
  return { text: `${points.slice(0, headCount).join('')}${marker}${points.slice(points.length - tailCount).join('')}`, truncated: true }
}

function clippedUnit(text: string, cap: number, measure: (text: string) => number, headShare: number): { text: string; truncated?: true } {
  const r = clipMeasured(text, cap, measure, headShare)
  return r.truncated ? { text: r.text, truncated: true } : { text: r.text }
}

function textContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((b) => (isObj(b) && b['type'] === 'text' && typeof b['text'] === 'string' ? b['text'] : ''))
    .join('')
}

/** Kernel projection marker `...[helmx truncate: omitted N characters (T chars / L lines; ...)]...` → `\n…\n` (total kept by the caller). */
function toolResultMessageText(msg: Record<string, unknown>): { text: string; kernelTotalChars?: number } {
  const content = msg['content']
  const raw = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
        .map((b) => {
          if (!isObj(b)) return ''
          if (b['type'] === 'text' && typeof b['text'] === 'string') return b['text']
          if (b['type'] === 'image') return `[image: ${typeof b['mimeType'] === 'string' ? b['mimeType'] : 'unknown'}]`
          return ''
        })
        .join('')
      : ''
  let kernelTotalChars: number | undefined
  const text = raw.replace(KERNEL_TRUNCATION_MARKER_RE, (_m, total: string) => { kernelTotalChars = Number(total); return '\n…\n' })
  return { text, ...(kernelTotalChars !== undefined ? { kernelTotalChars } : {}) }
}

/** Redact argument values and keys *before* JSON serialization: escaping quotes/backslashes first would defeat exact-match redaction. */
function stringifyToolArgs(args: unknown, redact: (text: string) => string): string {
  if (args === undefined || args === null) return ''
  let safe: unknown
  try { safe = typeof args === 'string' ? redact(args) : redactJsonValue(args, redact) } catch { return '' }
  let json: string | undefined
  try { json = JSON.stringify(safe) } catch { json = undefined }
  if (json === undefined || json === '{}' || json === '') return ''
  return json.length > TOOL_ARGS_MAX_CHARS ? `${json.slice(0, TOOL_ARGS_MAX_CHARS)}…` : json
}

const safeName = (raw: unknown, redact: (text: string) => string): string => (typeof raw === 'string' && raw !== '' ? redact(raw) : '(unknown tool)')

/** Canonical one-line header every consumer renders (and the budget accounts for) so `entry` anchors stay locatable. */
export function formatEvidenceUnitHeader(u: Pick<ConversationEvidenceUnit, 'turn' | 'role' | 'toolName' | 'isError' | 'pending' | 'abandoned' | 'truncated' | 'failed' | 'entryId' | 'replySource'>): string {
  const label = u.role === 'tool'
    ? `Tool ${u.toolName ?? '(unknown)'}${u.pending === true ? ' (no result yet)' : u.abandoned === true ? ' (abandoned)' : u.isError === true ? ' (error)' : ' (ok)'}${u.truncated === true ? ' [truncated]' : ''}`
    : u.failed === true ? 'Assistant (failed turn)' : formatEvidenceSpeaker(u.role, u.replySource)
  return `[Turn ${u.turn} - ${label}${u.entryId !== undefined ? ` | entry ${u.entryId}` : ''}]`
}

/** `pi.reset` cut + `helmx.rewind` intervals → chronological units (thinking, system and marker entries never produce units). */
function extractEvidenceUnits(options: {
  entries: ReadonlyArray<ConversationEntry>
  redact: (text: string) => string
  includeToolEvidence: boolean
  unitCap: number
  toolCap: number
  measure: (text: string) => number
}): { units: ConversationEvidenceUnit[]; compactions: number; turns: number; pending?: ConversationEvidencePending } {
  const { entries, redact, includeToolEvidence, unitCap, toolCap, measure } = options
  let start = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) if (entries[i]?.kind === 'pi.reset') { start = i + 1; break }

  const cuts: Array<{ from: number; through: number }> = []
  for (let i = start; i < entries.length; i += 1) {
    const marker = entries[i]!
    if (marker.kind !== 'helmx.rewind' || !isObj(marker.data)) continue
    const from = Number(marker.data['fromEntryId']), through = Number(marker.data['throughEntryId']), markerId = Number(marker.id)
    if (Number.isSafeInteger(from) && Number.isSafeInteger(through) && Number.isSafeInteger(markerId) && from > 0 && through >= from && through < markerId) {
      cuts.push({ from, through })
    }
  }
  const rewound = (entryId: number | undefined): boolean => entryId !== undefined && cuts.some((c) => entryId >= c.from && entryId <= c.through)

  const units: ConversationEvidenceUnit[] = []
  const openToolCalls = new Map<string, ConversationEvidenceUnit>()
  let turn = 0
  let compactions = 0
  /**
   * Calls that have not returned yet (callId → toolName). They stay active across in-place steers (a `helmx.input`
   * can land between a call and its result) and are released by their result or when the run ends with a real
   * reply / a failure; only calls still open at the very end are "pending".
   */
  const activeCalls = new Map<string, string>()
  const add = (unit: Omit<ConversationEvidenceUnit, 'index'>): ConversationEvidenceUnit => {
    const u = { index: units.length, ...unit }
    units.push(u)
    return u
  }
  const turnOf = (): number => Math.max(1, turn)

  const addInput = (entryId: number | undefined, role: EvidenceInputRole, raw: string, startsTurn: boolean): void => {
    const text = collapseMessageWhitespace(redact(raw))
    if (text === '') return
    if (startsTurn) turn += 1
    add({ turn: turnOf(), ...(entryId !== undefined ? { entryId } : {}), role, ...clippedUnit(text, unitCap, measure, 0.7) })
  }
  const addToolResult = (entryId: number | undefined, msg: Record<string, unknown>): void => {
    const callId = typeof msg['toolCallId'] === 'string' && msg['toolCallId'] !== '' ? msg['toolCallId'] : undefined
    const name = typeof msg['toolName'] === 'string' && msg['toolName'] !== '' ? redact(msg['toolName']) : undefined
    const isError = msg['isError'] === true
    const source = toolResultMessageText(msg)
    const sourceChars = typeof msg['totalChars'] === 'number' && Number.isFinite(msg['totalChars']) ? msg['totalChars'] : source.kernelTotalChars
    const outcome = collapseToolWhitespace(redact(source.text)) || '(empty output)'
    const prefix = isError ? 'ERROR: ' : ''
    const truncatedFlag = (clipped: boolean) => (clipped || msg['truncated'] === true || sourceChars !== undefined) ? { truncated: true as const } : {}
    const extra = { ...(sourceChars !== undefined ? { sourceChars } : {}) }
    const open = callId !== undefined ? openToolCalls.get(callId) : undefined
    if (open !== undefined && callId !== undefined) {
      const r = clipMeasured(outcome, Math.max(80, toolCap - measure(open.text) - measure(prefix) - 3), measure, 0.6)
      open.text = `${open.text}\n→ ${prefix}${r.text}`
      // The merged unit is rendered where its result appears: entry anchors stay chronological even when
      // parallel results come back out of order; the call association is kept on `callEntryId`.
      units.splice(units.indexOf(open), 1)
      units.push(open)
      open.entryId = entryId ?? open.entryId
      if (isError) open.isError = true
      Object.assign(open, truncatedFlag(r.truncated), extra)
      delete open.pending
      openToolCalls.delete(callId)
      activeCalls.delete(callId)
      return
    }
    const label = name ?? '(unknown tool)'
    const r = clipMeasured(outcome, Math.max(80, toolCap - measure(label) - measure(prefix) - 3), measure, 0.6)
    add({
      turn: turnOf(), ...(entryId !== undefined ? { entryId } : {}), role: 'tool', ...(name !== undefined ? { toolName: name } : {}),
      ...(isError ? { isError: true } : {}), ...truncatedFlag(r.truncated), ...extra,
      text: `${label} → ${prefix}${r.text}`,
    })
  }

  for (let i = start; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (entry.kind === 'pi.reset' || entry.kind === 'helmx.rewind' || entry.kind === 'pi.system') continue
    const entryId = parseNumericEntryId(entry.id)
    if (rewound(entryId) || !isVisibleEvidenceEntry(entry)) continue
    if (entry.kind === 'pi.compaction') { compactions += 1; continue }

    if (entry.kind === 'helmx.input' || entry.kind === 'pi.user') {
      const dataText = isObj(entry.data) && typeof entry.data['text'] === 'string' ? entry.data['text'] : ''
      const model = Array.isArray(entry.model) ? entry.model : []
      const fallback = model.map((m) => (isObj(m) && m['role'] === 'user' ? textContentText(m['content']) : '')).join('\n')
      addInput(entryId, evidenceInputRole(entry), dataText || fallback, true)
      continue
    }
    if (entry.kind !== 'pi.assistant' && entry.kind !== 'pi.tool-result') continue
    const model = evidenceEntryModel(entry)
    const replySource = evidenceReplySource(entry, redact)
    if (replySource !== undefined) {
      const label = clipMeasured(replySource, Math.floor(unitCap / 3), measure, 1).text.replace(/\n/g, ' ')
      for (const msg of model) {
        if (!isObj(msg) || msg['role'] !== 'assistant' || msg['stopReason'] === 'error' || msg['stopReason'] === 'aborted') continue
        const text = collapseMessageWhitespace(redact(textContentText(msg['content'])))
        if (text !== '') add({ turn: turnOf(), ...(entryId !== undefined ? { entryId } : {}), role: 'assistant', replySource: label, ...clippedUnit(text, unitCap, measure, 0.7) })
      }
      continue
    }
    for (const msg of model) {
      if (!isObj(msg)) continue
      const role = msg['role']
      if (role === 'user') {
        addInput(entryId, 'input', textContentText(msg['content']), false)
        continue
      }
      if (role === 'toolResult' || role === 'tool') {
        if (typeof msg['toolCallId'] === 'string') activeCalls.delete(msg['toolCallId'])
        if (includeToolEvidence) addToolResult(entryId, msg)
        continue
      }
      if (role !== 'assistant') continue
      const closeRun = (): void => {
        // The run ended (final reply or failure): calls that never returned are abandoned, not pending, and
        // a late result for them renders as a standalone unit instead of merging into the old call.
        activeCalls.clear()
        for (const unit of openToolCalls.values()) { delete unit.pending; unit.abandoned = true }
        openToolCalls.clear()
      }
      const stop = msg['stopReason']
      if (stop === 'error' || stop === 'aborted') {
        closeRun()
        const err = typeof msg['errorMessage'] === 'string' ? collapseMessageWhitespace(redact(msg['errorMessage'])) : ''
        add({ turn: turnOf(), ...(entryId !== undefined ? { entryId } : {}), role: 'assistant', failed: true, text: `[assistant turn ${stop}${err !== '' ? `: ${clipMeasured(err, 200, measure, 1).text}` : ''} — no reply]` })
        continue
      }
      const content = typeof msg['content'] === 'string' ? [{ type: 'text', text: msg['content'] }] : Array.isArray(msg['content']) ? msg['content'] : []
      const lastBlock = content.length > 0 && isObj(content[content.length - 1]) ? content[content.length - 1] : undefined
      const endsOnCall = stop === 'toolUse' || (lastBlock !== undefined && lastBlock['type'] === 'toolCall')
      let chunks: string[] = []
      const flush = (): void => {
        const text = collapseMessageWhitespace(redact(chunks.join('\n')))
        chunks = []
        // Text sharing a message with a tool call is an announcement before the call, never the final reply.
        if (text !== '') add({ turn: turnOf(), ...(entryId !== undefined ? { entryId } : {}), role: 'assistant', ...(endsOnCall ? { interim: true } : {}), ...clippedUnit(text, unitCap, measure, 0.7) })
      }
      for (const block of content) {
        if (!isObj(block)) continue
        if (block['type'] === 'text' && typeof block['text'] === 'string') { if (block['text'] !== '') chunks.push(block['text']); continue }
        if (block['type'] !== 'toolCall') continue // thinking blocks never become evidence
        const name = safeName(block['name'], redact)
        const callId = typeof block['id'] === 'string' && block['id'] !== '' ? block['id'] : typeof block['callId'] === 'string' ? block['callId'] : undefined
        if (callId !== undefined) activeCalls.set(callId, name)
        if (!includeToolEvidence) continue
        flush()
        const args = stringifyToolArgs(block['arguments'], redact)
        const unit = add({
          turn: turnOf(), ...(entryId !== undefined ? { entryId, callEntryId: entryId } : {}), role: 'tool', toolName: name, pending: true,
          text: args !== '' ? `${name} ${args}` : name,
        })
        if (callId !== undefined) openToolCalls.set(callId, unit)
      }
      flush()
      if (!endsOnCall) closeRun() // a real final reply closes the run
    }
  }
  units.forEach((u, i) => { u.index = i })

  // Pending state: calls still open at the very end (parallel calls, with or without tool evidence, across
  // in-place steers), else the latest input without a final reply. Published background replies answer their own turns.
  const unanswered = [...activeCalls.values()].at(-1)
  if (unanswered !== undefined) return { units, compactions, turns: turn, pending: { kind: 'pending_tool_call', toolName: unanswered } }
  const lastInput = units.findLast(isInputUnit)
  if (lastInput !== undefined && !units.slice(lastInput.index + 1).some((u) => u.role === 'assistant' && u.failed !== true && u.interim !== true && u.replySource === undefined)) {
    return { units, compactions, turns: turn, pending: { kind: 'unanswered_input', role: lastInput.role } }
  }
  return { units, compactions, turns: turn }
}

const gapMarkerText = (count: number): string => `[... ${count} message(s) omitted ...]`

/** Exact rendered size (headers + texts + omission markers + separators, 2 per part) — what `renderEvidenceTranscript` emits, +2. */
function renderedSize(units: ReadonlyArray<ConversationEvidenceUnit>, selected: ReadonlySet<number>, cost: (u: ConversationEvidenceUnit) => number, measure: (text: string) => number): number {
  let size = 0
  let expected = 0
  for (const idx of [...selected].sort((a, b) => a - b)) {
    if (idx > expected) size += measure(gapMarkerText(idx - expected)) + 2
    size += cost(units[idx]!)
    expected = idx + 1
  }
  if (expected < units.length) size += measure(gapMarkerText(units.length - expected)) + 2
  return size
}

/** A new input turn starts a block. In-place steers and late tool results stay in the current block. */
interface EvidenceBlock { start: number; end: number; dialogue: ConversationEvidenceUnit[]; tools: ConversationEvidenceUnit[] }

function buildBlocks(units: ReadonlyArray<ConversationEvidenceUnit>): EvidenceBlock[] {
  const blocks: EvidenceBlock[] = []
  let prevTurn = 0
  for (const u of units) {
    const last = blocks[blocks.length - 1]
    if (last === undefined || (isInputUnit(u) && u.turn > prevTurn)) blocks.push({ start: u.index, end: u.index, dialogue: [], tools: [] })
    const block = blocks[blocks.length - 1]!
    block.end = u.index
    ;(u.role === 'tool' ? block.tools : block.dialogue).push(u)
    prevTurn = Math.max(prevTurn, u.turn)
  }
  return blocks
}

/** A block is taken as its dialogue plus the most recent tool units that fit `toolAllowance` (older tools fold into one gap). */
function planBlock(block: EvidenceBlock, toolAllowance: number, cost: (u: ConversationEvidenceUnit) => number): { indices: number[]; cost: number } {
  let total = 0
  const indices: number[] = []
  for (const u of block.dialogue) { indices.push(u.index); total += cost(u) }
  let toolUsed = 0
  for (let i = block.tools.length - 1; i >= 0; i -= 1) {
    const u = block.tools[i]!
    const c = cost(u)
    if (toolUsed + c > toolAllowance) break
    indices.push(u.index)
    toolUsed += c
    total += c
  }
  return { indices, cost: total }
}

function rangeIndices(run: { start: number; end: number }): number[] {
  const out: number[] = []
  for (let idx = run.start; idx <= run.end; idx += 1) out.push(idx)
  return out
}

/** Maximal contiguous selected index ranges, ascending. */
function selectedRuns(selected: ReadonlySet<number>): Array<{ start: number; end: number }> {
  const runs: Array<{ start: number; end: number }> = []
  for (const idx of [...selected].sort((a, b) => a - b)) {
    const last = runs[runs.length - 1]
    if (last !== undefined && last.end + 1 === idx) last.end = idx
    else runs.push({ start: idx, end: idx })
  }
  return runs
}

/**
 * Trim until the rendered size fits: drop the middle run closest to the center of the window (never the head
 * or tail run), else give up tools before dialogue from the inner end of the head/tail runs; units in `keep`
 * (the latest input) are never dropped.
 */
function trimToRenderedBudget(
  units: ReadonlyArray<ConversationEvidenceUnit>, selected: Set<number>, budget: number, keep: ReadonlySet<number>,
  cost: (u: ConversationEvidenceUnit) => number, measure: (text: string) => number,
): void {
  const middle = units.length / 2
  const distance = (idx: number): number => Math.abs(idx - middle)
  while (selected.size > 1 && renderedSize(units, selected, cost, measure) > budget) {
    const runs = selectedRuns(selected)
    // A run holding a kept unit only releases its other units; a run made of kept units alone is never a victim.
    const inner = runs
      .filter((_, i) => i > 0 && i < runs.length - 1)
      .map((r) => ({ run: r, releasable: rangeIndices(r).filter((idx) => !keep.has(idx)) }))
      .filter((c) => c.releasable.length > 0)
    if (inner.length > 0) {
      const victim = inner.reduce((best, c) => (
        distance((c.run.start + c.run.end) / 2) - (c.run.end - c.run.start) * 1e-3 < distance((best.run.start + best.run.end) / 2) - (best.run.end - best.run.start) * 1e-3 ? c : best
      ))
      for (const idx of victim.releasable) selected.delete(idx)
      continue
    }
    // Inner candidates: head run's end and tail run's start; prefer a tool unit, then the one closest to the middle.
    const head = runs[0]!
    const tail = runs[runs.length - 1]!
    const pick = [...new Set([head.end, tail.start])]
      .filter((idx) => !keep.has(idx))
      .sort((a, b) => (units[a]!.role === 'tool' ? 0 : 1) - (units[b]!.role === 'tool' ? 0 : 1) || distance(a) - distance(b))[0]
    if (pick === undefined) break
    selected.delete(pick)
  }
}

export function selectConversationEvidence(options: SelectConversationEvidenceOptions): ConversationEvidenceSelection {
  const {
    entries, redact, maxTurns, includeToolEvidence = false,
    maxChars = CONVERSATION_EVIDENCE_DEFAULT_MAX_CHARS,
    unitMaxChars = DEFAULT_UNIT_MAX_CHARS, toolUnitMaxChars = DEFAULT_TOOL_UNIT_MAX_CHARS,
    measure = CONVERSATION_EVIDENCE_MEASURE_CHARS,
  } = options
  const budget = Math.max(MIN_BUDGET, Math.floor(maxChars))
  // Per-unit caps shrink with the budget so a small budget still yields head+tail+middle instead of one clipped unit.
  const unitCap = Math.max(200, Math.min(unitMaxChars, Math.floor(budget / 8)))
  const toolCap = Math.max(120, Math.min(toolUnitMaxChars, Math.floor(budget / 8)))

  const { units, compactions, turns, pending: pendingState } = extractEvidenceUnits({ entries, redact, includeToolEvidence, unitCap, toolCap, measure })
  // The budget is spent on what a consumer actually renders: canonical header + text + separators, plus the
  // omission markers between runs (see `renderedSize`); a small reserve keeps room for those markers.
  const cost = (u: ConversationEvidenceUnit): number => measure(formatEvidenceUnitHeader(u)) + measure(u.text) + 3
  const limit = budget - Math.min(GAP_RESERVE_MAX_CHARS, Math.floor(budget / 10))
  // Anchor `maxTurns` at the latest input turn: a late result of an older call can render last.
  const inWindow = (u: ConversationEvidenceUnit): boolean => maxTurns === undefined || u.turn > turns - Math.max(1, Math.floor(maxTurns))
  // Selection works per input turn (block): the latest block always survives (latest input first), tools
  // inside a block are bounded by a per-block allowance (most recent first, the rest fold into one gap), then
  // head / tail / middle blocks fill the budget. Omissions stay few explicit markers and the rendered selection
  // never exceeds `maxChars`.
  const blocks = buildBlocks(units.filter(inWindow))
  // Never below one full capped tool unit, so a block with verification evidence keeps its most recent result.
  const toolAllowance = Math.max(toolCap + 64, Math.floor(budget * BLOCK_TOOL_SHARE))
  const selected = new Set<number>()
  /** The latest input is reserved within its block. */
  const keep = new Set<number>()
  let used = 0
  const clipUnitTo = (u: ConversationEvidenceUnit, room: number): void => {
    u.text = clipMeasured(u.text, Math.max(1, room - cost(u) + measure(u.text)), measure, 0.6).text
    u.truncated = true
  }
  const latest = blocks[blocks.length - 1]
  if (latest !== undefined) {
    // Latest block, tail-first: the latest input unit is reserved (at most half the limit, clipped beyond that),
    // then units from the end while they fit — tools within the per-turn allowance, dialogue within the limit,
    // a real final reply is clipped into the remaining room, an interim announcement that does not fit stops the walk.
    const blockUnits = [...latest.dialogue, ...latest.tools].sort((a, b) => a.index - b.index)
    const latestInput = latest.dialogue.findLast(isInputUnit)
    if (latestInput !== undefined) {
      if (cost(latestInput) > Math.floor(limit / 2)) clipUnitTo(latestInput, Math.floor(limit / 2))
      selected.add(latestInput.index)
      keep.add(latestInput.index)
      used = cost(latestInput)
    }
    const finalReply = [...latest.dialogue].reverse().find((u) => u.role === 'assistant' && u.interim !== true && u.failed !== true)
    let toolUsed = 0
    for (let i = blockUnits.length - 1; i >= 0; i -= 1) {
      const u = blockUnits[i]!
      if (selected.has(u.index)) continue
      const c = cost(u)
      if (u.role === 'tool') {
        if (toolUsed + c <= toolAllowance && used + c <= limit) { selected.add(u.index); toolUsed += c; used += c }
        continue
      }
      if (used + c <= limit) { selected.add(u.index); used += c; continue }
      if (u === finalReply && limit - used >= MIN_UNIT_ROOM) { clipUnitTo(u, limit - used); selected.add(u.index); used += cost(u) }
      break
    }
    // A window that holds nothing but tool results must still yield its latest unit.
    if (selected.size === 0 && blockUnits.length > 0) {
      const lastUnit = blockUnits[blockUnits.length - 1]!
      if (cost(lastUnit) > limit) clipUnitTo(lastUnit, limit)
      selected.add(lastUnit.index)
      keep.add(lastUnit.index)
      used = cost(lastUnit)
    }
  }
  const takeBlock = (block: EvidenceBlock, ceiling: number): boolean => {
    if (block === latest) return false
    const plan = planBlock(block, toolAllowance, cost)
    if (used + plan.cost > ceiling) return false
    for (const idx of plan.indices) selected.add(idx)
    used += plan.cost
    return true
  }
  const headLimit = used + Math.floor(limit * HEAD_SHARE)
  for (let bi = 0; bi < blocks.length; bi += 1) if (!takeBlock(blocks[bi]!, headLimit)) break
  const tailLimit = used + Math.floor(limit * TAIL_SHARE)
  for (let bi = blocks.length - 2; bi >= 0; bi -= 1) if (!takeBlock(blocks[bi]!, tailLimit)) break
  const taken = new Set<number>()
  for (const b of blocks) if (b !== latest && b.dialogue.some((u) => selected.has(u.index))) taken.add(b.start)
  const rest = blocks.filter((b) => b !== latest && !taken.has(b.start))
  const mid = Math.floor(rest.length / 2)
  for (let off = 0; off <= rest.length; off += 1) {
    if (mid + off < rest.length) takeBlock(rest[mid + off]!, limit)
    if (off > 0 && mid - off >= 0) takeBlock(rest[mid - off]!, limit)
  }
  trimToRenderedBudget(units, selected, budget, keep, cost, measure)

  const gaps: ConversationEvidenceGap[] = []
  let expected = 0
  for (const idx of [...selected].sort((a, b) => a - b)) {
    if (idx > expected) gaps.push({ beforeIndex: idx, count: idx - expected })
    expected = idx + 1
  }
  if (expected < units.length) gaps.push({ beforeIndex: units.length, count: units.length - expected })

  return {
    units: units.filter((u) => selected.has(u.index)),
    gaps, totalUnits: units.length, omittedUnits: units.length - selected.size,
    chars: renderedSize(units, selected, cost, measure),
    compactions,
    ...(pendingState !== undefined ? { pending: pendingState } : {}),
  }
}
