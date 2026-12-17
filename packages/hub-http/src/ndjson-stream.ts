import { DEFAULT_STREAM_STALL_MS, type SseTransportOptions } from './sse.js'

const encoder = new TextEncoder()
const overflow = encoder.encode('{"type":"error","error":{"code":"stream_backpressure","message":"Stream output exceeded the unread byte budget"}}\n')
const frameCost = (chunk: Uint8Array): number => Math.max(128, chunk.byteLength)

type NdjsonWriter = (frame: unknown) => void

type NdjsonProducer = (write: NdjsonWriter, signal: AbortSignal, finish: () => void) => void | (() => void) | Promise<void>

/** Push-only producers must stop at the unread-byte limit. A stalled response also releases its producer. */
export function ndjsonStreamResponse(request: Request, options: SseTransportOptions, produce: NdjsonProducer): Response {
  const release = options.admit?.()
  const controller = new AbortController()
  const signal = controller.signal
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined
  let dispose: (() => void) | undefined
  let stalled: ReturnType<typeof setInterval> | undefined
  let writtenCost = 0
  let consumedCost = 0
  let lastProgressAt = Date.now()
  let closed = false
  const finish = (reason?: unknown) => {
    if (closed) return
    closed = true
    if (stalled) clearInterval(stalled)
    request.signal.removeEventListener('abort', onAbort)
    controller.abort(reason)
    try { dispose?.() } finally {
      dispose = undefined
      release?.()
      const output = writer
      writer = undefined
      try { output?.close() } catch { /* The reader may have cancelled. */ }
    }
  }
  const onAbort = () => finish(request.signal.reason)
  const readsStalled = () => {
    const unreadCost = options.maxPendingBytes - (writer?.desiredSize ?? options.maxPendingBytes)
    const consumed = writtenCost - unreadCost
    const now = Date.now()
    if (unreadCost === 0 || consumed > consumedCost) lastProgressAt = now
    consumedCost = consumed
    if (unreadCost > 0 && now - lastProgressAt >= stallMs) {
      writer?.error(new Error('HTTP stream consumer stopped reading'))
      finish()
    }
  }
  const stallMs = options.stallMs ?? DEFAULT_STREAM_STALL_MS
  const write: NdjsonWriter = (frame) => {
    if (closed || !writer) return
    const json = `${JSON.stringify(frame)}\n`
    const bytes = Buffer.byteLength(json)
    if (Math.max(128, bytes) > (writer.desiredSize ?? 0) - frameCost(overflow)) {
      if ((writer.desiredSize ?? 0) >= frameCost(overflow)) writer.enqueue(overflow)
      else writer.error(new Error('Stream output exceeded the unread byte budget'))
      finish()
      return
    }
    if (writer.desiredSize === options.maxPendingBytes) lastProgressAt = Date.now()
    writer.enqueue(encoder.encode(json))
    writtenCost += Math.max(128, bytes)
  }
  const stream = new ReadableStream<Uint8Array>({
    start(output) {
      writer = output
      if (request.signal.aborted) { finish(); return }
      request.signal.addEventListener('abort', onAbort, { once: true })
      stalled = setInterval(readsStalled, stallMs)
      stalled.unref?.()
      try {
        const result = produce(write, signal, finish)
        if (typeof result === 'function') {
          if (closed) result()
          else dispose = result
        } else if (result !== undefined) void result.then(() => finish(), (error) => { writer?.error(error); finish(error) })
      } catch (error) { output.error(error); finish(error) }
    },
    cancel(reason) { finish(reason) },
  }, { highWaterMark: options.maxPendingBytes, size: frameCost })
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } })
}
