/**
 * Hub-side `PipeProcessHandle` over an established `/ws/node-pipe` binary-framed WS `Duplex`.
 */
import { PassThrough, Writable, type Duplex } from 'node:stream'
import {
  HelmxError,
  NODE_PIPE_FRAME,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeExitPayload,
  type PipeProcessExit,
  type PipeProcessHandle,
} from '@helmx/protocol'
import { PipeFrameDecoder, encodePipeFrame, encodePipeFramesChunked } from './pipe-framing.js'

const CLOSE_GRACE_MS = 2_000
const noopError = (): void => undefined

export interface CreateRemotePipeHandleOptions {
  pipeId: string
  nodeId: string
  duplex: Duplex
}

const toBuffer = (raw: Buffer | Uint8Array | string, encoding: BufferEncoding = 'utf8'): Buffer =>
  typeof raw === 'string'
    ? Buffer.from(raw, encoding)
    : Buffer.isBuffer(raw)
      ? raw
      : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)

function parseExitPayload(payload: Buffer): NodePipeExitPayload | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(payload.toString('utf8')) } catch { return undefined }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const { exitCode, signal, spawnError } = parsed as Record<string, unknown>
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isInteger(exitCode))) return undefined
  if (signal !== null && typeof signal !== 'string') return undefined
  if (spawnError !== undefined && typeof spawnError !== 'string') return undefined
  return { exitCode, signal, ...(spawnError !== undefined ? { spawnError } : {}) }
}

export function createRemotePipeHandle(options: CreateRemotePipeHandleOptions): PipeProcessHandle {
  const { pipeId, nodeId, duplex } = options
  const decoder = new PipeFrameDecoder(NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES)
  const stdout = new PassThrough({ highWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES })
  const stderr = new PassThrough({ highWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES })

  let exitSettled = false
  let closeRequested = false
  let closeTimer: NodeJS.Timeout | undefined
  let transportFailure: HelmxError | undefined
  const backpressured = { stdout: false, stderr: false }

  let resolveExited!: (result: PipeProcessExit) => void
  let rejectExited!: (error: HelmxError) => void
  const exited = new Promise<PipeProcessExit>((resolve, reject) => { resolveExited = resolve; rejectExited = reject })
  exited.catch(() => undefined)

  const pipeErr = (code: string, message: string, extra?: Record<string, unknown>) =>
    new HelmxError(code, message, 502, { nodeId, pipeId, ...extra })

  const clearCloseTimer = () => { if (closeTimer !== undefined) { clearTimeout(closeTimer); closeTimer = undefined } }

  const updateDuplexPause = () => {
    if (duplex.destroyed) return
    if (backpressured.stdout || backpressured.stderr) duplex.pause()
    else duplex.resume()
  }

  const writeOutput = (key: 'stdout' | 'stderr', stream: PassThrough, payload: Buffer) => {
    if (payload.length === 0 || stream.destroyed) return
    if (!stream.write(payload) && !backpressured[key]) {
      backpressured[key] = true
      updateDuplexPause()
      stream.once('drain', () => { backpressured[key] = false; updateDuplexPause() })
    }
  }

  const writeFramesToDuplex = (frames: Buffer[], callback: (error?: Error | null) => void): void => {
    let idx = 0
    const step = (): void => {
      while (idx < frames.length) {
        if (duplex.destroyed || !duplex.writable || exitSettled) {
          callback(transportFailure ?? pipeErr('node_pipe_closed', `node ${nodeId} pipe ${pipeId} closed before stdin write completed`))
          return
        }
        if (!duplex.write(frames[idx++]!)) {
          const cleanup = () => {
            duplex.removeListener('drain', onDrain)
            duplex.removeListener('close', onClosed)
            duplex.removeListener('error', onClosed)
          }
          const onDrain = () => { cleanup(); step() }
          const onClosed = (err?: Error) => {
            cleanup()
            callback(err ?? transportFailure ?? pipeErr('node_pipe_closed', `node ${nodeId} pipe ${pipeId} closed while waiting for backpressure drain`))
          }
          duplex.once('drain', onDrain)
          duplex.once('close', onClosed)
          duplex.once('error', onClosed)
          return
        }
      }
      callback()
    }
    step()
  }

  const stdin = new Writable({
    highWaterMark: NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
    write(chunk: Buffer | string | Uint8Array, encoding: BufferEncoding, callback) {
      if (exitSettled || duplex.destroyed || !duplex.writable) {
        callback(transportFailure ?? pipeErr('node_pipe_closed', `node ${nodeId} pipe ${pipeId} is closed`))
        return
      }
      const frames = encodePipeFramesChunked(NODE_PIPE_FRAME.STDIN, toBuffer(chunk, encoding))
      if (frames.length === 0) callback()
      else writeFramesToDuplex(frames, callback)
    },
    final(callback) {
      if (exitSettled || duplex.destroyed || !duplex.writable) callback()
      else writeFramesToDuplex([encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF)], callback)
    },
  })

  stdin.on('error', noopError)
  stdout.on('error', noopError)
  stderr.on('error', noopError)

  const failTransport = (error: HelmxError): void => {
    transportFailure ??= error
    clearCloseTimer()
    if (!exitSettled) { exitSettled = true; rejectExited(error) }
    if (!stdin.destroyed) stdin.destroy(error)
    if (!stdout.destroyed) stdout.destroy(error)
    if (!stderr.destroyed) stderr.destroy(error)
    if (!duplex.destroyed) duplex.destroy(error)
  }

  duplex.on('data', (raw: Buffer | Uint8Array | string) => {
    if (exitSettled) return
    let frames
    try {
      frames = decoder.push(toBuffer(raw))
    } catch (err) {
      failTransport(err instanceof HelmxError ? err : pipeErr('node_pipe_protocol_error', `node ${nodeId} pipe ${pipeId} protocol error: ${err instanceof Error ? err.message : String(err)}`))
      return
    }
    for (const frame of frames) {
      if (exitSettled) return
      if (frame.type === NODE_PIPE_FRAME.STDOUT) { writeOutput('stdout', stdout, frame.payload); continue }
      if (frame.type === NODE_PIPE_FRAME.STDERR) { writeOutput('stderr', stderr, frame.payload); continue }
      if (frame.type === NODE_PIPE_FRAME.EXIT) {
        const payload = parseExitPayload(frame.payload)
        if (!payload) { failTransport(pipeErr('node_pipe_protocol_error', `node ${nodeId} pipe ${pipeId} received malformed exit frame`)); return }
        exitSettled = true
        clearCloseTimer()
        if (!stdout.destroyed) stdout.end()
        if (!stderr.destroyed) stderr.end()
        if (!stdin.destroyed) stdin.destroy()
        if (payload.spawnError) rejectExited(pipeErr('node_pipe_spawn_failed', `node ${nodeId} pipe ${pipeId} spawn failed: ${payload.spawnError}`, { spawnError: payload.spawnError }))
        else resolveExited({ exitCode: payload.exitCode, signal: payload.signal })
        if (!duplex.destroyed && duplex.writable) duplex.end()
        return
      }
      failTransport(pipeErr('node_pipe_protocol_error', `node ${nodeId} pipe ${pipeId} received unexpected inbound frame type 0x${frame.type.toString(16)}`, { frameType: frame.type }))
      return
    }
  })

  const normalizeCloseError = (err?: unknown): HelmxError => {
    if (err instanceof HelmxError && (err.code === 'node_pipe_closed' || err.code === 'node_pipe_protocol_error')) return err
    const detail = err instanceof Error ? err.message : err !== undefined ? String(err) : 'stream closed unexpectedly'
    return pipeErr('node_pipe_closed', `node ${nodeId} pipe ${pipeId} closed unexpectedly: ${detail}`)
  }

  duplex.once('error', (err) => { if (!exitSettled) failTransport(normalizeCloseError(err)) })
  duplex.on('error', noopError)
  duplex.once('end', () => { if (!exitSettled) failTransport(normalizeCloseError('transport ended before process exit frame')) })
  duplex.once('close', () => { clearCloseTimer(); if (!exitSettled) failTransport(normalizeCloseError('transport closed before process exit frame')) })

  const kill = (signal: NodeJS.Signals = 'SIGTERM'): void => {
    if (exitSettled || duplex.destroyed || !duplex.writable) return
    try { duplex.write(encodePipeFrame(NODE_PIPE_FRAME.KILL, Buffer.from(JSON.stringify({ signal }), 'utf8'))) } catch { /* closing */ }
  }

  const close = (): void => {
    if (closeRequested) return
    closeRequested = true
    if (!exitSettled && !duplex.destroyed && duplex.writable) {
      kill('SIGTERM')
      closeTimer = setTimeout(() => {
        if (!exitSettled && !duplex.destroyed) failTransport(pipeErr('node_pipe_closed', `node ${nodeId} pipe ${pipeId} closed locally (grace period elapsed)`))
      }, CLOSE_GRACE_MS)
      closeTimer.unref?.()
    } else if (!exitSettled) {
      failTransport(pipeErr('node_pipe_closed', `node ${nodeId} pipe ${pipeId} closed locally`))
    }
    if (!stdin.destroyed) stdin.destroy()
  }

  return { pipeId, stdin, stdout, stderr, exited, kill, close }
}
