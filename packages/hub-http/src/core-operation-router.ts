/**
 * Generic HTTP matcher, boundary validator, and dispatcher driven by `CoreOperationSpec[]`.
 *
 * Guarantees static-before-param precedence, per-route percent-decoded path parameter validation,
 * query coercion (including alias mapping), `bodyMode` (`required | optional | none`), optional
 * pre-merge `http.bodySchema` validation, SecretStash redaction control (`redactResponse: false`),
 * and mapped-type exhaustiveness. Handler-backed operations bind the kernel's core-operation
 * commands (`bindCoreOperationCommands`), the same execution `core:*` actions run; this layer keeps
 * only path/query/body shaping, status codes and redaction.
 */
import {
  CORE_HTTP_ROUTES,
  HelmxError,
  isValidForwardId,
  isValidNodeId,
  type CoreOperationHttpMethod,
  type CoreOperationHttpSpec,
  type CoreOperationParamValidator,
  type CoreOperationSpec,
  type JsonSchema,
} from '@helmx/protocol'
import { errorResponse, jsonOk, readJsonBody, type JsonRedactor } from './http-utils.js'
import { assertProcessRequestAuth } from './process-auth.js'
import {
  methodNotAllowed,
  parseOptionalBooleanFlag,
  parseOptionalJsonObjectBody,
  type RouteContext,
} from './route-context.js'
import { decodeSegment } from './route-match.js'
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
import type { CoreHandlerOperationKey } from '@helmx/protocol'

const CONVERSATION_STATE_SEQ_BODY_KEYS = new Set([
  'conversations.send',
  'conversations.abort',
  'conversations.continue',
  'conversations.withdraw',
  'conversations.promote',
  'conversations.reset',
  'conversations.compact',
  'conversations.update',
  'conversations.runtime_model',
  'conversations.delete',
])

const CONVERSATION_NONE_BODY_WITH_OPTIONAL_SEQ = new Set<string>(
  Object.entries(CORE_HTTP_ROUTES)
    .filter(([, route]) =>
      route.bodyMode === 'none' &&
      'controlBodyFields' in route &&
      route.controlBodyFields?.includes('expectedStateSeq') === true,
    )
    .map(([key]) => key),
)

const CORE_HTTP_CUSTOM_RESPONSE_TAG = Symbol('CoreOperationHttpCustomResponse')

export interface CoreOperationHttpHandlerContext {
  readonly route: RouteContext
  readonly redactor: JsonRedactor | undefined
  /** Unmerged parsed HTTP JSON body (`{}` for `bodyMode: 'none'` or omitted optional body). */
  readonly body: Readonly<Record<string, unknown>>
  /** Unmerged extracted query parameters mapped onto schema property names. */
  readonly query: Readonly<Record<string, unknown>>
  /** Unmerged validated URL path parameters mapped onto schema property names. */
  readonly path: Readonly<Record<string, unknown>>
}

export interface CoreOperationHttpCustomResponse {
  readonly status?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body: unknown
  readonly redactResponse?: boolean
}

type TaggedCustomResponse = CoreOperationHttpCustomResponse & {
  readonly [CORE_HTTP_CUSTOM_RESPONSE_TAG]: true
}

/** Wrap a custom HTTP status/header payload from a `CoreOperationSpec` route handler. */
export function coreOperationResponse(
  response: CoreOperationHttpCustomResponse,
): CoreOperationHttpCustomResponse {
  return { ...response, [CORE_HTTP_CUSTOM_RESPONSE_TAG]: true } as TaggedCustomResponse
}

function isTaggedCustomResponse(value: unknown): value is TaggedCustomResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[CORE_HTTP_CUSTOM_RESPONSE_TAG] === true
  )
}

export type CoreOperationHttpHandlerFn<TInput = Record<string, unknown>, TResult = unknown> = (
  input: TInput,
  ctx: CoreOperationHttpHandlerContext,
) => Promise<TResult> | TResult

export interface CoreOperationHttpHandlerObject<TInput = Record<string, unknown>, TResult = unknown> {
  /** Optional semantic validation / normalization executed after JSON Schema validation. */
  readonly validate?: (input: TInput, ctx: CoreOperationHttpHandlerContext) => TInput | void
  readonly handle: CoreOperationHttpHandlerFn<TInput, TResult>
}

export type CoreOperationHttpHandler<TInput = Record<string, unknown>, TResult = unknown> =
  | CoreOperationHttpHandlerObject<TInput, TResult>
  | CoreOperationHttpHandlerFn<TInput, TResult>

/**
 * Normalized caller for core routes: the verified HTTP credential kind plus the scoped process token's
 * conversation. The two transport policies stay at their historical HTTP values: no `restrictToCwd` scope on
 * `nodes.dirs`, body validation before the CAS pre-check.
 */
export function httpOperationCaller(ctx: CoreOperationHttpHandlerContext): CoreOperationCaller {
  const process = ctx.route.authKind === 'process'
  return {
    ...(process && ctx.route.processScope !== undefined
      ? { conversationId: ctx.route.processScope.conversationId }
      : {}),
    agentOrigin: process,
    forkDefaultsToHuman: !process,
    nodeDirsCwdScope: false,
    casPrecheckFirst: false,
    signal: ctx.route.request.signal,
  }
}

/**
 * Bind kernel core-operation commands to HTTP handlers: the same command table `core:*` actions execute,
 * invoked with the HTTP caller. HTTP-only shaping (status, strict query policy) is layered on top per route.
 */
export function bindCoreOperationCommands<const TOps extends readonly CoreOperationSpec[]>(
  commands: CoreOperationCommands<TOps>,
): { readonly [K in CoreHandlerOperationKey<TOps>]: CoreOperationHttpHandler } {
  const bound: Record<string, CoreOperationHttpHandler> = {}
  for (const [key, command] of Object.entries(commands) as [string, CoreOperationCommand][]) {
    bound[key] = (input, ctx) => command(input, httpOperationCaller(ctx))
  }
  return bound as { readonly [K in CoreHandlerOperationKey<TOps>]: CoreOperationHttpHandler }
}

export type CoreOperationHttpHandlers<TOps extends readonly CoreOperationSpec[]> = {
  readonly [K in TOps[number]['key']]: CoreOperationHttpHandler
}

export interface CoreOperationRouterOptions {
  /** Router-wide default for `405 method_not_allowed` vs `404` on wrong HTTP method (default `false`). */
  readonly defaultMethodNotAllowed?: boolean
}

interface CompiledSegmentLiteral {
  readonly kind: 'literal'
  readonly value: string
}

interface CompiledSegmentParam {
  readonly kind: 'param'
  readonly paramName: string
  readonly fieldName: string
  readonly validator?: CoreOperationParamValidator
}

type CompiledSegment = CompiledSegmentLiteral | CompiledSegmentParam

/**
 * One route per (pattern, method): the spec plus its own compiled segments — specs sharing a pattern
 * (same literals and param positions) may still map `:id` onto different field names / validators.
 */
interface CompiledRoute {
  readonly spec: CoreOperationSpec
  readonly segments: readonly CompiledSegment[]
}

interface CompiledRouteGroup {
  readonly patternKey: string
  readonly segments: readonly CompiledSegment[]
  readonly literalCount: number
  readonly paramCount: number
  readonly literalBitmask: number
  readonly routes: ReadonlyMap<CoreOperationHttpMethod, CompiledRoute>
  readonly methodNotAllowed: boolean
  readonly allowedMethods: readonly CoreOperationHttpMethod[]
}

function normalizePathPattern(path: string): readonly string[] {
  const parts = path.split('/').filter((s) => s.length > 0)
  if (parts[0] === 'api') parts.shift()
  return parts
}

function compilePatternSegments(spec: CoreOperationSpec): {
  patternKey: string
  segments: CompiledSegment[]
  literalCount: number
  paramCount: number
  literalBitmask: number
} {
  const rawParts = normalizePathPattern(spec.http.path)
  const segments: CompiledSegment[] = []
  let literalCount = 0
  let paramCount = 0
  let literalBitmask = 0
  const keyParts: string[] = []

  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i]!
    if (part.startsWith(':')) {
      const paramName = part.slice(1)
      const fieldName = spec.http.pathParams?.[paramName] ?? paramName
      const validator = spec.http.pathValidators?.[paramName]
      segments.push({
        kind: 'param',
        paramName,
        fieldName,
        ...(validator !== undefined ? { validator } : {}),
      })
      paramCount++
      keyParts.push('*')
    } else {
      segments.push({ kind: 'literal', value: part })
      literalCount++
      // Set higher bit weight for earlier static segments so `/nodes/forward/:id` precedes `/nodes/:id/forward`.
      literalBitmask += 2 ** Math.max(0, 30 - i)
      keyParts.push(`=${part}`)
    }
  }

  return {
    patternKey: keyParts.join('/'),
    segments,
    literalCount,
    paramCount,
    literalBitmask,
  }
}

function normalizeHandler(handler: CoreOperationHttpHandler): CoreOperationHttpHandlerObject {
  return typeof handler === 'function' ? { handle: handler } : handler
}

function validatePathParam(
  raw: string,
  fieldName: string,
  validator?: CoreOperationParamValidator,
): string | number {
  const decoded = decodeSegment(raw)
  switch (validator) {
    case 'nodeId':
      if (!isValidNodeId(decoded)) {
        throw new ValidationError(
          `${fieldName === 'id' ? 'nodeId' : fieldName} must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/ (starts with an alphanumeric character, may contain . _ -)`,
        )
      }
      return decoded
    case 'forwardId':
      if (!isValidForwardId(decoded)) {
        throw new ValidationError('forwardId must be in fwd-<uuid> format')
      }
      return decoded
    case 'positiveInt':
      return parseIdParam(decoded, fieldName)
    case 'id':
      return requireIdParam(decoded, fieldName)
    case 'nonEmpty':
      if (decoded.length === 0) {
        throw new ValidationError(`${fieldName} is required`)
      }
      return decoded
    default:
      return decoded
  }
}

function resolveSchemaPropertyTypes(schema: JsonSchema, field: string): Set<string> {
  const props = schema['properties'] as Record<string, JsonSchema> | undefined
  const prop = props?.[field]
  if (!prop || typeof prop !== 'object') return new Set()
  const t = prop['type']
  if (typeof t === 'string') return new Set([t])
  if (Array.isArray(t)) return new Set(t.filter((x): x is string => typeof x === 'string'))
  return new Set()
}

function normalizeQueryEntries(
  queryParams: CoreOperationHttpSpec['queryParams'],
): Array<readonly [queryKey: string, fieldName: string]> {
  if (!queryParams) return []
  if (Array.isArray(queryParams)) {
    return (queryParams as readonly string[]).map((name) => [name, name] as const)
  }
  return Object.entries(queryParams as Readonly<Record<string, string>>)
}

function extractQueryParams(
  spec: CoreOperationSpec,
  url: URL,
): Record<string, unknown> {
  const entries = normalizeQueryEntries(spec.http.queryParams)
  if (entries.length === 0) return {}
  const out: Record<string, unknown> = {}
  for (const [queryKey, fieldName] of entries) {
    const raw = url.searchParams.get(queryKey)
    if (raw === null) continue
    const types = resolveSchemaPropertyTypes(spec.inputSchema, fieldName)
    if (types.has('boolean')) {
      const parsed = parseOptionalBooleanFlag(url, queryKey)
      if (parsed !== undefined) out[fieldName] = parsed
    } else if (types.has('integer')) {
      if (/^-?\d+$/.test(raw)) {
        const num = Number(raw)
        out[fieldName] = Number.isSafeInteger(num) ? num : raw
      } else {
        out[fieldName] = raw
      }
    } else if (types.has('number')) {
      const num = Number(raw)
      out[fieldName] = raw.trim() !== '' && Number.isFinite(num) ? num : raw
    } else {
      out[fieldName] = raw
    }
  }
  return out
}

async function readOperationBody(
  spec: CoreOperationSpec,
  ctx: RouteContext,
): Promise<Record<string, unknown>> {
  const bodyMode = spec.http.bodyMode ?? (spec.http.method === 'GET' || spec.http.method === 'DELETE' ? 'none' : 'required')
  if (bodyMode === 'none') return {}
  if (bodyMode === 'optional') {
    return parseOptionalJsonObjectBody(ctx.request, (obj) => obj)
  }
  // `readJsonBody` guarantees a plain JSON object or throws `BodyError('invalid_json')` (400).
  return readJsonBody(ctx.request)
}

/**
 * Serialize a handler result as the operation's JSON response: raw `JSON.stringify` when redaction is
 * opted out (`redactResponse: false`, e.g. pre-redacted or non-sensitive payloads), otherwise through
 * the SecretStash-driven `jsonOk` redactor.
 */
function emitJsonResult(
  body: unknown,
  redactor: JsonRedactor | undefined,
  options: { status: number; headers?: Readonly<Record<string, string>>; redact: boolean },
): Response {
  if (!options.redact) {
    return new Response(JSON.stringify(body), {
      status: options.status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        ...(options.headers ?? {}),
      },
    })
  }
  return jsonOk(redactor, body, {
    status: options.status,
    ...(options.headers !== undefined ? { headers: { ...options.headers } } : {}),
  })
}

function matchSegments(
  compiledSegments: readonly CompiledSegment[],
  segments: readonly string[],
): Record<string, string | number> {
  const pathObj: Record<string, string | number> = {}
  for (let i = 0; i < compiledSegments.length; i++) {
    const expected = compiledSegments[i]!
    const actual = segments[i]!
    if (expected.kind === 'param') {
      pathObj[expected.fieldName] = validatePathParam(actual, expected.fieldName, expected.validator)
    }
  }
  return pathObj
}

/**
 * Compile a declarative `CoreOperationSpec[]` array into a fast, static-first HTTP dispatcher.
 * Pattern compilation and static-before-param ordering happen once per call (module load); the
 * returned router binds `handlers(kernel)` per request, so domain routers never recompile the
 * operation table on every request. Returns `undefined` when no pattern matches (allowing adjacent
 * streaming/binary domain routes to run cleanly).
 */
export function createCoreOperationRouter<const TOps extends readonly CoreOperationSpec[], TKernel>(
  operations: TOps,
  handlers: (kernel: TKernel) => CoreOperationHttpHandlers<TOps>,
  options: CoreOperationRouterOptions = {},
): (kernel: TKernel) => (ctx: RouteContext, redactor: JsonRedactor | undefined) => Promise<Response | undefined> {
  const defaultMethodNotAllowed = options.defaultMethodNotAllowed === true
  const groupsByKey = new Map<
    string,
    {
      patternKey: string
      segments: CompiledSegment[]
      literalCount: number
      paramCount: number
      literalBitmask: number
      routes: Map<CoreOperationHttpMethod, CompiledRoute>
      methodNotAllowed: boolean
    }
  >()

  for (const spec of operations) {
    const compiled = compilePatternSegments(spec)
    let group = groupsByKey.get(compiled.patternKey)
    if (group === undefined) {
      group = {
        ...compiled,
        routes: new Map(),
        methodNotAllowed: false,
      }
      groupsByKey.set(compiled.patternKey, group)
    }
    const opMethodNotAllowed = spec.http.methodNotAllowed ?? defaultMethodNotAllowed
    if (opMethodNotAllowed) group.methodNotAllowed = true
    group.routes.set(spec.http.method, { spec, segments: compiled.segments })
  }

  const orderedGroups: CompiledRouteGroup[] = [...groupsByKey.values()]
    .map((g) => ({
      ...g,
      allowedMethods: [...g.routes.keys()],
    }))
    .sort((a, b) => {
      if (a.literalCount !== b.literalCount) return b.literalCount - a.literalCount
      if (a.literalBitmask !== b.literalBitmask) return b.literalBitmask - a.literalBitmask
      return a.paramCount - b.paramCount
    })

  return (kernel: TKernel) => {
    const handlerRecord = handlers(kernel) as Record<string, CoreOperationHttpHandler>
    return async (ctx: RouteContext, redactor: JsonRedactor | undefined): Promise<Response | undefined> => {
    for (const group of orderedGroups) {
      // Quick literal-segment check BEFORE decoding params so non-matching patterns never throw PathDecodeError/ValidationError.
      if (ctx.segments.length !== group.segments.length) continue
      let literalsMatch = true
      for (let i = 0; i < group.segments.length; i++) {
        const seg = group.segments[i]!
        if (seg.kind === 'literal' && ctx.segments[i] !== seg.value) {
          literalsMatch = false
          break
        }
      }
      if (!literalsMatch) continue

      const route = group.routes.get(ctx.method as CoreOperationHttpMethod)
      if (route === undefined) {
        if (group.methodNotAllowed) {
          return methodNotAllowed(redactor, ctx.method)
        }
        return errorResponse(redactor, 404, 'not_found', 'route not found')
      }
      const handler = handlerRecord[route.spec.key]
      if (handler === undefined) {
        // A declared operation without an HTTP handler is a programming error, not a client error.
        throw new HelmxError('internal_error', `core operation ${route.spec.key} has no HTTP handler`, 500)
      }
      const { validate, handle } = normalizeHandler(handler)

      const processPolicy = route.spec.http.processAuth ?? 'allow'
      await assertProcessRequestAuth(ctx, processPolicy, {
        pluginId: `core:${route.spec.domain}`,
        actionId: route.spec.id,
        idempotent:
          route.spec.http.method === 'GET' ||
          (route.spec.action !== false && route.spec.action.idempotent === true),
      })

      const pathObj = matchSegments(route.segments, ctx.segments)
      const bodyObj = CONVERSATION_NONE_BODY_WITH_OPTIONAL_SEQ.has(route.spec.key)
        ? await parseOptionalJsonObjectBody(ctx.request, (obj) => obj)
        : await readOperationBody(route.spec, ctx)
      let bodyForSchema = bodyObj
      if (CONVERSATION_STATE_SEQ_BODY_KEYS.has(route.spec.key)) {
        bodyForSchema = extractOptionalExpectedStateSeq(bodyForSchema).rest
        if (
          CONVERSATION_NONE_BODY_WITH_OPTIONAL_SEQ.has(route.spec.key) &&
          Object.keys(bodyForSchema).length > 0
        ) {
          throw new ValidationError(`${route.spec.key} body only allows optional expectedStateSeq`)
        }
      }
      if (route.spec.key === 'conversations.create' || route.spec.key === 'conversations.fork') {
        bodyForSchema = resolveHttpCreateForkOwnership(bodyForSchema).rest
      }
      if (route.spec.http.bodyMode !== 'none') {
        if (route.spec.http.pathParams) {
          for (const fieldName of Object.values(route.spec.http.pathParams)) {
            if (Object.hasOwn(bodyForSchema, fieldName)) {
              throw new ValidationError(
                `${route.spec.key} body does not allow unknown field ${fieldName}`,
              )
            }
          }
        }
        if (route.spec.http.bodySchema !== undefined) {
          assertBodySchema(route.spec.http.bodySchema, bodyForSchema, `${route.spec.key} body`)
        }
      }
      const queryObj = extractQueryParams(route.spec, ctx.url)
      assertBodySchema(route.spec.inputSchema, { ...bodyForSchema, ...queryObj, ...pathObj }, `${route.spec.key} request`)
      // The command input keeps the pre-merge control fields (`expectedStateSeq`, `ownedBy`) the HTTP body
      // schema excluded, so HTTP and `core:*` actions hand the same shape to the shared kernel command.
      const merged: Record<string, unknown> = { ...bodyObj, ...queryObj, ...pathObj }

      const handlerCtx: CoreOperationHttpHandlerContext = {
        route: ctx,
        redactor,
        body: bodyObj,
        query: queryObj,
        path: pathObj,
      }
      const validated = validate ? (validate(merged, handlerCtx) ?? merged) : merged
      const result = await handle(validated, handlerCtx)

      if (result instanceof Response) return result
      if (isTaggedCustomResponse(result)) {
        // A custom response overrides status/headers wholesale and may opt out of redaction per call.
        return emitJsonResult(result.body, redactor, {
          status: result.status ?? route.spec.http.status ?? 200,
          ...(result.headers !== undefined
            ? { headers: result.headers }
            : route.spec.http.responseHeaders !== undefined
              ? { headers: route.spec.http.responseHeaders }
              : {}),
          redact: result.redactResponse ?? route.spec.http.redactResponse !== false,
        })
      }

      return emitJsonResult(result, redactor, {
        status: route.spec.http.status ?? 200,
        ...(route.spec.http.responseHeaders !== undefined ? { headers: route.spec.http.responseHeaders } : {}),
        redact: route.spec.http.redactResponse !== false,
      })
    }
    return undefined
    }
  }
}
