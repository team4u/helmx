/**
 * Pure ACP tool-call semantic normalization for Helmx's native timeline (`ToolExpandedBody` & `TurnTouchedFilesBar`).
 *
 * Normalizes raw ACP `tool_call` / `tool_call_update` payloads into honest, native-aligned tool steps:
 * - Safely parses JSON string `rawInput` / `rawOutput` without double-stringifying;
 * - Unwraps common JSON output envelopes (`{"output":"..."}`, `{"content":"..."}`, ACP content block arrays)
 *   into clean plain-text `resultText`;
 * - Maps `execute` -> `bash` (with `{ command }` + honest `presentationMeta.exitCode`),
 *   `read` -> `read` (with `{ path, offset? }`),
 *   file write -> `write` (with `{ path, content }` + `bytesWritten`),
 *   file edit -> `edit` (with `{ path, oldText/newText | edits }` + validated `ToolEditDiff` when diff data exists),
 *   and MCP/other tools -> clean explicit tool name + structured object input + unwrapped output;
 * - Strictly redacts all string values and bounds payload sizes without fabricating missing fields.
 */
import {
  TOOL_DIFF_MAX_ROW_CHARS,
  TOOL_DIFF_MAX_ROWS,
  TOOL_DIFF_MAX_TEXT_CHARS,
  isJsonObject,
  validateEditToolResult,
  type EditToolResult,
  type ExternalTurnToolStep,
  type ToolDiffRow,
  type ToolEditDiff,
} from '@helmx/protocol'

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
const MAX_INPUT_ARRAY_ITEMS = 64
const MAX_INPUT_OBJECT_KEYS = 48
const MAX_INPUT_DEPTH = 6
const MAX_LCS_CELLS = 120_000

const BASH_TOOL_NAMES = new Set([
  'bash',
  'execute',
  'shell',
  'run_command',
  'run_terminal_cmd',
  'run_shell_command',
  'terminal',
  'exec_command',
])
const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'read_text_file',
  'cat',
])
const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'write_to_file',
  'create_file',
  'write_text_file',
])
const EDIT_TOOL_NAMES = new Set([
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'str_replace',
  'str_replace_editor',
  'apply_patch',
  'patch_file',
])

const IDENTIFIER_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:/-]{0,79}$/
const TITLE_PREFIX_TOOL_RE = /^([A-Za-z][A-Za-z0-9_.-]{1,63})\s*(?::|\()/
const BASH_EXIT_HEADER_RE = /^Command exited with code (-?\d+)\.(?:\r?\n\r?\nCommand output:\r?\n([\s\S]*)|\r?\n([\s\S]*)|$)/
const EXIT_CODE_PREFIX_RE = /^Exit code:\s*(-?\d+)(?:\r?\n([\s\S]*)|$)/i
const UNIFIED_HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

function clampString(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 3)}...`
}

function readString(obj: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val !== '') return val
  }
  return undefined
}

function readRawString(obj: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string') return val
  }
  return undefined
}

function readPositiveInt(obj: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isSafeInteger(val) && val > 0) return val
  }
  return undefined
}

function readSafeInt(obj: Record<string, unknown> | undefined, ...keys: string[]): number | undefined {
  if (!obj) return undefined
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isSafeInteger(val)) return val
  }
  return undefined
}

/**
 * Safely parse a JSON object/array string without throwing or double-stringifying.
 */
export function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (trimmed === '') return value
  const first = trimmed[0]
  if (first !== '{' && first !== '[') return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

function redactAndBoundValue(value: unknown, redact: (s: string) => string, depth = 0): unknown {
  if (typeof value === 'string') {
    return clampString(redact(value), MAX_INPUT_STRING_CHARS)
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value
  }
  if (value === undefined) return undefined
  if (depth >= MAX_INPUT_DEPTH) {
    try {
      return clampString(redact(JSON.stringify(value)), 512)
    } catch {
      return clampString(redact(String(value)), 512)
    }
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_INPUT_ARRAY_ITEMS).map((item) => redactAndBoundValue(item, redact, depth + 1))
  }
  if (isJsonObject(value)) {
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value).slice(0, MAX_INPUT_OBJECT_KEYS)
    for (const [k, v] of entries) {
      if (v === undefined) continue
      out[k] = redactAndBoundValue(v, redact, depth + 1)
    }
    return out
  }
  return clampString(redact(String(value)), 512)
}

interface ExtractedDiffBlock {
  path?: string
  oldText: string
  newText: string
}

interface ExtractedOutputEnvelope {
  text?: string
  exitCode?: number
  timedOut?: boolean
  diffs: ExtractedDiffBlock[]
}

function unwrapTextOrJsonString(raw: string, depth = 0): { text: string; exitCode?: number; timedOut?: boolean } {
  if (depth >= 2) return { text: raw }
  const parsed = parseMaybeJson(raw)
  if (parsed === raw || !isJsonObject(parsed)) {
    return { text: raw }
  }
  const extracted = extractFromObjectEnvelope(parsed, depth + 1)
  if (extracted !== undefined) return { ...extracted, text: extracted.text ?? '' }
  return { text: raw }
}

function extractFromObjectEnvelope(
  obj: Record<string, unknown>,
  depth = 0,
): { text?: string; exitCode?: number; timedOut?: boolean } | undefined {
  const exitCode =
    readSafeInt(obj, 'exitCode', 'exit_code', 'exitStatus', 'exit_status') ??
    (('output' in obj || 'stdout' in obj || 'stderr' in obj) ? readSafeInt(obj, 'code') : undefined)
  const timedOut = obj['timedOut'] === true || obj['timed_out'] === true ? true : undefined

  if (typeof obj['output'] === 'string') {
    const nested = unwrapTextOrJsonString(obj['output'], depth)
    return {
      text: nested.text,
      ...(exitCode !== undefined ? { exitCode } : nested.exitCode !== undefined ? { exitCode: nested.exitCode } : {}),
      ...(timedOut ? { timedOut } : nested.timedOut ? { timedOut: nested.timedOut } : {}),
    }
  }
  if (typeof obj['stdout'] === 'string' || typeof obj['stderr'] === 'string') {
    const parts: string[] = []
    if (typeof obj['stdout'] === 'string' && obj['stdout'] !== '') parts.push(obj['stdout'])
    if (typeof obj['stderr'] === 'string' && obj['stderr'] !== '') parts.push(obj['stderr'])
    return {
      ...(parts.length > 0 ? { text: parts.join('\n') } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(timedOut ? { timedOut } : {}),
    }
  }
  if (typeof obj['content'] === 'string') {
    const nested = unwrapTextOrJsonString(obj['content'], depth)
    return {
      text: nested.text,
      ...(exitCode !== undefined ? { exitCode } : nested.exitCode !== undefined ? { exitCode: nested.exitCode } : {}),
      ...(timedOut ? { timedOut } : nested.timedOut ? { timedOut: nested.timedOut } : {}),
    }
  }
  if (Array.isArray(obj['content'])) {
    const fromBlocks = extractFromContentBlocks(obj['content'], depth)
    if (fromBlocks.text !== undefined || exitCode !== undefined || timedOut) {
      return {
        ...(fromBlocks.text !== undefined ? { text: fromBlocks.text } : {}),
        ...(exitCode !== undefined ? { exitCode } : fromBlocks.exitCode !== undefined ? { exitCode: fromBlocks.exitCode } : {}),
        ...(timedOut ? { timedOut } : fromBlocks.timedOut ? { timedOut: fromBlocks.timedOut } : {}),
      }
    }
  }
  if (typeof obj['text'] === 'string') {
    const nested = unwrapTextOrJsonString(obj['text'], depth)
    return {
      text: nested.text,
      ...(exitCode !== undefined ? { exitCode } : nested.exitCode !== undefined ? { exitCode: nested.exitCode } : {}),
      ...(timedOut ? { timedOut } : nested.timedOut ? { timedOut: nested.timedOut } : {}),
    }
  }
  if (typeof obj['result'] === 'string') {
    const nested = unwrapTextOrJsonString(obj['result'], depth)
    return {
      text: nested.text,
      ...(exitCode !== undefined ? { exitCode } : nested.exitCode !== undefined ? { exitCode: nested.exitCode } : {}),
      ...(timedOut ? { timedOut } : nested.timedOut ? { timedOut: nested.timedOut } : {}),
    }
  }
  if (typeof obj['error'] === 'string') {
    return {
      text: obj['error'],
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(timedOut ? { timedOut } : {}),
    }
  }
  if (typeof obj['message'] === 'string' && Object.keys(obj).length <= 3) {
    return {
      text: obj['message'],
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(timedOut ? { timedOut } : {}),
    }
  }
  if (exitCode !== undefined || timedOut) {
    return {
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(timedOut ? { timedOut } : {}),
    }
  }
  return undefined
}

function extractFromContentBlocks(raw: unknown, depth = 0): ExtractedOutputEnvelope {
  const diffs: ExtractedDiffBlock[] = []
  if (!Array.isArray(raw)) return { diffs }

  const texts: string[] = []
  let exitCode: number | undefined
  let timedOut: boolean | undefined

  for (const item of raw) {
    if (typeof item === 'string') {
      const unwrapped = unwrapTextOrJsonString(item, depth)
      if (unwrapped.text !== '') texts.push(unwrapped.text)
      if (exitCode === undefined && unwrapped.exitCode !== undefined) exitCode = unwrapped.exitCode
      if (!timedOut && unwrapped.timedOut) timedOut = true
      continue
    }
    if (!isJsonObject(item)) continue
    const blockType = typeof item['type'] === 'string' ? item['type'] : ''
    if (blockType === 'diff') {
      const oldText = typeof item['oldText'] === 'string' ? item['oldText'] : ''
      const newText = typeof item['newText'] === 'string' ? item['newText'] : ''
      const path = readString(item, 'path', 'filePath', 'file_path')
      if (oldText !== '' || newText !== '') {
        diffs.push({ ...(path !== undefined ? { path } : {}), oldText, newText })
      }
      continue
    }
    if (blockType === 'text' && typeof item['text'] === 'string') {
      const unwrapped = unwrapTextOrJsonString(item['text'], depth)
      if (unwrapped.text !== '') texts.push(unwrapped.text)
      if (exitCode === undefined && unwrapped.exitCode !== undefined) exitCode = unwrapped.exitCode
      if (!timedOut && unwrapped.timedOut) timedOut = true
      continue
    }
    if (blockType === 'content' && isJsonObject(item['content'])) {
      const inner = item['content']
      if (inner['type'] === 'text' && typeof inner['text'] === 'string') {
        const unwrapped = unwrapTextOrJsonString(inner['text'], depth)
        if (unwrapped.text !== '') texts.push(unwrapped.text)
        if (exitCode === undefined && unwrapped.exitCode !== undefined) exitCode = unwrapped.exitCode
        if (!timedOut && unwrapped.timedOut) timedOut = true
      }
      continue
    }
  }

  return {
    ...(texts.length > 0 ? { text: texts.join('\n') } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(timedOut ? { timedOut } : {}),
    diffs,
  }
}

/**
 * Unwrap ACP `rawOutput` / `content` / `outputPreview` into clean plain text plus optional exitCode / diff blocks.
 */
export function unwrapAcpToolOutput(
  rawOutput: unknown,
  content: unknown,
  fallbackPreview?: string,
): ExtractedOutputEnvelope {
  const fromContent = extractFromContentBlocks(content)
  let text = fromContent.text
  let exitCode = fromContent.exitCode
  let timedOut = fromContent.timedOut
  const diffs = [...fromContent.diffs]

  const source = rawOutput !== undefined ? rawOutput : text === undefined ? fallbackPreview : undefined
  if (source !== undefined && source !== null) {
    const parsed = parseMaybeJson(source)
    if (typeof parsed === 'string') {
      if (text === undefined && parsed !== '') {
        text = parsed
      }
    } else if (Array.isArray(parsed)) {
      const fromArr = extractFromContentBlocks(parsed)
      if (fromArr.diffs.length > 0) diffs.push(...fromArr.diffs)
      if (text === undefined && fromArr.text !== undefined) text = fromArr.text
      else if (text === undefined && parsed.length > 0 && fromArr.diffs.length === 0) {
        try {
          text = JSON.stringify(parsed, null, 2)
        } catch {
          text = String(parsed)
        }
      }
      if (exitCode === undefined && fromArr.exitCode !== undefined) exitCode = fromArr.exitCode
      if (!timedOut && fromArr.timedOut) timedOut = true
    } else if (isJsonObject(parsed)) {
      const env = extractFromObjectEnvelope(parsed)
      if (env !== undefined) {
        if (text === undefined && env.text !== undefined) text = env.text
        if (exitCode === undefined && env.exitCode !== undefined) exitCode = env.exitCode
        if (!timedOut && env.timedOut) timedOut = true
      } else if (text === undefined && Object.keys(parsed).length > 0) {
        try {
          text = JSON.stringify(parsed, null, 2)
        } catch {
          text = String(parsed)
        }
      }
    } else if (text === undefined) {
      text = String(parsed)
    }
  }

  return {
    ...(text !== undefined ? { text } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(timedOut ? { timedOut } : {}),
    diffs,
  }
}

export function extractBashExitHeader(text: string): { exitCode?: number; output?: string } {
  const m1 = BASH_EXIT_HEADER_RE.exec(text)
  if (m1) {
    const code = Number(m1[1])
    const body = m1[2] ?? m1[3]
    return {
      ...(Number.isSafeInteger(code) ? { exitCode: code } : {}),
      ...(body !== undefined && body !== '' ? { output: body } : {}),
    }
  }
  const m2 = EXIT_CODE_PREFIX_RE.exec(text)
  if (m2) {
    const code = Number(m2[1])
    const body = m2[2]
    return {
      ...(Number.isSafeInteger(code) ? { exitCode: code } : {}),
      ...(body !== undefined && body !== '' ? { output: body } : {}),
    }
  }
  return { output: text }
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
  const rawArr = Array.isArray(inputObj['command'])
    ? inputObj['command']
    : Array.isArray(inputObj['cmd'])
      ? inputObj['cmd']
      : Array.isArray(inputObj['argv'])
        ? inputObj['argv']
        : undefined
  if (rawArr && rawArr.every((v): v is string => typeof v === 'string') && rawArr.length > 0) {
    return rawArr.map((arg) => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')
  }
  return undefined
}

function extractPathFromInput(
  inputObj: Record<string, unknown> | undefined,
  locPath: string | undefined,
): string | undefined {
  return (
    readString(
      inputObj,
      'path',
      'Path',
      'file_path',
      'filePath',
      'TargetFile',
      'AbsolutePath',
      'file',
      'filename',
    ) ?? locPath
  )
}

interface EditPair {
  oldText: string
  newText: string
  startLine?: number
}

function extractEditPairs(
  inputObj: Record<string, unknown> | undefined,
  diffs: readonly ExtractedDiffBlock[],
): EditPair[] {
  if (diffs.length > 0) {
    return diffs.map((d) => ({ oldText: d.oldText, newText: d.newText }))
  }
  if (!inputObj) return []

  const directOld = readRawString(inputObj, 'oldText', 'old_text', 'old_string', 'oldString', 'Target', 'TargetContent')
  const directNew = readRawString(inputObj, 'newText', 'new_text', 'new_string', 'newString', 'Replacement', 'ReplacementContent')
  if (directOld !== undefined && directNew !== undefined) {
    const startLine = readPositiveInt(inputObj, 'StartLine', 'startLine', 'start_line', 'line')
    return [{ oldText: directOld, newText: directNew, ...(startLine !== undefined ? { startLine } : {}) }]
  }

  const rawEdits = parseMaybeJson(inputObj['edits'] ?? inputObj['Edits'] ?? inputObj['ReplacementChunks'])
  if (Array.isArray(rawEdits)) {
    const pairs: EditPair[] = []
    for (const item of rawEdits) {
      if (!isJsonObject(item)) continue
      const oldText = readRawString(item, 'oldText', 'old_text', 'old_string', 'oldString', 'Target', 'TargetContent')
      const newText = readRawString(item, 'newText', 'new_text', 'new_string', 'newString', 'Replacement', 'ReplacementContent')
      if (oldText !== undefined && newText !== undefined) {
        const startLine = readPositiveInt(item, 'StartLine', 'startLine', 'start_line', 'line')
        pairs.push({ oldText, newText, ...(startLine !== undefined ? { startLine } : {}) })
      }
    }
    return pairs
  }

  return []
}

function splitContentLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.endsWith('\r')) lines[i] = lines[i]!.slice(0, -1)
  }
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function parseUnifiedDiff(diffText: string, redact: (s: string) => string): ToolEditDiff | undefined {
  const lines = diffText.split(/\r?\n/)
  const rows: ToolDiffRow[] = []
  let addedLines = 0
  let removedLines = 0
  let firstChangedLine: number | undefined
  let truncated = false
  let textChars = 0
  let inHunk = false
  let oldLine = 1
  let newLine = 1

  const pushRow = (row: ToolDiffRow): void => {
    if (rows.length >= TOOL_DIFF_MAX_ROWS || textChars + row.text.length > TOOL_DIFF_MAX_TEXT_CHARS) {
      truncated = true
      return
    }
    rows.push(row)
    textChars += row.text.length
  }

  for (const rawLine of lines) {
    const hunk = UNIFIED_HUNK_RE.exec(rawLine)
    if (hunk) {
      inHunk = true
      oldLine = Math.max(1, Number(hunk[1]))
      newLine = Math.max(1, Number(hunk[2]))
      continue
    }
    if (!inHunk) continue
    if (rawLine.startsWith('diff --git ') || rawLine.startsWith('--- ') || rawLine.startsWith('+++ ')) {
      inHunk = false
      continue
    }
    if (rawLine.startsWith('\\ No newline')) continue
    const prefix = rawLine[0]
    if (prefix === '+') {
      const text = clampString(redact(rawLine.slice(1)), TOOL_DIFF_MAX_ROW_CHARS)
      addedLines += 1
      if (firstChangedLine === undefined) firstChangedLine = newLine
      pushRow({ kind: 'add', newLine, text })
      newLine += 1
    } else if (prefix === '-') {
      const text = clampString(redact(rawLine.slice(1)), TOOL_DIFF_MAX_ROW_CHARS)
      removedLines += 1
      if (firstChangedLine === undefined) firstChangedLine = newLine
      pushRow({ kind: 'remove', oldLine, text })
      oldLine += 1
    } else if (prefix === ' ') {
      const text = clampString(redact(rawLine.slice(1)), TOOL_DIFF_MAX_ROW_CHARS)
      pushRow({ kind: 'context', oldLine, newLine, text })
      oldLine += 1
      newLine += 1
    }
  }

  if (rows.length === 0 || firstChangedLine === undefined) return undefined
  return {
    rows,
    addedLines,
    removedLines,
    firstChangedLine,
    truncated,
  }
}

function diffLineArrays(
  oldLines: readonly string[],
  newLines: readonly string[],
): Array<{ kind: 'context' | 'remove' | 'add'; text: string }> {
  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const out: Array<{ kind: 'context' | 'remove' | 'add'; text: string }> = []
  for (let i = 0; i < prefix; i += 1) {
    out.push({ kind: 'context', text: oldLines[i]! })
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix)
  const midNew = newLines.slice(prefix, newLines.length - suffix)

  if (midOld.length * midNew.length <= MAX_LCS_CELLS && midOld.length > 0 && midNew.length > 0) {
    const m = midOld.length
    const n = midNew.length
    const dp = new Int32Array((m + 1) * (n + 1))
    const stride = n + 1
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)]! + 1
        } else {
          const down = dp[(i + 1) * stride + j]!
          const right = dp[i * stride + (j + 1)]!
          dp[i * stride + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        out.push({ kind: 'context', text: midOld[i]! })
        i += 1
        j += 1
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + (j + 1)]!) {
        out.push({ kind: 'remove', text: midOld[i]! })
        i += 1
      } else {
        out.push({ kind: 'add', text: midNew[j]! })
        j += 1
      }
    }
    while (i < m) {
      out.push({ kind: 'remove', text: midOld[i]! })
      i += 1
    }
    while (j < n) {
      out.push({ kind: 'add', text: midNew[j]! })
      j += 1
    }
  } else {
    for (const line of midOld) out.push({ kind: 'remove', text: line })
    for (const line of midNew) out.push({ kind: 'add', text: line })
  }

  for (let i = oldLines.length - suffix; i < oldLines.length; i += 1) {
    out.push({ kind: 'context', text: oldLines[i]! })
  }
  return out
}

function buildEditDiffFromPairs(
  pairs: readonly EditPair[],
  fallbackStartLine: number | undefined,
  redact: (s: string) => string,
): ToolEditDiff | undefined {
  if (pairs.length === 0) return undefined
  const rows: ToolDiffRow[] = []
  let addedLines = 0
  let removedLines = 0
  let firstChangedLine: number | undefined
  let truncated = false
  let textChars = 0

  const pushRow = (row: ToolDiffRow): void => {
    if (rows.length >= TOOL_DIFF_MAX_ROWS || textChars + row.text.length > TOOL_DIFF_MAX_TEXT_CHARS) {
      truncated = true
      return
    }
    rows.push(row)
    textChars += row.text.length
  }

  for (const pair of pairs) {
    if (pair.oldText === pair.newText) continue
    const oldLines = splitContentLines(pair.oldText)
    const newLines = splitContentLines(pair.newText)
    const ops = diffLineArrays(oldLines, newLines)
    let oldLine = pair.startLine ?? fallbackStartLine ?? 1
    let newLine = pair.startLine ?? fallbackStartLine ?? 1

    for (const op of ops) {
      const text = clampString(redact(op.text), TOOL_DIFF_MAX_ROW_CHARS)
      if (op.kind === 'context') {
        pushRow({ kind: 'context', oldLine, newLine, text })
        oldLine += 1
        newLine += 1
      } else if (op.kind === 'remove') {
        removedLines += 1
        if (firstChangedLine === undefined) firstChangedLine = newLine
        pushRow({ kind: 'remove', oldLine, text })
        oldLine += 1
      } else {
        addedLines += 1
        if (firstChangedLine === undefined) firstChangedLine = newLine
        pushRow({ kind: 'add', newLine, text })
        newLine += 1
      }
    }
  }

  if (rows.length === 0 || firstChangedLine === undefined) return undefined
  return {
    rows,
    addedLines,
    removedLines,
    firstChangedLine,
    truncated,
  }
}

function normalizeStatus(rawStatus: string | undefined): { status: 'running' | 'done' | 'error'; isError: boolean } {
  const norm = rawStatus?.trim().toLowerCase() ?? ''
  if (norm === '' || norm === 'pending' || norm === 'running' || norm === 'in_progress' || norm === 'working') {
    return { status: 'running', isError: false }
  }
  if (
    norm === 'failed' ||
    norm === 'error' ||
    norm === 'rejected' ||
    norm === 'denied' ||
    norm === 'aborted' ||
    norm === 'cancelled' ||
    norm === 'canceled'
  ) {
    return { status: 'error', isError: true }
  }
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

  if (kind === 'execute' || BASH_TOOL_NAMES.has(explicitName) || BASH_TOOL_NAMES.has(titleLower)) {
    return 'bash'
  }
  if (kind === 'read' || READ_TOOL_NAMES.has(explicitName) || READ_TOOL_NAMES.has(titleLower)) {
    return 'read'
  }
  if (WRITE_TOOL_NAMES.has(explicitName) || WRITE_TOOL_NAMES.has(titleLower)) {
    return 'write'
  }
  if (EDIT_TOOL_NAMES.has(explicitName) || EDIT_TOOL_NAMES.has(titleLower) || diffs.length > 0) {
    return 'edit'
  }
  if (kind === 'edit') {
    const hasEditArgs =
      inputObj !== undefined &&
      (readRawString(inputObj, 'oldText', 'old_text', 'old_string', 'oldString', 'Target', 'TargetContent') !== undefined ||
        'edits' in inputObj ||
        'Edits' in inputObj ||
        'ReplacementChunks' in inputObj ||
        'patch' in inputObj ||
        'diff' in inputObj)
    const hasWriteContent =
      inputObj !== undefined &&
      readRawString(inputObj, 'content', 'Content', 'CodeContent', 'file_text', 'text') !== undefined
    if (hasWriteContent && !hasEditArgs) return 'write'
    return 'edit'
  }

  // Fallback heuristics only when kind is omitted or generic `'other'`.
  if (kind === '' || kind === 'other') {
    if (extractCommandFromInput(inputObj) !== undefined) return 'bash'
    if (
      inputObj !== undefined &&
      extractPathFromInput(inputObj, undefined) !== undefined &&
      readRawString(inputObj, 'oldText', 'old_text', 'old_string', 'oldString', 'Target', 'TargetContent') !== undefined &&
      readRawString(inputObj, 'newText', 'new_text', 'new_string', 'newString', 'Replacement', 'ReplacementContent') !== undefined
    ) {
      return 'edit'
    }
  }

  return 'other'
}

function resolveGenericToolName(raw: AcpRawToolCallState, redact: (s: string) => string): string {
  const explicitName = raw.toolName?.trim()
  if (explicitName && explicitName.toLowerCase() !== 'other') {
    return clampString(redact(explicitName), 80)
  }
  const title = raw.title?.trim()
  if (title && title.toLowerCase() !== 'other') {
    if (IDENTIFIER_TOOL_NAME_RE.test(title)) {
      return clampString(redact(title), 80)
    }
    const prefixMatch = TITLE_PREFIX_TOOL_RE.exec(title)
    if (prefixMatch && prefixMatch[1]!.toLowerCase() !== 'other') {
      return clampString(redact(prefixMatch[1]!), 80)
    }
  }
  const kind = raw.kind?.trim()
  if (kind && kind.toLowerCase() !== 'other') {
    return clampString(redact(kind), 80)
  }
  if (title && title.toLowerCase() !== 'other') {
    return clampString(redact(title), 64)
  }
  return 'tool'
}

function timingFields(
  raw: AcpRawToolCallState,
  status: 'running' | 'done' | 'error',
): { startedAt?: number; endedAt?: number; durationMs?: number } {
  const startedAt =
    typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) && raw.startedAt > 0
      ? raw.startedAt
      : undefined
  if (status === 'running') {
    return startedAt !== undefined ? { startedAt } : {}
  }
  const endedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? raw.updatedAt
      : undefined
  const durationMs =
    startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt
      ? endedAt - startedAt
      : undefined
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  }
}

/**
 * Normalize a single ACP tool call into a native-aligned `AcpNormalizedToolStep`.
 */
export function normalizeAcpToolCall(
  raw: AcpRawToolCallState,
  opts: NormalizeAcpToolCallOptions,
): AcpNormalizedToolStep {
  const { afterContentIndex, nodeId, redact } = opts
  const parsedInput = parseMaybeJson(raw.rawInput !== undefined ? raw.rawInput : raw.inputPreview)
  const inputObj = isJsonObject(parsedInput) ? parsedInput : undefined
  const loc = extractLocationPathAndLine(raw.locations)
  const envelope = unwrapAcpToolOutput(raw.rawOutput, raw.content, raw.outputPreview)
  const baseStatus = normalizeStatus(raw.status)
  let status = baseStatus.status
  let isError = baseStatus.isError

  const category = classifyCanonicalTool(raw, inputObj, envelope.diffs)
  const redactedTitle = raw.title?.trim() ? clampString(redact(raw.title.trim()), 200) : undefined

  if (category === 'bash') {
    const command = extractCommandFromInput(inputObj)
    const cwd = readString(inputObj, 'cwd', 'Cwd', 'workingDirectory', 'working_directory')
    const normalizedInput: Record<string, unknown> = {}
    if (command !== undefined) {
      normalizedInput['command'] = clampString(redact(command), MAX_INPUT_STRING_CHARS)
    } else if (redactedTitle !== undefined) {
      normalizedInput['title'] = redactedTitle
    }
    if (cwd !== undefined) {
      normalizedInput['cwd'] = clampString(redact(cwd), 512)
    }

    let exitCode = envelope.exitCode
    let resultText = envelope.text
    if (resultText !== undefined) {
      const header = extractBashExitHeader(resultText)
      if (exitCode === undefined && header.exitCode !== undefined) {
        exitCode = header.exitCode
      }
      resultText = header.output
    }

    if (status !== 'running' && exitCode !== undefined && exitCode !== 0) {
      status = 'error'
      isError = true
    }

    const presentationMeta: Record<string, unknown> = {}
    if (exitCode !== undefined) {
      presentationMeta['exitCode'] = exitCode
    }
    if (envelope.timedOut) {
      presentationMeta['timedOut'] = true
    }

    const cleanResult =
      resultText !== undefined && resultText !== ''
        ? clampString(redact(resultText), MAX_RESULT_TEXT_CHARS)
        : undefined

    return {
      callId: raw.toolCallId,
      toolName: 'bash',
      ...(Object.keys(normalizedInput).length > 0 ? { input: normalizedInput } : {}),
      status,
      isError,
      ...(cleanResult !== undefined ? { resultText: cleanResult } : {}),
      ...(Object.keys(presentationMeta).length > 0 ? { presentationMeta } : {}),
      ...timingFields(raw, status),
      afterContentIndex,
    }
  }

  if (category === 'read') {
    const rawPath = extractPathFromInput(inputObj, loc.path)
    const path = rawPath !== undefined ? clampString(redact(rawPath), 1024) : undefined
    const offset = readPositiveInt(inputObj, 'offset', 'StartLine', 'startLine', 'start_line', 'line') ?? loc.line
    const endLine = readPositiveInt(inputObj, 'EndLine', 'endLine', 'end_line')
    const explicitLimit = readPositiveInt(inputObj, 'limit', 'Limit', 'maxLines', 'max_lines')
    const limit =
      explicitLimit ??
      (offset !== undefined && endLine !== undefined && endLine >= offset ? endLine - offset + 1 : undefined)

    const normalizedInput: Record<string, unknown> = {}
    if (path !== undefined) normalizedInput['path'] = path
    else if (redactedTitle !== undefined) normalizedInput['title'] = redactedTitle
    if (offset !== undefined) normalizedInput['offset'] = offset
    if (limit !== undefined) normalizedInput['limit'] = limit

    const presentationMeta: Record<string, unknown> | undefined =
      path !== undefined && nodeId !== undefined ? { path, nodeId } : undefined

    const cleanResult =
      envelope.text !== undefined && envelope.text !== ''
        ? clampString(redact(envelope.text), MAX_RESULT_TEXT_CHARS)
        : undefined

    return {
      callId: raw.toolCallId,
      toolName: 'read',
      ...(Object.keys(normalizedInput).length > 0 ? { input: normalizedInput } : {}),
      status,
      isError,
      ...(cleanResult !== undefined ? { resultText: cleanResult } : {}),
      ...(presentationMeta !== undefined ? { presentationMeta } : {}),
      ...timingFields(raw, status),
      afterContentIndex,
    }
  }

  if (category === 'write') {
    const rawPath = extractPathFromInput(inputObj, loc.path)
    const path = rawPath !== undefined ? clampString(redact(rawPath), 1024) : undefined
    const rawContent = readRawString(inputObj, 'content', 'Content', 'CodeContent', 'file_text', 'text')
    const content = rawContent !== undefined ? clampString(redact(rawContent), MAX_INPUT_STRING_CHARS) : undefined

    const normalizedInput: Record<string, unknown> = {}
    if (path !== undefined) normalizedInput['path'] = path
    else if (redactedTitle !== undefined) normalizedInput['title'] = redactedTitle
    if (content !== undefined) normalizedInput['content'] = content

    const presentationMeta: Record<string, unknown> | undefined =
      status === 'done' && !isError && path !== undefined && nodeId !== undefined && rawContent !== undefined
        ? { path, nodeId, bytesWritten: Buffer.byteLength(rawContent, 'utf8') }
        : undefined

    const cleanResult =
      envelope.text !== undefined && envelope.text !== ''
        ? clampString(redact(envelope.text), MAX_RESULT_TEXT_CHARS)
        : undefined

    return {
      callId: raw.toolCallId,
      toolName: 'write',
      ...(Object.keys(normalizedInput).length > 0 ? { input: normalizedInput } : {}),
      status,
      isError,
      ...(cleanResult !== undefined ? { resultText: cleanResult } : {}),
      ...(presentationMeta !== undefined ? { presentationMeta } : {}),
      ...timingFields(raw, status),
      afterContentIndex,
    }
  }

  if (category === 'edit') {
    const diffPath = envelope.diffs.find((d) => d.path !== undefined)?.path
    const rawPath = extractPathFromInput(inputObj, diffPath ?? loc.path)
    const path = rawPath !== undefined ? clampString(redact(rawPath), 1024) : undefined
    const pairs = extractEditPairs(inputObj, envelope.diffs)

    const normalizedInput: Record<string, unknown> = {}
    if (path !== undefined) normalizedInput['path'] = path
    else if (redactedTitle !== undefined) normalizedInput['title'] = redactedTitle

    if (pairs.length === 1) {
      normalizedInput['oldText'] = clampString(redact(pairs[0]!.oldText), MAX_INPUT_STRING_CHARS)
      normalizedInput['newText'] = clampString(redact(pairs[0]!.newText), MAX_INPUT_STRING_CHARS)
    } else if (pairs.length > 1) {
      normalizedInput['edits'] = pairs.slice(0, 20).map((p) => ({
        oldText: clampString(redact(p.oldText), MAX_INPUT_STRING_CHARS),
        newText: clampString(redact(p.newText), MAX_INPUT_STRING_CHARS),
      }))
    } else if (inputObj !== undefined) {
      for (const [k, v] of Object.entries(inputObj).slice(0, 12)) {
        if (k === 'path' || k === 'Path' || k === 'file_path' || k === 'filePath' || k === 'TargetFile') continue
        if (v === undefined) continue
        normalizedInput[k] = redactAndBoundValue(v, redact)
      }
    }

    let presentationMeta: Record<string, unknown> | undefined
    if (status === 'done' && !isError && path !== undefined && nodeId !== undefined) {
      const parsedUnified =
        envelope.text !== undefined && envelope.text.includes('@@')
          ? parseUnifiedDiff(envelope.text, redact)
          : undefined
      const computedDiff = parsedUnified ?? buildEditDiffFromPairs(pairs, loc.line, redact)
      if (computedDiff !== undefined) {
        const candidate: EditToolResult = {
          path,
          nodeId,
          replaced: true,
          diff: computedDiff,
        }
        if (validateEditToolResult(candidate).ok) {
          presentationMeta = candidate as unknown as Record<string, unknown>
        }
      }
    }

    const cleanResult =
      envelope.text !== undefined && envelope.text !== ''
        ? clampString(redact(envelope.text), MAX_RESULT_TEXT_CHARS)
        : undefined

    return {
      callId: raw.toolCallId,
      toolName: 'edit',
      ...(Object.keys(normalizedInput).length > 0 ? { input: normalizedInput } : {}),
      status,
      isError,
      ...(cleanResult !== undefined ? { resultText: cleanResult } : {}),
      ...(presentationMeta !== undefined ? { presentationMeta } : {}),
      ...timingFields(raw, status),
      afterContentIndex,
    }
  }

  // Generic / MCP / search / fetch tools
  const toolName = resolveGenericToolName(raw, redact)
  let normalizedInput: unknown
  if (inputObj !== undefined && Object.keys(inputObj).length > 0) {
    normalizedInput = redactAndBoundValue(inputObj, redact)
  } else if (parsedInput !== undefined && parsedInput !== null && parsedInput !== '') {
    normalizedInput = redactAndBoundValue(parsedInput, redact)
  } else if (redactedTitle !== undefined && redactedTitle !== toolName) {
    normalizedInput = { title: redactedTitle }
  }

  const cleanResult =
    envelope.text !== undefined && envelope.text !== ''
      ? clampString(redact(envelope.text), MAX_RESULT_TEXT_CHARS)
      : undefined

  return {
    callId: raw.toolCallId,
    toolName,
    ...(normalizedInput !== undefined ? { input: normalizedInput } : {}),
    status,
    isError,
    ...(cleanResult !== undefined ? { resultText: cleanResult } : {}),
    ...timingFields(raw, status),
    afterContentIndex,
  }
}
