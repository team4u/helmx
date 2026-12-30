/**
 * Shell execution engine (`runShell` / `runGate` / `bash` tool): cross-node execution via EnvFabric,
 * target-platform path normalization, streaming SecretStash + host HELMX_TOKEN redaction, bounded tails, and spill artifacts.
 */
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolRegistration } from '@earendil-works/pi-durable'
import { ExecutionError, type ExecutionEnv } from '@earendil-works/pi-durable/env'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { ENV_EXEC_MAX_TIMEOUT_MS, contentReferences, errorMessageOf, redactJsonValue, type ContentProtection } from '@helmx/protocol'
import { truncateUtf8 } from '@helmx/env-io'
import { StringDecoder } from 'node:string_decoder'
import { MAX_ARTIFACT_BYTES, formatArtifactSpillMarker } from '../../services/artifacts.js'
import { SecretStash } from '../../services/secret-stash.js'
import { invalidPathText, normalizePathForTarget, targetPlatformForNode } from '../target-platform.js'
import { throwIfToolAborted, type HelmxToolDeps } from '../tool-deps.js'
import { toolTextError } from './tool-target.js'
import { assertToolEnvTarget, nodeAccessErrorText, remoteGuardText } from './guards.js'
import { assertCurrentProtection, authorizeReferences, captureToolText, ContentBoundaryError, redactAuthorizedValues, rejectTargetReferences, requireReferenceProtection } from './content-boundary.js'
import { prepareReferenceCommand } from './shell-references.js'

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
  assertCurrentProtection(deps, undefined)
  if (!readR.ok) return `\n[Note: failed to collect spilled command output (${boundInlineNoteText(redactAll(readR.error))})]`
  const redactedFull = redactAll(readR.text)
  const capNote = readR.capped ? `\n[Note: full command output (${readR.totalBytes} bytes) exceeded the 15 MiB artifact cap; saved artifact contains the first 15 MiB]` : ''
  return capNote + await persistShellArtifact(deps, conversationId, callId, redactedFull)
}

async function persistShellArtifact(deps: HelmxToolDeps, conversationId: number, callId: string, safeText: string): Promise<string> {
  const meta = deps.artifacts.writeSpillArtifact
    ? await deps.artifacts.writeSpillArtifact(conversationId, callId, safeText)
    : (await deps.artifacts.spill(conversationId, callId, safeText)).artifact
  return meta ? `\n${formatArtifactSpillMarker(meta)}` : ''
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

const shellFailure = { ok: false, exitCode: null, timedOut: false, signal: null } as const

type ProtectedChunk = { stream: 'stdout' | 'stderr'; text: string }

/** Raw output stays private until capture has seen the complete stream. A hole invalidates the entire buffer. */
class ProtectedShellOutput {
  private readonly chunks: ProtectedChunk[] = []
  private bytes = 0
  private transitions = 0
  private incomplete = false

  add(text: string, stream: ProtectedChunk['stream'], skipped = false) {
    if (this.incomplete) return
    this.bytes += Buffer.byteLength(text)
    if (skipped || this.bytes > MAX_ARTIFACT_BYTES || this.chunks.length >= 64 * 1024) {
      this.incomplete = true
      this.chunks.length = 0
      return
    }
    if (!text) return
    const previous = this.chunks.at(-1)
    if (previous && previous.stream !== stream) this.transitions++
    if (previous?.stream === stream && previous.text.length < TAIL_COALESCE_CHARS) previous.text += text
    else this.chunks.push({ stream, text })
  }

  finish(capture: (text: string) => string, observe?: ShellOptions['onOutputChunk']) {
    if (this.incomplete) return { text: '[Shell output omitted: complete output exceeded the protection buffer or the environment skipped data]', incomplete: true }
    const raw = this.chunks.map((chunk) => chunk.text).join('')
    const safe = capture(raw)
    if (this.transitions > 0) {
      const forStream = (stream: ProtectedChunk['stream']) => this.chunks.filter((chunk) => chunk.stream === stream).map((chunk) => chunk.text).join('')
      // A secret may be contiguous in either stream while the arrival order interleaves the other stream.
      const first = this.chunks[0]!.stream
      const left = forStream(first), right = forStream(first === 'stdout' ? 'stderr' : 'stdout')
      const safeLeft = capture(left), safeRight = capture(right)
      const changedInStream = safeLeft !== left || safeRight !== right
      if ((changedInStream && safe !== safeLeft + safeRight) || (this.transitions > 1 && (changedInStream || safe !== raw))) {
        return { text: '[Shell output omitted: protected content in interleaved stdout and stderr]', incomplete: false }
      }
    }
    if (observe) {
      const onlyStream = this.chunks[0]?.stream
      const chunks = safe === raw ? this.chunks : this.transitions === 0 && onlyStream ? [{ stream: onlyStream, text: safe }] : []
      for (const chunk of chunks) {
        try { observe(chunk) } catch { /* disconnected observer */ }
      }
    }
    return { text: safe, incomplete: false }
  }
}

async function executeProtectedShell(
  deps: HelmxToolDeps, protection: ContentProtection, shell: ExecutionEnv, original: string | string[],
  options: ShellOptions & { timeoutMs: number }, target: { nodeId: string; cwd: string }, redact: (text: string) => string,
  bash?: ToolExecutionApi,
): Promise<ShellRunResult> {
  const { conversationId, signal: abort, timeoutMs, tailOutput } = options
  const { nodeId } = target
  let { cwd } = target
  let capture = (text: string): string => captureToolText(deps, protection, conversationId, redact, text)
  const ctx = contextWithSignal(abort)
  try {
    const revision = protection.revision
    const generation = conversationId === undefined ? undefined : protection.useGeneration?.(conversationId)
    let command = original
    let env = options.env
    let approval: Awaited<ReturnType<typeof authorizeReferences>> | undefined
    const references = [...new Set((typeof original === 'string' ? [original] : original).flatMap(contentReferences))]
    if (references.length) {
      if (typeof original !== 'string' || conversationId === undefined) {
        throw new ContentBoundaryError('invalid_content_reference: a shell source command and conversation are required for authorization')
      }
      const prepared = prepareReferenceCommand(original, references)
      const canonical = await shell.canonicalPath(cwd, ctx)
      if (!canonical.ok) throw new ContentBoundaryError('content_target_unavailable: cannot resolve the protected shell working directory')
      approval = await authorizeReferences(deps, protection, {
        conversationId, nodeId, signal: abort, target: { kind: 'shell', cwd: canonical.value, command: original },
      }, references)
      const { values } = approval
      const mask = redactAuthorizedValues(values, redact)
      capture = (text) => captureToolText(deps, protection, conversationId, mask, redact(text))
      const current = await shell.canonicalPath(cwd, ctx)
      if (!current.ok || current.value !== canonical.value) {
        throw new ContentBoundaryError('content_target_changed: the protected shell working directory changed')
      }
      env = { ...env }
      for (const [reference, name] of prepared.names) {
        const value = values.get(reference)!
        if (redact(value) !== value) throw new ContentBoundaryError('content_reference_unavailable: managed values cannot be restored')
        env[name] = value
      }
      cwd = canonical.value
      command = prepared.source
    }
    assertCurrentProtection(deps, protection)
    if (protection.revision !== revision || (references.length && conversationId !== undefined && protection.useGeneration?.(conversationId) !== generation)) {
      throw new ContentBoundaryError('content_protection_changed: review the current policy and retry')
    }
    throwIfToolAborted(abort)
    // Reference authorization can suspend execution for approval.
    if (references.length) deps.assertNodeAccess(nodeId, 'run', conversationId)
    approval?.assertCurrent()
    const output = new ProtectedShellOutput()
    let result: Awaited<ReturnType<ExecutionEnv['exec']>>
    try {
      result = await shell.exec(command, {
        cwd, timeout: timeoutMs / 1000,
        ...(env === undefined ? {} : { env }),
        // Native spills happen before capture. Persist only a projected copy at the tool boundary.
        onOutput(text, _ctx, info) { output.add(text, info.stream, info.skipped !== undefined) },
      }, ctx)
    } catch (error) {
      result = { ok: false, error: new ExecutionError('unknown', errorMessageOf(error)) }
    }
    const outcome = result.ok ? result.value : result.error
    try {
      throwIfToolAborted(abort)
      // Include the diagnostic in the capture buffer so an error cannot disclose the end of a split value.
      if (!result.ok) output.add(result.error.message, 'stderr')
      const full = output.finish(capture, result.ok ? options.onOutputChunk : undefined)
      const errorCode = result.ok ? undefined : result.error.code
      const timedOut = errorCode === 'timeout'
      const exitCode = result.ok ? result.value.exitCode : null
      const signal = 'signal' in outcome && typeof outcome.signal === 'string' && outcome.signal ? outcome.signal : null
      const displayCwd = capture(cwd)
      // Transport failures and timeouts can end in the middle of a value. Keep only the host status.
      if (!result.ok) {
        return { ...shellFailure, output: capture(`[shell ${timedOut ? `timeout after ${timeoutMs}ms` : errorCode}]`),
          timedOut, signal, nodeId, cwd: displayCwd, errorCode }
      }
      if (full.text) {
        try { bash?.output?.(full.text) } catch { /* ignore late output */ }
      }
      const limit = options.onOutputChunk ? STREAM_AGGREGATE_LIMIT_BYTES : options.maxOutputBytes ?? MAX_OUTPUT_BYTES
      const exceeded = full.incomplete || (!tailOutput && Buffer.byteLength(full.text) > limit)
      let body = full.text
      if (tailOutput && !full.incomplete) {
        const tail = new RollingTailBuffer(tailOutput.tailLines, tailOutput.tailBytes)
        tail.push(full.text)
        const summary = tail.finish(redact)
        body = summary.text + tailTruncationNote(summary)
        if (bash && summary.truncated) {
          const safeArtifact = truncateUtf8(full.text, MAX_ARTIFACT_BYTES)
          body += await persistShellArtifact(deps, bash.conversationId, bash.callId, safeArtifact)
          if (safeArtifact !== full.text) body += '\n[Note: protected output exceeded the 15 MiB artifact cap]'
        }
      } else if (exceeded && !full.incomplete) {
        body = `output_limit_exceeded: output exceeded ${limit}-byte aggregation cap.`
      }
      assertCurrentProtection(deps, protection)
      return { ok: !exceeded && exitCode === 0, exitCode, output: body, timedOut, signal, nodeId, cwd: displayCwd }
    } finally {
      if (outcome.spillPath) await shell.remove(outcome.spillPath, undefined, BACKGROUND_CONTEXT).catch(() => undefined)
    }
  } catch (error) {
    if (bash) throwIfToolAborted(abort)
    if (nodeAccessErrorText(error)) throw error
    try {
      const output = error instanceof ContentBoundaryError ? error.message : capture(errorMessageOf(error))
      return { ...shellFailure, output, nodeId, cwd: capture(cwd) }
    } catch (captureError) {
      if (!(captureError instanceof ContentBoundaryError)) throw captureError
      return { ...shellFailure, output: captureError.message, nodeId }
    }
  }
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
  const protection = deps.contentProtection?.()
  const inputCwd = options.cwd ?? deps.defaultCwd
  const capture = protection ? (text: string) => captureToolText(deps, protection, conversationId, redact, text) : redact
  try {
    rejectTargetReferences(inputCwd)
    if (Object.entries(options.env ?? {}).some(([key, value]) => contentReferences(key).length > 0 || contentReferences(value).length > 0)) {
      throw new ContentBoundaryError('invalid_content_reference: references in direct environment overrides are unsupported')
    }
    if ((typeof command === 'string' ? [command] : command).some((part) => contentReferences(part).length > 0)) requireReferenceProtection(protection)
  } catch (error) {
    if (!(error instanceof ContentBoundaryError)) throw error
    return { ...shellFailure, output: error.message, nodeId }
  }
  const normalized = normalizePathForTarget(inputCwd, targetPlatformForNode(deps.envFabric, nodeId))
  try {
    if (!normalized.ok) return { ...shellFailure, output: capture(invalidPathText(normalized)), ...(bash ? { nodeId } : {}) }
    const offline = remoteGuardText(deps.envFabric, nodeId, 'shell')
    if (offline) return { ...shellFailure, output: protection ? capture(offline) : offline, nodeId,
      cwd: protection ? capture(normalized.path) : normalized.path }
  } catch (error) {
    if (!(error instanceof ContentBoundaryError)) throw error
    return { ...shellFailure, output: error.message, nodeId }
  }
  deps.assertNodeAccess(nodeId, 'run', conversationId)
  const cwd = normalized.path
  const injected = bash?.env
  if (bash) assertToolEnvTarget(injected, nodeId, bash.conversationId)
  const shell = injected?.cwd === cwd ? injected : deps.envFabric.envForTarget({
    nodeId, cwd, ...(conversationId !== undefined ? { conversationId } : {}),
  })

  if (protection) return executeProtectedShell(deps, protection, shell, command, options, { cwd, nodeId }, redact, bash)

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
  let protectionChanged = false
  const result = await shell.exec(command, {
    cwd, timeout: timeoutMs / 1000,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(bash ? { spill: { afterBytes: BASH_TAIL_MAX_BYTES, afterLines: BASH_TAIL_MAX_LINES } } : {}),
    onOutput(text, _ctx, info) {
      if (protectionChanged || deps.contentProtection?.()) { protectionChanged = true; return }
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
    if (protectionChanged || deps.contentProtection?.()) {
      if (bash) throwIfToolAborted(options.signal)
      return { ...shellFailure, output: 'content_protection_changed: retry with the current protection provider', nodeId }
    }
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
    assertCurrentProtection(deps, undefined)
    const exitCode = result.ok ? result.value.exitCode : null
    const signal = 'signal' in outcome && typeof outcome.signal === 'string' && outcome.signal ? outcome.signal : null
    return {
      ok: !exceeded && exitCode === 0, exitCode, output: redact(body), timedOut, signal, nodeId, cwd,
      ...(errorCode ? { errorCode } : {}),
    }
  } catch (error) {
    if (!(error instanceof ContentBoundaryError)) throw error
    return { ...shellFailure, output: error.message, nodeId }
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
      }, redactAll, api).catch((error: unknown): ShellRunResult => {
        throwIfToolAborted(execCtx.abortSignal)
        const message = nodeAccessErrorText(error)
        if (!message) throw error
        return { ...shellFailure, output: redactAll(message) }
      })
      const modelText = exitCode !== null && exitCode !== 0 && !output ? formatBashEmptyNonZeroOutput(exitCode) : output
      const structured = redactJsonValue({ ok, exitCode, output, timedOut, ...(nodeId !== undefined ? { nodeId } : {}), ...(cwd !== undefined ? { cwd } : {}) }, redactAll) as Record<string, JsonValue>
      const { output: _, ...details } = structured
      return { output: [{ type: 'text', text: modelText }], isError: !ok, structuredOutput: structured, details }
    },
  })
}
