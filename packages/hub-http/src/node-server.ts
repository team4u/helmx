/**
 * Node http adapter: Web Request/Response <-> node:http conversion + `startHub`.
 *
 * Key semantics:
 * - Unbuffered SSE / long-lived streams: Response body ReadableStream pipes directly to
 *   node `res` without buffering the whole stream.
 * - Client disconnect (`res` close) aborts the corresponding Fetch Request `signal`;
 *   SSE implementations rely on this to cancel subscriptions with zero leaked listeners or timers.
 * - `hub.closeIngress()`: idempotently refuses new HTTP requests (`503 hub_closing`), tears down
 *   client-facing plugin WS channels, and aborts in-flight HTTP/SSE requests while keeping node
 *   gateways (`/ws/node`, `/ws/node-pipe`, `/ws/node-tunnel`) online so `kernel.close()` /
 *   `harness.close()` can gracefully cancel remote tasks without racing transport disconnects.
 * - `hub.close()`: ensures `closeIngress()` has run, closes node gateways, destroys remaining
 *   connections (`closeAllConnections`/`closeIdleConnections`), then awaits `server.close()`;
 *   never depends on downstream `kernel.events.close()` so `server.close` never hangs.
 *
 * Static hosting policy lives here too: an explicit `webDistDir` is validated eagerly at startup
 * (fail fast `web_dist_invalid`) and the resulting `StaticServe` is injected into the Web Standard
 * `createHubHandler` as a port; the kernel itself never probes or resolves directories.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { HelmxError } from '@helmx/protocol'
import { formatUrlHost, type HubListenInfo } from '@helmx/kernel'
import { createHubHandler, type KernelHttpTarget, type ProductRouteHandler } from './hub.js'
import type { NodeControlPort, NodeGatewayHandle } from '@helmx/envfabric'
import { describeError } from './http-utils.js'
import { createStaticServe } from './static.js'
import type { SseTransportOptions } from './sse.js'
import { attachPluginChannelGateway, type PluginChannelGatewayHandle } from './ws-plugin-gateway.js'

export type NodeServerKernelTarget = KernelHttpTarget & {
  /**
   * Node control port of the kernel's EnvFabric (`KernelRuntime.nodeControl`). When present, `startHub` attaches the
   * `/ws/node` registration + heartbeat gateway and the `/ws/node-tunnel` passthrough gateway to the same registry
   * the kernel authenticates against (one fabric per Hub). Embedded API-only targets may omit it.
   */
  readonly nodeControl?: NodeControlPort
  setHubUrl?(url: string): void
  setHubListenInfo?(info: HubListenInfo): void
}

export interface StartHubOptions {
  kernel: NodeServerKernelTarget
  /** Defaults to 3202 (`HELMX_PORT` convention; tests should use 0). */
  port?: number
  /** Defaults to `127.0.0.1`. */
  hostname?: string
  /**
   * Production static hosting directory (`packages/web/dist`): string = explicit directory, validated
   * eagerly (invalid -> `web_dist_invalid`, never silently disabled); `false` / omitted = API-only mode.
   */
  webDistDir?: string | false
  /** Composition-root product routes (consulted after auth, before core dispatch; see `HubHandlerOptions.productRoutes`). */
  productRoutes?: ProductRouteHandler
  /** SSE transport budgets (see `HubHandlerOptions.sse`). */
  sse?: Partial<SseTransportOptions>
  /** Optional additional allowed `http:`/`https:` `Origin` values for `/ws/plugins/:pluginId/:channelId` upgrades. */
  allowedWsOrigins?: readonly string[]
  /** Override first-frame auth timeout (ms) on `/ws/plugins/:pluginId/:channelId` (defaults to 10_000; mainly for tests). */
  pluginChannelFirstFrameTimeoutMs?: number
}

export interface HubHandle {
  url: string
  /**
   * Stop accepting external HTTP/SSE/plugin-WS traffic while keeping node gateways online
   * so `kernel.close()` (`harness.close()`) drains remote work cleanly before transport teardown.
   */
  closeIngress(): Promise<void>
  close(): Promise<void>
}

const DEFAULT_PORT = 3202
const DEFAULT_HOSTNAME = '127.0.0.1'

/** Node -> Web Request conversion (including body stream). */
function toWebRequest(req: http.IncomingMessage, signal?: AbortSignal): Request {
  const host = req.headers.host ?? 'localhost'
  const url = `http://${host}${req.url ?? '/'}`
  const method = req.method ?? 'GET'
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const v of value) headers.append(name, v)
    } else {
      headers.set(name, value)
    }
  }
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const body = hasBody
    ? (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>)
    : undefined
  return new Request(url, {
    method,
    headers,
    ...(body !== undefined ? { body, duplex: 'half' as const } : {}),
    ...(signal !== undefined ? { signal } : {}),
  })
}

/** Web Response -> node res writer (streaming, without whole-stream buffering). */
export async function writeWebResponse(webResponse: Response, res: http.ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {}
  webResponse.headers.forEach((value, name) => {
    if (name === 'set-cookie') {
      headers[name] = [...(headers[name] as string[] ?? []), value]
    } else {
      headers[name] = value
    }
  })
  res.writeHead(webResponse.status, webResponse.statusText || undefined, headers)
  if (webResponse.body === null) {
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        res.off('finish', onDone)
        res.off('close', onDone)
        res.off('error', onError)
      }
      const onDone = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve()
      }
      const onError = (err: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      res.on('finish', onDone)
      res.on('close', onDone)
      res.on('error', onError)
      res.end()
    })
    return
  }
  const nodeStream = Readable.fromWeb(webResponse.body as Parameters<typeof Readable.fromWeb>[0])
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      nodeStream.off('error', onError)
      res.off('error', onError)
      res.off('finish', onFinish)
      res.off('close', onClose)
    }
    const onFinish = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
      nodeStream.destroy()
      resolve()
    }
    const onError = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      nodeStream.destroy()
      reject(err)
    }
    nodeStream.on('error', onError)
    res.on('error', onError)
    res.on('finish', onFinish)
    res.on('close', onClose)
    nodeStream.pipe(res)
  })
}

interface NodeHubHandle extends HubHandle {
  /** Actual listening port (kernel-assigned port when `port: 0`). */
  readonly port: number
  readonly server: http.Server
}

export async function startHub(options: StartHubOptions): Promise<NodeHubHandle> {
  const { kernel, webDistDir } = options
  // Validate explicit static directory eagerly at startup (fail fast) and inject the resulting StaticServe
  // into `createHubHandler` as its static serving port (no lazy resolution on the request path).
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
  const port = options.port ?? DEFAULT_PORT
  const hostname = options.hostname ?? DEFAULT_HOSTNAME

  // In-flight request registry: actively aborted on `closeIngress()` / `close()` (critical for tearing down SSE subscriptions)
  const inflight = new Set<AbortController>()
  let ingressClosing = false
  let ingressClosedPromise: Promise<void> | undefined
  let closedPromise: Promise<void> | undefined

  const server = http.createServer((req, res) => {
    if (ingressClosing) {
      res.writeHead(503, {
        'content-type': 'application/json; charset=utf-8',
        connection: 'close',
      })
      res.end(JSON.stringify({ error: { code: 'hub_closing', message: 'Hub is shutting down' } }))
      return
    }
    void (async () => {
      const controller = new AbortController()
      inflight.add(controller)
      // Client disconnect: abort signal (cancels SSE subscriptions and body reads)
      res.on('close', () => controller.abort())
      try {
        const webRequest = toWebRequest(req, controller.signal)
        const webResponse = await handler(webRequest)
        await writeWebResponse(webResponse, res)
      } catch (error) {
        // Mid-connection failure or conversion error: best-effort 500 envelope; ignore writes if `res` is no longer writable,
        // though still log redacted server-side diagnostics.
        const rawDiag = describeError(error)
        const diag = kernel.stash ? kernel.stash.redact(rawDiag) : rawDiag
        console.error('[hub] node adapter error:', diag)
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: { code: 'internal_error', message: 'internal server error' } }))
        }
      } finally {
        inflight.delete(controller)
      }
    })()
  })

  // Attach the node gateways (`/ws/node` registration + heartbeat, `/ws/node-tunnel` passthrough) through the fabric's
  // control port when the kernel exposes one: the listener never touches the connection registry itself.
  const nodeGateways: NodeGatewayHandle | undefined = kernel.nodeControl?.attach(server)

  // Attach the plugin bidirectional channel gateway (`/ws/plugins/:pluginId/:channelId`) when the kernel exposes
  // plugin channel consumption (`PluginHost.consumeChannelTicket`).
  const pluginChannelGateway: PluginChannelGatewayHandle | undefined =
    kernel.plugins?.consumeChannelTicket !== undefined
      ? attachPluginChannelGateway(server, {
          plugins: {
            consumeChannelTicket: (pluginId, channelId, ticket) =>
              kernel.plugins.consumeChannelTicket!(pluginId, channelId, ticket),
            ...(kernel.plugins.getChannelConfig !== undefined
              ? {
                  getChannelConfig: (pluginId, channelId) =>
                    kernel.plugins.getChannelConfig!(pluginId, channelId),
                }
              : {}),
          },
          ...(options.allowedWsOrigins !== undefined ? { allowedWsOrigins: options.allowedWsOrigins } : {}),
          ...(options.pluginChannelFirstFrameTimeoutMs !== undefined
            ? { firstFrameTimeoutMs: options.pluginChannelFirstFrameTimeoutMs }
            : {}),
          ...(kernel.stash !== undefined ? { redactText: (text) => kernel.stash!.redact(text) } : {}),
        })
      : undefined

  // Long-lived connection keep-alive: disable requestTimeout explicitly for SSE
  server.requestTimeout = 0
  server.headersTimeout = 60_000
  server.keepAliveTimeout = 65_000

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, hostname, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address() as AddressInfo
  const actualPort = address.port
  const url = `http://${formatUrlHost(hostname)}:${actualPort}`

  // Write the actual listening URL back to runtime (so `port: 0` tool endpoints / CLI point to the real port).
  // Skipped if runtime omits the port; rethrow callback failures rather than swallowing them.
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
      // Stop external client-facing plugin WS channels while keeping node gateways (`/ws/node`, `/ws/node-pipe`,
      // `/ws/node-tunnel`) alive until `close()` so `kernel.close()` / `harness.close()` never races node disconnect.
      await pluginChannelGateway?.close().catch((error: unknown) => {
        const rawDiag = describeError(error)
        console.error('[hub] node adapter error: closing plugin channel gateway failed:', kernel.stash ? kernel.stash.redact(rawDiag) : rawDiag)
      })
      // Actively abort all in-flight HTTP/SSE requests (cancels SSE subscriptions immediately)
      for (const controller of inflight) controller.abort()
      inflight.clear()
    })()
    return ingressClosedPromise
  }

  const close = (): Promise<void> => {
    if (closedPromise !== undefined) return closedPromise
    closedPromise = (async () => {
      // 0) Ensure external ingress (HTTP/SSE + plugin WS) is sealed before tearing down node gateways.
      await closeIngress()
      // 1) Tear down node gateways (`/ws/node`, `/ws/node-pipe`, `/ws/node-tunnel`);
      //    a failed gateway shutdown is logged (redacted) rather than swallowed, and never blocks the rest of teardown.
      await nodeGateways?.close().catch((error: unknown) => {
        const rawDiag = describeError(error)
        console.error('[hub] node adapter error: closing node gateways failed:', kernel.stash ? kernel.stash.redact(rawDiag) : rawDiag)
      })
      // 2) Force-close all remaining sockets (including keep-alive idle and upgraded connections)
      //    Node 18.2+: closeAllConnections; fall back to closeIdleConnections on older runtimes.
      server.closeAllConnections?.()
      server.closeIdleConnections?.()
      // 3) Stop accepting new connections and await server.close (with no lingering sockets, completes immediately)
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    })()
    return closedPromise
  }

  return {
    url,
    get port() {
      return actualPort
    },
    server,
    closeIngress,
    close,
  } satisfies NodeHubHandle
}
