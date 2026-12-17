/**
 * Node http adapter: Web Request/Response <-> node:http conversion + `startHub`.
 * Keeps long-lived SSE unbuffered, aborts Request.signal on client close, and separates
 * `closeIngress()` (HTTP/SSE + plugin WS) from `close()` (node gateways + server sockets).
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { HelmxError } from '@helmx/protocol'
import { formatUrlHost, type HubListenInfo } from '@helmx/kernel'
import type { NodeControlPort, NodeGatewayHandle } from '@helmx/envfabric'
import { createHubHandler, type KernelHttpTarget, type ProductRouteHandler } from './hub.js'
import { describeError, errorToResponse } from './http-utils.js'
import { createStreamAdmission, DEFAULT_MAX_ACTIVE_STREAMS, DEFAULT_STREAM_STALL_MS, type SseTransportOptions } from './sse.js'
import { createStaticServe } from './static.js'
import { attachPluginChannelGateway, type PluginChannelGatewayHandle } from './ws-plugin-gateway.js'

export type NodeServerKernelTarget = KernelHttpTarget & {
  readonly nodeControl?: NodeControlPort
  setHubUrl?(url: string): void
  setHubListenInfo?(info: HubListenInfo): void
}

export interface StartHubOptions {
  kernel: NodeServerKernelTarget
  port?: number
  hostname?: string
  webDistDir?: string | false
  productRoutes?: ProductRouteHandler
  sse?: Partial<SseTransportOptions>
  allowedWsOrigins?: readonly string[]
  pluginChannelFirstFrameTimeoutMs?: number
}

export interface HubHandle {
  url: string
  closeIngress(): Promise<void>
  close(): Promise<void>
}

interface NodeHubHandle extends HubHandle {
  readonly port: number
  readonly server: http.Server
}

function toWebRequest(req: http.IncomingMessage, signal?: AbortSignal): Request {
  const method = req.method ?? 'GET'
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) { for (const v of value) headers.append(name, v) }
    else headers.set(name, value)
  }
  const body = method !== 'GET' && method !== 'HEAD'
    ? (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>)
    : undefined
  return new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
    method,
    headers,
    ...(body !== undefined ? { body, duplex: 'half' as const } : {}),
    ...(signal !== undefined ? { signal } : {}),
  })
}

export async function writeWebResponse(webResponse: Response, res: http.ServerResponse, stallMs = DEFAULT_STREAM_STALL_MS): Promise<void> {
  const headers: Record<string, string | string[]> = {}
  webResponse.headers.forEach((value, name) => {
    headers[name] = name === 'set-cookie' ? [...((headers[name] as string[] | undefined) ?? []), value] : value
  })
  res.writeHead(webResponse.status, webResponse.statusText || undefined, headers)
  const media = webResponse.headers.get('content-type')?.split(';')[0]
  if (media === 'text/event-stream' || media === 'application/x-ndjson') res.flushHeaders()
  const nodeStream = webResponse.body !== null
    ? Readable.fromWeb(webResponse.body as Parameters<typeof Readable.fromWeb>[0])
    : undefined

  await new Promise<void>((resolve, reject) => {
    let settled = false
    let stalled: ReturnType<typeof setTimeout> | undefined
    const onDrain = () => { if (stalled !== undefined) clearTimeout(stalled); stalled = undefined }
    const onPause = () => {
      if (!res.writableNeedDrain || stalled !== undefined) return
      stalled = setTimeout(() => res.destroy(), stallMs)
      stalled.unref?.()
    }
    const cleanup = () => {
      onDrain()
      nodeStream?.off('pause', onPause)
      res.off('drain', onDrain)
      nodeStream?.off('error', onError)
      res.off('error', onError)
      res.off('finish', onFinish)
      res.off('close', onClose)
    }
    const onFinish = () => { if (!settled) { settled = true; cleanup(); resolve() } }
    const onClose = () => { if (!settled) { settled = true; cleanup(); nodeStream?.destroy(); resolve() } }
    const onError = (err: unknown) => { if (!settled) { settled = true; cleanup(); nodeStream?.destroy(); reject(err) } }
    nodeStream?.on('error', onError)
    nodeStream?.on('pause', onPause)
    res.on('drain', onDrain)
    res.on('error', onError)
    res.on('finish', onFinish)
    res.on('close', onClose)
    if (nodeStream) nodeStream.pipe(res)
    else res.end()
  })
}

export async function startHub(options: StartHubOptions): Promise<NodeHubHandle> {
  const { kernel, webDistDir } = options
  let staticServe: Awaited<ReturnType<typeof createStaticServe>> | undefined
  if (typeof webDistDir === 'string') {
    try {
      staticServe = await createStaticServe(webDistDir)
    } catch (err) {
      if (err instanceof HelmxError) throw err
      throw new HelmxError(
        'web_dist_invalid',
        `static hosting directory unavailable: ${webDistDir} (${err instanceof Error ? err.message : String(err)})`,
        500,
        { dir: webDistDir },
      )
    }
  }

  const handler = createHubHandler({
    kernel,
    ...(staticServe !== undefined ? { staticServe } : {}),
    ...(options.productRoutes !== undefined ? { productRoutes: options.productRoutes } : {}),
    ...(options.sse !== undefined ? { sse: options.sse } : {}),
  })
  const port = options.port ?? 3202
  const hostname = options.hostname ?? '127.0.0.1'
  const inflight = new Set<AbortController>()
  // A producer can finish while the socket still holds unread output. Count those responses until the socket drains.
  const admitStreamingResponse = createStreamAdmission(DEFAULT_MAX_ACTIVE_STREAMS)
  let ingressClosing = false
  let ingressClosedPromise: Promise<void> | undefined
  let closedPromise: Promise<void> | undefined
  const logError = (prefix: string, error: unknown) => {
    const raw = describeError(error)
    console.error(`[hub] ${prefix}:`, kernel.stash ? kernel.stash.redact(raw) : raw)
  }

  const server = http.createServer((req, res) => {
    if (ingressClosing) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', connection: 'close' })
      res.end(JSON.stringify({ error: { code: 'hub_closing', message: 'Hub is shutting down' } }))
      return
    }
    void (async () => {
      const controller = new AbortController()
      inflight.add(controller)
      res.on('close', () => controller.abort())
      let releaseResponse: (() => void) | undefined
      try {
        let response = await handler(toWebRequest(req, controller.signal))
        const media = response.headers.get('content-type')?.split(';')[0]
        if (media === 'text/event-stream' || media === 'application/x-ndjson') {
          try { releaseResponse = admitStreamingResponse() } catch (error) {
            void response.body?.cancel().catch(() => {})
            response = errorToResponse(undefined, (text) => kernel.stash?.redact(text) ?? text, error)
          }
        }
        await writeWebResponse(response, res, options.sse?.stallMs)
      } catch (error) {
        logError('node adapter error', error)
        if (res.headersSent) res.destroy()
        else if (!res.writableEnded) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: { code: 'internal_error', message: 'internal server error' } }))
        }
      } finally {
        releaseResponse?.()
        inflight.delete(controller)
      }
    })()
  })

  const nodeGateways: NodeGatewayHandle | undefined = kernel.nodeControl?.attach(server)
  const pluginChannelGateway: PluginChannelGatewayHandle | undefined =
    kernel.plugins?.consumeChannelTicket !== undefined
      ? attachPluginChannelGateway(server, {
          plugins: {
            consumeChannelTicket: (pluginId, channelId, ticket) => kernel.plugins.consumeChannelTicket!(pluginId, channelId, ticket),
            ...(kernel.plugins.getChannelConfig !== undefined
              ? { getChannelConfig: (pluginId, channelId) => kernel.plugins.getChannelConfig!(pluginId, channelId) }
              : {}),
          },
          ...(options.allowedWsOrigins !== undefined ? { allowedWsOrigins: options.allowedWsOrigins } : {}),
          ...(options.pluginChannelFirstFrameTimeoutMs !== undefined ? { firstFrameTimeoutMs: options.pluginChannelFirstFrameTimeoutMs } : {}),
          ...(kernel.stash !== undefined ? { redactText: (text) => kernel.stash!.redact(text) } : {}),
        })
      : undefined

  server.requestTimeout = 0
  server.headersTimeout = 60_000
  server.keepAliveTimeout = 65_000

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, hostname, () => { server.off('error', reject); resolve() })
  })

  const address = server.address() as AddressInfo
  const actualPort = address.port
  const url = `http://${formatUrlHost(hostname)}:${actualPort}`
  kernel.setHubUrl?.(url)
  kernel.setHubListenInfo?.({
    host: hostname,
    ...(address.address && address.address !== hostname ? { resolvedAddress: address.address } : {}),
    port: actualPort,
  })

  const closeIngress = (): Promise<void> => {
    if (ingressClosedPromise !== undefined) return ingressClosedPromise
    ingressClosing = true
    ingressClosedPromise = (async () => {
      await pluginChannelGateway?.close().catch((err: unknown) => logError('node adapter error: closing plugin channel gateway failed', err))
      for (const controller of inflight) controller.abort()
      inflight.clear()
    })()
    return ingressClosedPromise
  }

  const close = (): Promise<void> => {
    if (closedPromise !== undefined) return closedPromise
    closedPromise = (async () => {
      await closeIngress()
      await nodeGateways?.close().catch((err: unknown) => logError('node adapter error: closing node gateways failed', err))
      server.closeAllConnections?.()
      server.closeIdleConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    })()
    return closedPromise
  }

  return { url, get port() { return actualPort }, server, closeIngress, close } satisfies NodeHubHandle
}
