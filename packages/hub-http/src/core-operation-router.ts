/**
 * Generic HTTP matcher, boundary validator, and dispatcher driven by `CoreOperationSpec[]`.
 */
import {
  CORE_OPERATIONS,
  coreHttpBodyMode,
  coreHttpQueryEntries,
  HelmxError,
  isValidForwardId,
  isValidNodeId,
  type CoreRpcContract,
  type CoreOperationParamValidator,
  type CoreOperationSpec,
  type JsonSchema,
} from '@helmx/protocol'
import {
  assertBodySchema,
  parseIdParam,
  requireIdParam,
  ValidationError,
  type CoreOperationCaller,
} from '@helmx/kernel'
import {
  decodeSegment,
  routeNotFound,
  jsonOk,
  methodNotAllowed,
  parseOptionalBooleanFlag,
  readActionContractHeaders,
  readOptionalJsonBody,
  readJsonBody,
  type JsonRedactor,
  type RouteContext,
} from './http-utils.js'
import { assertProcessRequestAuth } from './process-auth.js'

export const CORE_OPERATION_BY_ACTION: ReadonlyMap<string, CoreOperationSpec> = new Map(
  CORE_OPERATIONS.map((op) => [`core:${op.domain}:${op.id}`, op] as const),
)

export function coreIsIdempotent(op: CoreOperationSpec): boolean {
  return op.http.method === 'GET' || (op.action !== false && op.action.idempotent === true)
}

export interface CoreOperationHttpHandlerContext extends CoreOperationCaller {
  readonly route: RouteContext
  readonly redactor: JsonRedactor | undefined
  readonly body: Readonly<Record<string, unknown>>
  readonly query: Readonly<Record<string, unknown>>
  readonly path: Readonly<Record<string, unknown>>
}

export type CoreOperationHttpHandlerFn<TInput = Record<string, unknown>, TResult = unknown> = (
  input: TInput,
  ctx: CoreOperationHttpHandlerContext,
) => Promise<TResult> | TResult
export interface CoreOperationHttpHandlerObject<TInput = Record<string, unknown>, TResult = unknown> {
  readonly validate?: (input: TInput, ctx: CoreOperationHttpHandlerContext) => TInput | void
  readonly handle: CoreOperationHttpHandlerFn<TInput, TResult>
}
export type CoreOperationHttpHandler<TInput = Record<string, unknown>, TResult = unknown> =
  | CoreOperationHttpHandlerObject<TInput, TResult>
  | CoreOperationHttpHandlerFn<TInput, TResult>
type HttpInput<K> = K extends keyof CoreRpcContract ? CoreRpcContract[K]['input'] : Record<string, unknown>
export type CoreOperationHttpHandlers<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in TOps[number]['key']]: CoreOperationHttpHandler<HttpInput<K>>
}
export interface CoreOperationRouterOptions { readonly defaultMethodNotAllowed?: boolean }

interface RouteGroup {
  pattern: string[]
  literalCount: number
  literalPriority: number
  methodNotAllowed: boolean
  routes: Map<string, { spec: CoreOperationSpec; parts: string[] }>
}

/** Choose the most specific path before checking the method, even when another path would accept it. */
function groupRoutes(operations: readonly CoreOperationSpec[], defaultMethodNotAllowed = false) {
  const groups = new Map<string, RouteGroup>()
  for (const spec of operations) {
    const { http } = spec
    const parts = http.path.split('/').filter(Boolean)
    if (parts[0] === 'api') parts.shift()
    const pattern = parts.map(part => part.startsWith(':') ? '' : part)
    const key = JSON.stringify(pattern)
    let group = groups.get(key)
    if (!group) {
      group = {
        pattern,
        literalCount: pattern.filter(Boolean).length,
        literalPriority: pattern.reduce((sum, literal, i) => literal ? sum + 2 ** Math.max(0, 30 - i) : sum, 0),
        methodNotAllowed: false,
        routes: new Map(),
      }
      groups.set(key, group)
    }
    group.methodNotAllowed ||= http.methodNotAllowed ?? defaultMethodNotAllowed
    group.routes.set(http.method, { spec, parts })
  }
  const sorted = [...groups.values()].sort((a, b) => b.literalCount - a.literalCount || b.literalPriority - a.literalPriority)
  const byLength: RouteGroup[][] = []
  for (const group of sorted) (byLength[group.pattern.length] ??= []).push(group)
  return byLength
}

export function validatePathParam(raw: string, fieldName: string, validator: 'nodeId' | 'forwardId'): string
export function validatePathParam(raw: string, fieldName: string, validator?: CoreOperationParamValidator): string | number
export function validatePathParam(raw: string, fieldName: string, validator?: CoreOperationParamValidator): string | number {
  const decoded = decodeSegment(raw)
  switch (validator) {
    case 'nodeId':
      if (!isValidNodeId(decoded)) {
        throw new ValidationError(`${fieldName === 'id' ? 'nodeId' : fieldName} must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (starts with an alphanumeric character, may contain . _ -)`)
      }
      return decoded
    case 'forwardId':
      if (!isValidForwardId(decoded)) throw new ValidationError('forwardId must be in fwd-<uuid> format')
      return decoded
    case 'positiveInt': return parseIdParam(decoded, fieldName)
    case 'id': return requireIdParam(decoded, fieldName)
    case 'nonEmpty':
      if (!decoded) throw new ValidationError(`${fieldName} is required`)
      return decoded
    default: return decoded
  }
}

function extractQueryParams(spec: CoreOperationSpec, url: URL): Record<string, unknown> {
  const entries = coreHttpQueryEntries(spec.http.queryParams)
  if (spec.http.strictQuery === true) {
    const allowed = new Set(entries.map(([key]) => key))
    for (const key of url.searchParams.keys()) {
      if (!allowed.has(key)) throw new ValidationError(`${spec.key} query does not allow unknown parameter ${key}`)
      if (url.searchParams.getAll(key).length > 1) throw new ValidationError(`${spec.key} query does not allow repeated parameter ${key}`)
    }
  }
  const props = spec.inputSchema['properties'] as Record<string, JsonSchema> | undefined
  const out: Record<string, unknown> = {}
  for (const [queryKey, fieldName] of entries) {
    const raw = url.searchParams.get(queryKey)
    if (raw === null) continue
    const t = props?.[fieldName]?.['type']
    const types = typeof t === 'string' ? [t] : Array.isArray(t) ? t.filter((x): x is string => typeof x === 'string') : []
    if (types.includes('array')) {
      try { out[fieldName] = JSON.parse(raw) } catch { throw new ValidationError(`${queryKey} must be a JSON array`) }
    } else if (types.includes('boolean')) {
      const parsed = parseOptionalBooleanFlag(url, queryKey)
      if (parsed !== undefined) out[fieldName] = parsed
    } else if (types.includes('integer')) {
      out[fieldName] = /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : raw
    } else if (types.includes('number')) {
      out[fieldName] = raw.trim() !== '' && Number.isFinite(Number(raw)) ? Number(raw) : raw
    } else {
      out[fieldName] = raw
    }
  }
  return out
}

export function createCoreOperationRouter<const TOps extends readonly CoreOperationSpec[], TKernel>(
  operations: TOps,
  handlers: (kernel: TKernel) => CoreOperationHttpHandlers<TOps>,
  options: CoreOperationRouterOptions = {},
): (kernel: TKernel) => (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined> {
  const groups = groupRoutes(operations, options.defaultMethodNotAllowed)

  return (kernel: TKernel) => {
    type Key = TOps[number]['key']
    let handlerRecord: CoreOperationHttpHandlers<TOps> | undefined
    return async (ctx: RouteContext, redactor: JsonRedactor | undefined): Promise<Response | undefined> => {
      const group = groups[ctx.segments.length]?.find(({ pattern }) =>
        pattern.every((literal, i) => !literal || ctx.segments[i] === literal))
      if (!group) return undefined
      const route = group.routes.get(ctx.method)
      if (!route) return group.methodNotAllowed ? methodNotAllowed(redactor, ctx.method) : routeNotFound(redactor)
      const { spec, parts } = route
      const { http, key } = spec
      handlerRecord ??= handlers(kernel)
      const handler = handlerRecord[key as Key]
      if (!handler) throw new HelmxError('internal_error', `core operation ${key} has no HTTP handler`, 500)
      const { validate, handle } = typeof handler === 'function' ? { validate: undefined, handle: handler } : handler

      await assertProcessRequestAuth(ctx, http.processAuth ?? 'allow', {
        pluginId: `core:${spec.domain}`,
        actionId: spec.id,
        idempotent: coreIsIdempotent(spec),
      })

      // Dedicated Core HTTP operations have their own wire schemas. An Action pin cannot attest to those.
      if (readActionContractHeaders(ctx.request.headers)) {
        throw new HelmxError('contract_mismatch', `Use /api/actions for pinned calls to core:${spec.domain}.${spec.id}`, 409)
      }

      const pathObj: Record<string, string | number> = {}
      for (const [index, part] of parts.entries()) {
        if (!part.startsWith(':')) continue
        const name = part.slice(1)
        const field = http.pathParams?.[name] ?? name
        pathObj[field] = validatePathParam(ctx.segments[index]!, field, http.pathValidators?.[name])
      }

      const bodyMode = coreHttpBodyMode(http)
      const controlFields = http.controlBodyFields ?? []
      const bodyObj = bodyMode === 'optional' || (bodyMode === 'none' && controlFields.length > 0)
        ? await readOptionalJsonBody(ctx.request)
        : bodyMode === 'none' ? {} : await readJsonBody(ctx.request)

      if (bodyMode === 'none' && Object.keys(bodyObj).some((field) => !controlFields.includes(field))) {
        throw new ValidationError(`${key} body only allows ${controlFields.join(', ')}`)
      }
      for (const fieldName of Object.keys(pathObj)) {
        if (Object.hasOwn(bodyObj, fieldName)) throw new ValidationError(`${key} body does not allow unknown field ${fieldName}`)
      }
      if (http.bodySchema) assertBodySchema(http.bodySchema, bodyObj, `${key} body`)

      const queryObj = extractQueryParams(spec, ctx.url)
      const merged = { ...bodyObj, ...queryObj, ...pathObj }
      assertBodySchema(spec.inputSchema, merged, `${key} request`)
      const isProcess = ctx.authKind === 'process'
      const handlerCtx: CoreOperationHttpHandlerContext = {
        route: ctx, redactor, body: bodyObj, query: queryObj, path: pathObj,
        ...(isProcess && ctx.processScope ? { conversationId: ctx.processScope.conversationId } : {}),
        agentOrigin: isProcess,
        ...(ctx.authKind !== undefined ? { authKind: ctx.authKind } : {}),
        forkDefaultsToHuman: !isProcess,
        nodeDirsCwdScope: false,
        signal: ctx.request.signal,
      }
      const input = merged as HttpInput<Key>
      const result = await handle(validate?.(input, handlerCtx) ?? input, handlerCtx)
      if (result instanceof Response) return result

      const { status = 200, responseHeaders } = http
      if (http.redactResponse === false) {
        return new Response(JSON.stringify(result), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...responseHeaders } })
      }
      return jsonOk(redactor, result, { status, headers: responseHeaders })
    }
  }
}
