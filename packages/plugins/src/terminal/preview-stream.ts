export interface TerminalPreviewSource {
  read: () => Promise<string>
  subscribe: (changed: () => void, closed: () => void) => () => void
}

export const TERMINAL_PREVIEW_ROUTE = '/terminals/:id/preview'

export function streamTerminalPreview(source: TerminalPreviewSource, signal: AbortSignal): Response {
  let changed = true, reading = false, closed = false
  let previous: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined
  const encoder = new TextEncoder()
  const cleanUp = () => {
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    unsubscribe?.()
    signal.removeEventListener('abort', onAbort)
  }
  let onAbort: () => void
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => { cleanUp(); controller.close() }
      if (signal.aborted) { onAbort(); return }
      unsubscribe = source.subscribe(() => { changed = true; schedule(controller) }, onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
    },
    pull(controller) { schedule(controller) },
    cancel: cleanUp,
  })
  function schedule(controller: ReadableStreamDefaultController<Uint8Array>) {
    if (closed || reading || !changed || timer !== undefined || (controller.desiredSize ?? 0) <= 0) return
    timer = setTimeout(() => {
      timer = undefined
      changed = false
      reading = true
      void source.read().then((text) => {
        if (closed || text === previous) return
        previous = text
        controller.enqueue(encoder.encode(`${JSON.stringify({ text })}\n`))
      }).catch((error: unknown) => {
        if (!closed) { cleanUp(); controller.error(error) }
      }).finally(() => { reading = false; schedule(controller) })
    }, previous === undefined ? 0 : 180)
  }
  return new Response(body, { headers: { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' } })
}
