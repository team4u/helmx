/**
 * 会话文档专用单流多路复用订阅通道（lib/session-docs.ts）状态机测试：
 * - 单流多路复用：同批/防抖窗口内的多元组订阅合并为单条 `/api/session-docs/events?sub=...` 流
 *   （经 encodeSessionDocSubParam 编码），集合不变时不重建流，归零后关闭流并清缓存；
 * - 短防抖聚合（50ms 默认 / 测试注入 `subscribeDebounceMs`）；
 * - 鉴权：所有出站请求携带 Authorization: Bearer；
 * - 按 (pluginId, name, conversationId) 隔离分发 `SessionDocMultiplexFrame`：
 *   `snapshot` 重置该 tuple 基线，`updated` / `deleted` 按 seq 单调更新（迟到旧帧丢弃），
 *   单 tuple 帧格式错误仅影响该 tuple 不波及其他健康订阅；
 * - 30s 空闲看门狗（`readSseChunkWithDeadline`）对半开僵尸流检测与重连；
 * - 404/403 等非重试 4xx 显式报错不重连；5xx 按退避重连且重连 snapshot 对齐；401 发 helmx:unauthorized；
 * - delete 帧 value=initial（reset 语义）照常暴露初始值；
 * - evict（插件停用/会话删除）显式报错且条目保留至退订；reset（登出）立即中止共享流并清一切；
 * - retry 推进连接代际（旧连接迟到帧/旧 abort 不得写坏新连接）；
 * - 鉴权与全局 SSE 同源：token 轮换后的旧纪元 401 只重连不登出，当前身份 401 派发 helmx:unauthorized。
 */
import assert from 'node:assert/strict'
import { describe, afterAll, beforeAll, test } from 'vitest'
import { encodeSessionDocSubParam, type SessionDocMultiplexFrame } from '@helmx/protocol'
import {
  evictSessionDocSubscriptions,
  evictSessionDocsOfConversation,
  getSessionDocState,
  patchSessionDocTimings,
  resetSessionDocSubscriptions,
  resetSessionDocTimings,
  restoreSessionDocSubscriptions,
  retainSessionDoc,
  retrySessionDoc,
  sessionDocTimings,
  subscribeSessionDoc,
  type SessionDocKey,
} from '../src/lib/session-docs.js'
import { setStoredToken } from '../src/lib/api.js'
import { listenUnauthorized, stubFetch } from './helpers/fetch-stub.js'

const defaultSessionDocTimings = { ...sessionDocTimings }
describe("session-docs", () => {

  beforeAll(() => {
    patchSessionDocTimings({
      reconnectBaseMs: 10,
      reconnectCapMs: 40,
      subscribeDebounceMs: 0,
      idleTimeoutMs: 30_000,
    })
  })

  afterAll(() => {
    resetSessionDocTimings()
  })

  interface RecordedRequest {
    path: string
    init: RequestInit | undefined
  }

  function sseResponse(frames: string[], onOpen?: () => void): Response {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        onOpen?.()
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
      },
    })
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }

  /** 永不结束的 events 流（观察 abort 行为用）。 */
  function openStream(firstFrame?: string): { response: Response; closed: () => boolean; push: (frame: string) => void } {
    let closed = false
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
    const encoder = new TextEncoder()
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          ctrl = controller
          if (firstFrame !== undefined) controller.enqueue(encoder.encode(firstFrame))
        },
        cancel() {
          closed = true
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )
    return {
      response,
      closed: () => closed,
      push: (frame: string) => {
        if (!closed) ctrl?.enqueue(encoder.encode(frame))
      },
    }
  }

  const multiplexFrame = (
    action: SessionDocMultiplexFrame['action'],
    seq: number,
    doc: Record<string, unknown>,
    target?: Partial<{ pluginId: string; name: string; conversationId: number }>,
  ): string => {
    const pluginId = target?.pluginId ?? String(doc['pluginId'])
    const name = target?.name ?? String(doc['name'])
    const conversationId = target?.conversationId ?? Number(doc['conversationId'])
    return `event: ${action}\ndata: ${JSON.stringify({ action, pluginId, name, conversationId, seq, doc })}\n\n`
  }

  const snapshotFrame = (seq: number, doc: Record<string, unknown>): string => multiplexFrame('snapshot', seq, doc)
  const updateFrame = (seq: number, doc: Record<string, unknown>): string =>
    multiplexFrame(doc['deleted'] === true ? 'deleted' : 'updated', seq, doc)

  const key: SessionDocKey = { pluginId: 'builtin:workflow', docName: 'runs', conversationId: 42 }
  const statsKey: SessionDocKey = { pluginId: 'builtin:workflow', docName: 'stats', conversationId: 42 }
  const otherConvKey: SessionDocKey = { pluginId: 'builtin:token-speed', docName: 'speed', conversationId: 7 }

  function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0))
  }

  async function until(cond: () => boolean, rounds = 60): Promise<void> {
    for (let i = 0; i < rounds && !cond(); i++) await flushMicrotasks()
  }

  test('ref-count：首个订阅者开多路复用流且携带 Bearer，归零中止并清缓存', async () => {
    resetSessionDocSubscriptions()
    const requests: RecordedRequest[] = []
    const stream = openStream(snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: { runs: [] } }))
    const restore = stubFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ path: String(input), init })
      return stream.response
    }, 'tok-1')
    try {
      const off1 = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).hasValue)
      assert.equal(requests.length, 1, '首个订阅者开一条 /api/session-docs/events 流')
      const url = new URL(requests[0]!.path, 'http://localhost')
      assert.equal(url.pathname, '/api/session-docs/events')
      assert.deepEqual(url.searchParams.getAll('sub'), [
        encodeSessionDocSubParam({ pluginId: key.pluginId, name: key.docName, conversationId: 42 }),
      ])
      const auth = (requests[0]!.init?.headers as Record<string, string>)?.Authorization
      assert.equal(auth, 'Bearer tok-1', '请求携带 Bearer token')

      const off2 = subscribeSessionDoc(key, () => {})
      await flushMicrotasks()
      assert.equal(requests.length, 1, '订阅集合不变时不开新流/不重建流')

      const state = getSessionDocState(key)
      assert.equal(state.hasValue, true)
      assert.deepEqual(state.value, { runs: [] })

      off1()
      await flushMicrotasks()
      assert.equal(getSessionDocState(key).hasValue, true, '仍有订阅者时保留缓存')
      off2()
      await flushMicrotasks()
      assert.ok(stream.closed(), '归零后中止流')
      assert.equal(getSessionDocState(key).hasValue, false, '归零后清缓存')

      const stream2 = openStream(snapshotFrame(2, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: { runs: [1] } }))
      restore()
      const restore2 = stubFetch(async (input: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ path: String(input), init })
        return stream2.response
      }, 'tok-1')
      try {
        const off3 = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        assert.equal(requests.length, 2, '重新挂载重新开流')
        off3()
      } finally {
        restore2()
      }
    } finally {
      restore()
      resetSessionDocSubscriptions()
    }
  })

  test('多元组聚合防抖与单流多路复用：同窗口多订阅合并为单条请求且按 tuple 隔离 seq/错误', async () => {
    resetSessionDocSubscriptions()
    assert.equal(defaultSessionDocTimings.subscribeDebounceMs, 50, '生产默认聚合防抖应约为 50ms')
    assert.equal(defaultSessionDocTimings.idleTimeoutMs, 30_000, '默认空闲超时应为 30_000ms')
    patchSessionDocTimings({ subscribeDebounceMs: 20 })

    const requests: string[] = []
    let activeStream: ReturnType<typeof openStream> | undefined
    const restore = stubFetch(async (input: RequestInfo | URL) => {
      requests.push(String(input))
      activeStream = openStream(
        [
          snapshotFrame(10, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'runs-10' }),
          snapshotFrame(5, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: 'stats-5' }),
          snapshotFrame(1, { pluginId: otherConvKey.pluginId, name: otherConvKey.docName, conversationId: 7, value: 'speed-1' }),
        ].join(''),
      )
      return activeStream.response
    })

    try {
      const offA = subscribeSessionDoc(key, () => {})
      const offB = subscribeSessionDoc(statsKey, () => {})
      const offC = subscribeSessionDoc(otherConvKey, () => {})
      // 防抖窗口内尚未发起请求
      assert.equal(requests.length, 0, '防抖窗口内暂缓建流以聚合订阅集合')

      await until(() => getSessionDocState(key).hasValue && getSessionDocState(statsKey).hasValue && getSessionDocState(otherConvKey).hasValue)
      assert.equal(requests.length, 1, '多个并发订阅聚合为单条多路复用请求')

      const parsed = new URL(requests[0]!, 'http://localhost')
      assert.equal(parsed.pathname, '/api/session-docs/events')
      assert.deepEqual(
        parsed.searchParams.getAll('sub').sort(),
        [
          encodeSessionDocSubParam({ pluginId: key.pluginId, name: key.docName, conversationId: 42 }),
          encodeSessionDocSubParam({ pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42 }),
          encodeSessionDocSubParam({ pluginId: otherConvKey.pluginId, name: otherConvKey.docName, conversationId: 7 }),
        ].sort(),
      )

      // 隔离验证：key 收到 seq=20，stats 收到 seq=6（互不干扰），key 迟到旧帧 seq=15 丢弃
      activeStream!.push(updateFrame(20, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'runs-20' }))
      activeStream!.push(updateFrame(6, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: 'stats-6' }))
      activeStream!.push(updateFrame(15, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'runs-old' }))
      await until(() => getSessionDocState(statsKey).value === 'stats-6')
      assert.equal(getSessionDocState(key).value, 'runs-20', 'key 不应被迟到旧帧覆盖，也不被 stats seq=6 干扰')
      assert.equal(getSessionDocState(statsKey).value, 'stats-6')

      // snapshot 重置单个 tuple 基线：stats 收到 seq=2 snapshot 重置其水位后，seq=3 可用，但 key 的基线不变
      activeStream!.push(snapshotFrame(2, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: 'stats-reset' }))
      activeStream!.push(updateFrame(3, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: 'stats-3' }))
      activeStream!.push(updateFrame(18, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'runs-18-stale' }))
      await until(() => getSessionDocState(statsKey).value === 'stats-3')
      assert.equal(getSessionDocState(key).value, 'runs-20', '其他 tuple snapshot 重置不得破坏 key 的 seq 基线')

      // 同一集合再添重复订阅者（经防抖后集合未变）：绝不重建流
      const offA2 = subscribeSessionDoc(key, () => {})
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.equal(requests.length, 1, '集合未变化不重建共享流')

      offA()
      offA2()
      offB()
      offC()
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.ok(activeStream!.closed(), '所有订阅退订后关闭流')
    } finally {
      patchSessionDocTimings({ subscribeDebounceMs: 0 })
      restore()
      resetSessionDocSubscriptions()
    }
  })

  test('SSE 更新帧实时更新值；delete 帧回落 initial（reset 语义）', async () => {
    resetSessionDocSubscriptions()
    const restore = stubFetch(async (input: RequestInfo | URL) => {
      assert.ok(String(input).startsWith('/api/session-docs/events?sub='))
      return sseResponse([
        snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: { n: 1 } }),
        updateFrame(2, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: { n: 2 } }),
        multiplexFrame('deleted', 3, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: { n: 0 }, deleted: true }),
      ])
    })
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).deleted)
    assert.deepEqual(getSessionDocState(key).value, { n: 0 }, 'delete 帧 value=initial 照常暴露')
    assert.equal(getSessionDocState(key).deleted, true, 'deleted 标记')
    off()
    restore()
  })

  test('单连接内 seq 单调：迟到旧帧丢弃，不要求连续', async () => {
    resetSessionDocSubscriptions()
    const restore = stubFetch(async () =>
      sseResponse([
        snapshotFrame(10, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'v10' }),
        updateFrame(20, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'v20' }),
        // 迟到旧帧（seq 回退）：丢弃，不覆盖 v20
        updateFrame(15, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'v15-old' }),
        // seq 不连续（跨 tuple 计数）：仍接受
        updateFrame(33, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'v33' }),
      ]),
    )
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).value === 'v33')
    assert.equal(getSessionDocState(key).value, 'v33')
    assert.equal(getSessionDocState(key).error, undefined, '迟到旧帧静默丢弃不报错')
    off()
    restore()
  })

  test('帧形状/seq 非法显式报错不静默吞帧（单 tuple 错误不波及同流其他 tuple）', async () => {
    resetSessionDocSubscriptions()
    const restore = stubFetch(async () =>
      sseResponse([
        multiplexFrame(
          'snapshot',
          1,
          { pluginId: 'other:plugin', name: 'runs', conversationId: 42, value: 1 },
          { pluginId: key.pluginId, name: key.docName, conversationId: 42 },
        ),
        snapshotFrame(1, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: 'healthy' }),
      ]),
    )
    const off = subscribeSessionDoc(key, () => {})
    const offStats = subscribeSessionDoc(statsKey, () => {})
    await until(() => getSessionDocState(key).error !== undefined && getSessionDocState(statsKey).hasValue)
    assert.ok(getSessionDocState(key).error!.includes('target mismatch'), '错目标帧显式报错')
    assert.equal(getSessionDocState(statsKey).value, 'healthy', '同流其他 tuple 保持正常')
    off()
    offStats()
    restore()

    // snapshot 缺少 value 字段
    const restore2 = stubFetch(async () =>
      sseResponse([
        multiplexFrame('snapshot', 1, { pluginId: key.pluginId, name: key.docName, conversationId: 42 }),
      ]),
    )
    const off2 = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).error !== undefined)
    assert.ok(getSessionDocState(key).error!.includes('missing the value field'), '缺 value 显式报错')
    off2()
    restore2()

    // snapshot seq 非法（负数）
    const restore3 = stubFetch(async () =>
      sseResponse([
        multiplexFrame('snapshot', -1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 1 }),
      ]),
    )
    const off3 = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).error !== undefined)
    assert.ok(getSessionDocState(key).error!.includes('frame invalid'), '负 seq 显式报错')
    off3()
    restore3()
  })

  test('空闲看门狗（30s 对齐）：半开挂起流超时中断并指数退避重连对齐', async () => {
    resetSessionDocSubscriptions()
    patchSessionDocTimings({ idleTimeoutMs: 30 })
    let attempt = 0
    const hanging = openStream(snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'stale' }))
    const restore = stubFetch(async () => {
      attempt++
      if (attempt === 1) return hanging.response
      return sseResponse([
        snapshotFrame(2, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'recovered' }),
      ])
    })
    try {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).value === 'stale')
      await until(() => getSessionDocState(key).value === 'recovered', 200)
      assert.ok(attempt >= 2, `挂起流 idle timeout 后必须触发重连（attempt=${attempt}）`)
      assert.ok(hanging.closed(), '旧挂起流必须被取消释放')
      off()
    } finally {
      patchSessionDocTimings({ idleTimeoutMs: 30_000 })
      restore()
      resetSessionDocSubscriptions()
    }
  })

  test('404 显式终态报错且不无穷重连', async () => {
    resetSessionDocSubscriptions()
    let eventsCalls = 0
    const restore = stubFetch(async () => {
      eventsCalls++
      return new Response(JSON.stringify({ error: { code: 'plugin_doc_not_found', message: '文档不存在' } }), { status: 404 })
    })
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).error !== undefined)
    const state = getSessionDocState(key)
    assert.ok(state.error!.includes('Conversation document subscription unavailable'), `显式错误：${state.error}`)
    assert.equal(getSessionDocState(key).hasValue, false)
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.equal(eventsCalls, 1, '404 后不再重连')
    off()
    restore()
  })

  test('403 同样终态报错不重连；401 发 helmx:unauthorized 且不再重连', async () => {
    resetSessionDocSubscriptions()
    let calls = 0
    const restore = stubFetch(async () => {
      calls++
      return new Response(JSON.stringify({ error: { code: 'forbidden', message: '无权访问' } }), { status: 403 })
    })
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).error !== undefined)
    assert.ok(getSessionDocState(key).error!.includes('无权访问'))
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.equal(calls, 1, '403 后不再重连')
    off()
    restore()

    // 401：宿主 window 派发 helmx:unauthorized
    calls = 0
    const unauthorized = listenUnauthorized()
    const restore2 = stubFetch(async () => {
      calls++
      return new Response(null, { status: 401 })
    })
    try {
      const off2 = subscribeSessionDoc(key, () => {})
      await until(() => unauthorized.events.length > 0)
      assert.equal(unauthorized.events.length, 1, '401 派发 helmx:unauthorized 一次')
      assert.equal(getSessionDocState(key).error, undefined, '401 不置订阅错误（由宿主统一登出处理）')
      await new Promise((resolve) => setTimeout(resolve, 45))
      assert.equal(calls, 1, '401 后不再重连')
      off2()
    } finally {
      restore2()
      unauthorized.dispose()
    }
  })

  test('5xx 有界退避重连且重连 snapshot 以服务端为准', async () => {
    resetSessionDocSubscriptions()
    let attempt = 0
    const restore = stubFetch(async () => {
      attempt++
      if (attempt === 1) return new Response(null, { status: 500 })
      return sseResponse([snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: { authoritative: true } })])
    })
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).hasValue, 200)
    assert.deepEqual(getSessionDocState(key).value, { authoritative: true }, '重连 snapshot 服务端对齐')
    assert.equal(attempt, 2, '恰好重连一次')
    off()
    restore()
  })

  test('evict（插件停用/会话删除）显式报错，条目保留至退订且不再重连', async () => {
    resetSessionDocSubscriptions()
    let calls = 0
    const restore = stubFetch(async () => {
      calls++
      return sseResponse([snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 1 })])
    })
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).hasValue)
    assert.equal(getSessionDocState(key).hasValue, true)

    evictSessionDocsOfConversation(42)
    let state = getSessionDocState(key)
    assert.ok(state.error !== undefined && state.error.includes('Conversation 42 deleted'), `会话删除显式报错：${String(state.error)}`)
    await new Promise((resolve) => setTimeout(resolve, 55))
    assert.equal(calls, 1, '会话删除后不再重连')
    off()
    await flushMicrotasks()
    assert.equal(getSessionDocState(key).hasValue, false, '全部退订后条目移除')

    const off2 = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).hasValue)
    evictSessionDocSubscriptions('builtin:workflow')
    state = getSessionDocState(key)
    assert.ok(state.error !== undefined && state.error.includes('disabled'), `插件停用显式报错：${String(state.error)}`)
    off2()
    await flushMicrotasks()
    assert.equal(getSessionDocState(key).hasValue, false, '退订后清缓存')

    const off3 = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).hasValue)
    resetSessionDocSubscriptions()
    assert.equal(getSessionDocState(key).hasValue, false, '登出 reset 清缓存')
    off3()
    restore()
  })

  test('retry 推进连接代际：旧连接迟到帧不得写进新连接', async () => {
    resetSessionDocSubscriptions()
    let resolveOld: ((value: Response) => void) | undefined
    let oldStreamCancelled = false
    const restore = stubFetch(() => {
      // 旧连接：挂起不响应；retry 后的新连接立即返回权威 snapshot
      if (resolveOld === undefined) {
        return new Promise<Response>((resolve) => { resolveOld = resolve })
      }
      return Promise.resolve(
        sseResponse([snapshotFrame(7, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'fresh' })]),
      )
    })
    const off = subscribeSessionDoc(key, () => {})
    await flushMicrotasks()
    retrySessionDoc(key)
    await until(() => getSessionDocState(key).value === 'fresh')
    // 旧连接此时才响应，且携带一个旧值 snapshot：必须被连接代际作废
    resolveOld!(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder()
            controller.enqueue(encoder.encode(snapshotFrame(3, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'stale-old' })))
          },
          cancel() {
            oldStreamCancelled = true
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    )
    await flushMicrotasks()
    for (let i = 0; i < 10; i++) await flushMicrotasks()
    assert.equal(getSessionDocState(key).value, 'fresh', '旧连接迟到帧被丢弃')
    assert.ok(oldStreamCancelled, '旧连接底层流被取消')
    off()
    restore()
  })

  test('retry 后旧连接 abort 不误清新连接 controller', async () => {
    resetSessionDocSubscriptions()
    let attempt = 0
    const restore = stubFetch(() => {
      attempt++
      if (attempt === 1) {
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                const encoder = new TextEncoder()
                controller.enqueue(encoder.encode(snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'old' })))
              },
            }),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          ),
        )
      }
      return Promise.resolve(sseResponse([snapshotFrame(2, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'new' })]))
    })
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).value === 'old')
    retrySessionDoc(key)
    await until(() => getSessionDocState(key).value === 'new')
    await flushMicrotasks()
    assert.equal(getSessionDocState(key).connected, true, '新连接保持连接')
    assert.equal(getSessionDocState(key).error, undefined)
    assert.equal(attempt, 2)
    off()
    restore()
  })

  test('错误不无限重试：退避有上限且退订后停止', async () => {
    resetSessionDocSubscriptions()
    let calls = 0
    const restore = stubFetch(async () => {
      calls++
      throw new TypeError('fetch failed')
    })
    const off = subscribeSessionDoc(key, () => {})
    await until(() => getSessionDocState(key).error !== undefined)
    assert.ok(getSessionDocState(key).error!.includes('subscription interrupted'), `网络错误显式暴露：${getSessionDocState(key).error}`)
    off()
    const callsAfterOff = calls
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.equal(calls, callsAfterOff, '归零退订后不再重试')
    restore()
  })

  test('多路复用 4xx 仅隔离无效订阅，健康订阅自动重连且不受永久毒化', async () => {
    resetSessionDocSubscriptions()
    const badKey: SessionDocKey = { pluginId: 'missing:plugin', docName: 'ghost', conversationId: 42 }
    const badParam = encodeSessionDocSubParam({ pluginId: badKey.pluginId, name: badKey.docName, conversationId: 42 })
    const validAParam = encodeSessionDocSubParam({ pluginId: key.pluginId, name: key.docName, conversationId: 42 })
    const validCParam = encodeSessionDocSubParam({ pluginId: otherConvKey.pluginId, name: otherConvKey.docName, conversationId: 7 })
    const requestedBatches: string[][] = []
    let activeHealthyStream: ReturnType<typeof openStream> | undefined

    const restore = stubFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const subs = url.searchParams.getAll('sub')
      requestedBatches.push(subs)
      if (subs.includes(badParam)) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'ghost doc missing' } }), { status: 404 })
      }
      const frames: string[] = []
      if (subs.includes(validAParam)) {
        frames.push(snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'healthy-a' }))
      }
      if (subs.includes(validCParam)) {
        frames.push(snapshotFrame(1, { pluginId: otherConvKey.pluginId, name: otherConvKey.docName, conversationId: 7, value: 'healthy-c' }))
      }
      const opened = openStream(frames.join(''))
      if (subs.length === 2 && subs.includes(validAParam) && subs.includes(validCParam)) {
        activeHealthyStream = opened
      }
      return opened.response
    })

    try {
      const offA = subscribeSessionDoc(key, () => {})
      const offBad = subscribeSessionDoc(badKey, () => {})
      const offC = subscribeSessionDoc(otherConvKey, () => {})

      await until(() =>
        getSessionDocState(key).value === 'healthy-a' &&
        getSessionDocState(otherConvKey).value === 'healthy-c' &&
        getSessionDocState(badKey).error !== undefined,
      200)

      assert.equal(getSessionDocState(key).connected, true, '有效订阅 A 必须保持健康已连接')
      assert.equal(getSessionDocState(key).error, undefined, '有效订阅 A 不得被污染错误')
      assert.equal(getSessionDocState(otherConvKey).connected, true, '有效订阅 C 必须保持健康已连接')
      assert.equal(getSessionDocState(otherConvKey).error, undefined, '有效订阅 C 不得被污染错误')
      assert.equal(getSessionDocState(badKey).connected, false)
      assert.ok(getSessionDocState(badKey).error!.includes('ghost doc missing'), '无效订阅 B 暴露自身准确 404 报错')
      assert.ok(activeHealthyStream !== undefined, '隔离无效订阅后，剩余有效订阅合并回单条共享流')

      // 实时增量帧继续送达健康订阅
      activeHealthyStream!.push(updateFrame(2, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'healthy-a-v2' }))
      await until(() => getSessionDocState(key).value === 'healthy-a-v2')

      // 卸载无效订阅后，健康订阅继续正常且不触发多余 404 请求
      const countBeforeOffBad = requestedBatches.length
      offBad()
      await new Promise((resolve) => setTimeout(resolve, 35))
      assert.equal(requestedBatches.length, countBeforeOffBad, '卸载已隔离的无效订阅不得重建健康流')
      assert.equal(getSessionDocState(key).value, 'healthy-a-v2')

      offA()
      offC()
    } finally {
      restore()
      resetSessionDocSubscriptions()
    }
  })

  test('多路复用批级 4xx（单探针均 200）重试一次后停机且不永久毒化成员，集合变化后自动恢复', async () => {
    resetSessionDocSubscriptions()
    const validAParam = encodeSessionDocSubParam({ pluginId: key.pluginId, name: key.docName, conversationId: 42 })
    let batchCalls = 0
    const restore = stubFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const subs = url.searchParams.getAll('sub')
      if (subs.length > 1) {
        batchCalls++
        return new Response(JSON.stringify({ error: { code: 'validation_error', message: 'too many subs' } }), { status: 400 })
      }
      if (subs[0] === validAParam) {
        return openStream(snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'recovered-single' })).response
      }
      return openStream(snapshotFrame(1, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: 'stats-ok' })).response
    })

    try {
      const offA = subscribeSessionDoc(key, () => {})
      const offB = subscribeSessionDoc(statsKey, () => {})
      await until(() => getSessionDocState(key).error !== undefined && getSessionDocState(statsKey).error !== undefined, 200)
      assert.ok(getSessionDocState(key).error!.includes('too many subs'))
      assert.equal(batchCalls, 2, '单探针均健康时仅复试一次全批，绝不无限循环')

      // 退订 B 后，A 不应被 permanentError 锁死，应自动建流恢复
      offB()
      await until(() => getSessionDocState(key).value === 'recovered-single', 200)
      assert.equal(getSessionDocState(key).connected, true)
      assert.equal(getSessionDocState(key).error, undefined)
      offA()
    } finally {
      restore()
      resetSessionDocSubscriptions()
    }
  })

  test('多路复用 4xx 探针遇 401 发 helmx:unauthorized；遇 5xx 转瞬态退避重连恢复', async () => {
    resetSessionDocSubscriptions()
    const unauthorized = listenUnauthorized()
    let step = 0
    const restore401 = stubFetch(async () => {
      step++
      if (step === 1) return new Response(JSON.stringify({ error: { message: 'missing' } }), { status: 404 })
      return new Response(null, { status: 401 })
    })
    try {
      const offA = subscribeSessionDoc(key, () => {})
      const offB = subscribeSessionDoc(statsKey, () => {})
      await until(() => unauthorized.events.length > 0, 200)
      assert.deepEqual(unauthorized.events, ['helmx:unauthorized'], '探针遇 401 必须派发 helmx:unauthorized')
      assert.equal(getSessionDocState(key).error, undefined, '401 不污染单条错误')
      offA()
      offB()
    } finally {
      restore401()
      unauthorized.dispose()
      resetSessionDocSubscriptions()
    }

    // 探针遇 503：不误标 permanentError，按瞬态退避重连恢复
    let attempt = 0
    const restore503 = stubFetch(async () => {
      attempt++
      if (attempt === 1) return new Response(JSON.stringify({ error: { message: 'race 404' } }), { status: 404 })
      if (attempt === 2) return new Response(JSON.stringify({ error: { message: 'upstream 503' } }), { status: 503 })
      return openStream(
        snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'a-ok' }) +
        snapshotFrame(1, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: 'b-ok' }),
      ).response
    })
    try {
      const offA = subscribeSessionDoc(key, () => {})
      const offB = subscribeSessionDoc(statsKey, () => {})
      await until(() => getSessionDocState(key).value === 'a-ok' && getSessionDocState(statsKey).value === 'b-ok', 200)
      assert.equal(getSessionDocState(key).connected, true)
      assert.equal(getSessionDocState(statsKey).connected, true)
      offA()
      offB()
    } finally {
      restore503()
      resetSessionDocSubscriptions()
    }
  })

  test('插件重新启用 restoreSessionDocSubscriptions 恢复仍挂载订阅；绝不复活已删会话或非法键', async () => {
    resetSessionDocSubscriptions()
    let rev = 0
    const restore = stubFetch(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      const subs = url.searchParams.getAll('sub')
      rev++
      const frames: string[] = []
      for (const s of subs) {
        if (s.includes('runs')) {
          frames.push(snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: `runs-v${rev}` }))
        }
        if (s.includes('stats')) {
          frames.push(snapshotFrame(1, { pluginId: statsKey.pluginId, name: statsKey.docName, conversationId: 42, value: `stats-v${rev}` }))
        }
      }
      return openStream(frames.join('')).response
    })

    try {
      const offRuns = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).value === 'runs-v1')

      // 停用插件：仍挂载订阅收到 disabled 错误，不自动重连
      evictSessionDocSubscriptions('builtin:workflow')
      assert.ok(getSessionDocState(key).error!.includes('disabled'))
      assert.equal(getSessionDocState(key).hasValue, false)

      // 重新启用插件：仍挂载的订阅自动清除终态错误并重连拿到新快照
      restoreSessionDocSubscriptions('builtin:workflow')
      await until(() => getSessionDocState(key).value === 'runs-v2', 200)
      assert.equal(getSessionDocState(key).connected, true)
      assert.equal(getSessionDocState(key).error, undefined)

      // 若插件先停用、随后会话被删除：再启用插件绝不能复活已删除会话的订阅
      evictSessionDocSubscriptions('builtin:workflow')
      evictSessionDocsOfConversation(42)
      assert.ok(getSessionDocState(key).error!.includes('Conversation 42 deleted'))
      const revBeforeRestore = rev
      restoreSessionDocSubscriptions('builtin:workflow')
      await new Promise((resolve) => setTimeout(resolve, 35))
      assert.equal(rev, revBeforeRestore, '已删除会话的订阅不得因插件重启用而复活重连')
      assert.ok(getSessionDocState(key).error!.includes('Conversation 42 deleted'))

      // 非法键终态同样不得被恢复
      const badKey: SessionDocKey = { pluginId: 'builtin:workflow', docName: '', conversationId: 42 }
      const offBad = subscribeSessionDoc(badKey, () => {})
      assert.ok(getSessionDocState(badKey).error !== undefined)
      restoreSessionDocSubscriptions('builtin:workflow')
      await new Promise((resolve) => setTimeout(resolve, 25))
      assert.equal(rev, revBeforeRestore, '非法订阅键不得被恢复')

      offBad()
      offRuns()
    } finally {
      restore()
      resetSessionDocSubscriptions()
    }
  })

  test('P1-3：session-docs 旧纪元/旧 token 401 不派发 helmx:unauthorized，随后以新 token 重连', async () => {
    resetSessionDocSubscriptions()
    const unauthorized = listenUnauthorized()
    let releaseFirst: ((res: Response) => void) | undefined
    let attempts = 0
    const bearerOf: string[] = []
    const restore = stubFetch(async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempts += 1
      bearerOf.push((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
      if (attempts === 1) {
        return new Promise<Response>((resolve) => {
          releaseFirst = resolve
        })
      }
      return openStream(
        snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'fresh-ok' }),
      ).response
    }, 'sd-old')
    try {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => releaseFirst !== undefined, 200)
      setStoredToken('sd-new')
      releaseFirst!(new Response('unauthorized', { status: 401 }))

      await until(() => getSessionDocState(key).value === 'fresh-ok', 200)
      assert.equal(unauthorized.events.length, 0, '旧 token/纪元 401 不得误触发登出')
      assert.deepEqual(bearerOf, ['Bearer sd-old', 'Bearer sd-new'], '重连请求携带轮换后的新 token')
      assert.equal(getSessionDocState(key).connected, true)
      off()
    } finally {
      restore()
      unauthorized.dispose()
      resetSessionDocSubscriptions()
    }
  })

  test('P2-4：仅返回 HTTP 200 但未下发有效 snapshot 帧即断流时不得将重连退避计数清零', async () => {
    resetSessionDocSubscriptions()
    patchSessionDocTimings({ reconnectBaseMs: 35, reconnectCapMs: 140 })
    const timestamps: number[] = []
    let attempt = 0
    const restore = stubFetch(async () => {
      attempt += 1
      timestamps.push(Date.now())
      if (attempt <= 3) {
        // HTTP 200 但立即 EOF，未发 snapshot 帧
        return new Response(new ReadableStream({ start(c) { c.close() } }), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        })
      }
      return openStream(
        snapshotFrame(1, { pluginId: key.pluginId, name: key.docName, conversationId: 42, value: 'recovered' }),
      ).response
    })
    try {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).value === 'recovered', 500)
      assert.equal(timestamps.length, 4)
      const firstGap = timestamps[1]! - timestamps[0]!
      const secondGap = timestamps[2]! - timestamps[1]!
      const thirdGap = timestamps[3]! - timestamps[2]!
      // 若 retry 被 HTTP 200 清零，每次退避都只会停在 35ms；保留退避则第 2/3 次分别 >= ~70ms 和 ~140ms
      assert.ok(secondGap > firstGap + 15, `expected exponential backoff between attempt 2 (${secondGap}ms) and 1 (${firstGap}ms)`)
      assert.ok(thirdGap >= 110, `expected escalated backoff (~140ms) on attempt 3, got ${thirdGap}ms`)
      off()
    } finally {
      patchSessionDocTimings({ reconnectBaseMs: 10, reconnectCapMs: 40 })
      restore()
      resetSessionDocSubscriptions()
    }
  })

  test('retainSessionDoc：隐藏期间保活缓存与 SSE、后台增量直达、结构相等 snapshot 免通知、超上限按 MRU 裁剪并保留缓存', async () => {
    resetSessionDocSubscriptions()
    patchSessionDocTimings({ maxMultiplexSubs: 2 })
    let fetchCount = 0
    const controllers: Array<{ push: (chunk: string) => void; subs: string[] }> = []
    const restore = stubFetch(async (input) => {
      fetchCount += 1
      const url = new URL(String(input), 'http://localhost')
      const subs = url.searchParams.getAll('sub')
      const streamObj = openStream()
      controllers.push({ push: streamObj.push, subs })
      return streamObj.response
    })
    const key1: SessionDocKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 101 }
    const key2: SessionDocKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 102 }
    const key3: SessionDocKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 103 }
    try {
      let notify1Count = 0
      const releaseRetain1 = retainSessionDoc(key1)
      const off1 = subscribeSessionDoc(key1, () => { notify1Count += 1 })
      await until(() => controllers.length === 1, 200)
      const val1 = { steps: [{ title: 'A', status: 'in_progress' }], version: 1 }
      controllers[0]!.push(
        snapshotFrame(1, { pluginId: key1.pluginId, name: key1.docName, conversationId: 101, value: val1 }),
      )
      await until(() => getSessionDocState(key1).hasValue, 200)
      const firstRef = getSessionDocState(key1).value
      const countAfterFirst = notify1Count

      // 1. 隐藏（退订 refs -> 0，但 retains = 1）：不断流、不清空缓存，后台更新直接落内存
      off1()
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(fetchCount, 1, '存在 retain 租约时退订不应重建或关闭流')
      assert.equal(getSessionDocState(key1).hasValue, true)
      assert.equal(getSessionDocState(key1).value, firstRef)

      const val1Updated = { steps: [{ title: 'A', status: 'done' }], version: 2 }
      controllers[0]!.push(
        `event: updated\ndata: ${JSON.stringify({
          action: 'updated',
          pluginId: key1.pluginId,
          name: key1.docName,
          conversationId: 101,
          seq: 2,
          doc: { pluginId: key1.pluginId, name: key1.docName, conversationId: 101, value: val1Updated },
        })}\n\n`,
      )
      await until(() => (getSessionDocState(key1).value as typeof val1Updated | undefined)?.version === 2, 200)
      assert.equal(notify1Count, countAfterFirst, '隐藏期无 React listener 时不应触发旧组件通知')

      // 2. 唤醒（refs 0 -> 1）：签名未变，零重建流，同步读到后台最新值
      const off1Again = subscribeSessionDoc(key1, () => { notify1Count += 1 })
      assert.deepEqual(getSessionDocState(key1).value, val1Updated)
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(fetchCount, 1, '唤醒已入流的保活条目不应重建 SSE')

      // 3. 切到 key2（总 2 <= maxMultiplexSubs=2）：重建流包含 key1+key2；对 key1 下发值完全相同的 snapshot 时复用旧引用且不重复通知
      off1Again()
      const releaseRetain2 = retainSessionDoc(key2)
      const off2 = subscribeSessionDoc(key2, () => {})
      await until(() => controllers.length === 2, 200)
      assert.equal(controllers[1]!.subs.length, 2)
      const ref1BeforeDupSnap = getSessionDocState(key1).value
      const countBeforeDupSnap = notify1Count
      controllers[1]!.push(
        snapshotFrame(1, {
          pluginId: key1.pluginId,
          name: key1.docName,
          conversationId: 101,
          value: { steps: [{ title: 'A', status: 'done' }], version: 2 },
        }),
      )
      controllers[1]!.push(
        snapshotFrame(1, { pluginId: key2.pluginId, name: key2.docName, conversationId: 102, value: { version: 1 } }),
      )
      await until(() => getSessionDocState(key2).hasValue, 200)
      assert.equal(getSessionDocState(key1).value, ref1BeforeDupSnap, '值结构等价的 snapshot 必须保留原引用')
      assert.equal(notify1Count, countBeforeDupSnap, '值与状态均未变时不得重复通知')

      // 4. 切到 key3（总 3 > maxMultiplexSubs=2）：可见 key3 + 最近隐藏 key2 入流，较早隐藏 key1 让出 SSE 但保留缓存
      off2()
      const releaseRetain3 = retainSessionDoc(key3)
      const off3 = subscribeSessionDoc(key3, () => {})
      await until(() => controllers.length === 3, 200)
      assert.deepEqual(
        controllers[2]!.subs,
        [
          encodeSessionDocSubParam({ pluginId: key2.pluginId, name: key2.docName, conversationId: 102 }),
          encodeSessionDocSubParam({ pluginId: key3.pluginId, name: key3.docName, conversationId: 103 }),
        ],
        '超过 maxMultiplexSubs 时优先保留可见 key3 与最近隐藏 key2',
      )
      assert.equal(getSessionDocState(key1).hasValue, true, '被挤出活跃流的保活条目必须保留快照缓存')
      assert.equal(getSessionDocState(key1).connected, false)
      assert.deepEqual(getSessionDocState(key1).value, val1Updated)

      // 5. 唤醒被挤出的 key1：首帧立即命中缓存，随后晋升回活跃流拉新快照
      off3()
      const off1Wake = subscribeSessionDoc(key1, () => {})
      assert.equal(getSessionDocState(key1).hasValue, true, '唤醒首帧同步命中保留缓存')
      await until(() => controllers.length === 4, 200)
      assert.ok(
        controllers[3]!.subs.includes(encodeSessionDocSubParam({ pluginId: key1.pluginId, name: key1.docName, conversationId: 101 })),
        '被挤出条目唤醒后应重新入流',
      )

      // 6. 隐藏状态下插件停用与恢复也须保持终态并能恢复
      off1Wake()
      evictSessionDocSubscriptions('builtin:steps')
      assert.match(getSessionDocState(key1).error ?? '', /disabled/i)
      restoreSessionDocSubscriptions('builtin:steps')
      assert.equal(getSessionDocState(key1).error, undefined)

      // 7. 全部释放后清空缓存
      releaseRetain1()
      releaseRetain2()
      releaseRetain3()
      assert.equal(getSessionDocState(key1).hasValue, false)
      assert.equal(getSessionDocState(key2).hasValue, false)
      assert.equal(getSessionDocState(key3).hasValue, false)
    } finally {
      patchSessionDocTimings({ maxMultiplexSubs: 64 })
      restore()
      resetSessionDocSubscriptions()
    }
  })
})
