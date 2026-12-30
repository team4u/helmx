import { HelmxError } from '@helmx/protocol'
import { MAX_PENDING_EVENTS } from './constants.js'

export function assertStreamOpen(closed: boolean): void {
  if (closed) throw new HelmxError('runtime_closed', 'Event hub is closed', 503)
}

/** A transport can throw or re-enter during close. Finish draining its peers before reporting failures. */
export function closeStreams(closers: Iterable<() => void>): void {
  const failures: unknown[] = []
  for (const close of [...closers]) {
    try { close() } catch (error) { failures.push(error) }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length) throw new AggregateError(failures, 'Multiple event streams failed to close')
}

/** Subscribe before sampling. Each multiplexed target has its own snapshot watermark. */
export function bufferedDelivery<T>(
  send: (value: T) => boolean,
  dispose: (error?: unknown) => void,
  onError?: (error: unknown, value: T) => void,
  onLive?: () => void,
  size?: (value: T) => number,
) {
  let closed = false
  let started = false
  /** Frames still waiting for their turn; `undefined` once live. Drained from the head so handed-over frames are released. */
  let pending: Array<{ seq: number; value: T; target: number; bytes: number }> | undefined = []
  let pendingBytes = 0

  function close(error?: unknown): void {
    if (closed) return
    closed = true
    pending = undefined
    pendingBytes = 0
    dispose(error)
  }

  /** A sink that rejects or throws ends its own stream; its peers are never affected. */
  function deliver(value: T): void {
    try {
      if (send(value)) return
    } catch (error) {
      onError?.(error, value)
    }
    close()
  }

  function push(seq: number, value: T, target = 0): void {
    if (closed) return
    if (!pending) return deliver(value)
    const bytes = size?.(value) ?? 0
    if (pending.length >= MAX_PENDING_EVENTS || pendingBytes + bytes > 4 * 1024 * 1024) return close()
    pendingBytes += bytes
    pending.push({ seq, value, target, bytes })
  }

  function goLive(watermarks: readonly number[]): boolean {
    if (closed || started) return !closed
    started = true
    // A send may synchronously publish. Take one frame at a time so new frames queue behind the backlog.
    for (let item = pending!.shift(); item !== undefined; item = pending!.shift()) {
      pendingBytes -= item.bytes
      if (item.seq > watermarks[item.target]!) deliver(item.value)
      if (closed) return false
    }
    pending = undefined
    onLive?.()
    return true
  }

  function sample<R>(snapshot: () => R): R {
    try {
      return snapshot()
    } catch (error) {
      close(error)
      throw error
    }
  }
  function* sampleFrames<R>(frames: Iterable<R>): Generator<R> {
    try { yield* frames } catch (error) { close(error); throw error }
  }
  return { push, goLive, close, sample, sampleFrames }
}
