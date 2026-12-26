/** Direct-child ownership and duplex flow control shared by the Hub and node transports. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { PipeFrameDecoder, type DecodedPipeFrame, type NormalizedPipeProcessInput } from './pipe-framing.js'

export function spawnPipeChild({ command, args, cwd, detached }: NormalizedPipeProcessInput, env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { cwd, env, detached, stdio: 'pipe' })
  // EMFILE/ENFILE leave stdio unset. Return the child so callers can observe its pending spawn error.
  // A consumer can detach its error handlers during shutdown. EPIPE must not escape the bridge.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on('error', () => undefined)
  return child
}

export function signalPipeChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals = 'SIGTERM') {
  if (child.exitCode === null && child.signalCode === null) {
    try { child.kill(signal) } catch { /* already exited or invalid signal */ }
  }
}

export function destroyPipeChild(child: ChildProcessWithoutNullStreams, stop: boolean) {
  if (stop) signalPipeChild(child)
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try { stream?.destroy() } catch { /* already closed */ }
  }
}

/** A single WebSocket carries both stdout and stderr. Resume only after all blocked sinks drain. */
export function pipeWriter(sources: readonly Readable[], stopped: () => boolean) {
  const blocked = new Set<Writable>()
  return (sink: Writable, bytes: Buffer) => {
    if (!bytes.length || sink.destroyed || !sink.writable || stopped()) return
    if (sink.write(bytes) || blocked.has(sink)) return
    blocked.add(sink)
    for (const source of sources) source.pause()
    sink.once('drain', () => {
      blocked.delete(sink)
      if (blocked.size || stopped()) return
      for (const source of sources) if (!source.destroyed && !source.readableEnded) source.resume()
    })
  }
}

/** Only decode errors are protocol violations. Direction and terminal frames belong to the endpoint. */
export function pipeFrameListener(
  stopped: () => boolean,
  receive: (frame: DecodedPipeFrame) => void,
  fail: (error: unknown) => void,
) {
  const decoder = new PipeFrameDecoder()
  return (chunk: Buffer | Uint8Array | string) => {
    if (stopped()) return
    let frames: DecodedPipeFrame[]
    try {
      frames = decoder.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    } catch (error) {
      fail(error)
      return
    }
    for (const frame of frames) {
      if (stopped()) break
      receive(frame)
    }
  }
}
