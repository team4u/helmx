/**
 * Shell execution engine (`runShell` / `runGate` / `bash` tool).
 *
 * - Delegates shell execution to SDK `NodeExecutionEnv.exec` (`@earendil-works/pi-durable/env/node`):
 *   never spawns on pre-aborted `Context`; kills entire process groups on abort/timeout and reliably awaits
 *   process exit (cleans up all listeners/timers, zero orphan leaks); incremental per-stream UTF-8 decoding
 *   via `StreamDecoder` so multi-byte characters split across chunks stay intact; aggregates `onOutput` in
 *   arrival order (never stdout-before-stderr).
 * - Cross-node execution (`ExecutionTargetPort`): runs on `(nodeId, cwd, conversationId)` through
 *   `deps.envFabric.envForTarget` (the substrate is always injected); `nodeId !== 'local'` is pre-guarded by
 *   `guards.ts` (offline throws `node_offline`, disconnect returns `unknown`) — never falling back to Hub's local disk.
 * - Target-platform-aware cwd/path normalization (sole implementation `runtime/target-platform.ts`, reusing
 *   `@helmx/protocol` `normalizeTargetPath`/`targetPlatformOf` without duplicating rules in entry points):
 *   SDK `NodeExecutionEnv`/remote exec receive pre-normalized paths (converges `bash` / `runGate` /
 *   `POST /api/env/exec` and `WorktreeAllocator.execGit` via `runShell`).
 * - Fallback redaction for inherited host `HELMX_TOKEN`: `runShell` can be invoked without the caller
 *   registering it in `deps.redact`, so any host token is captured and explicitly redacted across returned text.
 * - Fails explicitly with `output_limit_exceeded` when output exceeds `maxOutputBytes` (never silently truncates).
 *   Verification gates opt into `tailOutput` instead: their output is diagnostic only, so a bounded redacted tail
 *   is kept and the verdict follows the process outcome alone (a verbose passing command must still pass).
 */
import { StringDecoder } from 'node:string_decoder'
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { ENV_EXEC_MAX_TIMEOUT_MS, redactJsonValue } from '@helmx/protocol'
import { MAX_ARTIFACT_BYTES, formatArtifactSpillMarker } from '../../services/artifacts.js'
import { SecretStash } from '../../services/secret-stash.js'
import { invalidPathText, normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { remoteShellGuardText } from './guards.js'

const DEFAULT_TIMEOUT_MS = 120_000
/** Maximum `timeoutMs` (30 minutes, single-sourced from `ENV_EXEC_MAX_TIMEOUT_MS`). */
export const MAX_TIMEOUT_MS = ENV_EXEC_MAX_TIMEOUT_MS
/** `runShell` output aggregation cap (UTF-8 bytes): exceeding fails explicitly rather than truncating silently. */
export const MAX_OUTPUT_BYTES = 1024 * 1024
/** Streaming mode (`onOutputChunk`) aggregation budget: per-chunk streaming reaches the client directly, while Hub
 * keeps only terminal diagnostics; overflows fail explicitly with `output_limit_exceeded` (avoiding 64 MiB duplication leaks). */
export const STREAM_AGGREGATE_LIMIT_BYTES = 256 * 1024
/** Model-facing `bash` tool tail budget (matches `pi-durable` defaults; excess spills to an artifact). */
const BASH_TAIL_MAX_LINES = 2_000
const BASH_TAIL_MAX_BYTES = 50 * 1024
const BASH_SPILL_READ_CHUNK_BYTES = 256 * 1024
const TAIL_COALESCE_CHARS = 8 * 1024
/** Gate diagnostics retention: only the trailing tail is kept, so output volume never decides the gate verdict. */
export const GATE_TAIL = { tailBytes: 64 * 1024, tailLines: 2_000 } as const

export interface ShellRunResult {
  ok: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
  signal: string | null
  /** Underlying execution error code when `shell.exec` returned an error (`'timeout' | 'aborted' | 'unknown' | 'node_draining' | ...`). */
  errorCode?: string
  /** Actual execution node (resolved from explicit arg/conversation binding; echoed in bash structured output, outside protocol response). */
  nodeId?: string
  /** Actual starting working directory (post-`normalizePathForTarget`, with win32 paths converted). */
  cwd?: string
}

/** Bound inline diagnostic notes appended after 50 KiB / 2000-line tails so `pi-durable` outputLimits never slice off footers. */
function boundInlineNoteText(text: string, maxChars = 512): string {
  const singleLine = text.replace(/[\r\n]+/g, ' ').trim()
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, Math.max(0, maxChars - 3))}...`
}

/** Validate `timeoutMs`: positive finite integer <= cap; fails loudly without silent coercion. */
function assertTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(
      `invalid_timeout: timeoutMs must be an integer in (0, ${MAX_TIMEOUT_MS}], received ${timeoutMs}`,
    )
  }
}

/** Attach an external `AbortSignal` to SDK `Context` (pre-aborted contexts refuse spawning immediately). */
function contextWithSignal(signal: AbortSignal | undefined): Context {
  return signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT)
}

interface ResolvedShellTarget {
  nodeId: string
  cwd: string
  shell: ExecutionEnv
  shellEnv: Record<string, string> | undefined
}

function buildRedactAll(deps: HelmxToolDeps): (text: string) => string {
  // Fallback redaction for inherited host `HELMX_TOKEN`: callers (e.g. direct unit tests) might not register it in
  // `deps.redact`, so capture and redact any non-empty host token across all shell outputs and artifacts.
  const hostToken = process.env['HELMX_TOKEN']
  return (text: string): string => {
    const base = deps.redact(text)
    return hostToken !== undefined && hostToken !== '' ? base.split(hostToken).join('[REDACTED]') : base
  }
}

function createCombinedStreamingRedactor(
  deps: HelmxToolDeps,
  redactAll: (text: string) => string,
): { push(chunk: string): string; flush(): string } {
  const hostToken = process.env['HELMX_TOKEN']
  let hostStream: { push(text: string): string; flush(): string } | undefined
  if (hostToken !== undefined && hostToken !== '') {
    const stash = new SecretStash()
    stash.addRedaction(hostToken)
    hostStream = stash.createStreamingRedactor()
  }
  const primary = deps.createStreamingRedactor?.()
  return {
    push(chunk: string): string {
      if (chunk === '') return ''
      const step1 = primary !== undefined ? primary.push(chunk) : redactAll(chunk)
      return hostStream !== undefined ? hostStream.push(step1) : step1
    },
    flush(): string {
      const step1 = primary !== undefined ? primary.flush() : ''
      const step2 = hostStream !== undefined ? hostStream.push(step1) + hostStream.flush() : step1
      return redactAll(step2)
    },
  }
}

function prepareShellTarget(
  deps: HelmxToolDeps,
  options: {
    requestedCwd: string
    nodeId: string
    conversationId?: number
    env?: Record<string, string>
    apiEnv?: ExecutionEnv
    redactAll: (text: string) => string
  },
):
  | { ok: true; target: ResolvedShellTarget }
  | { ok: false; kind: 'invalid_path' | 'remote_guard'; message: string; nodeId: string; cwd?: string } {
  const { nodeId, requestedCwd, conversationId, apiEnv, redactAll } = options
  const platformInfo = targetPlatformForNode(deps.envFabric, nodeId)
  const cwdNorm = normalizePathForTarget(requestedCwd, platformInfo)
  if (!cwdNorm.ok) {
    return {
      ok: false,
      kind: 'invalid_path',
      message: redactAll(invalidPathText(cwdNorm)),
      nodeId,
    }
  }
  const cwd = cwdNorm.path
  if (nodeId !== 'local') {
    const guardOutput = remoteShellGuardText(deps.envFabric, nodeId)
    if (guardOutput !== undefined) {
      return { ok: false, kind: 'remote_guard', message: guardOutput, nodeId, cwd }
    }
  }

  // The execution substrate is always injected: the conversation-scoped target composes managed env options
  // (managed token / conversation id / secrets) inside the fabric, so no local-only fallback exists.
  const shell: ExecutionEnv =
    apiEnv !== undefined && apiEnv.cwd === cwd
      ? apiEnv
      : deps.envFabric.envForTarget({
          nodeId,
          cwd,
          ...(conversationId === undefined ? {} : { conversationId }),
        })

  return {
    ok: true,
    target: { nodeId, cwd, shell, shellEnv: options.env },
  }
}

function countNewlines(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

function countTextLines(text: string): number {
  if (text.length === 0) return 0
  const newlines = countNewlines(text)
  return text.charCodeAt(text.length - 1) === 10 ? newlines : newlines + 1
}

function sliceLastLines(text: string, maxLines: number): { text: string; truncated: boolean } {
  if (text.length === 0 || maxLines <= 0) {
    return text.length === 0 ? { text: '', truncated: false } : { text: '', truncated: true }
  }
  const endLimit = text.charCodeAt(text.length - 1) === 10 ? text.length - 1 : text.length
  let seen = 0
  for (let i = endLimit - 1; i >= 0; i -= 1) {
    if (text.charCodeAt(i) === 10) {
      seen += 1
      if (seen === maxLines) {
        return { text: text.slice(i + 1), truncated: true }
      }
    }
  }
  return { text, truncated: false }
}

function tailUtf8Safe(text: string, maxBytes: number): { text: string; sliced: boolean } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return { text, sliced: false }
  let start = buf.byteLength - maxBytes
  while (start < buf.byteLength && (buf[start]! & 0xc0) === 0x80) {
    start += 1
  }
  return { text: buf.subarray(start).toString('utf8'), sliced: true }
}

interface TailChunk {
  text: string
  bytes: number
  newlines: number
}

/**
 * Amortized O(N) rolling tail buffer retaining at most `maxLines` / `maxBytes` of UTF-8 output.
 * Coalesces small chunks before pushing to a head-indexed queue so `dd bs=1` byte floods stay sub-millisecond.
 */
class RollingTailBuffer {
  private readonly chunks: TailChunk[] = []
  private head = 0
  private pending = ''
  private queueBytes = 0
  private queueNewlines = 0
  private totalBytes = 0
  private totalNewlines = 0
  private hasAnyOutput = false
  private lastCharCode = 0
  private droppedBy: 'lines' | 'bytes' | undefined

  constructor(
    private readonly maxLines: number,
    private readonly maxBytes: number,
  ) {}

  push(text: string): void {
    if (text.length === 0) return
    this.hasAnyOutput = true
    this.lastCharCode = text.charCodeAt(text.length - 1)
    this.totalBytes += Buffer.byteLength(text, 'utf8')
    this.totalNewlines += countNewlines(text)
    this.pending += text
    if (this.pending.length >= TAIL_COALESCE_CHARS) {
      this.flushPendingChunk()
    }
  }

  private flushPendingChunk(): void {
    if (this.pending.length === 0) return
    let text = this.pending
    this.pending = ''
    let bytes = Buffer.byteLength(text, 'utf8')
    // Guard against a multi-megabyte single chunk with no newlines holding memory between flushes.
    if (bytes > this.maxBytes * 2) {
      this.chunks.length = 0
      this.head = 0
      this.queueBytes = 0
      this.queueNewlines = 0
      text = tailUtf8Safe(text, this.maxBytes).text
      bytes = Buffer.byteLength(text, 'utf8')
      this.droppedBy ??= 'bytes'
    }
    this.chunks.push({ text, bytes, newlines: countNewlines(text) })
    this.queueBytes += bytes
    this.queueNewlines += this.chunks[this.chunks.length - 1]!.newlines
    this.trimQueue()
  }

  private trimQueue(): void {
    while (this.chunks.length - this.head > 1) {
      const oldest = this.chunks[this.head]!
      const excessBytes = this.queueBytes - oldest.bytes >= this.maxBytes
      const excessLines = this.queueNewlines - oldest.newlines >= this.maxLines
      if (!excessBytes && !excessLines) break
      this.head += 1
      this.queueBytes -= oldest.bytes
      this.queueNewlines -= oldest.newlines
      this.droppedBy ??= excessBytes ? 'bytes' : 'lines'
    }
    if (this.head > 64) {
      this.chunks.splice(0, this.head)
      this.head = 0
    }
  }

  finish(redactAll: (text: string) => string): {
    text: string
    truncated: boolean
    truncatedBy: 'lines' | 'bytes' | undefined
    totalLines: number
    totalBytes: number
    retainedLines: number
    retainedBytes: number
  } {
    this.flushPendingChunk()
    const rawCombined = this.chunks.slice(this.head).map((c) => c.text).join('')
    const safeCombined = redactAll(rawCombined)
    const lineTrim = sliceLastLines(safeCombined, this.maxLines)
    const byteTrim = tailUtf8Safe(lineTrim.text, this.maxBytes)

    let truncatedBy = this.droppedBy
    if (byteTrim.sliced) truncatedBy ??= 'bytes'
    else if (lineTrim.truncated) truncatedBy ??= 'lines'

    const totalLines = !this.hasAnyOutput
      ? 0
      : this.lastCharCode === 10
        ? this.totalNewlines
        : this.totalNewlines + 1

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

/** Truncation footer of a bounded tail (single wording for `bash` tool output and verification gate diagnostics). */
function tailTruncationNote(tail: TailSummary): string {
  return tail.truncated
    ? `\n\n[Output truncated (${tail.truncatedBy ?? 'limit'}): showing trailing ${tail.retainedLines} lines / ${tail.retainedBytes} bytes of ${tail.totalLines} lines / ${tail.totalBytes} total bytes]`
    : ''
}

/**
 * Bounded-tail output collector for diagnostic-only callers (verification gates). Redacts while streaming so a
 * secret split across chunks — or straddling the tail cut — never survives, then retains only the trailing tail.
 */
function createTailCollector(
  deps: HelmxToolDeps,
  redactAll: (text: string) => string,
  limits: { tailBytes: number; tailLines: number },
): { push(text: string): void; finish(): TailSummary } {
  const buffer = new RollingTailBuffer(limits.tailLines, limits.tailBytes)
  const redactor = createCombinedStreamingRedactor(deps, redactAll)
  return {
    push(text: string): void {
      const safeDelta = redactor.push(text)
      if (safeDelta !== '') buffer.push(safeDelta)
    },
    finish(): TailSummary {
      const flushed = redactor.flush()
      if (flushed !== '') buffer.push(flushed)
      return buffer.finish(redactAll)
    },
  }
}

async function readSpillFileBounded(
  shell: ExecutionEnv,
  spillPath: string,
): Promise<{ ok: true; text: string; capped: boolean; totalBytes: number } | { ok: false; error: string }> {
  const openR = await shell.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT)
  if (!openR.ok) {
    return { ok: false, error: openR.error.message }
  }
  const reader = openR.value
  try {
    const infoR = await reader.info(BACKGROUND_CONTEXT)
    if (!infoR.ok) {
      return { ok: false, error: infoR.error.message }
    }
    const totalBytes = infoR.value.size
    const targetBytes = Math.min(totalBytes, MAX_ARTIFACT_BYTES)
    const capped = totalBytes > MAX_ARTIFACT_BYTES
    const decoder = new StringDecoder('utf8')
    let text = ''
    let offset = 0
    while (offset < targetBytes) {
      const length = Math.min(BASH_SPILL_READ_CHUNK_BYTES, targetBytes - offset)
      const chunkR = await reader.read(offset, length, BACKGROUND_CONTEXT)
      if (!chunkR.ok) {
        return { ok: false, error: chunkR.error.message }
      }
      if (chunkR.value.byteLength === 0) break
      const view = Buffer.from(chunkR.value.buffer, chunkR.value.byteOffset, chunkR.value.byteLength)
      text += decoder.write(view)
      offset += chunkR.value.byteLength
    }
    if (!capped) {
      text += decoder.end()
    }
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
  if (!readR.ok) {
    return `\n[Note: failed to collect spilled command output (${boundInlineNoteText(redactAll(readR.error))})]`
  }
  const redactedFull = redactAll(readR.text)
  const capNote = readR.capped
    ? `\n[Note: full command output (${readR.totalBytes} bytes) exceeded the 15 MiB artifact cap; saved artifact contains the first 15 MiB]`
    : ''
  if (deps.artifacts.writeSpillArtifact !== undefined) {
    const meta = await deps.artifacts.writeSpillArtifact(conversationId, callId, redactedFull)
    return `${capNote}\n${formatArtifactSpillMarker(meta)}`
  }
  const spill = await deps.artifacts.spill(conversationId, callId, redactedFull)
  if (spill.artifact !== undefined) {
    return `${capNote}\n${formatArtifactSpillMarker(spill.artifact)}`
  }
  return capNote
}

/**
 * Real shell execution (shared by `runGate` and `/api/env/exec`). Delegates to SDK `NodeExecutionEnv`:
 * process-group spawning, timeout/abort group termination, per-stream incremental UTF-8 decoding, arrival-order
 * aggregation. Never fabricates success; exceeds limits -> `output_limit_exceeded`.
 */
export async function runShell(
  deps: HelmxToolDeps,
  command: string,
  options: {
    cwd?: string
    conversationId?: number
    /** Target compute node (falls back to conversation binding, then `'local'`). */
    nodeId?: string
    timeoutMs?: number
    signal?: AbortSignal
    maxOutputBytes?: number
    /**
     * Bounded-tail collection for diagnostic-only callers (verification gates): redacts while streaming, keeps only
     * the trailing `tailBytes` / `tailLines` and appends a truncation note. Output volume never fails the run — the
     * verdict follows the process outcome alone. Replaces the `maxOutputBytes` aggregation.
     */
    tailOutput?: { tailBytes: number; tailLines: number }
    /**
     * Per-chunk streaming callback (`stdout`/`stderr` in arrival order; aggregation budget still applies):
     * used by `POST /api/env/exec` NDJSON streaming without altering aggregate redaction semantics.
     */
    onOutputChunk?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void
    /**
     * Caller-injected environment (e.g. Herdr plugin `Profile.runtime.env` + managed env): overrides matching
     * keys from `process.env`, while managed variables (`HELMX_*` and managed tokens) remain pinned.
     */
    env?: Record<string, string>
  } = {},
): Promise<ShellRunResult> {
  const requestedCwd = options.cwd ?? deps.defaultCwd
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  assertTimeoutMs(timeoutMs)
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES
  // Node resolution: explicit `nodeId` > conversation binding (`nodeIdOf`) > `'local'`.
  const explicitNodeId = options.nodeId ?? (options.conversationId !== undefined ? deps.nodeIdOf?.(options.conversationId) : undefined)
  const nodeId = explicitNodeId ?? 'local'
  const redactAll = buildRedactAll(deps)
  const prepared = prepareShellTarget(deps, {
    requestedCwd,
    nodeId,
    ...(options.conversationId === undefined ? {} : { conversationId: options.conversationId }),
    ...(options.env === undefined ? {} : { env: options.env }),
    redactAll,
  })
  if (!prepared.ok) {
    return {
      ok: false,
      exitCode: null,
      output: prepared.message,
      timedOut: false,
      signal: null,
      ...(prepared.kind === 'remote_guard' ? { nodeId: prepared.nodeId, cwd: prepared.cwd } : {}),
    }
  }
  const { cwd, shell, shellEnv } = prepared.target
  // Echo execution facts (`nodeId` + normalized starting `cwd`) into shell output; internal only,
  // excluded from the HTTP `EnvExecResponse` protocol payload.
  const withTarget = (r: ShellRunResult): ShellRunResult => ({ ...r, nodeId, cwd })
  // Arrival-order aggregation (stdout/stderr interleaved by arrival order, never stdout-then-stderr).
  // Redact across complete concatenated output so secrets split across chunks still match completely.
  // Streaming mode (`onOutputChunk`) uses a smaller aggregation budget and fails explicitly with `output_limit_exceeded`
  // on overflow (streaming clients already received all chunks; terminal output is purely diagnostic).
  const aggregateLimit = options.onOutputChunk !== undefined ? STREAM_AGGREGATE_LIMIT_BYTES : maxOutputBytes
  // Bounded-tail mode (verification gates): output is diagnostic only, so volume never decides the verdict.
  const tail =
    options.tailOutput === undefined ? undefined : createTailCollector(deps, redactAll, options.tailOutput)
  let combined = ''
  let outputBytes = 0
  let exceeded = false
  const result = await shell.exec(
    command,
    {
      cwd,
      ...(shellEnv === undefined ? {} : { env: shellEnv }),
      timeout: timeoutMs / 1000,
      onOutput: (text, _ctx, info) => {
        // Streaming chunk delivery runs unaffected by hub-side terminal diagnostic aggregation overflow.
        if (options.onOutputChunk !== undefined) {
          try {
            options.onOutputChunk({ stream: info.stream, text })
          } catch {
            // Streaming callback errors do not halt aggregation.
          }
        }
        if (tail !== undefined) {
          tail.push(text)
          return
        }
        if (exceeded) return
        outputBytes += Buffer.byteLength(text, 'utf8')
        if (outputBytes > aggregateLimit) {
          exceeded = true
          combined = ''
          return
        }
        combined += text
      },
    },
    contextWithSignal(options.signal),
  )
  const errorCode: string | undefined = !result.ok ? (result.error.code as string) : undefined
  const timedOut = !result.ok && errorCode === 'timeout'
  const aborted = !result.ok && errorCode === 'aborted'
  const exitCode = result.ok ? result.value.exitCode : null
  const rawSignal = result.ok
    ? (result.value as { signal?: string | null }).signal
    : (result.error as { signal?: string | null }).signal
  const signal = typeof rawSignal === 'string' && rawSignal !== '' ? rawSignal : null
  const statusTag = !result.ok
    ? aborted
      ? 'aborted'
      : timedOut
        ? `timeout after ${timeoutMs}ms`
        : errorCode!
    : undefined

  if (tail !== undefined) {
    // The verdict follows the process outcome alone; only the diagnostics are bounded.
    const tailResult = tail.finish()
    const body = `${tailResult.text}${tailTruncationNote(tailResult)}`
    if (!result.ok) {
      return withTarget({
        ok: false,
        exitCode: null,
        output: redactAll(`${body}${body === '' ? '' : '\n'}[shell ${statusTag}: ${result.error.message}]`),
        timedOut,
        signal,
        ...(errorCode !== undefined ? { errorCode } : {}),
      })
    }
    return withTarget({
      ok: result.value.exitCode === 0,
      exitCode: result.value.exitCode,
      output: redactAll(body),
      timedOut: false,
      signal,
    })
  }
  if (exceeded) {
    const limit = options.onOutputChunk !== undefined ? aggregateLimit : maxOutputBytes
    const streamNote =
      options.onOutputChunk !== undefined
        ? ' (streaming mode: all chunks were already pushed; only terminal diagnostic aggregation exceeded the cap)'
        : ''
    const overflowMsg =
      `output_limit_exceeded: output exceeded ${limit}-byte aggregation cap and aggregation was aborted.${streamNote} ` +
      'Redirect output to a file and read it paginated with read_artifact/read, or narrow the command output.'
    const statusSuffix =
      !result.ok && statusTag !== undefined ? `\n[shell ${statusTag}: ${result.error.message}]` : ''
    return withTarget({
      ok: false,
      exitCode,
      output: redactAll(`${overflowMsg}${statusSuffix}`),
      timedOut,
      signal,
      ...(errorCode !== undefined ? { errorCode } : {}),
    })
  }
  if (!result.ok) {
    // Preserve explicit errorCode & unknown disconnect semantics without discarding aggregated partial output.
    return withTarget({
      ok: false,
      exitCode: null,
      output: redactAll(
        combined + (combined === '' ? '' : '\n') + `[shell ${statusTag}: ${result.error.message}]`,
      ),
      timedOut,
      signal,
      ...(errorCode !== undefined ? { errorCode } : {}),
    })
  }
  return withTarget({
    ok: result.value.exitCode === 0,
    exitCode: result.value.exitCode,
    output: redactAll(combined),
    timedOut: false,
    signal,
  })
}

/**
 * Gate verification command runner (shared by standalone subagents and Workflow adapters; guaranteed single execution).
 * `env` keeps local Gate consistent with real Herdr task environments (plugins pass `Profile.runtime.env` +
 * managed env via `spawnEnv`, sharing the same CI/tool PATH); managed variables stay pinned.
 * Optional `timeoutMs` (default `120_000`) bounds each gate run; `runShell` kills the entire process group
 * (`SIGTERM` -> `SIGKILL`) on timeout and surfaces `{ timedOut: true, exitCode: null }`.
 * Failures never report success; outputs are redacted. Output volume never decides the verdict: only the trailing
 * `GATE_TAIL` diagnostics are kept, so a verbose passing command (e.g. a full `pnpm verify`) still passes.
 */
export async function runGate(
  deps: HelmxToolDeps,
  command: string,
  options: {
    cwd?: string
    conversationId?: number
    nodeId?: string
    /** Per-run gate timeout in ms (default `120_000`; integer in `(0, 1_800_000]` validated by `runShell`). */
    timeoutMs?: number
    signal?: AbortSignal
    env?: Record<string, string>
  } = {},
): Promise<{ ok: boolean; output: string; exitCode: number | null; timedOut: boolean }> {
  const result = await runShell(deps, command, {
    ...options,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    tailOutput: GATE_TAIL,
  })
  return { ok: result.ok, output: result.output, exitCode: result.exitCode, timedOut: result.timedOut }
}

/**
 * Synthetic model-channel hint when `bash` exits non-zero with empty output (`structuredOutput.output` stays `""`).
 * Must stay aligned with `isSyntheticBashEmptyExitText` in `@helmx/web` so the UI suppresses duplicate `<pre>` blocks.
 */
export function formatBashEmptyNonZeroOutput(exitCode: number): string {
  return `[exit code ${exitCode} (no output)]`
}

const bashParameters = obj({
  command: str({ description: 'Shell command to execute' }),
  timeoutMs: opt(
    int({
      minimum: 1,
      maximum: MAX_TIMEOUT_MS,
      description: `Timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${MAX_TIMEOUT_MS})`,
    }),
  ),
})

/** `bash` tool (SDK `defineTool`; streams redacted chunks live, keeps 2,000-line / 50 KiB tail, spills excess to artifact). */
export function createBashTool(deps: HelmxToolDeps): ToolRegistration<typeof bashParameters> {
  return defineTool({
    name: 'bash',
    description:
      'Run a shell command in conversation cwd on the bound node (default 120s, max 1800s). Run long commands in the foreground with a higher timeoutMs rather than detaching to the background and polling with sleep/tail across tool calls. Retains trailing 2000 lines / 50 KiB and spills excess output to an artifact (paginate with read_artifact).',
    parameters: bashParameters,
    // Reserve footer headroom above bash's 50 KiB / 2000-line rolling tail so pi-durable retains
    // `[Output truncated ...]`, `[Artifact] id=...`, and bounded `[shell ...]` status lines intact.
    outputLimits: {
      maxBytes: BASH_TAIL_MAX_BYTES + 8192,
      maxLines: BASH_TAIL_MAX_LINES + 64,
      retain: 'tail',
    },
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
      const execCtx: Context = context ?? BACKGROUND_CONTEXT
      const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const redactAll = buildRedactAll(deps)
      try {
        assertTimeoutMs(timeoutMs)
      } catch (error) {
        // Argument errors such as `invalid_timeout` fail explicitly without silent defaulting (rethrows if already aborted).
        throwIfToolAborted(execCtx.abortSignal)
        return {
          output: [{ type: 'text', text: redactAll(String(error)) }],
          isError: true,
        }
      }

      const agent = await api.agent(execCtx)
      const requestedCwd = agent.cwd ?? deps.defaultCwd
      const conversationId = api.conversationId as number
      const nodeId = deps.nodeIdOf?.(conversationId) ?? 'local'
      const prepared = prepareShellTarget(deps, {
        requestedCwd,
        nodeId,
        conversationId,
        ...(api.env === undefined ? {} : { apiEnv: api.env }),
        redactAll,
      })

      if (!prepared.ok) {
        const structured = redactJsonValue(
          {
            ok: false,
            exitCode: null,
            output: prepared.message,
            timedOut: false,
            nodeId: prepared.nodeId,
            ...(prepared.cwd !== undefined ? { cwd: prepared.cwd } : {}),
          },
          redactAll,
        )
        const { output: _uiDropped, ...uiFacts } = structured as Record<string, JsonValue>
        return {
          output: [{ type: 'text', text: prepared.message }],
          isError: true,
          structuredOutput: structured as JsonValue,
          details: uiFacts as JsonValue,
        }
      }

      const { cwd, shell, shellEnv } = prepared.target
      const redactor = createCombinedStreamingRedactor(deps, redactAll)
      const tail = new RollingTailBuffer(BASH_TAIL_MAX_LINES, BASH_TAIL_MAX_BYTES)
      const pushLive = (safeDelta: string): void => {
        if (safeDelta === '' || typeof api.output !== 'function') return
        try {
          api.output(safeDelta)
        } catch {
          // Ignore late output after tool call settlement.
        }
      }

      let spillPath: string | undefined
      try {
        const execResult = await shell.exec(
          args.command,
          {
            cwd,
            ...(shellEnv === undefined ? {} : { env: shellEnv }),
            timeout: timeoutMs / 1000,
            spill: { afterBytes: BASH_TAIL_MAX_BYTES, afterLines: BASH_TAIL_MAX_LINES },
            onOutput: (text) => {
              const safeDelta = redactor.push(text)
              if (safeDelta !== '') {
                tail.push(safeDelta)
                pushLive(safeDelta)
              }
            },
          },
          contextWithSignal(execCtx.abortSignal),
        )
        const flushed = redactor.flush()
        if (flushed !== '') {
          tail.push(flushed)
          pushLive(flushed)
        }
        spillPath = execResult.ok ? execResult.value.spillPath : execResult.error.spillPath
        // Do not write meaningless spill artifact files during shutdown/cancellation windows.
        throwIfToolAborted(execCtx.abortSignal)

        const tailResult = tail.finish(redactAll)
        let bodyText = tailResult.text
        if (!execResult.ok) {
          const error = execResult.error
          const statusLine =
            error.code === 'unknown'
              ? `[shell unknown: ${error.message}]`
              : error.code === 'timeout'
                ? `[shell timeout after ${timeoutMs}ms: ${error.message}]`
                : `[shell ${error.code}: ${error.message}]`
          const boundedStatus = boundInlineNoteText(redactAll(statusLine))
          bodyText = bodyText === '' ? boundedStatus : `${bodyText}\n${boundedStatus}`
        }

        let artifactNote = ''
        if (spillPath !== undefined) {
          artifactNote = await persistShellSpillToArtifact(
            shell,
            deps,
            conversationId,
            api.callId,
            spillPath,
            redactAll,
          )
        }
        const truncationNote = tailTruncationNote(tailResult)
        const fallbackNote = tailResult.truncated && spillPath === undefined
          ? '\n[Note: environment did not provide a spill file for omitted prefix]'
          : ''
        const extraNote = artifactNote !== '' ? artifactNote : fallbackNote
        const finalText = redactAll(`${bodyText}${truncationNote}${extraNote}`)

        const ok = execResult.ok && execResult.value.exitCode === 0
        const exitCode = execResult.ok ? execResult.value.exitCode : null
        const timedOut = !execResult.ok && execResult.error.code === 'timeout'
        const modelText =
          execResult.ok && exitCode !== null && exitCode !== 0 && finalText === ''
            ? formatBashEmptyNonZeroOutput(exitCode)
            : finalText

        // Structured echo of real execution facts (`nodeId` + normalized starting `cwd`); details are persisted
        // to the UI channel without duplicating `output`.
        const structured = redactJsonValue(
          {
            ok,
            exitCode,
            output: finalText,
            timedOut,
            nodeId,
            cwd,
          },
          redactAll,
        )
        const { output: _uiDropped, ...uiFacts } = structured as Record<string, JsonValue>
        return {
          output: [{ type: 'text', text: modelText }],
          isError: !ok,
          structuredOutput: structured as JsonValue,
          details: uiFacts as JsonValue,
        }
      } finally {
        if (spillPath !== undefined) {
          await shell.remove(spillPath, undefined, BACKGROUND_CONTEXT).catch(() => undefined)
        }
      }
    },
  })
}
