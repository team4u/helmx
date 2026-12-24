import type { PluginClientContext } from '@helmx/protocol/browser'
import { NOTES_CLIENT_PLUGIN_ID } from './models.ts'

interface Change {
  type: 'changed'
  paths: string[]
  tree: boolean
  overflow: boolean
}

type Update = Change | { type: 'ready' } | Error
type Listener = (change: Update, refreshIndex: boolean) => void
const watches = new Map<string, ReturnType<typeof createWatch>>()
const ready = { type: 'ready' } as const

function createWatch(request: NonNullable<PluginClientContext['requestChannelTicket']>, vault: string) {
  const listeners = new Set<Listener>()
  let status: typeof ready | Error | undefined
  let delay = 1000
  let cancel: () => void
  const broadcast = (change: Update): void => {
    if (change instanceof Error || change.type === 'ready') status = change
    // The first visible panel refreshes the shared index. Each pane owns its document.
    let first = true
    for (const listener of listeners) {
      listener(change, first)
      first = false
    }
  }

  async function connect(): Promise<void> {
    let socket: WebSocket | undefined
    let ended = false
    const timeout = setTimeout(() => retry(new Error('Notes watch timeout')), 15000)
    cancel = () => {
      ended = true
      clearTimeout(timeout)
      socket?.close()
    }
    function retry(error: unknown): void {
      if (ended) return
      cancel()
      const timer = setTimeout(connect, delay)
      cancel = () => clearTimeout(timer)
      delay = Math.min(delay * 2, 30000)
      broadcast(error instanceof Error ? error : new Error(String(error)))
    }
    try {
      const { ticket } = await request('watch', { vault })
      if (ended) return
      if (!ticket) throw new Error('Empty channel ticket')
      const url = new URL(`/ws/plugins/${encodeURIComponent(NOTES_CLIENT_PLUGIN_ID)}/watch`, window.location.href)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(url.href)
      socket = ws
      ws.onopen = () => {
        if (ended) return
        try { ws.send(JSON.stringify({ type: 'auth', ticket })) } catch (error) { retry(error) }
      }
      ws.onerror = ws.onclose = () => retry(new Error('Notes watch disconnected'))
      ws.onmessage = ({ data }) => {
        if (ended) return
        try {
          const frame = JSON.parse(data)
          if (frame.type === 'failed' || frame.type === 'error') throw new Error(frame.message || frame.code)
          if (frame.type === 'ready') {
            if (frame.mode !== 'native' && frame.mode !== 'polling') throw new Error('Invalid Notes watch mode')
            clearTimeout(timeout)
            delay = 1000
            broadcast(ready)
          } else if (frame.type === 'changed') {
            if (!Array.isArray(frame.paths) || !frame.paths.every((path: unknown) => typeof path === 'string') ||
                typeof frame.tree !== 'boolean' || typeof frame.overflow !== 'boolean') throw new Error('Invalid Notes change')
            broadcast(frame)
          } else if (frame.type !== 'ok') {
            throw new Error('Invalid Notes watch frame')
          }
        } catch (error) { retry(error) }
      }
    } catch (error) { retry(error) }
  }
  void connect()
  return {
    listeners,
    stop() { cancel() },
    get status() { return status },
  }
}

export function subscribeNotesWatch(ctx: PluginClientContext, vault: string, signal: AbortSignal, listener: Listener): void {
  if (signal.aborted || !ctx.requestChannelTicket) return
  let watch = watches.get(vault)
  if (!watch) {
    watch = createWatch(ctx.requestChannelTicket.bind(ctx), vault)
    watches.set(vault, watch)
  } else if (watch.status) {
    listener(watch.status, false)
  }
  watch.listeners.add(listener)
  signal.addEventListener('abort', () => {
    watch.listeners.delete(listener)
    if (!watch.listeners.size) {
      watches.delete(vault)
      watch.stop()
    }
  }, { once: true })
}
