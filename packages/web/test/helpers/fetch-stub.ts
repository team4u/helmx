/**
 * Web 传输层（HTTP / SSE / sessionDoc 通道）测试桩：
 * - 以全局 `fetch`（同步覆盖并恢复 `globalThis.fetch` 与 `window.fetch`）+ 真实 token 存储
 *   （api.ts `setStoredToken`）替换运行时，被测模块走与生产完全相同的 fetch 与鉴权路径；
 * - 提供声明式 `stubFetchJson` / `withFetchStub` / `withFetchJson` / `jsonOk`，消除内联
 *   `globalThis.fetch = ...` 与 `new Response(JSON.stringify(...))` 样板。
 */
import { getStoredToken, setStoredToken } from '../../src/lib/api.js'

export type FetchHandler = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/** 构造标准 JSON `Response`（默认 status 200，自动补 `content-type: application/json`）。 */
export function jsonOk(data: unknown, init?: number | ResponseInit): Response {
  const responseInit: ResponseInit = typeof init === 'number' ? { status: init } : { status: 200, ...init }
  const headers = new Headers(responseInit.headers)
  if (!headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }
  return new Response(data === undefined ? null : JSON.stringify(data), {
    ...responseInit,
    headers,
  })
}

/** 替换 `globalThis.fetch` 与 `window.fetch`；`token` 省略时保持当前 token 不变。 */
export function stubFetch(fetchImpl: FetchHandler, token?: string): () => void {
  const originalGlobalFetch = globalThis.fetch
  const hasWindow = typeof window !== 'undefined'
  const originalWindowFetch = hasWindow ? window.fetch : undefined
  const originalToken = getStoredToken()
  globalThis.fetch = fetchImpl
  if (hasWindow) window.fetch = fetchImpl
  let restored = false
  if (token !== undefined) setStoredToken(token)
  return () => {
    if (restored) return
    restored = true
    globalThis.fetch = originalGlobalFetch
    if (hasWindow && originalWindowFetch !== undefined) {
      window.fetch = originalWindowFetch
    }
    if (token !== undefined) setStoredToken(originalToken)
  }
}

/** 作用域化替换 `fetch`，在 `finally` 自动恢复 `globalThis.fetch`、`window.fetch` 与 token。 */
export async function withFetchStub<T>(
  handler: FetchHandler,
  fn: () => T | Promise<T>,
  token?: string,
): Promise<T> {
  const restore = stubFetch(handler, token)
  try {
    return await fn()
  } finally {
    restore()
  }
}

/** 已记录的一次 `fetch` 调用详情（便于断言 URL、方法与解析后的 JSON 请求体）。 */
export interface RecordedFetchCall {
  url: string
  pathname: string
  search: string
  method: string
  headers: Headers
  bodyText: string | undefined
  json: unknown
  input: RequestInfo | URL
  init: RequestInit | undefined
  signal: AbortSignal | undefined
}

export type FetchJsonRouteHandler = (call: RecordedFetchCall) => unknown | Promise<unknown>
export type FetchJsonRouteValue = Response | FetchJsonRouteHandler | unknown

export interface FetchJsonRouteEntry {
  match: string | RegExp | ((call: RecordedFetchCall) => boolean)
  method?: string
  respond: FetchJsonRouteValue
}

export type FetchJsonRoutes = Record<string, FetchJsonRouteValue> | ReadonlyArray<FetchJsonRouteEntry>

export interface StubFetchJsonOptions {
  token?: string
  /** 未命中路由时的兜底响应；默认 `'throw'`（显式抛错，杜绝静默吞掉意外请求）。 */
  fallback?: FetchJsonRouteValue | 'throw'
}

export interface FetchJsonStubHandle {
  readonly calls: RecordedFetchCall[]
  restore: () => void
}

const HTTP_METHOD_PREFIX_RE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+)$/

function parseRequestUrl(input: RequestInfo | URL): { url: string; pathname: string; search: string } {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  try {
    const parsed = new URL(url, 'http://localhost')
    return { url, pathname: parsed.pathname, search: parsed.search }
  } catch {
    return { url, pathname: url, search: '' }
  }
}

function buildRecordedCall(input: RequestInfo | URL, init?: RequestInit): RecordedFetchCall {
  const { url, pathname, search } = parseRequestUrl(input)
  const reqMethod = input instanceof Request ? input.method : undefined
  const method = (init?.method ?? reqMethod ?? 'GET').toUpperCase()
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  if (init?.headers !== undefined) {
    new Headers(init.headers).forEach((v, k) => headers.set(k, v))
  }
  const bodyText = typeof init?.body === 'string' ? init.body : undefined
  let json: unknown
  if (bodyText !== undefined && bodyText.trim().length > 0) {
    try {
      json = JSON.parse(bodyText) as unknown
    } catch {
      json = undefined
    }
  }
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined
  return { url, pathname, search, method, headers, bodyText, json, input, init, signal }
}

function matchesPattern(call: RecordedFetchCall, pattern: string): boolean {
  const trimmed = pattern.trim()
  const methodMatch = HTTP_METHOD_PREFIX_RE.exec(trimmed)
  const expectedMethod = methodMatch?.[1]
  const pathPattern = methodMatch !== null ? methodMatch[2]!.trim() : trimmed
  if (expectedMethod !== undefined && call.method !== expectedMethod) return false
  if (pathPattern.endsWith('*')) {
    const prefix = pathPattern.slice(0, -1)
    return (call.pathname + call.search).startsWith(prefix) || call.url.startsWith(prefix)
  }
  if (pathPattern.includes('?')) {
    return call.pathname + call.search === pathPattern || call.url === pathPattern
  }
  return call.pathname === pathPattern || call.url === pathPattern
}

function matchesEntry(call: RecordedFetchCall, entry: FetchJsonRouteEntry): boolean {
  if (entry.method !== undefined && call.method !== entry.method.toUpperCase()) return false
  const { match } = entry
  if (typeof match === 'string') return matchesPattern(call, match)
  if (match instanceof RegExp) {
    return match.test(`${call.method} ${call.pathname}${call.search}`) || match.test(call.pathname + call.search)
  }
  return match(call)
}

async function resolveRouteValue(value: FetchJsonRouteValue, call: RecordedFetchCall): Promise<Response> {
  if (typeof value === 'function') {
    const result = await (value as FetchJsonRouteHandler)(call)
    return result instanceof Response ? result : jsonOk(result)
  }
  if (value instanceof Response) {
    return value.clone()
  }
  return jsonOk(value)
}

/**
 * 声明式 JSON `fetch` 路由桩：
 * - 支持对象路由表（`'GET /api/skills': { skills: [] }`、`'/api/models': [...]`、尾部 `*` 前缀通配）
 *   或有序数组条目（支持 `RegExp` 与自定义谓词）；
 * - 记录全部调用到 `calls` 并返回 `restore()` 自动恢复 `globalThis.fetch` 与 `window.fetch`。
 */
export function stubFetchJson(
  routes: FetchJsonRoutes,
  options: StubFetchJsonOptions = {},
): FetchJsonStubHandle {
  const calls: RecordedFetchCall[] = []
  const fallback = options.fallback ?? 'throw'
  const entries: ReadonlyArray<FetchJsonRouteEntry> = Array.isArray(routes)
    ? routes
    : Object.entries(routes).map(([match, respond]) => ({ match, respond }))

  const restore = stubFetch(async (input, init) => {
    const call = buildRecordedCall(input, init)
    calls.push(call)
    for (const entry of entries) {
      if (matchesEntry(call, entry)) {
        return resolveRouteValue(entry.respond, call)
      }
    }
    if (fallback === 'throw') {
      throw new Error(`stubFetchJson: unmatched ${call.method} ${call.url}`)
    }
    return resolveRouteValue(fallback, call)
  }, options.token)

  return { calls, restore }
}

/** 作用域化安装声明式 JSON `fetch` 路由桩，在 `finally` 自动恢复。 */
export async function withFetchJson<T>(
  routes: FetchJsonRoutes,
  fn: (stub: FetchJsonStubHandle) => T | Promise<T>,
  options: StubFetchJsonOptions = {},
): Promise<T> {
  const stub = stubFetchJson(routes, options)
  try {
    return await fn(stub)
  } finally {
    stub.restore()
  }
}

/** 监听宿主 `helmx:unauthorized`（api.ts 401 通知）：`events` 累计次数，`dispose` 解绑。 */
export function listenUnauthorized(): { events: string[]; dispose: () => void } {
  const events: string[] = []
  const listener = (): void => {
    events.push('helmx:unauthorized')
  }
  window.addEventListener('helmx:unauthorized', listener)
  return { events, dispose: () => window.removeEventListener('helmx:unauthorized', listener) }
}

/** Scope method replacements, including methods reassigned by a scenario after setup. */
export async function withApiStubs<Api extends object, T>(api: Api, stubs: Partial<Api>, run: () => T | Promise<T>): Promise<T> {
  const methods = { ...api }
  Object.assign(api, stubs)
  try {
    return await run()
  } finally {
    Object.assign(api, methods)
  }
}

/** Keep the file invalidation channel idle in tests that drive content reads directly. */
export function withPreviewFetch<T>(handler: FetchHandler, run: () => T | Promise<T>): Promise<T> {
  return withFetchStub((input, init) => {
    if (!String(input).includes('/files/watch?')) return handler(input, init)
    return Promise.resolve(new Response(new ReadableStream<Uint8Array>(), { headers: { 'content-type': 'application/x-ndjson' } }))
  }, run)
}
