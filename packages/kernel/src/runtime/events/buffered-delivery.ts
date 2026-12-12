import { MAX_PENDING_EVENTS } from './constants.js'

/** Subscribe before sampling. Each multiplexed target has its own snapshot watermark. */
export function bufferedDelivery<T>(
  send: (value: T) => boolean,
  dispose: () => void,
  onError?: (error: unknown, value: T) => void,
  onLive?: () => void,
) {
  let closed = false
  let started = false
  let pending: Array<{ seq: number; value: T; target: number }> | undefined = []
  /** Frames at the head of `pending` already handed to the sink while `goLive` drains the backlog. */
  let flushed = 0

  function close(): void {
    if (closed) return
    closed = true
    pending = undefined
    dispose()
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
    if (pending.length - flushed >= MAX_PENDING_EVENTS) return close()
    pending.push({ seq, value, target })
  }

  function goLive(watermarks: readonly number[]): boolean {
    if (closed || started) return !closed
    started = true
    // A send may synchronously publish. New frames queue behind the backlog until it has drained.
    for (const item of pending!) {
      flushed += 1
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
      close()
      throw error
    }
  }
  return { push, goLive, close, sample }
}
