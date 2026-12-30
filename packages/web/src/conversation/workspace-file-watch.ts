import { isConversationFileWatchFrame, type ConversationFileWatchFrame } from '@helmx/protocol/browser'
import { coreRpc, workspaceFileQuery } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'

async function readWatch(conversationId: number, path: string, signal: AbortSignal, receive: (frame: ConversationFileWatchFrame) => void, binding?: string) {
  const response = await coreRpc.requestRaw('GET', `/api/conversations/${conversationId}/files/watch?${workspaceFileQuery(path, binding)}`, {
    headers: { 'X-Helmx-File-Scope': binding ? 'workspace' : 'node', Accept: 'application/x-ndjson' }, signal,
  })
  if (!response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/x-ndjson') {
    await response.body?.cancel()
    throw new Error('Expected a file watch NDJSON stream')
  }
  if (signal.aborted) {
    await response.body.cancel()
    return
  }
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (!signal.aborted) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('File watch disconnected')
      buffer += decoder.decode(chunk.value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop()!
      if (buffer.length > 65536 || lines.some((line) => line.length > 65536)) throw new Error('File watch frame too large')
      for (const line of lines) {
        if (signal.aborted) return
        const frame: unknown = JSON.parse(line)
        if (!isConversationFileWatchFrame(frame)) throw new Error('Invalid file watch frame')
        receive(frame)
        if (frame.type === 'error') throw new Error(`${frame.error.code}: ${frame.error.message}`)
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

export function subscribeWorkspaceFile(
  conversationId: number, path: string, signal: AbortSignal,
  reload: () => Promise<unknown>, diagnose: (message: string | null) => void, binding?: string,
): void {
  let backoff = 1000
  let retry: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false
  let reading = false
  const invalidate = () => {
    dirty = true
    if (reading || timer !== undefined || signal.aborted) return
    timer = setTimeout(async () => {
      timer = undefined
      if (signal.aborted) return
      dirty = false
      reading = true
      try { await reload() } finally {
        reading = false
        if (dirty) invalidate()
      }
    }, 100)
  }
  const connect = () => {
    if (signal.aborted) return
    void readWatch(conversationId, path, signal, (frame) => {
      if (frame.type === 'error') {
        // A deletion or authorization change can end coverage before any change frame.
        if (['file_not_found', 'file_changed', 'path_outside_workspace', 'workspace_changed'].includes(frame.error.code)) invalidate()
        return
      }
      if (frame.type === 'ready') diagnose(null)
      else backoff = 1000
      // Ready also closes the gap between prefetch (or reconnect) and coverage.
      invalidate()
    }, binding).catch((error: unknown) => {
      if (signal.aborted) return
      diagnose(errorText(error))
      retry = setTimeout(connect, backoff)
      backoff = Math.min(30000, backoff * 2)
    })
  }
  signal.addEventListener('abort', () => {
    clearTimeout(timer)
    clearTimeout(retry)
  }, { once: true })
  connect()
}
