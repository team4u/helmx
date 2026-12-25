import { HelmxError } from '@helmx/protocol'

// Node file imports own the reader and close their scoped handle separately from HTTP uploads.
export async function readBoundedBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>, maxBytes: number,
  overflow: (total: number) => never, beforeRead?: () => void,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    beforeRead?.()
    const { done, value } = await reader.read()
    if (done) break
    if (!value?.byteLength) continue
    total += value.byteLength
    if (total > maxBytes) overflow(total)
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function readBoundedUpload(
  request: Request, maxBytes: number,
  tooLarge: (maxBytes: number, details?: Record<string, unknown>) => HelmxError,
  aborted?: () => HelmxError,
): Promise<Uint8Array> {
  const checkAbort = () => { if (aborted && request.signal?.aborted) throw aborted() }
  checkAbort()
  const declared = Number(request.headers.get('content-length')?.trim() || NaN)
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body?.cancel().catch(() => {})
    throw tooLarge(maxBytes, { declaredBytes: declared })
  }
  if (!request.body) return new Uint8Array(0)
  const reader = request.body.getReader()
  let overflow = false
  try {
    return await readBoundedBytes(reader, maxBytes, () => {
      overflow = true
      throw tooLarge(maxBytes)
    }, checkAbort)
  } catch (err) {
    const cancelled = aborted && err instanceof HelmxError && err.code === 'aborted'
    await reader.cancel(cancelled || overflow ? undefined : err).catch(() => {})
    if (!cancelled) checkAbort()
    throw err
  } finally {
    try { reader.releaseLock() } catch { /* already released */ }
  }
}
