/**
 * Facade & shared transport-neutral ports/helpers for `builtin:terminal`.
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

type InputCheck = { text?: string | Uint8Array; enter?: boolean; keys?: readonly string[]; steps?: readonly TerminalSendStep[] }

function matchesEscOnlyInput(input: InputCheck, pattern: RegExp): boolean {
  if (input.enter === true || input.keys?.length || input.steps?.length || input.text === undefined) return false
  const text = typeof input.text === 'string' ? input.text : utf8Decoder.decode(input.text)
  return text.length > 0 && text.charCodeAt(0) === 0x1b && pattern.test(text)
}

export const isPureMouseWheelInput = (input: InputCheck): boolean => matchesEscOnlyInput(input, PURE_SGR_MOUSE_WHEEL_RE)
export const isPassiveTerminalInput = (input: InputCheck): boolean => matchesEscOnlyInput(input, PASSIVE_TERMINAL_INPUT_RE)

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(false) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true) }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function linkAbortSignals(signals: ReadonlyArray<AbortSignal | undefined>): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  const active = signals.filter((s): s is AbortSignal => s !== undefined)
  const onAbort = () => { if (!controller.signal.aborted) controller.abort() }
  for (const sig of active) {
    if (sig.aborted) { controller.abort(); return { signal: controller.signal, cleanup: () => undefined } }
    sig.addEventListener('abort', onAbort, { once: true })
  }
  return { signal: controller.signal, cleanup: () => { for (const sig of active) sig.removeEventListener('abort', onAbort) } }
}

export type TerminalRedact = (text: string) => string
export const identityRedact: TerminalRedact = (text) => text

export function findMatchingTextLine(
  lines: readonly string[],
  needle: string,
  caseSensitive: boolean,
  redact: TerminalRedact = identityRedact,
): string | undefined {
  const eff = caseSensitive ? needle : needle.toLowerCase()
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const cleaned = stripAnsiAndControl(lines[i]!, false)
    const bounded = cleaned.length > MAX_LINE_SCAN_CHARS ? cleaned.slice(0, MAX_LINE_SCAN_CHARS) : cleaned
    if ((caseSensitive ? bounded : bounded.toLowerCase()).includes(eff)) {
      const redacted = redact(cleaned.replace(/\s+/g, ' ').trim())
      const chars = Array.from(redacted)
      return chars.length <= MAX_WAIT_MATCHED_LINE_LENGTH ? redacted : chars.slice(0, MAX_WAIT_MATCHED_LINE_LENGTH).join('')
    }
  }
  return undefined
}

export function parseAgyModelsOutput(rawOutput: string): TerminalPresetModelOption[] {
  const items: TerminalPresetModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of rawOutput.split('\n')) {
    const seg = rawLine.includes('\r') ? (rawLine.split('\r').pop() ?? '') : rawLine
    const m = AGY_MODEL_LINE_REGEX.exec(seg)
    if (!m || seen.has(m[1]!)) continue
    seen.add(m[1]!)
    items.push({ id: m[1]!, label: sanitizeSignalSummary(m[2]) ?? m[1]! })
  }
  return items
}

export interface HydrationSnapshotInput {
  lines: readonly string[]; rows: number; alternateOn: boolean; cursorX: number; cursorY: number; cursorVisible: boolean
}

export function buildHydrationSnapshotPayload(input: HydrationSnapshotInput): string {
  const safeRows = Math.max(1, Math.floor(Number.isFinite(input.rows) ? input.rows : 1))
  const safeY = Math.max(0, Math.min(safeRows - 1, Math.floor(Number.isFinite(input.cursorY) ? input.cursorY : 0)))
  const safeX = Math.max(0, Math.floor(Number.isFinite(input.cursorX) ? input.cursorX : 0))
  let body = ''
  if (input.alternateOn) {
    body = input.lines.slice(0, safeRows).join('\r\n')
  } else {
    const historyCount = Math.max(0, input.lines.length - safeRows)
    let history = input.lines.slice(0, historyCount)
    const visible = input.lines.slice(historyCount)
    let firstNonBlank = 0
    while (firstNonBlank < history.length && stripAnsiAndControl(history[firstNonBlank]!, false).trim() === '') firstNonBlank += 1
    history = history.slice(firstNonBlank)
    let out: string[]
    if (history.length === 0) {
      let lastNonEmpty = -1
      for (let i = visible.length - 1; i >= 0; i -= 1) {
        if (stripAnsiAndControl(visible[i]!, false).trim() !== '') { lastNonEmpty = i; break }
      }
      if (lastNonEmpty === -1 && safeY === 0) out = []
      else {
        const keepEnd = Math.min(visible.length - 1, Math.max(lastNonEmpty, safeY))
        out = keepEnd >= 0 ? visible.slice(0, keepEnd + 1) : []
      }
    } else {
      const exactVisible = visible.slice(0, safeRows)
      while (exactVisible.length < safeRows) exactVisible.push('')
      out = [...history, ...exactVisible]
    }
    body = out.join('\r\n')
  }
  return `${body}\x1b[0m${input.cursorVisible ? '\x1b[?25h' : '\x1b[?25l'}\x1b[${safeY + 1};${safeX + 1}H`
}

export function boundLinesToByteBudget(lines: readonly string[], maxBytes: number): string[] {
  let total = 0
  for (const l of lines) total += utf8Encoder.encode(l).length + 2
  if (total <= maxBytes || lines.length <= 1) return [...lines]
  let start = 0
  while (start < lines.length - 1 && total > maxBytes) { total -= utf8Encoder.encode(lines[start]!).length + 2; start += 1 }
  return lines.slice(start)
}

export function mergePresetModelItems(
  cliModels: readonly TerminalPresetModelOption[],
  staticModels: readonly TerminalPresetModelOption[] | undefined,
): TerminalPresetModelItem[] {
  const merged: TerminalPresetModelItem[] = []
  const seen = new Set<string>()
  for (const [list, source] of [[cliModels, 'cli'], [staticModels ?? [], 'static']] as const) {
    for (const m of list) if (!seen.has(m.id)) { seen.add(m.id); merged.push({ id: m.id, label: m.label, source }) }
  }
  return merged
}

export interface TerminalPipeOpenInput {
  command: string; args?: readonly string[]; cwd: string; env?: Record<string, string>
  unsetEnv?: readonly string[]; detached?: boolean; detachable?: boolean; timeoutMs?: number
}
export interface TerminalPipeHandle {
  readonly pipeId: string; readonly stdin: Writable; readonly stdout: Readable; readonly stderr: Readable
  readonly exited: Promise<{ exitCode: number | null; signal: string | null }>
  kill(signal?: NodeJS.Signals): void; close(): void
}
export interface TerminalExecResult { stdout: string; stderr: string; exitCode: number | null }
export interface TerminalNodeDescriptor { id: string; online: boolean; platform?: string }
export interface TerminalEnvExecResult { ok: boolean; exitCode: number | null; output: string; timedOut: boolean }

export interface TerminalPipeProvider {
  getNodeInfo(nodeId: string): TerminalNodeDescriptor | undefined
  openPipeProcess(nodeId: string, input: TerminalPipeOpenInput): Promise<TerminalPipeHandle>
  exec(nodeId: string, command: string, args: readonly string[], options?: {
    cwd?: string; env?: Record<string, string>; unsetEnv?: readonly string[]; detached?: boolean; timeoutMs?: number; detachable?: boolean
  }): Promise<TerminalExecResult>
  execEnv?(req: { command: string[]; nodeId?: string; cwd?: string; timeoutMs?: number }, opts?: { signal?: AbortSignal }): Promise<TerminalEnvExecResult>
  canonicalizePath?(nodeId: string, targetPath: string): Promise<string>
  readTextFileTail?(nodeId: string, dirPath: string, fileName: string, maxBytes?: number): Promise<string | undefined>
  redactText?(text: string): string
}

export interface TerminalChannelClient {
  send(data: string | Uint8Array): void
  onMessage(fn: (data: string | Uint8Array) => void): void
  onClose(fn: (code?: number, reason?: string) => void): void
  close(code?: number, reason?: string): void
  bufferedAmount(): number
}

export interface TerminalDocStore<T> { get(): T; set(value: T): void; flush(): Promise<void> }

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
