/**
 * Shell execution engine (`runShell` / `runGate` / `bash` tool): cross-node execution via EnvFabric,
 * target-platform path normalization, streaming SecretStash + host HELMX_TOKEN redaction, bounded tails, and spill artifacts.
 */
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { ENV_EXEC_MAX_TIMEOUT_MS, redactJsonValue } from '@helmx/protocol'
import { StringDecoder } from 'node:string_decoder'
import { MAX_ARTIFACT_BYTES, formatArtifactSpillMarker } from '../../services/artifacts.js'
import { SecretStash } from '../../services/secret-stash.js'
import { invalidPathText, normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { toolTextError } from './tool-target.js'
import { remoteGuardText } from './guards.js'

const DEFAULT_TIMEOUT_MS = 120_000
export const MAX_TIMEOUT_MS = ENV_EXEC_MAX_TIMEOUT_MS
export const MAX_OUTPUT_BYTES = 1024 * 1024
export const STREAM_AGGREGATE_LIMIT_BYTES = 256 * 1024
const BASH_TAIL_MAX_LINES = 2_000
const BASH_TAIL_MAX_BYTES = 50 * 1024
const BASH_SPILL_READ_CHUNK_BYTES = 256 * 1024
const TAIL_COALESCE_CHARS = 8 * 1024
export const GATE_TAIL = { tailBytes: 64 * 1024, tailLines: 2_000 } as const

export interface ShellRunResult {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
  signal: string | null
  errorCode?: string
  nodeId?: string
  cwd?: string
}

const boundInlineNoteText = (text: string, maxChars = 512): string => {
  const s = text.replace(/[\r\n]+/g, ' ').trim()
  return s.length <= maxChars ? s : `${s.slice(0, Math.max(0, maxChars - 3))}...`
}

const assertTimeoutMs = (timeoutMs: number): void => {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`invalid_timeout: timeoutMs must be an integer in (0, ${MAX_TIMEOUT_MS}], received ${timeoutMs}`)
  }
}

const contextWithSignal = (signal: AbortSignal | undefined): Context =>
  signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT)

function buildRedactAll(deps: HelmxToolDeps): (text: string) => string {
  const hostToken = process.env['HELMX_TOKEN']
  return (text: string): string => {
    const base = deps.redact(text)
    return hostToken ? base.split(hostToken).join('[REDACTED]') : base
  }
}

function createCombinedStreamingRedactor(deps: HelmxToolDeps, redactAll: (text: string) => string) {
  const hostToken = process.env['HELMX_TOKEN']
  let hostStream: { push(text: string): string; flush(): string } | undefined
  if (hostToken) {
    const stash = new SecretStash()
    stash.addRedaction(hostToken)
    hostStream = stash.createStreamingRedactor()
  }
  const primary = deps.createStreamingRedactor?.()
  return {
    push(chunk: string): string {
      if (!chunk) return ''
      const s1 = primary ? primary.push(chunk) : redactAll(chunk)
      return hostStream ? hostStream.push(s1) : s1
    },
    flush(): string {
      const s1 = primary ? primary.flush() : ''
      const s2 = hostStream ? hostStream.push(s1) + hostStream.flush() : s1
      return redactAll(s2)
    },
  }
}

function countNewlines(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) count += 1
  return count
}

const countTextLines = (text: string): number =>
  text.length === 0 ? 0 : text.charCodeAt(text.length - 1) === 10 ? countNewlines(text) : countNewlines(text) + 1

function sliceLastLines(text: string, maxLines: number): { text: string; truncated: boolean } {
  if (text.length === 0 || maxLines <= 0) return { text: '', truncated: text.length > 0 }
  const endLimit = text.charCodeAt(text.length - 1) === 10 ? text.length - 1 : text.length
  let seen = 0
  for (let i = endLimit - 1; i >= 0; i -= 1) {
    if (text.charCodeAt(i) === 10 && ++seen === maxLines) return { text: text.slice(i + 1), truncated: true }
  }
  return { text, truncated: false }
}

function tailUtf8Safe(text: string, maxBytes: number): { text: string; sliced: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, sliced: false }
  let start = buf.byteLength - maxBytes
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) start += 1
  return { text: buf.subarray(start).toString('utf8'), sliced: true }
}

class RollingTailBuffer {
  private readonly chunks: Array<{ text: string; endByte: number; endLine: number }> = []
  private pending = ''
  private totalBytes = 0
  private totalNewlines = 0
  private partialLine = false
  private droppedBy: 'lines' | 'bytes' | undefined

  constructor(private readonly maxLines: number, private readonly maxBytes: number) {}

  push(text: string): void {
    if (!text) return
    this.partialLine = !text.endsWith('\n')
    this.totalBytes += Buffer.byteLength(text, 'utf8')
    this.pending += text
    if (this.pending.length >= TAIL_COALESCE_CHARS) this.flushPending()
  }

  private flushPending(): void {
    if (!this.pending) return
    let text = this.pending
    this.pending = ''
    const bytes = Buffer.byteLength(text)
    this.totalNewlines += countNewlines(text)
    // Cumulative positions let us drop a chunk without maintaining a second pair of
    // running totals. Coalescing bounds the normal 64 KiB gate tail to about eight chunks.
    const endByte = (this.chunks.at(-1)?.endByte ?? 0) + bytes
    if (bytes > this.maxBytes * 2) {
      this.chunks.length = 0
      text = tailUtf8Safe(text, this.maxBytes).text
      this.droppedBy ??= 'bytes'
    }
    this.chunks.push({ text, endByte, endLine: this.totalNewlines })
    while (this.chunks.length > 1) {
      const first = this.chunks[0]!
      const excessBytes = endByte - first.endByte >= this.maxBytes
      if (!excessBytes && this.totalNewlines - first.endLine < this.maxLines) break
      this.chunks.shift()
      this.droppedBy ??= excessBytes ? 'bytes' : 'lines'
    }
  }

  finish(redactAll: (text: string) => string) {
    this.flushPending()
    const safeCombined = redactAll(this.chunks.map((c) => c.text).join(''))
    const lineTrim = sliceLastLines(safeCombined, this.maxLines)
    const byteTrim = tailUtf8Safe(lineTrim.text, this.maxBytes)
    const truncatedBy = this.droppedBy ?? (byteTrim.sliced ? 'bytes' : lineTrim.truncated ? 'lines' : undefined)
    return {
      text: byteTrim.text,
      truncated: truncatedBy !== undefined,
      truncatedBy,
      totalLines: this.totalNewlines + Number(this.partialLine),
      totalBytes: this.totalBytes,
      retainedLines: countTextLines(byteTrim.text),
      retainedBytes: Buffer.byteLength(byteTrim.text, 'utf8'),
    }
  }
}

type TailSummary = ReturnType<RollingTailBuffer['finish']>
const tailTruncationNote = (tail: TailSummary): string =>
  tail.truncated
    ? `\n\n[Output truncated (${tail.truncatedBy ?? 'limit'}): showing trailing ${tail.retainedLines} lines / ${tail.retainedBytes} bytes of ${tail.totalLines} lines / ${tail.totalBytes} total bytes]`
    : ''

async function readSpillFileBounded(shell: ExecutionEnv, spillPath: string): Promise<{ ok: true; text: string; capped: boolean; totalBytes: number } | { ok: false; error: string }> {
  const openR = await shell.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT)
  if (!openR.ok) return { ok: false, error: openR.error.message }
  const reader = openR.value
  try {
    const infoR = await reader.info(BACKGROUND_CONTEXT)
    if (!infoR.ok) return { ok: false, error: infoR.error.message }
    const totalBytes = infoR.value.size
    const targetBytes = Math.min(totalBytes, MAX_ARTIFACT_BYTES)
    const capped = totalBytes > MAX_ARTIFACT_BYTES
    const decoder = new StringDecoder('utf8')
    let text = ''
    let offset = 0
    while (offset < targetBytes) {
      const chunkR = await reader.read(offset, Math.min(BASH_SPILL_READ_CHUNK_BYTES, targetBytes - offset), BACKGROUND_CONTEXT)
      if (!chunkR.ok) return { ok: false, error: chunkR.error.message }
      if (chunkR.value.byteLength === 0) break
      text += decoder.write(Buffer.from(chunkR.value.buffer, chunkR.value.byteOffset, chunkR.value.byteLength))
      offset += chunkR.value.byteLength
    }
    if (!capped) text += decoder.end()
    return { ok: true, text, capped, totalBytes }
  } finally {
    await reader.close(BACKGROUND_CONTEXT).catch(() => undefined)
  }
}

async function persistShellSpillToArtifact(
  shell: ExecutionEnv,
  deps: HelmxToolDeps,
  conversationId: number,
  callId: string,
  spillPath: string,
  redactAll: (text: string) => string,
): Promise<string> {
  const readR = await readSpillFileBounded(shell, spillPath)
  if (!readR.ok) return `\n[Note: failed to collect spilled command output (${boundInlineNoteText(redactAll(readR.error))})]`
  const redactedFull = redactAll(readR.text)
  const capNote = readR.capped ? `\n[Note: full command output (${readR.totalBytes} bytes) exceeded the 15 MiB artifact cap; saved artifact contains the first 15 MiB]` : ''
  const meta = deps.artifacts.writeSpillArtifact
    ? await deps.artifacts.writeSpillArtifact(conversationId, callId, redactedFull)
    : (await deps.artifacts.spill(conversationId, callId, redactedFull)).artifact
  return meta ? `${capNote}\n${formatArtifactSpillMarker(meta)}` : capNote
}

interface ShellOptions {
  cwd?: string
  conversationId?: number
  nodeId?: string
  timeoutMs?: number
  signal?: AbortSignal
  maxOutputBytes?: number
  tailOutput?: { tailBytes: number; tailLines: number }
  onOutputChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void
  env?: Record<string, string>
}

export async function runShell(deps: HelmxToolDeps, command: string | string[], options: ShellOptions = {}): Promise<ShellRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  assertTimeoutMs(timeoutMs)
  return executeShell(deps, command, { ...options, timeoutMs }, buildRedactAll(deps))
}

async function executeShell(
  deps: HelmxToolDeps, command: string | string[], options: ShellOptions & { timeoutMs: number },
  redact: (text: string) => string, bash?: ToolExecutionApi,
): Promise<ShellRunResult> {
  const { conversationId, timeoutMs, tailOutput, onOutputChunk } = options
  const nodeId = options.nodeId ?? (conversationId !== undefined ? deps.nodeIdOf?.(conversationId) : undefined) ?? 'local'
  const normalized = normalizePathForTarget(options.cwd ?? deps.defaultCwd, targetPlatformForNode(deps.envFabric, nodeId))
  const failed = { ok: false, exitCode: null, timedOut: false, signal: null }
  if (!normalized.ok) return { ...failed, output: redact(invalidPathText(normalized)), ...(bash ? { nodeId } : {}) }
  const cwd = normalized.path
  const offline = remoteGuardText(deps.envFabric, nodeId, 'shell')
  if (offline) return { ...failed, output: offline, nodeId, cwd }
  const injected = bash?.env
  const shell = injected?.cwd === cwd ? injected : deps.envFabric.envForTarget({
    nodeId, cwd, ...(conversationId !== undefined ? { conversationId } : {}),
  })

  // Raw RPC streams keep flowing after aggregation overflows. Model and gate tails must be
  // redacted before truncation, including a secret split across the final retained boundary.
  const limit = onOutputChunk ? STREAM_AGGREGATE_LIMIT_BYTES : options.maxOutputBytes ?? MAX_OUTPUT_BYTES
  const tail = tailOutput && new RollingTailBuffer(tailOutput.tailLines, tailOutput.tailBytes)
  const redactor = tail && createCombinedStreamingRedactor(deps, redact)
  const append = (text: string) => {
    if (!text) return
    tail?.push(text)
    try { bash?.output?.(text) } catch { /* ignore late output */ }
  }
  let body = ''
  let bytes = 0
  let exceeded = false
  const result = await shell.exec(command, {
    cwd, timeout: timeoutMs / 1000,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(bash ? { spill: { afterBytes: BASH_TAIL_MAX_BYTES, afterLines: BASH_TAIL_MAX_LINES } } : {}),
    onOutput(text, _ctx, info) {
      if (onOutputChunk) {
        try { onOutputChunk({ stream: info.stream, text }) } catch { /* disconnected observer */ }
      }
      if (redactor) return append(redactor.push(text))
      if (exceeded) return
      bytes += Buffer.byteLength(text)
      exceeded = bytes > limit
      body = exceeded ? '' : body + text
    },
  }, contextWithSignal(options.signal))

  const outcome = result.ok ? result.value : result.error
  const spillPath = bash && outcome.spillPath
  try {
    if (redactor) append(redactor.flush())
    if (bash) throwIfToolAborted(options.signal)
    const summary = tail?.finish(redact)
    const truncated = summary ? tailTruncationNote(summary) : ''
    if (summary) body = summary.text + (bash ? '' : truncated)
    if (exceeded) {
      const note = onOutputChunk ? ' (streaming mode: all chunks were already pushed; only terminal diagnostic aggregation exceeded the cap)' : ''
      body = `output_limit_exceeded: output exceeded ${limit}-byte aggregation cap and aggregation was aborted.${note} Redirect output to a file and read it paginated with read_artifact/read, or narrow the command output.`
    }
    const errorCode = result.ok ? undefined : result.error.code
    const timedOut = errorCode === 'timeout'
    if (!result.ok) {
      const tag = timedOut ? `timeout after ${timeoutMs}ms` : errorCode
      const status = `[shell ${tag}: ${result.error.message}]`
      body += (body ? '\n' : '') + (bash ? boundInlineNoteText(redact(status)) : status)
    }
    if (bash) {
      body += truncated
      if (spillPath) body += await persistShellSpillToArtifact(shell, deps, bash.conversationId, bash.callId, spillPath, redact)
      else if (summary?.truncated) body += '\n[Note: environment did not provide a spill file for omitted prefix]'
    }
    const exitCode = result.ok ? result.value.exitCode : null
    const signal = 'signal' in outcome && typeof outcome.signal === 'string' && outcome.signal ? outcome.signal : null
    return {
      ok: !exceeded && exitCode === 0, exitCode, output: redact(body), timedOut, signal, nodeId, cwd,
      ...(errorCode ? { errorCode } : {}),
    }
  } finally {
    if (spillPath) await shell.remove(spillPath, undefined, BACKGROUND_CONTEXT).catch(() => undefined)
  }
}

export async function runGate(
  deps: HelmxToolDeps,
  command: string,
  options: { cwd?: string; conversationId?: number; nodeId?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> } = {},
): Promise<{ ok: boolean; output: string; exitCode: number | null; timedOut: boolean }> {
  const r = await runShell(deps, command, { ...options, tailOutput: GATE_TAIL })
  return { ok: r.ok, output: r.output, exitCode: r.exitCode, timedOut: r.timedOut }
}

export const formatBashEmptyNonZeroOutput = (exitCode: number): string => `[exit code ${exitCode} (no output)]`

const bashParameters = obj({
  command: str({ description: 'Shell command to execute' }),
  timeoutMs: opt(int({ minimum: 1, maximum: MAX_TIMEOUT_MS, description: `Timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS})` })),
})

export function createBashTool(deps: HelmxToolDeps): ToolRegistration<typeof bashParameters> {
  return defineTool({
    name: 'bash',
    description:
      'Run a shell command in conversation cwd on the bound node (default 120s, max 1800s). Run long commands in the foreground with a higher timeoutMs rather than detaching to the background and polling with sleep/tail across tool calls. Retains trailing 2000 lines / 50 KiB and spills excess output to an artifact (paginate with read_artifact).',
    parameters: bashParameters,
    outputLimits: { maxBytes: BASH_TAIL_MAX_BYTES + 8192, maxLines: BASH_TAIL_MAX_LINES + 64, retain: 'tail' },
    structuredOutputSchema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        exitCode: { type: ['number', 'null'] },
        output: { type: 'string' },
        timedOut: { type: 'boolean' },
        nodeId: { type: 'string', description: 'Actual execution node (resolved from conversation binding)' },
        cwd: { type: 'string', description: 'Actual starting working directory (normalized per target platform; not raw input)' },
      },
      required: ['ok', 'output'],
    },
    async execute(args, api, context) {
      const execCtx = context ?? BACKGROUND_CONTEXT
      const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const redactAll = buildRedactAll(deps)
      try {
        assertTimeoutMs(timeoutMs)
      } catch (error) {
        throwIfToolAborted(execCtx.abortSignal)
        return toolTextError(redactAll(String(error)))
      }
      const agent = await api.agent(execCtx)
      const { ok, exitCode, output, timedOut, nodeId, cwd } = await executeShell(deps, args.command, {
        cwd: agent.cwd, conversationId: api.conversationId, signal: execCtx.abortSignal, timeoutMs,
        tailOutput: { tailLines: BASH_TAIL_MAX_LINES, tailBytes: BASH_TAIL_MAX_BYTES },
      }, redactAll, api)
      const modelText = exitCode !== null && exitCode !== 0 && !output ? formatBashEmptyNonZeroOutput(exitCode) : output
      const structured = redactJsonValue({ ok, exitCode, output, timedOut, nodeId, ...(cwd !== undefined ? { cwd } : {}) }, redactAll) as Record<string, JsonValue>
      const { output: _, ...details } = structured
      return { output: [{ type: 'text', text: modelText }], isError: !ok, structuredOutput: structured, details }
    },
  })
}
