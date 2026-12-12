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

  function close(): void {
    if (closed) return
    closed = true
    pending = undefined
    dispose()
  }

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
    if (pending.length >= MAX_PENDING_EVENTS) return close()
    pending.push({ seq, value, target })
  }

  function goLive(watermarks: readonly number[]): boolean {
    if (closed || started) return !closed
    started = true
    // A send may synchronously publish. Append behind the backlog until the iterator drains it.
    for (const item of pending!) {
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
