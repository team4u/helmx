import type { renderMermaidSvg } from './mermaid-loader.ts'

type RenderOptions = Pick<Parameters<typeof renderMermaidSvg>[0], 'id' | 'theme' | 'code'>
type RenderRequest = { type: 'render'; options: RenderOptions }
type AssetsReply = { type: 'assets'; code: string[] } | { type: 'assets'; error: string }
type FrameRequest = { type: 'assets'; names?: string[] }
  | { type: 'result'; svg: string }
  | { type: 'result'; error: string }
type ReadAsset = (pluginId: string, moduleRef: string, asset?: { hash: string; chunk: string }) => Promise<{ code: string; contentHash: string }>

const PLUGIN_ID = 'builtin:mermaid'
const MODULE_REF = 'mermaid-loader.ts'
const RENDER_TIMEOUT_MS = 30_000

// Serialized into srcdoc. Keep all runtime dependencies inside this function.
function runMermaidFrame(): void {
  window.addEventListener('message', (event: MessageEvent<unknown>) => {
    const [port] = event.ports
    if (event.source !== window.parent || event.data !== 'helmx-mermaid' || port === undefined) return
    const requestAssets = async (names?: string[]): Promise<string[]> => {
      const { port1, port2 } = new MessageChannel()
      const response = await new Promise<AssetsReply>((resolve) => {
        port1.onmessage = ({ data }: MessageEvent<AssetsReply>) => { port1.close(); resolve(data) }
        port.postMessage({ type: 'assets', names } satisfies FrameRequest, [port2])
      })
      if ('error' in response) throw new Error(response.error)
      return response.code
    }
    const evaluate = async (code: string) => {
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
      try { return await import(url) as Record<string, unknown> }
      finally { URL.revokeObjectURL(url) }
    }
    const modules = new Map<string, Promise<Record<string, unknown>>>()
    ;(globalThis as Record<string, unknown>).__helmx_import_chunk = async (
      _plugin: string, _module: string, _hash: string, target: string, preloads: string[] = [],
    ) => {
      const missing = [...new Set([...preloads, target])].filter((name) => !modules.has(name))
      if (missing.length > 0) {
        const code = await requestAssets(missing)
        for (const [index, name] of missing.entries()) {
          let module = modules.get(name)
          if (module === undefined) {
            module = evaluate(code[index]!).catch((error) => { modules.delete(name); throw error })
            modules.set(name, module)
          }
          await module
        }
      }
      return modules.get(target)
    }
    let renderer: typeof renderMermaidSvg | undefined
    port.onmessage = async ({ data }: MessageEvent<RenderRequest>) => {
      try {
        if (renderer === undefined) {
          const [entry] = await requestAssets()
          const mod = await evaluate(entry!)
          if (typeof mod.renderMermaidSvg !== 'function') throw new Error('Mermaid render module is invalid')
          renderer = mod.renderMermaidSvg as typeof renderMermaidSvg
        }
        const svg = await renderer(data.options)
        port.postMessage({ type: 'result', svg } satisfies FrameRequest)
      } catch (error) {
        port.postMessage({ type: 'result', error: error instanceof Error ? error.message : String(error) } satisfies FrameRequest)
      }
    }
  })
}

export interface MermaidFrame {
  readonly closed: boolean
  render(options: RenderOptions): Promise<string>
  close(): void
}

export function createMermaidFrame(): MermaidFrame {
  const read = (globalThis as Record<string, unknown>).__helmx_read_client_asset as ReadAsset | undefined
  if (read === undefined) throw new Error('Mermaid client assets are unavailable')
  const frame = document.createElement('iframe')
  const { port1, port2 } = new MessageChannel()
  let hash: string | undefined
  let pending: { resolve: (svg: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined
  let closed = false
  let connected = false
  const settle = (result: { svg: string } | { error: string }): void => {
    if (pending === undefined) return
    const { resolve, reject, timer } = pending
    pending = undefined
    clearTimeout(timer)
    if ('error' in result) reject(new Error(result.error))
    else resolve(result.svg)
  }
  const close = (): void => {
    if (closed) return
    closed = true
    settle({ error: 'Mermaid renderer was closed' })
    port1.close()
    if (!connected) port2.close()
    frame.remove()
  }
  port1.onmessage = async ({ data, ports: [reply] }: MessageEvent<FrameRequest>) => {
    if (closed || pending === undefined) { reply?.close(); return }
    if (data.type === 'result') { settle(data); return }
    if (reply === undefined) return
    try {
      let code: string[]
      if (data.names === undefined) {
        const entry = await read(PLUGIN_ID, MODULE_REF)
        hash = entry.contentHash
        if (!hash) throw new Error('Mermaid render module is missing a hash')
        code = [entry.code]
      } else {
        const version = hash
        if (!version || !data.names.every((name) => /^[\w.-]+\.js$/.test(name) && !name.includes('..'))) {
          throw new Error('Invalid Mermaid render module chunk request')
        }
        code = await Promise.all(data.names.map(async (chunk) => (await read(PLUGIN_ID, MODULE_REF, { hash: version, chunk })).code))
      }
      if (!closed) reply.postMessage({ type: 'assets', code } satisfies AssetsReply)
    } catch (error) {
      if (!closed) reply.postMessage({ type: 'assets', error: error instanceof Error ? error.message : String(error) } satisfies AssetsReply)
    } finally {
      reply.close()
    }
  }
  // An opaque origin lets browsers isolate this document from the host renderer.
  frame.sandbox.add('allow-scripts')
  frame.title = 'Mermaid'
  frame.inert = true
  frame.setAttribute('aria-hidden', 'true')
  frame.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;opacity:0;pointer-events:none'
  frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src https: http: blob: data:"><script>(${runMermaidFrame.toString()})()</script>`
  frame.addEventListener('load', () => {
    if (!closed && frame.contentWindow !== null) {
      frame.contentWindow.postMessage('helmx-mermaid', '*', [port2])
      connected = true
    }
  }, { once: true })
  document.body.append(frame)
  return {
    get closed() { return closed },
    render(options) {
      if (closed || pending !== undefined) return Promise.reject(new Error('Mermaid renderer is unavailable'))
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { settle({ error: 'Mermaid rendering timed out' }); close() }, RENDER_TIMEOUT_MS)
        pending = { resolve, reject, timer }
        port1.postMessage({ type: 'render', options } satisfies RenderRequest)
      })
    },
    close,
  }
}
