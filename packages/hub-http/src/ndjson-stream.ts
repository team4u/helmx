import { DEFAULT_STREAM_STALL_MS, resolveMaxPendingBytes, type SseTransportOptions } from './sse.js'
import { frameCost, StreamOutput } from './stream-output.js'

const encoder = new TextEncoder()
const overflow = encoder.encode('{"type":"error","error":{"code":"stream_backpressure","message":"Stream output exceeded the unread byte budget"}}\n')
const reserved = frameCost(overflow.byteLength)

type NdjsonWriter = (frame: unknown) => void
type NdjsonProducer = (write: NdjsonWriter, signal: AbortSignal, finish: () => void) => void | (() => void) | Promise<void>

/** Close the producer and the response separately: queued output still holds its admission until drained. */
export function ndjsonStreamResponse(request: Request, options: SseTransportOptions, produce: NdjsonProducer, beforeDelivery?: () => void): Response {
  const budget = resolveMaxPendingBytes(options.maxPendingBytes)
  const release = options.admit?.()
  const producer = new AbortController()
  let dispose: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const stopProducer = (reason?: unknown) => {
    if (producer.signal.aborted) return
    producer.abort(reason)
    const cleanup = dispose
    dispose = undefined
    cleanup?.()
  }
  const output = new StreamOutput(request.signal, budget, (reason) => {
    clearTimeout(timer)
    try { stopProducer(reason) } finally { release?.() }
  }, 'error')
  const finish = () => {
    try { stopProducer() } finally { if (!output.unread) output.close() }
  }
  const armStall = () => {
    clearTimeout(timer)
    timer = undefined
    if (output.unread) {
      timer = setTimeout(() => output.close(new Error('HTTP stream consumer stopped reading')), options.stallMs ?? DEFAULT_STREAM_STALL_MS)
      timer.unref?.()
    } else if (producer.signal.aborted) output.close()
  }
  const write: NdjsonWriter = (frame) => {
    if (producer.signal.aborted) return
    const json = `${JSON.stringify(frame)}\n`
    const exceeds = frameCost(Buffer.byteLength(json)) + reserved > output.remaining
    if (reserved > output.remaining) return output.close(new Error('Stream output exceeded the unread byte budget'))
    if (!output.write(exceeds ? overflow : encoder.encode(json), undefined, beforeDelivery)) return
    if (output.unread && timer === undefined) armStall()
    if (exceeds) finish()
  }

  const headers = { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' }
  const fail = (err: unknown) => output.close(err)
  return output.response(headers, () => {
    try {
      const result = produce(write, producer.signal, finish)
      if (typeof result === 'function') {
        if (producer.signal.aborted) result()
        else dispose = result
      } else if (result !== undefined) void result.then(finish, fail).catch(fail)
    } catch (error) { fail(error) }
  }, armStall)
}
