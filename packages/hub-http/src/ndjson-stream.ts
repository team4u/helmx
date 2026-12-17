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
  let stalled: ReturnType<typeof setTimeout> | undefined
  let closed = false
  const finish = (reason?: unknown) => {
    if (closed) return
    closed = true
    if (stalled) clearTimeout(stalled)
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
  const trackBacklog = () => {
    if (stalled) clearTimeout(stalled)
    stalled = undefined
    if (closed || (writer?.desiredSize ?? options.maxPendingBytes) >= options.maxPendingBytes) return
    stalled = setTimeout(() => {
      writer?.error(new Error('HTTP stream consumer stopped reading'))
      finish()
    }, options.stallMs ?? DEFAULT_STREAM_STALL_MS)
    stalled.unref?.()
  }
  const write: NdjsonWriter = (frame) => {
    if (closed || !writer) return
    const json = `${JSON.stringify(frame)}\n`
    const bytes = Buffer.byteLength(json)
    if (Math.max(128, bytes) > (writer.desiredSize ?? 0) - frameCost(overflow)) {
      writer.enqueue(overflow)
      finish()
      return
    }
    writer.enqueue(encoder.encode(json))
    if (!stalled) trackBacklog()
  }
  const stream = new ReadableStream<Uint8Array>({
    start(output) {
      writer = output
      if (request.signal.aborted) { finish(); return }
      request.signal.addEventListener('abort', onAbort, { once: true })
      try {
        const result = produce(write, signal, finish)
        if (typeof result === 'function') {
          if (closed) result()
          else dispose = result
        } else if (result !== undefined) void result.then(() => finish(), (error) => { writer?.error(error); finish(error) })
      } catch (error) { output.error(error); finish(error) }
    },
    pull() { trackBacklog() },
    cancel(reason) { finish(reason) },
  }, { highWaterMark: options.maxPendingBytes, size: frameCost })
  return new Response(stream, { headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' } })
}
