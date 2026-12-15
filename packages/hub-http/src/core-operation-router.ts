/**
 * Generic HTTP matcher, boundary validator, and dispatcher driven by `CoreOperationSpec[]`.
 */
import {
  CORE_HTTP_ROUTES,
  CORE_OPERATIONS,
  HelmxError,
  isValidForwardId,
  isValidNodeId,
  type CoreHandlerOperationKey,
  type CoreOperationHttpMethod,
  type CoreOperationParamValidator,
  type CoreOperationSpec,
  type JsonSchema,
} from '@helmx/protocol'
import {
  assertBodySchema,
  extractOptionalExpectedStateSeq,
  parseIdParam,
  requireIdParam,
  resolveHttpCreateForkOwnership,
  ValidationError,
  type CoreOperationCaller,
  type CoreOperationCommand,
  type CoreOperationCommands,
} from '@helmx/kernel'
import {
  decodeSegment,
  errorResponse,
  jsonOk,
  methodNotAllowed,
  parseOptionalBooleanFlag,
  parseOptionalJsonObjectBody,
  readJsonBody,
  type JsonRedactor,
  type RouteContext,
} from './http-utils.js'
import { assertProcessRequestAuth } from './process-auth.js'

export const CORE_OPERATION_BY_ACTION: ReadonlyMap<string, CoreOperationSpec> = new Map(
  CORE_OPERATIONS.map((op) => [`core:${op.domain}:${op.id}`, op] as const),
)

const CONVERSATION_STATE_SEQ_BODY_KEYS = new Set([
  'conversations.send', 'conversations.abort', 'conversations.continue', 'conversations.withdraw',
  'conversations.promote', 'conversations.reset', 'conversations.compact', 'conversations.update',
  'conversations.runtime_model', 'conversations.delete',
])

const CONVERSATION_NONE_BODY_WITH_OPTIONAL_SEQ = new Set<string>(
  Object.entries(CORE_HTTP_ROUTES)
    .filter(([, r]) => r.bodyMode === 'none' && 'controlBodyFields' in r && r.controlBodyFields?.includes('expectedStateSeq') === true)
    .map(([k]) => k),
)

const CUSTOM_RESPONSE_TAG = Symbol('CoreOperationHttpCustomResponse')

export interface CoreOperationHttpHandlerContext {
  readonly route: RouteContext
  readonly redactor: JsonRedactor | undefined
  readonly body: Readonly<Record<string, unknown>>
  readonly query: Readonly<Record<string, unknown>>
  readonly path: Readonly<Record<string, unknown>>
}

export interface CoreOperationHttpCustomResponse {
  readonly status?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body: unknown
  readonly redactResponse?: boolean
}

type TaggedCustomResponse = CoreOperationHttpCustomResponse & { readonly [CUSTOM_RESPONSE_TAG]: true }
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
export type CoreOperationHttpHandlers<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in TOps[number]['key']]: CoreOperationHttpHandler
}
export interface CoreOperationRouterOptions { readonly defaultMethodNotAllowed?: boolean }

export const coreOperationResponse = (response: CoreOperationHttpCustomResponse): CoreOperationHttpCustomResponse =>
  ({ ...response, [CUSTOM_RESPONSE_TAG]: true }) as TaggedCustomResponse

export function httpOperationCaller(ctx: CoreOperationHttpHandlerContext): CoreOperationCaller {
  const isProcess = ctx.route.authKind === 'process'
  return {
    ...(isProcess && ctx.route.processScope ? { conversationId: ctx.route.processScope.conversationId } : {}),
    agentOrigin: isProcess,
    forkDefaultsToHuman: !isProcess,
    nodeDirsCwdScope: false,
    casPrecheckFirst: false,
    signal: ctx.route.request.signal,
  }
}

export function bindCoreOperationCommands<const TOps extends readonly CoreOperationSpec[]>(
  commands: CoreOperationCommands<TOps>,
): { readonly [K in CoreHandlerOperationKey<TOps>]: CoreOperationHttpHandler } {
  const bound: Record<string, CoreOperationHttpHandler> = {}
  for (const [k, cmd] of Object.entries(commands) as [string, CoreOperationCommand][]) {
    bound[k] = (input, ctx) => cmd(input, httpOperationCaller(ctx))
  }
  return bound as { readonly [K in CoreHandlerOperationKey<TOps>]: CoreOperationHttpHandler }
}

type CompiledSegment =
  | { readonly kind: 'literal'; readonly value: string }
  | { readonly kind: 'param'; readonly fieldName: string; readonly validator?: CoreOperationParamValidator }

interface CompiledRouteGroup {
  readonly segments: readonly CompiledSegment[]
  readonly literalCount: number
  readonly paramCount: number
  readonly literalBitmask: number
  readonly routes: Map<CoreOperationHttpMethod, { readonly spec: CoreOperationSpec; readonly segments: readonly CompiledSegment[] }>
  methodNotAllowed: boolean
}

function compilePatternSegments(spec: CoreOperationSpec) {
  const rawParts = spec.http.path.split('/').filter((s) => s.length > 0)
  if (rawParts[0] === 'api') rawParts.shift()
  const segments: CompiledSegment[] = []
  const keyParts: string[] = []
  let literalCount = 0, paramCount = 0, literalBitmask = 0
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i]!
    if (part.startsWith(':')) {
      const name = part.slice(1)
      const validator = spec.http.pathValidators?.[name]
      segments.push({ kind: 'param', fieldName: spec.http.pathParams?.[name] ?? name, ...(validator ? { validator } : {}) })
      paramCount++; keyParts.push('*')
    } else {
      segments.push({ kind: 'literal', value: part })
      literalCount++; literalBitmask += 2 ** Math.max(0, 30 - i); keyParts.push(`=${part}`)
    }
  }
  return { patternKey: keyParts.join('/'), segments, literalCount, paramCount, literalBitmask }
}

function validatePathParam(raw: string, fieldName: string, validator?: CoreOperationParamValidator): string | number {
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
  const qp = spec.http.queryParams
  if (!qp) return {}
  const entries: Array<readonly [string, string]> = Array.isArray(qp)
    ? (qp as readonly string[]).map((n) => [n, n] as const)
    : Object.entries(qp as Readonly<Record<string, string>>)
  const props = spec.inputSchema['properties'] as Record<string, JsonSchema> | undefined
  const out: Record<string, unknown> = {}
  for (const [queryKey, fieldName] of entries) {
    const raw = url.searchParams.get(queryKey)
    if (raw === null) continue
    const t = props?.[fieldName]?.['type']
    const types = typeof t === 'string' ? [t] : Array.isArray(t) ? t.filter((x): x is string => typeof x === 'string') : []
    if (types.includes('boolean')) {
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
  const defaultMna = options.defaultMethodNotAllowed === true
  const groupsByKey = new Map<string, CompiledRouteGroup>()
  for (const spec of operations) {
    const c = compilePatternSegments(spec)
    let g = groupsByKey.get(c.patternKey)
    if (!g) { g = { ...c, routes: new Map(), methodNotAllowed: false }; groupsByKey.set(c.patternKey, g) }
    if (spec.http.methodNotAllowed ?? defaultMna) g.methodNotAllowed = true
    g.routes.set(spec.http.method, { spec, segments: c.segments })
  }
  const orderedGroups = [...groupsByKey.values()].sort(
    (a, b) => (b.literalCount - a.literalCount) || (b.literalBitmask - a.literalBitmask) || (a.paramCount - b.paramCount),
  )

  return (kernel: TKernel) => {
    let handlerRecord: Record<string, CoreOperationHttpHandler> | undefined
    return async (ctx: RouteContext, redactor: JsonRedactor | undefined): Promise<Response | undefined> => {
      for (const group of orderedGroups) {
        if (ctx.segments.length !== group.segments.length) continue
        if (!group.segments.every((s, i) => s.kind !== 'literal' || ctx.segments[i] === s.value)) continue

        const route = group.routes.get(ctx.method as CoreOperationHttpMethod)
        if (!route) return group.methodNotAllowed ? methodNotAllowed(redactor, ctx.method) : errorResponse(redactor, 404, 'not_found', 'route not found')
        handlerRecord ??= handlers(kernel) as Record<string, CoreOperationHttpHandler>
        const handler = handlerRecord[route.spec.key]
        if (!handler) throw new HelmxError('internal_error', `core operation ${route.spec.key} has no HTTP handler`, 500)
        const { validate, handle } = typeof handler === 'function' ? { validate: undefined, handle: handler } : handler

        await assertProcessRequestAuth(ctx, route.spec.http.processAuth ?? 'allow', {
          pluginId: `core:${route.spec.domain}`,
          actionId: route.spec.id,
          idempotent: route.spec.http.method === 'GET' || (route.spec.action !== false && route.spec.action.idempotent === true),
        })

        const pathObj: Record<string, string | number> = {}
        for (let i = 0; i < route.segments.length; i++) {
          const seg = route.segments[i]!
          if (seg.kind === 'param') pathObj[seg.fieldName] = validatePathParam(ctx.segments[i]!, seg.fieldName, seg.validator)
        }

        const bodyMode = route.spec.http.bodyMode ?? (route.spec.http.method === 'GET' || route.spec.http.method === 'DELETE' ? 'none' : 'required')
        const bodyObj = CONVERSATION_NONE_BODY_WITH_OPTIONAL_SEQ.has(route.spec.key) || bodyMode === 'optional'
          ? await parseOptionalJsonObjectBody(ctx.request, (obj) => obj)
          : bodyMode === 'none' ? {} : await readJsonBody(ctx.request)

        let bodyForSchema = bodyObj
        if (CONVERSATION_STATE_SEQ_BODY_KEYS.has(route.spec.key)) {
          bodyForSchema = extractOptionalExpectedStateSeq(bodyForSchema).rest
          if (CONVERSATION_NONE_BODY_WITH_OPTIONAL_SEQ.has(route.spec.key) && Object.keys(bodyForSchema).length > 0) {
            throw new ValidationError(`${route.spec.key} body only allows optional expectedStateSeq`)
          }
        }
        if (route.spec.key === 'conversations.create' || route.spec.key === 'conversations.fork') {
          bodyForSchema = resolveHttpCreateForkOwnership(bodyForSchema).rest
        }
        if (route.spec.http.bodyMode !== 'none') {
          for (const fieldName of Object.values(route.spec.http.pathParams ?? {})) {
            if (Object.hasOwn(bodyForSchema, fieldName)) throw new ValidationError(`${route.spec.key} body does not allow unknown field ${fieldName}`)
          }
          if (route.spec.http.bodySchema) assertBodySchema(route.spec.http.bodySchema, bodyForSchema, `${route.spec.key} body`)
        }

        const queryObj = extractQueryParams(route.spec, ctx.url)
        assertBodySchema(route.spec.inputSchema, { ...bodyForSchema, ...queryObj, ...pathObj }, `${route.spec.key} request`)
        const merged: Record<string, unknown> = { ...bodyObj, ...queryObj, ...pathObj }
        const handlerCtx: CoreOperationHttpHandlerContext = { route: ctx, redactor, body: bodyObj, query: queryObj, path: pathObj }
        const result = await handle(validate ? (validate(merged, handlerCtx) ?? merged) : merged, handlerCtx)
        if (result instanceof Response) return result

        const custom = typeof result === 'object' && result !== null && (result as Record<symbol, unknown>)[CUSTOM_RESPONSE_TAG] === true
          ? (result as TaggedCustomResponse) : undefined
        const status = custom?.status ?? route.spec.http.status ?? 200
        const headers = custom?.headers ?? route.spec.http.responseHeaders
        const body = custom ? custom.body : result
        if ((custom?.redactResponse ?? route.spec.http.redactResponse !== false) === false) {
          return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...(headers ?? {}) } })
        }
        return jsonOk(redactor, body, { status, ...(headers ? { headers: { ...headers } } : {}) })
      }
      return undefined
    }
  }
}
