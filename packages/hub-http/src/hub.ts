/**
 * `createHubHandler`: Web Standard request handler (Origin/CORS gate, `503 hub_starting`,
 * Bearer auth, scoped process-token route gate, product routes, core routing, static hosting, and JSON gzip).
 */
import {
  acceptsGzip,
  bearerToken,
  decodeSegment,
  errorResponse,
  errorToResponse,
  findPluginRoute,
  gzipJsonResponse,
  isSetupOriginAllowed,
  isStrictSameOriginAllowed,
  makeJsonRedactor,
  PathDecodeError,
  preflightResponse,
  withCors,
  type ProductRouteHandler,
} from './http-utils.js'
import { isScopedProcessToken } from './process-auth.js'
import { createApiRouter, verifyBearerToken, type CoreRoutesTarget } from './routes.js'
import { createStreamAdmission, DEFAULT_MAX_ACTIVE_STREAMS, type SseTransportOptions } from './sse.js'

export type { ProductRouteContext, ProductRouteHandler } from './http-utils.js'

export type KernelHttpTarget = CoreRoutesTarget & {
  readonly dataDir?: string
  readonly started?: boolean
}

export interface StaticServePort {
  serve(method: string, pathname: string, options?: { acceptGzip?: boolean }): Promise<Response>
}

export interface HubHandlerOptions {
  kernel: KernelHttpTarget
  staticServe?: StaticServePort
  productRoutes?: ProductRouteHandler
  sse?: Partial<SseTransportOptions>
}

const PUBLIC_PATHS = new Set(['/api/auth/setup', '/api/auth/login', '/api/auth/status'])

export function createHubHandler(
  kernelOrOptions: KernelHttpTarget | HubHandlerOptions,
): (request: Request) => Promise<Response> {
  const options: HubHandlerOptions = 'kernel' in kernelOrOptions ? kernelOrOptions : { kernel: kernelOrOptions }
  const { kernel, staticServe, productRoutes } = options
  const sse = { admit: createStreamAdmission(DEFAULT_MAX_ACTIVE_STREAMS), ...options.sse }
  const redactText = (text: string) => kernel.stash?.redact(text) ?? text
  const redactor = kernel.stash ? makeJsonRedactor(redactText) : undefined
  const dispatchApi = createApiRouter(kernel, redactor, sse)

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin')
    const finish = (response: Response) => gzipJsonResponse(request, withCors(response, origin))
    try {
      const url = new URL(request.url)
      const normalized = url.pathname.length > 1 && url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname

      if (normalized === '/api/auth/setup' && !isSetupOriginAllowed(request, origin)) {
        return gzipJsonResponse(request, errorResponse(redactor, 403, 'origin_not_allowed', 'cross-site Origin is not allowed on /api/auth/setup'))
      }
      if (normalized === '/api/mcp' && !isStrictSameOriginAllowed(request, origin)) {
        return gzipJsonResponse(request, errorResponse(redactor, 403, 'origin_not_allowed', 'cross-origin Origin is not allowed on /api/mcp'))
      }
      if (request.method === 'OPTIONS') return preflightResponse(origin)

      if (kernel.started === false && url.pathname.startsWith('/api/') && url.pathname !== '/api/auth/status') {
        return finish(errorResponse(redactor, 503, 'hub_starting', 'Hub is still starting (recovery in progress); retry shortly'))
      }

      if (!url.pathname.startsWith('/api/') && url.pathname !== '/api') {
        if (staticServe !== undefined && (request.method === 'GET' || request.method === 'HEAD')) {
          return finish(await staticServe.serve(request.method, url.pathname, { acceptGzip: acceptsGzip(request) }))
        }
        return finish(errorResponse(redactor, 404, 'not_found', 'route not found'))
      }

      // The content-type exemptions apply to literal paths only. Authorization and
      // dispatch use identical decoded segments, including encoded plugin IDs.
      const raw = normalized.split('/').filter(Boolean)
      const segments = raw.map(decodeSegment)
      const publicAuth = PUBLIC_PATHS.has(normalized)
      const publicPlugin = !publicAuth && isPublicPluginRoute(kernel, request.method, segments)
      const requiresJson = publicAuth ? request.method !== 'GET' && request.method !== 'HEAD'
        : !publicPlugin && normalized.startsWith('/api/') && isJsonEndpoint(request.method, raw)
      if (requiresJson && !jsonContentTypeOk(request, raw)) {
        return finish(errorResponse(redactor, 415, 'unsupported_media_type', 'JSON endpoint requires content-type: application/json'))
      }
      const path = segments.slice(1)
      if (publicAuth || publicPlugin) return finish(await dispatchApi(request, url, path))

      const token = bearerToken(request)
      if (token === undefined) return finish(errorResponse(redactor, 401, 'unauthorized', 'missing Bearer token'))
      const verified = await verifyBearerToken(kernel, token)
      if (verified === null) return finish(errorResponse(redactor, 401, 'unauthorized', 'invalid or expired token'))

      const { kind: authKind, scope: processScope } = verified
      if (authKind === 'process' && isScopedProcessToken(processScope) && !isScopedProcessRouteAllowed(request.method, segments)) {
        return finish(errorResponse(
          redactor,
          403,
          'process_token_action_forbidden',
          'Scoped process token is only permitted on /api/actions and /api/mcp',
          processScope.principal !== undefined ? { principal: processScope.principal } : undefined,
        ))
      }

      return finish(await dispatchApi(request, url, path, { authKind, processScope }, productRoutes))
    } catch (error) {
      if (error instanceof PathDecodeError) {
        return finish(errorResponse(redactor, 400, 'invalid_path_encoding', error.message))
      }
      return finish(errorToResponse(redactor, redactText, error))
    }
  }
}

function isJsonEndpoint(method: string, segs: string[]): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE') return false
  if (segs[0] === 'api' && segs[1] === 'plugins' && segs[3] === 'routes') return false
  if (segs[0] === 'api' && segs[1] === 'conversations' && segs[3] === 'artifacts' && segs.length === 4) return false
  return true
}

function jsonContentTypeOk(request: Request, segments: string[]): boolean {
  const raw = request.headers.get('content-type')
  if (raw === null) {
    if (request.headers.get('transfer-encoding') !== null) return false
    const cl = request.headers.get('content-length')
    return !(cl !== null && Number(cl) > 0)
  }
  const type = raw.split(';')[0]!.trim().toLowerCase()
  return type === 'application/json' || (type === 'multipart/form-data' && request.method === 'POST' && segments[1] === 'actions' && segments.length === 4)
}

function isScopedProcessRouteAllowed(method: string, segments: string[]): boolean {
  if (segments[0] !== 'api') return false
  if (segments[1] === 'mcp' && segments.length === 2) return true
  return segments[1] === 'actions' && ((segments.length === 2 && method === 'GET') || (segments.length === 4 && method === 'POST'))
}

function isPublicPluginRoute(kernel: Pick<KernelHttpTarget, 'plugins'>, method: string, segments: string[]): boolean {
  if (segments.length < 4 || segments[0] !== 'api' || segments[1] !== 'plugins' || segments[3] !== 'routes') return false
  try {
    return findPluginRoute(kernel.plugins.listRoutes(), method, segments)?.route.public === true
  } catch {
    return false
  }
}
