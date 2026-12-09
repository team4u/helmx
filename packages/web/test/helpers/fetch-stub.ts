/**
 * Web 传输层（SSE / sessionDoc 通道）测试桩：以全局 `fetch` + 真实 token 存储
 * （api.ts `setStoredToken`）替换运行时并返回恢复函数——与 sse-resume / sse-idle-timeout
 * 等用例同一套入口，被测模块走与生产完全相同的 fetch 与鉴权快照路径。
 */
import { getStoredToken, setStoredToken } from '../../src/lib/api.js'

/** 替换全局 fetch；`token` 省略时保持当前 token 不变。 */
export function stubFetch(
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  token?: string,
): () => void {
  const originalFetch = globalThis.fetch
  const originalToken = getStoredToken()
  globalThis.fetch = fetchImpl
  if (token !== undefined) setStoredToken(token)
  return () => {
    globalThis.fetch = originalFetch
    if (token !== undefined) setStoredToken(originalToken)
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
