import { DEFAULT_STREAM_STALL_MS, type SseTransportOptions } from './sse.js'

const encoder = new TextEncoder()
const overflow = encoder.encode('{"type":"error","error":{"code":"stream_backpressure","message":"Stream output exceeded the unread byte budget"}}\n')
const frameCost = (bytes: number): number => Math.max(128, bytes)

type NdjsonWriter = (frame: unknown) => void
type NdjsonProducer = (write: NdjsonWriter, signal: AbortSignal, finish: () => void) => void | (() => void) | Promise<void>

/** Close the producer and the response separately: queued output still holds its admission until drained. */
export function ndjsonStreamResponse(request: Request, options: SseTransportOptions, produce: NdjsonProducer): Response {
  const release = options.admit?.()
  const producer = new AbortController()
  const pending = new Set<Uint8Array>()
  const stallMs = options.stallMs ?? DEFAULT_STREAM_STALL_MS
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined
  let dispose: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let unreadCost = 0
  let waiting = false
  let ended = false
  let closed = false

  const stopProducer = (reason?: unknown) => {
    if (ended) return
    ended = true
    producer.abort(reason)
    const cleanup = dispose
    dispose = undefined
    cleanup?.()
  }
  const close = (reason?: unknown) => {
    if (closed) return
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    request.signal.removeEventListener('abort', onAbort)
    pending.clear()
    try { stopProducer(reason) } finally {
      release?.()
      const output = writer
      writer = undefined
      try {
        if (reason === undefined) output?.close()
        else output?.error(reason)
      } catch { /* The caller may already have cancelled. */ }
    }
  }
  const onAbort = () => close(request.signal.reason)
  const finish = () => {
    try { stopProducer() } finally { if (pending.size === 0) close() }
  }
  const armStall = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (pending.size === 0) return
    timer = setTimeout(() => close(new Error('HTTP stream consumer stopped reading')), stallMs)
    timer.unref?.()
  }
  const queue = (chunk: Uint8Array) => {
    if (waiting) {
      waiting = false
      writer?.enqueue(chunk)
      return
    }
    pending.add(chunk)
    unreadCost += frameCost(chunk.byteLength)
    if (timer === undefined) armStall()
  }
  const write: NdjsonWriter = (frame) => {
    if (ended || closed) return
    const json = `${JSON.stringify(frame)}\n`
    const bytes = Buffer.byteLength(json)
    const reserved = frameCost(overflow.byteLength)
    if (unreadCost + frameCost(bytes) + reserved <= options.maxPendingBytes) queue(encoder.encode(json))
    else if (unreadCost + reserved <= options.maxPendingBytes) { queue(overflow); finish() }
    else close(new Error('Stream output exceeded the unread byte budget'))
  }

  const stream = new ReadableStream<Uint8Array>({
    start(output) {
      writer = output
      if (request.signal.aborted) { close(); return }
      request.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const result = produce(write, producer.signal, finish)
        if (typeof result === 'function') {
          if (ended) result()
          else dispose = result
        } else if (result !== undefined) void result.then(finish, close).catch(close)
      } catch (error) { close(error) }
    },
    pull(output) {
      const chunk = pending.values().next().value
      if (!chunk) { waiting = true; return }
      pending.delete(chunk)
      unreadCost -= frameCost(chunk.byteLength)
      output.enqueue(chunk)
      if (ended && pending.size === 0) close()
      else armStall()
    },
    cancel() { close() },
  }, { highWaterMark: 0 })
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } })
}
