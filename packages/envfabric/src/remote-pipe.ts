/**
 * Hub-side `PipeProcessHandle` over an established `/ws/node-pipe` binary-framed WS `Duplex`.
 *
 * Framing & flow control:
 * - `stdin`: chunks writes into `<= 256 KiB` `0x01 stdin` frames, awaiting `duplex` `'drain'`
 *   whenever `duplex.write()` returns `false` so backpressure propagates upstream; `stdin.end()`
 *   sends `0x02 stdin_eof` (length 0) without closing the WS so stdout/stderr/exit continue;
 * - `stdout` / `stderr`: decodes `0x03`/`0x04` via `PipeFrameDecoder`, pausing `duplex` whenever
 *   either downstream `PassThrough` hits its 256 KiB `highWaterMark` and resuming on `'drain'`;
 * - `kill(signal)`: sends `0x05 kill` with UTF-8 JSON `{ signal }`;
 * - `0x06 exit`: ends `stdout`/`stderr`, resolves `exited` (or rejects `node_pipe_spawn_failed`
 *   when `spawnError` is set), and closes the WS cleanly;
 * - Abnormal transport loss (`close`/`error`/`end` before `0x06 exit`): never fakes clean EOF;
 *   destroys streams and rejects `exited` with `HelmxError('node_pipe_closed')` (or
 *   `node_pipe_protocol_error` on framing violation).
 */
import { PassThrough, Writable, type Duplex } from 'node:stream'
import {
  HelmxError,
  NODE_PIPE_FRAME,
  NODE_PIPE_MAX_FRAME_PAYLOAD_BYTES,
  type NodePipeExitPayload,
  type NodePipeKillPayload,
  type PipeProcessExit,
  type PipeProcessHandle,
} from '@helmx/protocol'
import { PipeFrameDecoder, encodePipeFrame, encodePipeFramesChunked } from './pipe-framing.js'

const CLOSE_GRACE_MS = 2_000

export interface CreateRemotePipeHandleOptions {
  pipeId: string
  nodeId: string
  duplex: Duplex
}

function toBuffer(raw: Buffer | Uint8Array | string, encoding: BufferEncoding = 'utf8'): Buffer {
  if (typeof raw === 'string') return Buffer.from(raw, encoding)
  return Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
}

const noopError = (): void => undefined

function parseExitPayload(payload: Buffer): NodePipeExitPayload | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload.toString('utf8'))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const o = parsed as Record<string, unknown>
  const exitCode = o['exitCode']
  const signal = o['signal']
  const spawnError = o['spawnError']
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isInteger(exitCode))) {
    return undefined
  }
  if (signal !== null && typeof signal !== 'string') return undefined
  if (spawnError !== undefined && typeof spawnError !== 'string') return undefined
  return {
    exitCode,
    signal,
    ...(spawnError !== undefined ? { spawnError } : {}),
  }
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
  let stdoutBackpressured = false
  let stderrBackpressured = false

  let resolveExited!: (result: PipeProcessExit) => void
  let rejectExited!: (error: HelmxError) => void
  const exited = new Promise<PipeProcessExit>((resolve, reject) => {
    resolveExited = resolve
    rejectExited = reject
  })
  // Prevent unhandledRejection when disconnect happens before caller awaits `exited`.
  exited.catch(() => undefined)

  const clearCloseTimer = (): void => {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer)
      closeTimer = undefined
    }
  }

  const updateDuplexPause = (): void => {
    if (duplex.destroyed) return
    if (stdoutBackpressured || stderrBackpressured) {
      duplex.pause()
    } else {
      duplex.resume()
    }
  }

  const writeOutputStream = (
    stream: PassThrough,
    payload: Buffer,
    isBackpressured: () => boolean,
    setBackpressured: (value: boolean) => void,
  ): void => {
    if (payload.length === 0 || stream.destroyed) return
    const ok = stream.write(payload)
    if (!ok && !isBackpressured()) {
      setBackpressured(true)
      updateDuplexPause()
      stream.once('drain', () => {
        setBackpressured(false)
        updateDuplexPause()
      })
    }
  }

  const writeFramesToDuplex = (frames: Buffer[], callback: (error?: Error | null) => void): void => {
    let idx = 0
    const step = (): void => {
      while (idx < frames.length) {
        if (duplex.destroyed || !duplex.writable || exitSettled) {
          callback(
            transportFailure ??
              new HelmxError(
                'node_pipe_closed',
                `node ${nodeId} pipe ${pipeId} closed before stdin write completed`,
                502,
                { nodeId, pipeId },
              ),
          )
          return
        }
        const ok = duplex.write(frames[idx]!)
        idx += 1
        if (!ok) {
          const onDrain = (): void => {
            cleanup()
            step()
          }
          const onClosed = (err?: Error): void => {
            cleanup()
            callback(
              err ??
                transportFailure ??
                new HelmxError(
                  'node_pipe_closed',
                  `node ${nodeId} pipe ${pipeId} closed while waiting for backpressure drain`,
                  502,
                  { nodeId, pipeId },
                ),
            )
          }
          const cleanup = (): void => {
            duplex.removeListener('drain', onDrain)
            duplex.removeListener('close', onClosed)
            duplex.removeListener('error', onClosed)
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
        callback(
          transportFailure ??
            new HelmxError(
              'node_pipe_closed',
              `node ${nodeId} pipe ${pipeId} is closed`,
              502,
              { nodeId, pipeId },
            ),
        )
        return
      }
      const frames = encodePipeFramesChunked(NODE_PIPE_FRAME.STDIN, toBuffer(chunk, encoding))
      if (frames.length === 0) {
        callback()
        return
      }
      writeFramesToDuplex(frames, callback)
    },
    final(callback) {
      if (exitSettled || duplex.destroyed || !duplex.writable) {
        callback()
        return
      }
      const eofFrame = encodePipeFrame(NODE_PIPE_FRAME.STDIN_EOF)
      writeFramesToDuplex([eofFrame], callback)
    },
  })

  // Permanent floor listeners prevent Node.js EventEmitter TOCTOU crashes when multi-stream callers
  // detach sibling `'error'` listeners between synchronous `destroy(error)` and nextTick `emitErrorNT`.
  stdin.on('error', noopError)
  stdout.on('error', noopError)
  stderr.on('error', noopError)

  const failTransport = (error: HelmxError): void => {
    if (transportFailure === undefined) transportFailure = error
    clearCloseTimer()
    if (!exitSettled) {
      exitSettled = true
      rejectExited(error)
    }
    if (!stdin.destroyed) stdin.destroy(error)
    if (!stdout.destroyed) stdout.destroy(error)
    if (!stderr.destroyed) stderr.destroy(error)
    if (!duplex.destroyed) {
      duplex.destroy(error)
    }
  }

  const onDuplexData = (raw: Buffer | Uint8Array | string): void => {
    if (exitSettled) return
    let frames
    try {
      frames = decoder.push(toBuffer(raw))
    } catch (err) {
      const protocolErr =
        err instanceof HelmxError
          ? err
          : new HelmxError(
              'node_pipe_protocol_error',
              `node ${nodeId} pipe ${pipeId} protocol error: ${err instanceof Error ? err.message : String(err)}`,
              502,
              { nodeId, pipeId },
            )
      failTransport(protocolErr)
      return
    }
    for (const frame of frames) {
      if (exitSettled) return
      switch (frame.type) {
        case NODE_PIPE_FRAME.STDOUT: {
          writeOutputStream(stdout, frame.payload, () => stdoutBackpressured, (v) => {
            stdoutBackpressured = v
          })
          break
        }
        case NODE_PIPE_FRAME.STDERR: {
          writeOutputStream(stderr, frame.payload, () => stderrBackpressured, (v) => {
            stderrBackpressured = v
          })
          break
        }
        case NODE_PIPE_FRAME.EXIT: {
          const payload = parseExitPayload(frame.payload)
          if (payload === undefined) {
            failTransport(
              new HelmxError(
                'node_pipe_protocol_error',
                `node ${nodeId} pipe ${pipeId} received malformed exit frame`,
                502,
                { nodeId, pipeId },
              ),
            )
            return
          }
          exitSettled = true
          clearCloseTimer()
          if (!stdout.destroyed) stdout.end()
          if (!stderr.destroyed) stderr.end()
          if (!stdin.destroyed) stdin.destroy()
          if (payload.spawnError !== undefined && payload.spawnError.length > 0) {
            rejectExited(
              new HelmxError(
                'node_pipe_spawn_failed',
                `node ${nodeId} pipe ${pipeId} spawn failed: ${payload.spawnError}`,
                502,
                { nodeId, pipeId, spawnError: payload.spawnError },
              ),
            )
          } else {
            resolveExited({ exitCode: payload.exitCode, signal: payload.signal })
          }
          if (!duplex.destroyed && duplex.writable) {
            duplex.end()
          }
          return
        }
        default: {
          failTransport(
            new HelmxError(
              'node_pipe_protocol_error',
              `node ${nodeId} pipe ${pipeId} received unexpected inbound frame type 0x${frame.type.toString(16)}`,
              502,
              { nodeId, pipeId, frameType: frame.type },
            ),
          )
          return
        }
      }
    }
  }

  const normalizeCloseError = (err?: unknown): HelmxError => {
    if (
      err instanceof HelmxError &&
      (err.code === 'node_pipe_closed' || err.code === 'node_pipe_protocol_error')
    ) {
      return err
    }
    const detail = err instanceof Error ? err.message : err !== undefined ? String(err) : 'stream closed unexpectedly'
    return new HelmxError(
      'node_pipe_closed',
      `node ${nodeId} pipe ${pipeId} closed unexpectedly: ${detail}`,
      502,
      { nodeId, pipeId },
    )
  }

  duplex.on('data', onDuplexData)
  duplex.once('error', (err) => {
    if (exitSettled) return
    failTransport(normalizeCloseError(err))
  })
  duplex.on('error', noopError)
  duplex.once('end', () => {
    // Peer ended the WS without sending a `0x06 exit` frame: treat as abnormal disconnect, never fake EOF.
    if (exitSettled) return
    failTransport(normalizeCloseError('transport ended before process exit frame'))
  })
  duplex.once('close', () => {
    clearCloseTimer()
    if (exitSettled) return
    failTransport(normalizeCloseError('transport closed before process exit frame'))
  })

  const sendKillFrame = (signal: NodeJS.Signals): void => {
    if (exitSettled || duplex.destroyed || !duplex.writable) return
    const payload: NodePipeKillPayload = { signal }
    const frame = encodePipeFrame(NODE_PIPE_FRAME.KILL, Buffer.from(JSON.stringify(payload), 'utf8'))
    try {
      duplex.write(frame)
    } catch {
      // Transport already closing.
    }
  }

  const kill = (signal: NodeJS.Signals = 'SIGTERM'): void => {
    sendKillFrame(signal)
  }

  const close = (): void => {
    if (closeRequested) return
    closeRequested = true
    if (!exitSettled && !duplex.destroyed && duplex.writable) {
      // Send `0x05 kill(SIGTERM)` and let the node flush stdout/stderr + `0x06 exit` and close WS cleanly;
      // if the child ignores SIGTERM or the transport stalls, the grace timer forcibly tears down the stream.
      sendKillFrame('SIGTERM')
      closeTimer = setTimeout(() => {
        if (!exitSettled && !duplex.destroyed) {
          failTransport(
            new HelmxError(
              'node_pipe_closed',
              `node ${nodeId} pipe ${pipeId} closed locally (grace period elapsed)`,
              502,
              { nodeId, pipeId },
            ),
          )
        }
      }, CLOSE_GRACE_MS)
      closeTimer.unref?.()
    } else if (!exitSettled) {
      failTransport(
        new HelmxError(
          'node_pipe_closed',
          `node ${nodeId} pipe ${pipeId} closed locally`,
          502,
          { nodeId, pipeId },
        ),
      )
    }
    if (!stdin.destroyed) stdin.destroy()
  }

  return {
    pipeId,
    stdin,
    stdout,
    stderr,
    exited,
    kill,
    close,
  }
}
