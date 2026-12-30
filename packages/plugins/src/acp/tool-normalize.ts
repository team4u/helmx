/**
 * Pure ACP tool-call semantic normalization for Helmx's native timeline (`ToolExpandedBody` & `TurnTouchedFilesBar`).
 */
import { createHash } from 'node:crypto'
import {
  omitUndefined,
  assertBoundedPresentationMeta,
  MCP_META_TOOL_NAME, MCP_PRESENTATION_META_KEY, sanitizeMcpBaseToolName,
  isJsonObject,
  redactJsonValue,
  validateEditToolResult,
  type EditToolResult,
  type ExternalTurnToolStep,
  type ToolEditDiff,
} from '@helmx/protocol'
import {
  MAX_SPLIT_EDIT_FILES,
  buildSnippetEditDiffFromPairs,
  buildWholeFileEditDiff,
  extractUnifiedDiffTextsFromObject,
  parseBeginPatchFiles,
  parseCodexChangesFiles,
  parseUnifiedDiffByFile,
  type EditPair,
  type ResolvedFileEditDiff,
} from './edit-diff.js'

export interface AcpRawToolCallState {
  readonly toolCallId: string
  readonly title?: string
  readonly kind?: string
  readonly toolName?: string
  readonly status?: string
  readonly startedAt?: number
  readonly updatedAt?: number
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly content?: unknown
  readonly locations?: unknown
  readonly inputPreview?: string
  readonly outputPreview?: string
}

export type AcpNormalizedToolStep = ExternalTurnToolStep & {
  readonly isError: boolean
  readonly afterContentIndex: number
}

export interface NormalizeAcpToolCallOptions {
  readonly afterContentIndex: number
  readonly nodeId?: string
  readonly redact: (text: string) => string
}

const MAX_RESULT_TEXT_CHARS = 16_384
const MAX_INPUT_STRING_CHARS = 16_384
// Allow one 128 KiB source plus its action envelope. The sessionDoc still enforces its serialized byte budget.
const MAX_RECEIPTED_INPUT_BYTES = (128 + 4) * 1024
const MAX_INPUT_ARRAY_ITEMS = 64
const MAX_INPUT_OBJECT_KEYS = 48
const MAX_INPUT_DEPTH = 6

const BASH_TOOL_NAMES = new Set(['bash', 'execute', 'shell', 'run_command', 'run_terminal_cmd', 'run_shell_command', 'terminal', 'exec_command'])
const READ_TOOL_NAMES = new Set(['read', 'read_file', 'view_file', 'read_text_file', 'cat'])
const WRITE_TOOL_NAMES = new Set(['write', 'write_file', 'write_to_file', 'create_file', 'write_text_file'])
const EDIT_TOOL_NAMES = new Set(['edit', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'str_replace', 'str_replace_editor', 'apply_patch', 'patch_file'])
const RUNNING_STATUSES = new Set(['', 'pending', 'running', 'in_progress', 'working'])
const ERROR_STATUSES = new Set(['failed', 'error', 'rejected', 'denied', 'aborted', 'cancelled', 'canceled'])

const OLD_TEXT_KEYS = ['oldText', 'old_text', 'old_string', 'oldString', 'Target', 'TargetContent'] as const
const NEW_TEXT_KEYS = ['newText', 'new_text', 'new_string', 'newString', 'Replacement', 'ReplacementContent'] as const
const START_LINE_KEYS = ['StartLine', 'startLine', 'start_line', 'line'] as const
const PATH_KEYS = ['path', 'Path', 'file_path', 'filePath', 'filepath', 'TargetFile', 'AbsolutePath', 'file', 'filename'] as const
const SKIP_EDIT_INPUT_KEYS = new Set(['path', 'Path', 'file_path', 'filePath', 'filepath', 'TargetFile'])
const CONTENT_KEYS = ['content', 'Content', 'CodeContent', 'file_text', 'text'] as const

const IDENTIFIER_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:/-]{0,79}$/
const TITLE_PREFIX_TOOL_RE = /^([A-Za-z][A-Za-z0-9_.-]{1,63})\s*(?::|\()/
const BASH_EXIT_HEADER_RE = /^Command exited with code (-?\d+)\.(?:\r?\n\r?\nCommand output:\r?\n([\s\S]*)|\r?\n([\s\S]*)|$)/
const EXIT_CODE_PREFIX_RE = /^Exit code:\s*(-?\d+)(?:\r?\n([\s\S]*)|$)/i

const clampString = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars - 3)}...`

const safeStringify = (value: unknown, pretty = false): string => {
  try {
    return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function readProp<T>(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
  check: (v: unknown) => v is T,
): T | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (check(val)) return val
  }
  return undefined
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v !== ''
const isStr = (v: unknown): v is string => typeof v === 'string'
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)

const readString = (obj: Record<string, unknown> | undefined, ...keys: string[]) => readProp(obj, keys, isNonEmptyStr)
const readPositiveInt = (obj: Record<string, unknown> | undefined, ...keys: string[]) => readProp(obj, keys, isPosInt)
const readSafeInt = (obj: Record<string, unknown> | undefined, ...keys: string[]) => readProp(obj, keys, isSafeInt)

/** Safely parse a JSON object/array string without throwing or double-stringifying. */
export function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (trimmed === '' || (trimmed[0] !== '{' && trimmed[0] !== '[')) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

function boundJsonValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (value === undefined) return undefined
  if (depth >= MAX_INPUT_DEPTH) return clampString(safeStringify(value), 512)
  if (Array.isArray(value)) {
    return value.slice(0, MAX_INPUT_ARRAY_ITEMS).map((item) => (item === undefined ? null : boundJsonValue(item, depth + 1)))
  }
  if (isJsonObject(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value).slice(0, MAX_INPUT_OBJECT_KEYS)) {
      if (v !== undefined) out[k] = boundJsonValue(v, depth + 1)
    }
    return out
  }
  return clampString(String(value), 512)
}

function redactAndBoundValue(value: unknown, redact: (s: string) => string, maxChars = MAX_INPUT_STRING_CHARS): unknown {
  if (value === undefined) return undefined
  const bounded = boundJsonValue(value)
  const boundedRedact = (s: string) => clampString(redact(s), maxChars)
  try {
    return redactJsonValue(bounded, boundedRedact, { stripUndefined: 'plain' })
  } catch {
    return clampString(redact(safeStringify(bounded)), 512)
  }
}

/** An input-bound receipt opts into atomic retention instead of a display preview. */
export function inputReceiptHash(text: string | undefined): string | undefined {
  if (!text || text.length > MAX_RESULT_TEXT_CHARS || !text.includes('inputSha256')) return undefined
  const result = parseMaybeJson(text)
  if (!isJsonObject(result) || result.accepted !== true) return undefined
  return typeof result.inputSha256 === 'string' && /^[0-9a-f]{64}$/.test(result.inputSha256) ? result.inputSha256 : undefined
}

export function unavailableInput(input: unknown) {
  const actionId = isJsonObject(input) ? input.actionId : undefined
  return { _truncated: true, ...(typeof actionId === 'string' && actionId.length <= 256 ? { actionId } : {}) }
}

function receiptedInput(raw: unknown, redact: (s: string) => string, expected: string) {
  let remaining = MAX_RECEIPTED_INPUT_BYTES
  const args = redactAndBoundValue(raw, text => {
    const safe = redact(text)
    remaining -= Buffer.byteLength(safe)
    return safe
  }, MAX_RECEIPTED_INPUT_BYTES)
  if (!isJsonObject(args) || args._truncated === true || remaining < 0) return unavailableInput(args)
  const input = 'input' in args ? args.input : args
  if (!isJsonObject(input) || input._truncated === true) return unavailableInput(args)
  // The receipt covers action arguments, independent of the order used by the MCP transport.
  const ordered = Object.fromEntries(Object.keys(input).sort().map(key => [key, input[key]]))
  if (createHash('sha256').update(JSON.stringify(ordered)).digest('hex') !== expected) return unavailableInput(args)
  return args
}

interface ExtractedDiffBlock {
  path?: string
  oldText: string
  newText: string
}

interface TextEnvelope {
  text?: string
  exitCode?: number
  timedOut?: boolean
}

interface ExtractedOutputEnvelope extends TextEnvelope {
  diffs: ExtractedDiffBlock[]
  unifiedDiffs: string[]
}

const mergeEnvelope = (
  text: string | undefined,
  exitCode: number | undefined,
  timedOut: boolean | undefined,
  nested?: TextEnvelope,
): TextEnvelope => {
  const ec = exitCode ?? nested?.exitCode
  const to = timedOut || nested?.timedOut || undefined
  return {
    ...(text !== undefined ? { text } : {}),
    ...(ec !== undefined ? { exitCode: ec } : {}),
    ...(to ? { timedOut: true } : {}),
  }
}

function unwrapTextOrJsonString(raw: string, depth = 0): { text: string; exitCode?: number; timedOut?: boolean } {
  if (depth >= 2) return { text: raw }
  const parsed = parseMaybeJson(raw)
  if (parsed === raw || !isJsonObject(parsed)) return { text: raw }
  const extracted = extractFromObjectEnvelope(parsed, depth + 1)
  return extracted !== undefined ? { ...extracted, text: extracted.text ?? '' } : { text: raw }
}

function extractFromObjectEnvelope(obj: Record<string, unknown>, depth = 0): TextEnvelope | undefined {
  const exitCode =
    readSafeInt(obj, 'exitCode', 'exit_code', 'exitStatus', 'exit_status') ??
    ('output' in obj || 'stdout' in obj || 'stderr' in obj ? readSafeInt(obj, 'code') : undefined)
  const timedOut = obj['timedOut'] === true || obj['timed_out'] === true ? true : undefined
  const unwrapStr = (key: string): TextEnvelope | undefined => {
    const val = obj[key]
    if (typeof val !== 'string') return undefined
    const nested = unwrapTextOrJsonString(val, depth)
    return mergeEnvelope(nested.text, exitCode, timedOut, nested)
  }

  const fromOutput = unwrapStr('output')
  if (fromOutput) return fromOutput

  if (typeof obj['stdout'] === 'string' || typeof obj['stderr'] === 'string') {
    const parts = [obj['stdout'], obj['stderr']].filter(isNonEmptyStr)
    return mergeEnvelope(parts.length > 0 ? parts.join('\n') : undefined, exitCode, timedOut)
  }

  const fromContent = unwrapStr('content')
  if (fromContent) return fromContent

  if (Array.isArray(obj['content'])) {
    const fromBlocks = extractFromContentBlocks(obj['content'], depth)
    if (fromBlocks.text !== undefined || exitCode !== undefined || timedOut) {
      return mergeEnvelope(fromBlocks.text, exitCode, timedOut, fromBlocks)
    }
  }

  for (const key of ['text', 'result'] as const) {
    const res = unwrapStr(key)
    if (res) return res
  }
  if (typeof obj['error'] === 'string') return mergeEnvelope(obj['error'], exitCode, timedOut)
  if (typeof obj['message'] === 'string' && Object.keys(obj).length <= 3) {
    return mergeEnvelope(obj['message'], exitCode, timedOut)
  }
  return exitCode !== undefined || timedOut ? mergeEnvelope(undefined, exitCode, timedOut) : undefined
}

function extractFromContentBlocks(raw: unknown, depth = 0): ExtractedOutputEnvelope {
  const diffs: ExtractedDiffBlock[] = []
  if (!Array.isArray(raw)) return { diffs, unifiedDiffs: [] }

  const texts: string[] = []
  let exitCode: number | undefined
  let timedOut: boolean | undefined
  const pushText = (rawText: string) => {
    const u = unwrapTextOrJsonString(rawText, depth)
    if (u.text !== '') texts.push(u.text)
    exitCode ??= u.exitCode
    if (u.timedOut) timedOut = true
  }

  for (const item of raw) {
    if (typeof item === 'string') {
      pushText(item)
      continue
    }
    if (!isJsonObject(item)) continue
    const blockType = typeof item['type'] === 'string' ? item['type'] : ''
    if (blockType === 'diff') {
      const oldText = typeof item['oldText'] === 'string' ? item['oldText'] : ''
      const newText = typeof item['newText'] === 'string' ? item['newText'] : ''
      const path = readString(item, 'path', 'filePath', 'file_path')
      if (oldText !== '' || newText !== '') diffs.push({ ...(path !== undefined ? { path } : {}), oldText, newText })
    } else if (blockType === 'text' && typeof item['text'] === 'string') {
      pushText(item['text'])
    } else if (blockType === 'content' && isJsonObject(item['content'])) {
      const inner = item['content']
      if (inner['type'] === 'text' && typeof inner['text'] === 'string') pushText(inner['text'])
    }
  }

  return {
    ...mergeEnvelope(texts.length > 0 ? texts.join('\n') : undefined, exitCode, timedOut),
    diffs,
    unifiedDiffs: [],
  }
}

/** Unwrap ACP `rawOutput` / `content` / `outputPreview` into clean plain text plus optional exitCode / diff blocks. */
export function unwrapAcpToolOutput(
  rawOutput: unknown,
  content: unknown,
  fallbackPreview?: string,
): ExtractedOutputEnvelope {
  const fromContent = extractFromContentBlocks(content)
  let { text, exitCode, timedOut } = fromContent
  const diffs = [...fromContent.diffs]
  const unifiedDiffs = [...fromContent.unifiedDiffs]
  const absorb = (env: TextEnvelope) => {
    // The displayed summary may omit the input receipt present in the raw MCP result.
    if (env.text !== undefined && (text === undefined || inputReceiptHash(env.text))) text = env.text
    exitCode ??= env.exitCode
    if (env.timedOut) timedOut = true
  }

  const source = rawOutput !== undefined ? rawOutput : text === undefined ? fallbackPreview : undefined
  if (source !== undefined && source !== null) {
    const parsed = parseMaybeJson(source)
    if (typeof parsed === 'string') {
      if (text === undefined && parsed !== '') text = parsed
    } else if (Array.isArray(parsed)) {
      const fromArr = extractFromContentBlocks(parsed)
      if (fromArr.diffs.length > 0) diffs.push(...fromArr.diffs)
      absorb(fromArr)
      if (text === undefined && parsed.length > 0 && fromArr.diffs.length === 0) text = safeStringify(parsed, true)
    } else if (isJsonObject(parsed)) {
      // Always harvest embedded unified diff / patch strings even when `output` is a short summary string.
      unifiedDiffs.push(...extractUnifiedDiffTextsFromObject(parsed))
      const env = extractFromObjectEnvelope(parsed)
      if (env !== undefined) absorb(env)
      else if ((text === undefined || parsed.inputSha256 !== undefined) && Object.keys(parsed).length > 0) absorb({ text: safeStringify(parsed, true) })
    } else if (text === undefined) {
      text = String(parsed)
    }
  }

  return { ...mergeEnvelope(text, exitCode, timedOut), diffs, unifiedDiffs }
}

export function extractBashExitHeader(text: string): { exitCode?: number; output?: string } {
  const m = BASH_EXIT_HEADER_RE.exec(text) ?? EXIT_CODE_PREFIX_RE.exec(text)
  if (!m) return { output: text }
  const code = Number(m[1])
  const body = m[2] ?? m[3]
  return {
    ...(Number.isSafeInteger(code) ? { exitCode: code } : {}),
    ...(body !== undefined && body !== '' ? { output: body } : {}),
  }
}

function extractLocationPathAndLine(locations: unknown): { path?: string; line?: number } {
  if (!Array.isArray(locations)) return {}
  for (const item of locations) {
    if (!isJsonObject(item)) continue
    const path = readString(item, 'path', 'filePath', 'file_path', 'uri')
    if (path !== undefined) {
      const line = readPositiveInt(item, 'line', 'startLine', 'start_line')
      return {
        path: path.startsWith('file://') ? path.slice('file://'.length) : path,
        ...(line !== undefined ? { line } : {}),
      }
    }
  }
  return {}
}

function extractCommandFromInput(inputObj: Record<string, unknown> | undefined): string | undefined {
  if (!inputObj) return undefined
  const direct = readString(inputObj, 'command', 'CommandLine', 'cmd', 'commandLine', 'script')
  if (direct !== undefined) return direct
  const rawArr = [inputObj['command'], inputObj['cmd'], inputObj['argv']].find(Array.isArray)
  if (rawArr && rawArr.length > 0 && rawArr.every(isStr)) {
    return rawArr.map((arg) => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')
  }
  return undefined
}

const extractPathFromInput = (inputObj: Record<string, unknown> | undefined, locPath: string | undefined) =>
  readProp(inputObj, PATH_KEYS, isNonEmptyStr) ?? locPath

function readEditPair(obj: Record<string, unknown>): EditPair | undefined {
  const oldText = readProp(obj, OLD_TEXT_KEYS, isStr)
  const newText = readProp(obj, NEW_TEXT_KEYS, isStr)
  if (oldText === undefined || newText === undefined) return undefined
  const startLine = readProp(obj, START_LINE_KEYS, isPosInt)
  return { oldText, newText, ...(startLine !== undefined ? { startLine } : {}) }
}

function extractInputEditPairs(inputObj: Record<string, unknown> | undefined): EditPair[] {
  if (!inputObj) return []
  const direct = readEditPair(inputObj)
  if (direct) return [direct]
  const rawEdits = parseMaybeJson(inputObj['edits'] ?? inputObj['Edits'] ?? inputObj['ReplacementChunks'])
  if (!Array.isArray(rawEdits)) return []
  const pairs: EditPair[] = []
  for (const item of rawEdits) {
    if (!isJsonObject(item)) continue
    const pair = readEditPair(item)
    if (pair) pairs.push(pair)
  }
  return pairs
}

function resolveEditFilesForCall(
  inputObj: Record<string, unknown> | undefined,
  envelope: ExtractedOutputEnvelope,
  fallbackPath: string | undefined,
  fallbackStartLine: number | undefined,
  inputPairs: readonly EditPair[],
  redact: (s: string) => string,
): ResolvedFileEditDiff[] {
  if (inputObj && Array.isArray(inputObj['changes'])) {
    const codexFiles = parseCodexChangesFiles(inputObj['changes'], redact)
    if (codexFiles.length > 0) return codexFiles
  }

  const beginPatchCandidates = [
    ...(inputObj ? ['patch', 'input', 'diff', 'text'].map((k) => inputObj[k]).filter(isStr) : []),
    ...envelope.unifiedDiffs,
    ...(envelope.text !== undefined ? [envelope.text] : []),
  ].filter((s) => s.includes('*** Begin Patch'))
  for (const rawPatch of beginPatchCandidates) {
    const parsed = parseBeginPatchFiles(rawPatch, redact)
    if (parsed.length > 0) return parsed
  }

  const unifiedCandidates = [
    ...envelope.unifiedDiffs,
    ...extractUnifiedDiffTextsFromObject(inputObj),
    ...(envelope.text?.includes('@@') ? [envelope.text] : []),
  ]
  for (const candidate of unifiedCandidates) {
    const parsed = parseUnifiedDiffByFile(candidate, fallbackPath, redact)
    if (parsed.length > 0) return parsed
  }

  if (envelope.diffs.length > 0) {
    const resolved: ResolvedFileEditDiff[] = []
    for (const block of envelope.diffs) {
      if (resolved.length >= MAX_SPLIT_EDIT_FILES) break
      const built = buildWholeFileEditDiff(block.oldText, block.newText, redact)
      if (!built) continue
      const path = block.path ?? fallbackPath
      resolved.push({ ...(path !== undefined ? { path } : {}), diff: built })
    }
    if (resolved.length > 0) return resolved
  }

  if (inputPairs.length > 0) {
    const built = buildSnippetEditDiffFromPairs(inputPairs, fallbackStartLine, redact)
    if (built) return [{ ...(fallbackPath !== undefined ? { path: fallbackPath } : {}), diff: built }]
  }

  return []
}

function normalizeStatus(rawStatus: string | undefined): { status: 'running' | 'done' | 'error'; isError: boolean } {
  const norm = rawStatus?.trim().toLowerCase() ?? ''
  if (RUNNING_STATUSES.has(norm)) return { status: 'running', isError: false }
  if (ERROR_STATUSES.has(norm)) return { status: 'error', isError: true }
  return { status: 'done', isError: false }
}

function classifyCanonicalTool(
  raw: AcpRawToolCallState,
  inputObj: Record<string, unknown> | undefined,
  diffs: readonly ExtractedDiffBlock[],
): 'bash' | 'read' | 'write' | 'edit' | 'other' {
  const kind = raw.kind?.trim().toLowerCase() ?? ''
  const explicitName = raw.toolName?.trim().toLowerCase() ?? ''
  const titleLower = raw.title?.trim().toLowerCase() ?? ''

  if (explicitName === 'read_artifact') return 'other'
  if (kind === 'execute' || BASH_TOOL_NAMES.has(explicitName) || BASH_TOOL_NAMES.has(titleLower)) return 'bash'
  if (kind === 'read' || READ_TOOL_NAMES.has(explicitName) || READ_TOOL_NAMES.has(titleLower)) return 'read'
  if (WRITE_TOOL_NAMES.has(explicitName) || WRITE_TOOL_NAMES.has(titleLower)) return 'write'
  if (EDIT_TOOL_NAMES.has(explicitName) || EDIT_TOOL_NAMES.has(titleLower) || diffs.length > 0) return 'edit'
  if (kind === 'edit') {
    const hasEditArgs =
      inputObj !== undefined &&
      (readProp(inputObj, OLD_TEXT_KEYS, isStr) !== undefined ||
        ['edits', 'Edits', 'ReplacementChunks', 'changes', 'patch', 'diff'].some((k) => k in inputObj))
    const hasWriteContent = inputObj !== undefined && readProp(inputObj, CONTENT_KEYS, isStr) !== undefined
    return hasWriteContent && !hasEditArgs ? 'write' : 'edit'
  }

  // Fallback heuristics only when kind is omitted or generic `'other'`.
  if (kind === '' || kind === 'other') {
    if (
      inputObj !== undefined &&
      (Array.isArray(inputObj['changes']) ||
        (typeof inputObj['patch'] === 'string' && inputObj['patch'].includes('*** Begin Patch')) ||
        (typeof inputObj['input'] === 'string' && inputObj['input'].includes('*** Begin Patch')))
    ) {
      return 'edit'
    }
    if (extractCommandFromInput(inputObj) !== undefined) return 'bash'
    if (inputObj !== undefined && extractPathFromInput(inputObj, undefined) !== undefined && readEditPair(inputObj) !== undefined) {
      return 'edit'
    }
  }
  return 'other'
}

function resolveGenericToolName(raw: AcpRawToolCallState, redact: (s: string) => string): string {
  const explicitName = raw.toolName?.trim()
  if (explicitName && explicitName.toLowerCase() !== 'other') return clampString(redact(explicitName), 80)
  const title = raw.title?.trim()
  if (title && title.toLowerCase() !== 'other') {
    if (IDENTIFIER_TOOL_NAME_RE.test(title)) return clampString(redact(title), 80)
    const prefixMatch = TITLE_PREFIX_TOOL_RE.exec(title)
    if (prefixMatch && prefixMatch[1]!.toLowerCase() !== 'other') return clampString(redact(prefixMatch[1]!), 80)
  }
  const kind = raw.kind?.trim()
  if (kind && kind.toLowerCase() !== 'other') return clampString(redact(kind), 80)
  if (title && title.toLowerCase() !== 'other') return clampString(redact(title), 64)
  return 'tool'
}

// Only accept the MCP side channel on the matching call. Display text can be truncated or controlled by a document.
function mcpPresentation(output: unknown, toolName: string, input: Record<string, unknown> | undefined, redact: (text: string) => string) {
  if (!isJsonObject(output) || output.isError || !isJsonObject(output._meta)) return
  const receipt = output._meta[MCP_PRESENTATION_META_KEY]
  if (!isJsonObject(receipt) || typeof receipt.actionId !== 'string' || !isJsonObject(receipt.details)) return
  const [pluginId, id, extra] = receipt.actionId.split('.')
  if (!pluginId || !id || extra !== undefined) return
  const name = toolName.replace(/^mcp__helmx__/, '')
  if (name === MCP_META_TOOL_NAME) {
    if (input?.actionId !== receipt.actionId || input.describe || input.discover) return
  } else if (name !== sanitizeMcpBaseToolName({ pluginId, id })) return
  return assertBoundedPresentationMeta(receipt.details, { redact, label: toolName })
}

function timingFields(
  raw: AcpRawToolCallState,
  status: 'running' | 'done' | 'error',
): { startedAt?: number; endedAt?: number; durationMs?: number } {
  const validTs = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
  const startedAt = validTs(raw.startedAt)
  if (status === 'running') return startedAt !== undefined ? { startedAt } : {}
  const endedAt = validTs(raw.updatedAt)
  const durationMs = startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt ? endedAt - startedAt : undefined
  return {
    ...omitUndefined({ startedAt, endedAt, durationMs }),
  }
}

function buildValidatedEditMeta(path: string, nodeId: string, diff: ToolEditDiff): Record<string, unknown> | undefined {
  const candidate: EditToolResult = { path, nodeId, replaced: true, diff }
  return validateEditToolResult(candidate).ok ? (candidate as unknown as Record<string, unknown>) : undefined
}

/**
 * Normalize a single ACP tool call into one or more native-aligned `AcpNormalizedToolStep` entries.
 * Multi-file edits split into one `edit` step per touched file (capped at `MAX_SPLIT_EDIT_FILES`) sharing `afterContentIndex`.
 */
export function normalizeAcpToolCallSteps(
  raw: AcpRawToolCallState,
  opts: NormalizeAcpToolCallOptions,
): AcpNormalizedToolStep[] {
  const { afterContentIndex, nodeId, redact } = opts
  const parsedInput = parseMaybeJson(raw.rawInput !== undefined ? raw.rawInput : raw.inputPreview)
  const inputObj = isJsonObject(parsedInput) ? parsedInput : undefined
  const loc = extractLocationPathAndLine(raw.locations)
  const envelope = unwrapAcpToolOutput(raw.rawOutput, raw.content, raw.outputPreview)
  let { status, isError } = normalizeStatus(raw.status)

  const category = classifyCanonicalTool(raw, inputObj, envelope.diffs)
  const redactedTitle = raw.title?.trim() ? clampString(redact(raw.title.trim()), 200) : undefined
  const clampResult = (t: string | undefined) =>
    t !== undefined && t !== '' ? clampString(redact(t), MAX_RESULT_TEXT_CHARS) : undefined

  const makeStep = (
    toolName: string,
    input: unknown,
    resultText: string | undefined,
    presentationMeta?: Record<string, unknown>,
    callId = raw.toolCallId,
  ): AcpNormalizedToolStep => ({
    callId,
    toolName,
    ...(input !== undefined && (!isJsonObject(input) || Object.keys(input).length > 0) ? { input } : {}),
    status,
    isError,
    ...(resultText !== undefined ? { resultText } : {}),
    ...(presentationMeta !== undefined && Object.keys(presentationMeta).length > 0 ? { presentationMeta } : {}),
    ...timingFields(raw, status),
    afterContentIndex,
  })

  if (category === 'bash') {
    const command = extractCommandFromInput(inputObj)
    const cwd = readString(inputObj, 'cwd', 'Cwd', 'workingDirectory', 'working_directory')
    const normalizedInput: Record<string, unknown> = {}
    if (command !== undefined) normalizedInput['command'] = clampString(redact(command), MAX_INPUT_STRING_CHARS)
    else if (redactedTitle !== undefined) normalizedInput['title'] = redactedTitle
    if (cwd !== undefined) normalizedInput['cwd'] = clampString(redact(cwd), 512)

    let { exitCode, text: resultText } = envelope
    if (resultText !== undefined) {
      const header = extractBashExitHeader(resultText)
      exitCode ??= header.exitCode
      resultText = header.output
    }
    if (status !== 'running' && exitCode !== undefined && exitCode !== 0) {
      status = 'error'
      isError = true
    }

    const presentationMeta: Record<string, unknown> = {}
    if (exitCode !== undefined) presentationMeta['exitCode'] = exitCode
    if (envelope.timedOut) presentationMeta['timedOut'] = true
    return [makeStep('bash', normalizedInput, clampResult(resultText), presentationMeta)]
  }

  const fileInput = (path: string | undefined): Record<string, unknown> => {
    if (path !== undefined) return { path }
    return redactedTitle === undefined ? {} : { title: redactedTitle }
  }
  const cleanPath = (path: string | undefined) => path === undefined ? undefined : clampString(redact(path), 1024)
  if (category === 'write' || category === 'read') {
    const path = cleanPath(extractPathFromInput(inputObj, loc.path))
    const normalizedInput = fileInput(path)
    const meta = path !== undefined && nodeId !== undefined ? { path, nodeId } : undefined
    if (category === 'write') {
      const content = readProp(inputObj, CONTENT_KEYS, isStr)
      if (content !== undefined) normalizedInput['content'] = clampString(redact(content), MAX_INPUT_STRING_CHARS)
      const written = status === 'done' && !isError && meta && content !== undefined
        ? { ...meta, bytesWritten: Buffer.byteLength(content, 'utf8') }
        : undefined
      return [makeStep('write', normalizedInput, clampResult(envelope.text), written)]
    }
    const offset = readPositiveInt(inputObj, 'offset', ...START_LINE_KEYS) ?? loc.line
    const endLine = readPositiveInt(inputObj, 'EndLine', 'endLine', 'end_line')
    const explicitLimit = readPositiveInt(inputObj, 'limit', 'Limit', 'maxLines', 'max_lines')
    const limit =
      explicitLimit ?? (offset !== undefined && endLine !== undefined && endLine >= offset ? endLine - offset + 1 : undefined)

    if (offset !== undefined) normalizedInput['offset'] = offset
    if (limit !== undefined) normalizedInput['limit'] = limit

    return [makeStep('read', normalizedInput, clampResult(envelope.text), meta)]
  }

  if (category === 'edit') {
    const diffPath = envelope.diffs.find((d) => d.path !== undefined)?.path
    const rawPath = extractPathFromInput(inputObj, diffPath ?? loc.path)
    const defaultPath = cleanPath(rawPath)
    const inputPairs = extractInputEditPairs(inputObj)
    const cleanResult = clampResult(envelope.text)

    const resolvedFiles =
      status === 'done' && !isError && nodeId !== undefined
        ? resolveEditFilesForCall(inputObj, envelope, rawPath, loc.line, inputPairs, redact)
        : []

    if (resolvedFiles.length > 1 && nodeId !== undefined) {
      const steps: AcpNormalizedToolStep[] = []
      for (let i = 0; i < resolvedFiles.length; i += 1) {
        const entry = resolvedFiles[i]!
        const stepPath = cleanPath(entry.path) ?? defaultPath
        if (stepPath === undefined) continue
        steps.push(
          makeStep(
            'edit',
            { path: stepPath },
            i === 0 ? cleanResult : undefined,
            buildValidatedEditMeta(stepPath, nodeId, entry.diff),
            `${raw.toolCallId}#${i}`,
          ),
        )
      }
      if (steps.length > 0) return steps
    }

    const singleFile = resolvedFiles[0]
    const resolvedPath = cleanPath(singleFile?.path) ?? defaultPath
    const presentationMeta =
      status === 'done' && !isError && resolvedPath !== undefined && nodeId !== undefined && singleFile !== undefined
        ? buildValidatedEditMeta(resolvedPath, nodeId, singleFile.diff)
        : undefined

    const normalizedInput = fileInput(resolvedPath)
    // Keep compact snippet pairs in `input` for pending/error previews; avoid bloating once `presentationMeta.diff` exists.
    const pairs = inputPairs.length === 0 && !presentationMeta && envelope.diffs.length === 1 ? envelope.diffs : inputPairs
    const preview = ({ oldText, newText }: EditPair) => ({
      oldText: clampString(redact(oldText), MAX_INPUT_STRING_CHARS),
      newText: clampString(redact(newText), MAX_INPUT_STRING_CHARS),
    })
    if (pairs.length === 1) Object.assign(normalizedInput, preview(pairs[0]!))
    else if (pairs.length > 1) normalizedInput['edits'] = pairs.slice(0, 20).map(preview)
    else if (!presentationMeta && inputObj) {
      for (const [k, v] of Object.entries(inputObj).slice(0, 12)) {
        if (!SKIP_EDIT_INPUT_KEYS.has(k) && v !== undefined) normalizedInput[k] = redactAndBoundValue(v, redact)
      }
    }

    return [makeStep('edit', normalizedInput, cleanResult, presentationMeta)]
  }

  // Generic / MCP / search / fetch tools
  const toolName = resolveGenericToolName(raw, redact)
  const resultText = clampResult(envelope.text)
  const expected = status === 'done' ? inputReceiptHash(resultText) : undefined
  if (expected) return [makeStep(toolName, receiptedInput(parsedInput, redact, expected), resultText)]

  let normalizedInput: unknown
  if (inputObj !== undefined && Object.keys(inputObj).length > 0) {
    normalizedInput = redactAndBoundValue(inputObj, redact)
  } else if (parsedInput !== undefined && parsedInput !== null && parsedInput !== '') {
    normalizedInput = redactAndBoundValue(parsedInput, redact)
  } else if (redactedTitle !== undefined && redactedTitle !== toolName) {
    normalizedInput = { title: redactedTitle }
  }
  let meta: Record<string, unknown> | undefined
  try {
    if (status === 'done') meta = mcpPresentation(raw.rawOutput, toolName, inputObj, redact)
  } catch (error) {
    // Invalid display data must not abort a turn whose action already completed.
    const reason = error instanceof Error ? error.message : String(error)
    return [makeStep(toolName, normalizedInput, clampResult(`[Invalid MCP presentation: ${reason}]\n${resultText ?? ''}`))]
  }
  return [makeStep(toolName, normalizedInput, resultText, meta)]
}
