/**
 * Facade & shared transport-neutral ports/helpers for `builtin:terminal`.
 * Re-exports `TerminalActor` (`actor-session.ts`) and `TerminalManager` (`actor-manager.ts`).
 */
import type { Readable, Writable } from 'node:stream'
import {
  MAX_LINE_SCAN_CHARS,
  MAX_WAIT_MATCHED_LINE_LENGTH,
  type TerminalPresetModelItem,
  type TerminalPresetModelOption,
  type TerminalSendStep,
} from './contracts.js'
import { stripAnsiAndControl } from './ring-buffer.js'
import { sanitizeSignalSummary } from './state-machine.js'

export const utf8Encoder = new TextEncoder()
export const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

const AGY_MODEL_LINE_REGEX = /^([A-Za-z0-9][A-Za-z0-9._:/@-]{0,127})\t(.+)$/
const PURE_SGR_MOUSE_WHEEL_RE = /^(?:\x1b\[<6[4-7];\d+;\d+M)+$/
const PASSIVE_TERMINAL_INPUT_RE =
  /^(?:(?:\x1b\[<(?:6[4-7]|3[2-5]);\d+;\d+[Mm])+|\x1b\[[IO]|\x1b\[[?>=][\d;]*c|\x1b\[\??\d+;\d+\$y|\x1b\[\??\d+(?:;\d+)*[Rn]|\x1b\[\d+(?:;\d+)*t|\x1b\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP(?:[^\x1b]|\x1b(?!\\))*\x1b\\)+$/

/**
 * Returns true when `input` consists solely of SGR mouse-wheel reports
 * (`\x1b[<64..67;col;rowM` repeated 1+ times) with no keys, steps, or Enter submit,
 * so passive scrolling in a TUI does not clear `unreadAttention` or mark active typing.
 */
export function isPureMouseWheelInput(input: {
  text?: string | Uint8Array
  enter?: boolean
  keys?: readonly string[]
  steps?: readonly TerminalSendStep[]
}): boolean {
  if (
    input.enter === true ||
    (input.keys !== undefined && input.keys.length > 0) ||
    (input.steps !== undefined && input.steps.length > 0) ||
    input.text === undefined
  ) {
    return false
  }
  const text = typeof input.text === 'string' ? input.text : utf8Decoder.decode(input.text)
  return text.length > 0 && text.charCodeAt(0) === 0x1b && PURE_SGR_MOUSE_WHEEL_RE.test(text)
}

/**
 * Returns true when `input` consists solely of passive/synthetic terminal protocol payloads
 * (mouse wheel/motion, focus in/out `\x1b[I`/`\x1b[O`, DA/DECRPM/CPR/DSR/OSC/DCS replies)
 * with no keys, steps, or Enter submit, so passive terminal traffic never clears
 * `unreadAttention` or stamps `lastActivityAt`.
 */
export function isPassiveTerminalInput(input: {
  text?: string | Uint8Array
  enter?: boolean
  keys?: readonly string[]
  steps?: readonly TerminalSendStep[]
}): boolean {
  if (
    input.enter === true ||
    (input.keys !== undefined && input.keys.length > 0) ||
    (input.steps !== undefined && input.steps.length > 0) ||
    input.text === undefined
  ) {
    return false
  }
  const text = typeof input.text === 'string' ? input.text : utf8Decoder.decode(input.text)
  return text.length > 0 && text.charCodeAt(0) === 0x1b && PASSIVE_TERMINAL_INPUT_RE.test(text)
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function linkAbortSignals(
  signals: ReadonlyArray<AbortSignal | undefined>,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const active = signals.filter((s): s is AbortSignal => s !== undefined)
  const onAbort = (): void => {
    if (!controller.signal.aborted) controller.abort()
  }
  for (const sig of active) {
    if (sig.aborted) {
      controller.abort()
      return { signal: controller.signal, cleanup: () => undefined }
    }
    sig.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const sig of active) sig.removeEventListener('abort', onAbort)
    },
  }
}

/** Redaction applied BEFORE length bounding so a secret cut by truncation can never leak a prefix. */
export type TerminalRedact = (text: string) => string

export const identityRedact: TerminalRedact = (text) => text

function sanitizeMatchedLine(raw: string, redact: TerminalRedact = identityRedact): string {
  const cleaned = redact(stripAnsiAndControl(raw, false).replace(/\s+/g, ' ').trim())
  const chars = Array.from(cleaned)
  return chars.length <= MAX_WAIT_MATCHED_LINE_LENGTH
    ? cleaned
    : chars.slice(0, MAX_WAIT_MATCHED_LINE_LENGTH).join('')
}

/**
 * Linear O(N) substring search over terminal output lines (clamping each line
 * scan to `<= 4096` chars, stripping ANSI sequences, zero RegExp).
 */
export function findMatchingTextLine(
  lines: readonly string[],
  needle: string,
  caseSensitive: boolean,
  redact: TerminalRedact = identityRedact,
): string | undefined {
  const effectiveNeedle = caseSensitive ? needle : needle.toLowerCase()
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = stripAnsiAndControl(lines[i]!, false)
    const bounded = cleaned.length > MAX_LINE_SCAN_CHARS ? cleaned.slice(0, MAX_LINE_SCAN_CHARS) : cleaned
    const haystack = caseSensitive ? bounded : bounded.toLowerCase()
    if (haystack.includes(effectiveNeedle)) {
      return sanitizeMatchedLine(cleaned, redact)
    }
  }
  return undefined
}

/**
 * Parse stdout/output of `agy models` into deduplicated `{ id, label }` items.
 * Strictly accepts only `<modelId>\t<label>` lines (skipping progress lines).
 */
export function parseAgyModelsOutput(rawOutput: string): TerminalPresetModelOption[] {
  const items: TerminalPresetModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of rawOutput.split('\n')) {
    const segment = rawLine.includes('\r') ? rawLine.split('\r').pop() ?? '' : rawLine
    const match = AGY_MODEL_LINE_REGEX.exec(segment)
    if (!match) continue
    const id = match[1]!
    if (seen.has(id)) continue
    seen.add(id)
    items.push({ id, label: sanitizeSignalSummary(match[2]) ?? id })
  }
  return items
}

export interface HydrationSnapshotInput {
  lines: readonly string[]
  rows: number
  alternateOn: boolean
  cursorX: number
  cursorY: number
  cursorVisible: boolean
}

/**
 * Pure VT100 hydration snapshot payload builder.
 * Emits screen content first and restores SGR + cursor visibility + final cursor position at the end.
 */
export function buildHydrationSnapshotPayload(input: HydrationSnapshotInput): string {
  const safeRows = Math.max(1, Math.floor(Number.isFinite(input.rows) ? input.rows : 1))
  const safeCursorY = Math.max(
    0,
    Math.min(safeRows - 1, Math.floor(Number.isFinite(input.cursorY) ? input.cursorY : 0)),
  )
  const safeCursorX = Math.max(0, Math.floor(Number.isFinite(input.cursorX) ? input.cursorX : 0))

  let body = ''
  if (input.alternateOn) {
    body = input.lines.slice(0, safeRows).join('\r\n')
  } else {
    const historyCount = Math.max(0, input.lines.length - safeRows)
    let historyLines = input.lines.slice(0, historyCount)
    const visibleLines = input.lines.slice(historyCount)

    let firstNonBlankHistory = 0
    while (
      firstNonBlankHistory < historyLines.length &&
      stripAnsiAndControl(historyLines[firstNonBlankHistory]!, false).trim() === ''
    ) {
      firstNonBlankHistory += 1
    }
    historyLines = historyLines.slice(firstNonBlankHistory)

    let outputLines: string[]
    if (historyLines.length === 0) {
      let lastNonEmptyIdx = -1
      for (let i = visibleLines.length - 1; i >= 0; i -= 1) {
        if (stripAnsiAndControl(visibleLines[i]!, false).trim() !== '') {
          lastNonEmptyIdx = i
          break
        }
      }
      if (lastNonEmptyIdx === -1 && safeCursorY === 0) {
        outputLines = []
      } else {
        const keepEnd = Math.min(visibleLines.length - 1, Math.max(lastNonEmptyIdx, safeCursorY))
        outputLines = keepEnd >= 0 ? visibleLines.slice(0, keepEnd + 1) : []
      }
    } else {
      const exactVisibleLines = visibleLines.slice(0, safeRows)
      while (exactVisibleLines.length < safeRows) exactVisibleLines.push('')
      outputLines = [...historyLines, ...exactVisibleLines]
    }
    body = outputLines.join('\r\n')
  }

  return (
    body +
    '\x1b[0m' +
    (input.cursorVisible ? '\x1b[?25h' : '\x1b[?25l') +
    `\x1b[${safeCursorY + 1};${safeCursorX + 1}H`
  )
}

/** Drop the oldest lines until the joined payload fits the UTF-8 byte budget (always keeps the newest line). */
export function boundLinesToByteBudget(lines: readonly string[], maxBytes: number): string[] {
  let total = 0
  for (const line of lines) total += utf8Encoder.encode(line).length + 2
  if (total <= maxBytes || lines.length <= 1) return [...lines]
  let start = 0
  while (start < lines.length - 1 && total > maxBytes) {
    total -= utf8Encoder.encode(lines[start]!).length + 2
    start += 1
  }
  return lines.slice(start)
}

/** Merge live CLI-probed models with curated static models, deduplicated by `id`. */
export function mergePresetModelItems(
  cliModels: readonly TerminalPresetModelOption[],
  staticModels: readonly TerminalPresetModelOption[] | undefined,
): TerminalPresetModelItem[] {
  const merged: TerminalPresetModelItem[] = []
  const seen = new Set<string>()
  const append = (items: readonly TerminalPresetModelOption[] | undefined, source: 'cli' | 'static'): void => {
    for (const m of items ?? []) {
      if (seen.has(m.id)) continue
      seen.add(m.id)
      merged.push({ id: m.id, label: m.label, source })
    }
  }
  append(cliModels, 'cli')
  append(staticModels, 'static')
  return merged
}

// ---------------------------------------------------------------------------
// Narrow ports (1:1 compatible with EnvFabric OpenPipeProcess & Kernel Channel)
// ---------------------------------------------------------------------------

export interface TerminalPipeOpenInput {
  command: string
  args?: readonly string[]
  cwd: string
  env?: Record<string, string>
  unsetEnv?: readonly string[]
  detached?: boolean
  detachable?: boolean
  timeoutMs?: number
}

export interface TerminalPipeHandle {
  readonly pipeId: string
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  readonly exited: Promise<{ exitCode: number | null; signal: string | null }>
  kill(signal?: NodeJS.Signals): void
  close(): void
}

export interface TerminalExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

export interface TerminalNodeDescriptor {
  id: string
  online: boolean
  platform?: string
}

export interface TerminalEnvExecResult {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
}

export interface TerminalPipeProvider {
  getNodeInfo(nodeId: string): TerminalNodeDescriptor | undefined
  openPipeProcess(nodeId: string, input: TerminalPipeOpenInput): Promise<TerminalPipeHandle>
  exec(
    nodeId: string,
    command: string,
    args: readonly string[],
    options?: {
      cwd?: string
      env?: Record<string, string>
      unsetEnv?: readonly string[]
      detached?: boolean
      timeoutMs?: number
      /** True for fire-and-forget observation probes: the pipe leaves the plugin's liveTasks after handshake. */
      detachable?: boolean
    },
  ): Promise<TerminalExecResult>
  execEnv?(
    req: { command: string[]; nodeId?: string; cwd?: string; timeoutMs?: number },
    opts?: { signal?: AbortSignal },
  ): Promise<TerminalEnvExecResult>
  canonicalizePath?(nodeId: string, targetPath: string): Promise<string>
  readTextFileTail?(
    nodeId: string,
    dirPath: string,
    fileName: string,
    maxBytes?: number,
  ): Promise<string | undefined>
  redactText?(text: string): string
}

export interface TerminalChannelClient {
  send(data: string | Uint8Array): void
  onMessage(fn: (data: string | Uint8Array) => void): void
  onClose(fn: (code?: number, reason?: string) => void): void
  close(code?: number, reason?: string): void
  bufferedAmount(): number
}

export interface TerminalDocStore<T> {
  get(): T
  set(value: T): void
  flush(): Promise<void>
}

export { TerminalActor, type TerminalActorOptions } from './actor-session.js'
export {
  TerminalManager,
  type TerminalManagerOptions,
  type CreateTerminalInput,
  type DuplicateTerminalInput,
  type ReadTerminalInput,
  type SendTerminalInput,
  type WaitTerminalInput,
} from './actor-manager.js'
