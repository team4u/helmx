/**
 * `createHubHandler`: Web Standard request handler (Origin/CORS gate, `503 hub_starting`,
 * Bearer auth, scoped process-token route gate, product routes, core routing, static hosting, and JSON gzip).
 */
import type { CoreOperationProcessAuth, ProcessTokenScope } from '@helmx/protocol'
import {
  acceptsGzip,
  bearerToken,
  decodeSegments,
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
  type JsonRedactor,
} from './http-utils.js'
import { assertProcessAuth, isScopedProcessToken } from './process-auth.js'
import { handleApi, verifyBearerToken, type CoreRoutesTarget } from './routes.js'
import { createStreamAdmission, DEFAULT_MAX_ACTIVE_STREAMS, type SseTransportOptions } from './sse.js'

export interface ProductRouteContext {
  readonly authKind: 'user' | 'process'
  readonly processScope?: ProcessTokenScope
  readonly redactor?: JsonRedactor
  readonly assertProcessAuth?: (
    policy: CoreOperationProcessAuth,
    action: { pluginId: string; actionId: string; idempotent?: boolean },
  ) => Promise<void>
}

export type ProductRouteHandler = (request: Request, context?: ProductRouteContext) => Promise<Response | undefined>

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
  const options: HubHandlerOptions =
    kernelOrOptions instanceof Object && 'kernel' in (kernelOrOptions as HubHandlerOptions)
      ? (kernelOrOptions as HubHandlerOptions)
      : { kernel: kernelOrOptions as KernelHttpTarget }
  const { kernel, staticServe, productRoutes } = options
  const sse = { admit: createStreamAdmission(DEFAULT_MAX_ACTIVE_STREAMS), ...options.sse }
  const redactor = kernel.stash ? makeJsonRedactor((text) => kernel.stash!.redact(text)) : undefined
  const redactText = (text: string) => (kernel.stash ? kernel.stash.redact(text) : text)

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

      const segments = decodeSegments(normalized)

      if (PUBLIC_PATHS.has(normalized)) {
        if (request.method !== 'GET' && request.method !== 'HEAD' && !jsonContentTypeOk(request)) {
          return finish(errorResponse(redactor, 415, 'unsupported_media_type', 'JSON endpoint requires content-type: application/json'))
        }
        return finish(await handleApi(request, kernel, redactor, { sse }))
      }

      const isPublic = isPublicPluginRoute(kernel, request.method, segments)
      if (!isPublic && isJsonEndpoint(request.method, normalized) && !jsonContentTypeOk(request)) {
        return finish(errorResponse(redactor, 415, 'unsupported_media_type', 'JSON endpoint requires content-type: application/json'))
      }
      if (isPublic) return finish(await handleApi(request, kernel, redactor, { sse }))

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

      if (productRoutes !== undefined) {
        const handled = await productRoutes(request, {
          authKind,
          ...(processScope !== undefined ? { processScope } : {}),
          redactor,
          assertProcessAuth: (policy, action) => assertProcessAuth({ authKind, processScope }, kernel, policy, action),
        })
        if (handled !== undefined) return finish(handled)
      }

      return finish(await handleApi(request, kernel, redactor, {
        authKind,
        ...(processScope !== undefined ? { processScope } : {}),
        sse,
      }))
    } catch (error) {
      if (error instanceof PathDecodeError) {
        return finish(errorResponse(redactor, 400, 'invalid_path_encoding', error.message))
      }
      return finish(errorToResponse(redactor, redactText, error))
    }
  }
}

function isJsonEndpoint(method: string, pathname: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE' || !pathname.startsWith('/api/')) return false
  const segs = pathname.split('/').filter((s) => s.length > 0)
  if (segs[0] === 'api' && segs[1] === 'plugins' && segs[3] === 'routes') return false
  if (segs[0] === 'api' && segs[1] === 'conversations' && segs[3] === 'artifacts' && segs.length === 4) return false
  return true
}

function jsonContentTypeOk(request: Request): boolean {
  const raw = request.headers.get('content-type')
  if (raw === null) {
    if (request.headers.get('transfer-encoding') !== null) return false
    const cl = request.headers.get('content-length')
    return !(cl !== null && Number(cl) > 0)
  }
  return raw.split(';')[0]!.trim().toLowerCase() === 'application/json'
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
