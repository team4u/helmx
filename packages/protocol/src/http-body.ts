import { HelmxError } from './error.js'

export class BodyError extends HelmxError {
  constructor(code: string, message: string, status = 400) {
    super(code, message, status)
  }
}

/** The caller owns the reader. On overflow, preserve the complete prefix for replay or rejection. */
export async function readBoundedBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | { chunks: Uint8Array[]; total: number }> {
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value.byteLength) continue
    chunks.push(value)
    total += value.byteLength
    if (total > maxBytes) return { chunks, total }
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

interface BodyReadOptions {
  tooLarge?: (maxBytes: number, details?: { declaredBytes: number }) => Error
  abort?: { signal: AbortSignal; error: () => Error }
}

export async function readBody(
  source: Pick<Request, 'headers' | 'body'>, maxBytes: number, { tooLarge, abort }: BodyReadOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const overflow = tooLarge ?? (() => new BodyError('body_too_large', `Request body exceeds the ${maxBytes}-byte limit`, 413))
  const declared = Number(source.headers.get('content-length') ?? NaN)
  if (abort?.signal.aborted || (Number.isFinite(declared) && declared > maxBytes)) {
    // A tee branch can wait for its sibling forever. Initiate cancellation without blocking rejection.
    void source.body?.cancel().catch(() => {})
    if (abort?.signal.aborted) throw abort.error()
    throw overflow(maxBytes, { declaredBytes: declared })
  }
  if (!source.body) return new Uint8Array(0)
  const reader = source.body.getReader()
  // A stalled read must wake on abort even when the source never produces another chunk.
  const cancel = () => { void reader.cancel().catch(() => {}) }
  abort?.signal.addEventListener('abort', cancel, { once: true })
  let result: Awaited<ReturnType<typeof readBoundedBytes>>
  try {
    result = await readBoundedBytes(reader, maxBytes)
    if (!(result instanceof Uint8Array)) cancel()
  } catch (error) {
    if (abort?.signal.aborted) throw abort.error()
    throw error
  } finally {
    abort?.signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
  if (abort?.signal.aborted) throw abort.error()
  if (!(result instanceof Uint8Array)) throw overflow(maxBytes)
  return result
}
