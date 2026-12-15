/**
 * Shell execution engine (`runShell` / `runGate` / `bash` tool): cross-node execution via EnvFabric,
 * target-platform path normalization, streaming SecretStash + host HELMX_TOKEN redaction, bounded tails, and spill artifacts.
 */
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { ENV_EXEC_MAX_TIMEOUT_MS, redactJsonValue } from '@helmx/protocol'
import { StringDecoder } from 'node:string_decoder'
import { MAX_ARTIFACT_BYTES, formatArtifactSpillMarker } from '../../services/artifacts.js'
import { SecretStash } from '../../services/secret-stash.js'
import { invalidPathText, normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { remoteShellGuardText } from './guards.js'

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

function prepareShellTarget(
  deps: HelmxToolDeps,
  options: { requestedCwd: string; nodeId: string; conversationId?: number; env?: Record<string, string>; apiEnv?: ExecutionEnv; redactAll: (t: string) => string },
):
  | { ok: true; target: { nodeId: string; cwd: string; shell: ExecutionEnv; shellEnv: Record<string, string> | undefined } }
  | { ok: false; kind: 'invalid_path' | 'remote_guard'; message: string; nodeId: string; cwd?: string } {
  const { nodeId, requestedCwd, conversationId, apiEnv, redactAll } = options
  const cwdNorm = normalizePathForTarget(requestedCwd, targetPlatformForNode(deps.envFabric, nodeId))
  if (!cwdNorm.ok) return { ok: false, kind: 'invalid_path', message: redactAll(invalidPathText(cwdNorm)), nodeId }
  const cwd = cwdNorm.path
  if (nodeId !== 'local') {
    const guardOutput = remoteShellGuardText(deps.envFabric, nodeId)
    if (guardOutput !== undefined) return { ok: false, kind: 'remote_guard', message: guardOutput, nodeId, cwd }
  }
  const shell =
    apiEnv !== undefined && apiEnv.cwd === cwd
      ? apiEnv
      : deps.envFabric.envForTarget({ nodeId, cwd, ...(conversationId !== undefined ? { conversationId } : {}) })
  return { ok: true, target: { nodeId, cwd, shell, shellEnv: options.env } }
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
  private readonly chunks: Array<{ text: string; bytes: number; newlines: number }> = []
  private head = 0
  private pending = ''
  private queueBytes = 0
  private queueNewlines = 0
  private totalBytes = 0
  private totalNewlines = 0
  private hasAnyOutput = false
  private lastCharCode = 0
  private droppedBy: 'lines' | 'bytes' | undefined

  constructor(private readonly maxLines: number, private readonly maxBytes: number) {}

  push(text: string): void {
    if (!text) return
    this.hasAnyOutput = true
    this.lastCharCode = text.charCodeAt(text.length - 1)
    this.totalBytes += Buffer.byteLength(text, 'utf8')
    this.totalNewlines += countNewlines(text)
    this.pending += text
    if (this.pending.length >= TAIL_COALESCE_CHARS) this.flushPending()
  }

  private flushPending(): void {
    if (!this.pending) return
    let text = this.pending
    this.pending = ''
    let bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > this.maxBytes * 2) {
      this.chunks.length = 0; this.head = 0; this.queueBytes = 0; this.queueNewlines = 0
      text = tailUtf8Safe(text, this.maxBytes).text
      bytes = Buffer.byteLength(text, 'utf8')
      this.droppedBy ??= 'bytes'
    }
    const newlines = countNewlines(text)
    this.chunks.push({ text, bytes, newlines })
    this.queueBytes += bytes
    this.queueNewlines += newlines
    while (this.chunks.length - this.head > 1) {
      const oldest = this.chunks[this.head]!
      const excessBytes = this.queueBytes - oldest.bytes >= this.maxBytes
      const excessLines = this.queueNewlines - oldest.newlines >= this.maxLines
      if (!excessBytes && !excessLines) break
      this.head += 1; this.queueBytes -= oldest.bytes; this.queueNewlines -= oldest.newlines
      this.droppedBy ??= excessBytes ? 'bytes' : 'lines'
    }
    if (this.head > 64) { this.chunks.splice(0, this.head); this.head = 0 }
  }

  finish(redactAll: (text: string) => string) {
    this.flushPending()
    const safeCombined = redactAll(this.chunks.slice(this.head).map((c) => c.text).join(''))
    const lineTrim = sliceLastLines(safeCombined, this.maxLines)
    const byteTrim = tailUtf8Safe(lineTrim.text, this.maxBytes)
    const truncatedBy = this.droppedBy ?? (byteTrim.sliced ? 'bytes' : lineTrim.truncated ? 'lines' : undefined)
    const totalLines = !this.hasAnyOutput ? 0 : this.lastCharCode === 10 ? this.totalNewlines : this.totalNewlines + 1
    return {
      text: byteTrim.text,
      truncated: truncatedBy !== undefined,
      truncatedBy,
      totalLines,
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

export async function runShell(
  deps: HelmxToolDeps,
  command: string,
  options: {
    cwd?: string
    conversationId?: number
    nodeId?: string
    timeoutMs?: number
    signal?: AbortSignal
    maxOutputBytes?: number
    tailOutput?: { tailBytes: number; tailLines: number }
    onOutputChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void
    env?: Record<string, string>
  } = {},
): Promise<ShellRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  assertTimeoutMs(timeoutMs)
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES
  const nodeId = options.nodeId ?? (options.conversationId !== undefined ? deps.nodeIdOf?.(options.conversationId) : undefined) ?? 'local'
  const redactAll = buildRedactAll(deps)
  const prepared = prepareShellTarget(deps, {
    requestedCwd: options.cwd ?? deps.defaultCwd,
    nodeId,
    ...(options.conversationId !== undefined ? { conversationId: options.conversationId } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    redactAll,
  })
  if (!prepared.ok) {
    return {
      ok: false, exitCode: null, output: prepared.message, timedOut: false, signal: null,
      ...(prepared.kind === 'remote_guard' ? { nodeId: prepared.nodeId, cwd: prepared.cwd } : {}),
    }
  }
  const { cwd, shell, shellEnv } = prepared.target
  const withTarget = (r: ShellRunResult): ShellRunResult => ({ ...r, nodeId, cwd })
  const aggregateLimit = options.onOutputChunk !== undefined ? STREAM_AGGREGATE_LIMIT_BYTES : maxOutputBytes
  const tailBuf = options.tailOutput ? new RollingTailBuffer(options.tailOutput.tailLines, options.tailOutput.tailBytes) : undefined
  const tailRedactor = options.tailOutput ? createCombinedStreamingRedactor(deps, redactAll) : undefined
  let combined = ''
  let outputBytes = 0
  let exceeded = false

  const result = await shell.exec(
    command,
    {
      cwd,
      ...(shellEnv !== undefined ? { env: shellEnv } : {}),
      timeout: timeoutMs / 1000,
      onOutput: (text, _ctx, info) => {
        if (options.onOutputChunk) {
          try { options.onOutputChunk({ stream: info.stream, text }) } catch { /* ignore */ }
        }
        if (tailBuf && tailRedactor) {
          const safe = tailRedactor.push(text)
          if (safe) tailBuf.push(safe)
          return
        }
        if (exceeded) return
        outputBytes += Buffer.byteLength(text, 'utf8')
        if (outputBytes > aggregateLimit) { exceeded = true; combined = ''; return }
        combined += text
      },
    },
    contextWithSignal(options.signal),
  )

  const errorCode = !result.ok ? (result.error.code as string) : undefined
  const timedOut = !result.ok && errorCode === 'timeout'
  const exitCode = result.ok ? result.value.exitCode : null
  const rawSig = result.ok ? (result.value as { signal?: string | null }).signal : (result.error as { signal?: string | null }).signal
  const signal = typeof rawSig === 'string' && rawSig !== '' ? rawSig : null
  const statusTag = !result.ok ? (errorCode === 'aborted' ? 'aborted' : timedOut ? `timeout after ${timeoutMs}ms` : errorCode!) : undefined

  if (tailBuf && tailRedactor) {
    const flushed = tailRedactor.flush()
    if (flushed) tailBuf.push(flushed)
    const tailResult = tailBuf.finish(redactAll)
    const body = `${tailResult.text}${tailTruncationNote(tailResult)}`
    return result.ok
      ? withTarget({ ok: result.value.exitCode === 0, exitCode: result.value.exitCode, output: redactAll(body), timedOut: false, signal })
      : withTarget({ ok: false, exitCode: null, output: redactAll(`${body}${body ? '\n' : ''}[shell ${statusTag}: ${result.error.message}]`), timedOut, signal, ...(errorCode ? { errorCode } : {}) })
  }
  if (exceeded) {
    const limit = options.onOutputChunk ? aggregateLimit : maxOutputBytes
    const streamNote = options.onOutputChunk ? ' (streaming mode: all chunks were already pushed; only terminal diagnostic aggregation exceeded the cap)' : ''
    const overflowMsg = `output_limit_exceeded: output exceeded ${limit}-byte aggregation cap and aggregation was aborted.${streamNote} Redirect output to a file and read it paginated with read_artifact/read, or narrow the command output.`
    const suffix = !result.ok && statusTag ? `\n[shell ${statusTag}: ${result.error.message}]` : ''
    return withTarget({ ok: false, exitCode, output: redactAll(`${overflowMsg}${suffix}`), timedOut, signal, ...(errorCode ? { errorCode } : {}) })
  }
  if (!result.ok) {
    return withTarget({
      ok: false, exitCode: null,
      output: redactAll(`${combined}${combined ? '\n' : ''}[shell ${statusTag}: ${result.error.message}]`),
      timedOut, signal, ...(errorCode ? { errorCode } : {}),
    })
  }
  return withTarget({ ok: result.value.exitCode === 0, exitCode: result.value.exitCode, output: redactAll(combined), timedOut: false, signal })
}

export async function runGate(
  deps: HelmxToolDeps,
  command: string,
  options: { cwd?: string; conversationId?: number; nodeId?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> } = {},
): Promise<{ ok: boolean; output: string; exitCode: number | null; timedOut: boolean }> {
  const r = await runShell(deps, command, { ...options, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, tailOutput: GATE_TAIL })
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
        return { output: [{ type: 'text', text: redactAll(String(error)) }], isError: true }
      }
      const agent = await api.agent(execCtx)
      const conversationId = api.conversationId as number
      const nodeId = deps.nodeIdOf?.(conversationId) ?? 'local'
      const prepared = prepareShellTarget(deps, {
        requestedCwd: agent.cwd ?? deps.defaultCwd,
        nodeId,
        conversationId,
        ...(api.env !== undefined ? { apiEnv: api.env } : {}),
        redactAll,
      })
      if (!prepared.ok) {
        const structured = redactJsonValue(
          { ok: false, exitCode: null, output: prepared.message, timedOut: false, nodeId: prepared.nodeId, ...(prepared.cwd !== undefined ? { cwd: prepared.cwd } : {}) },
          redactAll,
        ) as Record<string, JsonValue>
        const { output: _, ...uiFacts } = structured
        return { output: [{ type: 'text', text: prepared.message }], isError: true, structuredOutput: structured as JsonValue, details: uiFacts as JsonValue }
      }

      const { cwd, shell, shellEnv } = prepared.target
      const redactor = createCombinedStreamingRedactor(deps, redactAll)
      const tail = new RollingTailBuffer(BASH_TAIL_MAX_LINES, BASH_TAIL_MAX_BYTES)
      const pushLive = (delta: string): void => {
        if (!delta || typeof api.output !== 'function') return
        try { api.output(delta) } catch { /* ignore late output */ }
      }

      let spillPath: string | undefined
      try {
        const execResult = await shell.exec(
          args.command,
          {
            cwd,
            ...(shellEnv !== undefined ? { env: shellEnv } : {}),
            timeout: timeoutMs / 1000,
            spill: { afterBytes: BASH_TAIL_MAX_BYTES, afterLines: BASH_TAIL_MAX_LINES },
            onOutput: (text) => {
              const safe = redactor.push(text)
              if (safe) { tail.push(safe); pushLive(safe) }
            },
          },
          contextWithSignal(execCtx.abortSignal),
        )
        const flushed = redactor.flush()
        if (flushed) { tail.push(flushed); pushLive(flushed) }
        spillPath = execResult.ok ? execResult.value.spillPath : execResult.error.spillPath
        throwIfToolAborted(execCtx.abortSignal)

        const tailResult = tail.finish(redactAll)
        let bodyText = tailResult.text
        if (!execResult.ok) {
          const { code, message } = execResult.error
          const statusLine = code === 'timeout' ? `[shell timeout after ${timeoutMs}ms: ${message}]` : `[shell ${code}: ${message}]`
          const bounded = boundInlineNoteText(redactAll(statusLine))
          bodyText = bodyText ? `${bodyText}\n${bounded}` : bounded
        }
        const artifactNote = spillPath ? await persistShellSpillToArtifact(shell, deps, conversationId, api.callId, spillPath, redactAll) : ''
        const fallbackNote = tailResult.truncated && !spillPath ? '\n[Note: environment did not provide a spill file for omitted prefix]' : ''
        const finalText = redactAll(`${bodyText}${tailTruncationNote(tailResult)}${artifactNote || fallbackNote}`)
        const ok = execResult.ok && execResult.value.exitCode === 0
        const exitCode = execResult.ok ? execResult.value.exitCode : null
        const timedOut = !execResult.ok && execResult.error.code === 'timeout'
        const modelText = execResult.ok && exitCode !== null && exitCode !== 0 && !finalText ? formatBashEmptyNonZeroOutput(exitCode) : finalText
        const structured = redactJsonValue({ ok, exitCode, output: finalText, timedOut, nodeId, cwd }, redactAll) as Record<string, JsonValue>
        const { output: _, ...uiFacts } = structured
        return { output: [{ type: 'text', text: modelText }], isError: !ok, structuredOutput: structured as JsonValue, details: uiFacts as JsonValue }
      } finally {
        if (spillPath) await shell.remove(spillPath, undefined, BACKGROUND_CONTEXT).catch(() => undefined)
      }
    },
  })
}
