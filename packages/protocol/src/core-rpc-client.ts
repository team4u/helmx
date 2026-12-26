/** Zero-dependency browser-safe typed Core RPC client driven by `CORE_HTTP_ROUTES`. */
import { CORE_HTTP_ROUTES, type CoreHttpRouteDescriptor, type CoreHttpRouteKey, type CoreRpcContract } from './core-rpc-routes.js'
import { MAX_CONVERSATION_BULK_DELETE_IDS, type ConversationBulkDeleteResponse } from './http.js'

export class CoreRpcError extends Error {
  readonly code: string
  readonly status: number
  readonly details?: Record<string, unknown>

  constructor(code: string, message: string, status: number, details?: Record<string, unknown>) {
    super(message)
    this.name = 'CoreRpcError'
    this.code = code
    this.status = status
    this.details = details
  }
}

export type CoreRpcFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface CoreRpcAuthSnapshot {
  readonly token: string | null
  readonly epoch?: number
}

export interface CoreRpcClientOptions<TSnapshot extends CoreRpcAuthSnapshot = CoreRpcAuthSnapshot> {
  readonly baseUrl?: string
  readonly fetch?: CoreRpcFetch
  readonly getToken?: () => string | null
  readonly captureAuthSnapshot?: () => TSnapshot
  readonly onUnauthorized?: (res: Pick<Response, 'status'>, path: string, snapshot: TSnapshot) => void
  readonly defaultHeaders?: Readonly<Record<string, string>>
}

export interface CoreRpcCallOptions {
  readonly signal?: AbortSignal
  readonly headers?: Readonly<Record<string, string>>
}

/** Invocation intent: `'query'` narrows the call to server-trusted `readOnly` actions (see `CallActionOptions`). */
export interface CoreRpcInvokeActionOptions extends CoreRpcCallOptions {
  readonly files?: readonly File[]
  readonly intent?: 'query'
}

export type CoreRpcInput<K extends CoreHttpRouteKey> = CoreRpcContract[K]['input']
export type CoreRpcOutput<K extends CoreHttpRouteKey> = CoreRpcContract[K]['output']

type OptionalInputKeys = { [K in CoreHttpRouteKey]: Record<string, never> extends CoreRpcInput<K> ? K : never }[CoreHttpRouteKey]
type CallArgs<K extends CoreHttpRouteKey> = K extends OptionalInputKeys
  ? [input?: CoreRpcInput<K>, opts?: CoreRpcCallOptions]
  : [input: CoreRpcInput<K>, opts?: CoreRpcCallOptions]

export interface CoreHttpRequestTarget {
  readonly method: CoreHttpRouteDescriptor['method']
  readonly path: string
  readonly body: Record<string, unknown> | undefined
}

export const coreHttpQueryEntries = (qp: CoreHttpRouteDescriptor['queryParams']): Array<readonly [string, string]> =>
  !qp ? [] : Array.isArray(qp) ? (qp as readonly string[]).map((n) => [n, n] as const) : Object.entries(qp as Readonly<Record<string, string>>)

export function coreHttpBodyMode(route: CoreHttpRouteDescriptor): NonNullable<CoreHttpRouteDescriptor['bodyMode']> {
  return route.bodyMode ?? (route.method === 'GET' || route.method === 'DELETE' ? 'none' : 'required')
}

/** Serialize a `CoreHttpRouteDescriptor` + input record into an HTTP `{ method, path, body }` request target. */
export function buildCoreHttpRequestTarget(
  route: CoreHttpRouteDescriptor,
  input: Readonly<Record<string, unknown>> = {},
  onMissingPathParam?: (field: string) => never,
): CoreHttpRequestTarget {
  const consumed = new Set<string>()
  const interpolated = route.path.replace(/:([A-Za-z0-9_]+)/g, (_m, param: string) => {
    const field = route.pathParams?.[param] ?? param
    const val = input[field]
    if (val === undefined || val === null) {
      if (onMissingPathParam) onMissingPathParam(field)
      throw new CoreRpcError('validation_error', `Missing required path parameter "${field}"`, 400, { field })
    }
    consumed.add(field)
    return encodeURIComponent(String(val))
  })

  const qs = new URLSearchParams()
  for (const [queryKey, field] of coreHttpQueryEntries(route.queryParams)) {
    const val = input[field]
    if (val !== undefined) qs.set(queryKey, Array.isArray(val) ? JSON.stringify(val) : String(val))
    consumed.add(field)
  }
  const queryStr = qs.toString()
  const path = queryStr.length > 0 ? `${interpolated}?${queryStr}` : interpolated

  const bodyMode = coreHttpBodyMode(route)
  if (bodyMode === 'none') {
    const controlFields = route.controlBodyFields
    if (!controlFields?.length) return { method: route.method, path, body: undefined }
    const controlBody: Record<string, unknown> = {}
    for (const field of controlFields) {
      const val = input[field]
      if (!consumed.has(field) && val !== undefined) controlBody[field] = val
    }
    return { method: route.method, path, body: Object.keys(controlBody).length > 0 ? controlBody : undefined }
  }

  const body: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    if (!consumed.has(k) && v !== undefined) body[k] = v
  }
  return { method: route.method, path, body: Object.keys(body).length === 0 && bodyMode === 'optional' ? undefined : body }
}

async function parseError(res: Response): Promise<CoreRpcError> {
  try {
    const data = (await res.json()) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } }
    if (data && typeof data === 'object' && data.error) {
      return new CoreRpcError(data.error.code ?? `http_${res.status}`, data.error.message ?? `Request failed (${res.status})`, res.status, data.error.details)
    }
  } catch { /* non-JSON body */ }
  return new CoreRpcError(`http_${res.status}`, `Request failed (${res.status} ${res.statusText})`, res.status)
}

export interface CoreRpcClient {
  call<K extends CoreHttpRouteKey>(key: K, ...args: CallArgs<K>): Promise<CoreRpcOutput<K>>
  request<T>(method: CoreHttpRouteDescriptor['method'], path: string, body?: unknown, opts?: CoreRpcCallOptions): Promise<T>
  requestRaw(method: CoreHttpRouteDescriptor['method'], path: string, opts?: CoreRpcCallOptions & { body?: BodyInit }): Promise<Response>
  invokeAction<T = unknown>(pluginId: string, actionId: string, input?: unknown, conversationId?: number, opts?: CoreRpcInvokeActionOptions): Promise<T>
}

export function createCoreRpcClient<TSnapshot extends CoreRpcAuthSnapshot = CoreRpcAuthSnapshot>(
  options: CoreRpcClientOptions<TSnapshot> = {},
): CoreRpcClient {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '')
  const fetchImpl: CoreRpcFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const captureAuth = (): TSnapshot =>
    options.captureAuthSnapshot ? options.captureAuthSnapshot() : ({ token: options.getToken?.() ?? null } as TSnapshot)

  const requestRaw: CoreRpcClient['requestRaw'] = async (method, path, opts) => {
    const auth = captureAuth()
    const headers: Record<string, string> = { ...(options.defaultHeaders ?? {}), ...(opts?.headers ?? {}) }
    if (auth.token) headers['Authorization'] = `Bearer ${auth.token}`
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts?.body !== undefined ? { body: opts.body } : {}),
      ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    })
    if (res.status === 401) options.onUnauthorized?.(res, path, auth)
    if (!res.ok) throw await parseError(res)
    return res
  }

  const request: CoreRpcClient['request'] = async <T>(
    method: CoreHttpRouteDescriptor['method'], path: string, body?: unknown, opts?: CoreRpcCallOptions,
  ): Promise<T> => {
    const hasBody = method !== 'GET' && body !== undefined
    const res = await requestRaw(method, path, {
      ...opts,
      headers: { ...(hasBody ? { 'Content-Type': 'application/json' } : {}), ...(opts?.headers ?? {}) },
      ...(hasBody ? { body: JSON.stringify(body) } : {}),
    })
    return (await res.json()) as T
  }

  return {
    async call<K extends CoreHttpRouteKey>(key: K, ...args: CallArgs<K>): Promise<CoreRpcOutput<K>> {
      const [input, opts] = args as [Record<string, unknown> | undefined, CoreRpcCallOptions | undefined]
      const { method, path, body } = buildCoreHttpRequestTarget(CORE_HTTP_ROUTES[key], input ?? {})
      return request<CoreRpcOutput<K>>(method, path, body, opts)
    },
    request,
    requestRaw,
    invokeAction<T = unknown>(pluginId: string, actionId: string, input?: unknown, conversationId?: number, opts?: CoreRpcInvokeActionOptions): Promise<T> {
      const path = `/api/actions/${encodeURIComponent(pluginId)}/${encodeURIComponent(actionId)}`
      const url = opts?.intent === 'query' ? `${path}?intent=query` : path
      const envelope = { input: input ?? {}, ...(conversationId !== undefined ? { conversationId } : {}) }
      if (!opts?.files?.length) return request<T>('POST', url, envelope, opts)
      const body = new FormData()
      body.append('action', JSON.stringify(envelope))
      for (const file of opts.files) body.append('file', file)
      return requestRaw('POST', url, { ...opts, body }).then(res => res.json() as Promise<T>)
    },
  }
}

/** An interrupted request may have committed. Keep it separate from confirmed failures and unsent IDs. */
export async function runConversationBulkDelete(
  ids: readonly number[],
  send: (batch: number[]) => Promise<ConversationBulkDeleteResponse>,
  canSend?: (batch: readonly number[]) => boolean,
): Promise<ConversationBulkDeleteResponse & { interruption?: { unknownIds: number[]; skippedIds: number[]; cause?: unknown } }> {
  const targets = [...new Set(ids)]
  const result: ConversationBulkDeleteResponse = { deleted: [], failures: [] }
  for (let offset = 0; offset < targets.length; offset += MAX_CONVERSATION_BULK_DELETE_IDS) {
    const batch = targets.slice(offset, offset + MAX_CONVERSATION_BULK_DELETE_IDS)
    if (canSend && !canSend(batch)) return { ...result, interruption: { unknownIds: [], skippedIds: targets.slice(offset) } }
    try {
      const { deleted, failures } = await send(batch)
      const pending = new Set(batch)
      if (!Array.isArray(deleted) || !Array.isArray(failures) ||
          deleted.some(id => !pending.delete(id)) ||
          failures.some(f => !f || !pending.delete(f.id) || typeof f.code !== 'string' || typeof f.message !== 'string') ||
          pending.size !== 0) {
        throw new CoreRpcError('invalid_response', 'Incomplete or inconsistent bulk delete response', 502)
      }
      result.deleted.push(...deleted)
      result.failures.push(...failures)
    } catch (cause) {
      return { ...result, interruption: { cause, unknownIds: batch, skippedIds: targets.slice(offset + batch.length) } }
    }
  }
  return result
}
