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
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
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
import { jsonOk, listenUnauthorized, stubFetch, withFetchStub } from './helpers/fetch-stub.js'

const defaultSessionDocTimings = { ...sessionDocTimings }
const encoder = new TextEncoder()

describe('session-docs', () => {
  beforeAll(() => {
    patchSessionDocTimings({
      reconnectBaseMs: 10,
      reconnectCapMs: 40,
      subscribeDebounceMs: 0,
      idleTimeoutMs: 30_000,
    })
  })

  afterEach(() => {
    resetSessionDocSubscriptions()
  })

  afterAll(() => {
    resetSessionDocTimings()
  })

  function sseResponse(frames: string[], onOpen?: () => void): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        onOpen?.()
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
      },
    })
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }

  /** 永不结束的 events 流（观察 abort 行为用）。 */
  function openStream(
    firstFrame?: string): { response: Response; closed: () => boolean; push: (frame: string) => void } {
    let closed = false
    let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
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

  const docObj = (k: SessionDocKey, extra: Record<string, unknown> = {}) => ({
    pluginId: k.pluginId,
    name: k.docName,
    conversationId: k.conversationId,
    ...extra,
  })
  const snap = (k: SessionDocKey, seq: number, value: unknown): string =>
    multiplexFrame('snapshot', seq, docObj(k, { value }))
  const upd = (k: SessionDocKey, seq: number, value: unknown): string =>
    multiplexFrame('updated', seq, docObj(k, { value }))
  const del = (k: SessionDocKey, seq: number, value: unknown): string =>
    multiplexFrame('deleted', seq, docObj(k, { value, deleted: true }))
  const subParam = (k: SessionDocKey): string =>
    encodeSessionDocSubParam({ pluginId: k.pluginId, name: k.docName, conversationId: k.conversationId })

  const key: SessionDocKey = { pluginId: 'builtin:workflow', docName: 'runs', conversationId: 42 }
  const statsKey: SessionDocKey = { pluginId: 'builtin:workflow', docName: 'stats', conversationId: 42 }
  const otherConvKey: SessionDocKey = { pluginId: 'builtin:token-speed', docName: 'speed', conversationId: 7 }

  const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

  async function until(cond: () => boolean, rounds = 60): Promise<void> {
    for (let i = 0; i < rounds && !cond(); i++) await tick()
  }

  test('ref-count：首个订阅者开多路复用流且携带 Bearer，归零中止并清缓存', async () => {
    const requests: Array<{ path: string; init: RequestInit | undefined }> = []
    const stream = openStream(snap(key, 1, { runs: [] }))
    await withFetchStub(
      async (input, init) => {
        requests.push({ path: String(input), init })
        return stream.response
      },
      async () => {
        const off1 = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        assert.equal(requests.length, 1)
        const url = new URL(requests[0]!.path, 'http://localhost')
        assert.equal(url.pathname, '/api/session-docs/events')
        assert.deepEqual(url.searchParams.getAll('sub'), [subParam(key)])
        assert.equal((requests[0]!.init?.headers as Record<string, string>)?.Authorization, 'Bearer tok-1')

        const off2 = subscribeSessionDoc(key, () => {})
        await tick()
        assert.equal(requests.length, 1, '订阅集合不变时不开新流/不重建流')
        assert.equal(getSessionDocState(key).hasValue, true)
        assert.deepEqual(getSessionDocState(key).value, { runs: [] })

        off1()
        await tick()
        assert.equal(getSessionDocState(key).hasValue, true, '仍有订阅者时保留缓存')
        off2()
        await tick()
        assert.ok(stream.closed(), '归零后中止流')
        assert.equal(getSessionDocState(key).hasValue, false, '归零后清缓存')
      },
      'tok-1',
    )

    const stream2 = openStream(snap(key, 2, { runs: [1] }))
    await withFetchStub(
      async (input, init) => {
        requests.push({ path: String(input), init })
        return stream2.response
      },
      async () => {
        const off3 = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        assert.equal(requests.length, 2, '重新挂载重新开流')
        off3()
      },
      'tok-1',
    )
  })

  test('多元组聚合防抖与单流多路复用：同窗口多订阅合并为单条请求且按 tuple 隔离 seq/错误', async () => {
    assert.equal(defaultSessionDocTimings.subscribeDebounceMs, 50)
    assert.equal(defaultSessionDocTimings.idleTimeoutMs, 30_000)
    patchSessionDocTimings({ subscribeDebounceMs: 20 })

    const requests: string[] = []
    let activeStream: ReturnType<typeof openStream> | undefined
    try {
      await withFetchStub(
        async (input) => {
          requests.push(String(input))
          activeStream = openStream(snap(key, 10, 'runs-10') + snap(statsKey, 5, 'stats-5') + snap(otherConvKey, 1,
            'speed-1'))
          return activeStream.response
        },
        async () => {
          const offA = subscribeSessionDoc(key, () => {})
          const offB = subscribeSessionDoc(statsKey, () => {})
          const offC = subscribeSessionDoc(otherConvKey, () => {})
          assert.equal(requests.length, 0, '防抖窗口内暂缓建流以聚合订阅集合')

          await until(
            () => getSessionDocState(key).hasValue && getSessionDocState(statsKey).hasValue &&
              getSessionDocState(otherConvKey).hasValue,
          )
          assert.equal(requests.length, 1, '多个并发订阅聚合为单条多路复用请求')

          const parsed = new URL(requests[0]!, 'http://localhost')
          assert.equal(parsed.pathname, '/api/session-docs/events')
          assert.deepEqual(
            parsed.searchParams.getAll('sub').sort(),
            [subParam(key), subParam(statsKey), subParam(otherConvKey)].sort(),
          )

          activeStream!.push(upd(key, 20, 'runs-20'))
          activeStream!.push(upd(statsKey, 6, 'stats-6'))
          activeStream!.push(upd(key, 15, 'runs-old'))
          await until(() => getSessionDocState(statsKey).value === 'stats-6')
          assert.equal(getSessionDocState(key).value, 'runs-20')
          assert.equal(getSessionDocState(statsKey).value, 'stats-6')

          activeStream!.push(snap(statsKey, 2, 'stats-reset'))
          activeStream!.push(upd(statsKey, 3, 'stats-3'))
          activeStream!.push(upd(key, 18, 'runs-18-stale'))
          await until(() => getSessionDocState(statsKey).value === 'stats-3')
          assert.equal(getSessionDocState(key).value, 'runs-20')

          const offA2 = subscribeSessionDoc(key, () => {})
          await tick(40)
          assert.equal(requests.length, 1, '集合未变化不重建共享流')

          offA()
          offA2()
          offB()
          offC()
          await tick(40)
          assert.ok(activeStream!.closed(), '所有订阅退订后关闭流')
        },
      )
    } finally {
      patchSessionDocTimings({ subscribeDebounceMs: 0 })
    }
  })

  test('SSE 更新帧实时更新值；delete 帧回落 initial（reset 语义）', async () => {
    await withFetchStub(
      async (input) => {
        assert.ok(String(input).startsWith('/api/session-docs/events?sub='))
        return sseResponse([snap(key, 1, { n: 1 }), upd(key, 2, { n: 2 }), del(key, 3, { n: 0 })])
      },
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).deleted)
        assert.deepEqual(getSessionDocState(key).value, { n: 0 })
        assert.equal(getSessionDocState(key).deleted, true)
        off()
      },
    )
  })

  test('单连接内 seq 单调：迟到旧帧丢弃，不要求连续', async () => {
    await withFetchStub(
      async () => sseResponse([snap(key, 10, 'v10'), upd(key, 20, 'v20'), upd(key, 15, 'v15-old'),
        upd(key, 33, 'v33')]),
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).value === 'v33')
        assert.equal(getSessionDocState(key).value, 'v33')
        assert.equal(getSessionDocState(key).error, undefined)
        off()
      },
    )
  })

  test('帧形状/seq 非法显式报错不静默吞帧（单 tuple 错误不波及同流其他 tuple）', async () => {
    await withFetchStub(
      async () =>
        sseResponse([
          multiplexFrame(
            'snapshot',
            1,
            { pluginId: 'other:plugin', name: 'runs', conversationId: 42, value: 1 },
            { pluginId: key.pluginId, name: key.docName, conversationId: 42 },
          ),
          snap(statsKey, 1, 'healthy'),
        ]),
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        const offStats = subscribeSessionDoc(statsKey, () => {})
        await until(() => getSessionDocState(key).error !== undefined && getSessionDocState(statsKey).hasValue)
        assert.ok(getSessionDocState(key).error!.includes('target mismatch'))
        assert.equal(getSessionDocState(statsKey).value, 'healthy')
        off()
        offStats()
      },
    )

    for (const [frame, expectedMsg] of [
      [multiplexFrame('snapshot', 1, docObj(key)), 'missing the value field'],
      [multiplexFrame('snapshot', -1, docObj(key, { value: 1 })), 'frame invalid'],
    ] as const) {
      await withFetchStub(
        async () => sseResponse([frame]),
        async () => {
          const off = subscribeSessionDoc(key, () => {})
          await until(() => getSessionDocState(key).error !== undefined)
          assert.ok(getSessionDocState(key).error!.includes(expectedMsg))
          off()
        },
      )
    }
  })

  test('空闲看门狗（30s 对齐）：半开挂起流超时中断并指数退避重连对齐', async () => {
    patchSessionDocTimings({ idleTimeoutMs: 30 })
    let attempt = 0
    const hanging = openStream(snap(key, 1, 'stale'))
    try {
      await withFetchStub(
        async () => (++attempt === 1 ? hanging.response : sseResponse([snap(key, 2, 'recovered')])),
        async () => {
          const off = subscribeSessionDoc(key, () => {})
          await until(() => getSessionDocState(key).value === 'stale')
          await until(() => getSessionDocState(key).value === 'recovered', 200)
          assert.ok(attempt >= 2)
          assert.ok(hanging.closed())
          off()
        },
      )
    } finally {
      patchSessionDocTimings({ idleTimeoutMs: 30_000 })
    }
  })

  test('404 显式终态报错且不无穷重连', async () => {
    let eventsCalls = 0
    await withFetchStub(
      async () => {
        eventsCalls++
        return jsonOk({ error: { code: 'plugin_doc_not_found', message: '文档不存在' } }, 404)
      },
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).error !== undefined)
        assert.ok(getSessionDocState(key).error!.includes('Conversation document subscription unavailable'))
        assert.equal(getSessionDocState(key).hasValue, false)
        await tick(45)
        assert.equal(eventsCalls, 1)
        off()
      },
    )
  })

  test('403 同样终态报错不重连；401 发 helmx:unauthorized 且不再重连', async () => {
    let calls = 0
    await withFetchStub(
      async () => {
        calls++
        return jsonOk({ error: { code: 'forbidden', message: '无权访问' } }, 403)
      },
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).error !== undefined)
        assert.ok(getSessionDocState(key).error!.includes('无权访问'))
        await tick(45)
        assert.equal(calls, 1)
        off()
      },
    )

    calls = 0
    const unauthorized = listenUnauthorized()
    try {
      await withFetchStub(
        async () => {
          calls++
          return new Response(null, { status: 401 })
        },
        async () => {
          const off = subscribeSessionDoc(key, () => {})
          await until(() => unauthorized.events.length > 0)
          assert.equal(unauthorized.events.length, 1)
          assert.equal(getSessionDocState(key).error, undefined)
          await tick(45)
          assert.equal(calls, 1)
          off()
        },
      )
    } finally {
      unauthorized.dispose()
    }
  })

  test('5xx 有界退避重连且重连 snapshot 以服务端为准', async () => {
    let attempt = 0
    await withFetchStub(
      async () => (++attempt === 1 ? new Response(null,
        { status: 500 }) : sseResponse([snap(key, 1, { authoritative: true })])),
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue, 200)
        assert.deepEqual(getSessionDocState(key).value, { authoritative: true })
        assert.equal(attempt, 2)
        off()
      },
    )
  })

  test('evict（插件停用/会话删除）显式报错，条目保留至退订且不再重连', async () => {
    let calls = 0
    await withFetchStub(
      async () => {
        calls++
        return sseResponse([snap(key, 1, 1)])
      },
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        evictSessionDocsOfConversation(42)
        assert.ok(getSessionDocState(key).error?.includes('Conversation 42 deleted'))
        await tick(55)
        assert.equal(calls, 1)
        off()
        await tick()
        assert.equal(getSessionDocState(key).hasValue, false)

        const off2 = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        evictSessionDocSubscriptions('builtin:workflow')
        assert.ok(getSessionDocState(key).error?.includes('disabled'))
        off2()
        await tick()
        assert.equal(getSessionDocState(key).hasValue, false)

        const off3 = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        resetSessionDocSubscriptions()
        assert.equal(getSessionDocState(key).hasValue, false)
        off3()
      },
    )
  })

  test('retry 推进连接代际：旧连接迟到帧不得写进新连接', async () => {
    let resolveOld: ((value: Response) => void) | undefined
    const oldStream = openStream(snap(key, 3, 'stale-old'))
    await withFetchStub(
      () =>
        resolveOld === undefined
          ? new Promise<Response>((resolve) => {
              resolveOld = resolve
            })
          : Promise.resolve(sseResponse([snap(key, 7, 'fresh')])),
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await tick()
        retrySessionDoc(key)
        await until(() => getSessionDocState(key).value === 'fresh')
        resolveOld!(oldStream.response)
        for (let i = 0; i < 11; i++) await tick()
        assert.equal(getSessionDocState(key).value, 'fresh')
        assert.ok(oldStream.closed())
        off()
      },
    )
  })

  test('retry 后旧连接 abort 不误清新连接 controller', async () => {
    let attempt = 0
    await withFetchStub(
      () => Promise.resolve(++attempt === 1 ? openStream(snap(key, 1,
        'old')).response : sseResponse([snap(key, 2, 'new')])),
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).value === 'old')
        retrySessionDoc(key)
        await until(() => getSessionDocState(key).value === 'new')
        await tick()
        assert.equal(getSessionDocState(key).connected, true)
        assert.equal(getSessionDocState(key).error, undefined)
        assert.equal(attempt, 2)
        off()
      },
    )
  })

  test('错误不无限重试：退避有上限且退订后停止', async () => {
    let calls = 0
    await withFetchStub(
      async () => {
        calls++
        throw new TypeError('fetch failed')
      },
      async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).error !== undefined)
        assert.ok(getSessionDocState(key).error!.includes('subscription interrupted'))
        off()
        const callsAfterOff = calls
        await tick(45)
        assert.equal(calls, callsAfterOff)
      },
    )
  })

  test('多路复用 4xx 仅隔离无效订阅，健康订阅自动重连且不受永久毒化', async () => {
    const badKey: SessionDocKey = { pluginId: 'missing:plugin', docName: 'ghost', conversationId: 42 }
    const [badParam, validAParam, validCParam] = [subParam(badKey), subParam(key), subParam(otherConvKey)]
    const requestedBatches: string[][] = []
    let activeHealthyStream: ReturnType<typeof openStream> | undefined

    await withFetchStub(
      async (input) => {
        const subs = new URL(String(input), 'http://localhost').searchParams.getAll('sub')
        requestedBatches.push(subs)
        if (subs.includes(badParam)) return jsonOk({ error: { code: 'not_found', message: 'ghost doc missing' } }, 404)
        const frames = [
          ...(subs.includes(validAParam) ? [snap(key, 1, 'healthy-a')] : []),
          ...(subs.includes(validCParam) ? [snap(otherConvKey, 1, 'healthy-c')] : []),
        ]
        const opened = openStream(frames.join(''))
        if (subs.length === 2 && subs.includes(validAParam) && subs.includes(validCParam)) activeHealthyStream = opened
        return opened.response
      },
      async () => {
        const offA = subscribeSessionDoc(key, () => {})
        const offBad = subscribeSessionDoc(badKey, () => {})
        const offC = subscribeSessionDoc(otherConvKey, () => {})

        await until(
          () =>
            getSessionDocState(key).value === 'healthy-a' &&
            getSessionDocState(otherConvKey).value === 'healthy-c' &&
            getSessionDocState(badKey).error !== undefined,
          200,
        )
        assert.equal(getSessionDocState(key).connected, true)
        assert.equal(getSessionDocState(key).error, undefined)
        assert.equal(getSessionDocState(otherConvKey).connected, true)
        assert.equal(getSessionDocState(otherConvKey).error, undefined)
        assert.equal(getSessionDocState(badKey).connected, false)
        assert.ok(getSessionDocState(badKey).error!.includes('ghost doc missing'))
        assert.ok(activeHealthyStream !== undefined)

        activeHealthyStream!.push(upd(key, 2, 'healthy-a-v2'))
        await until(() => getSessionDocState(key).value === 'healthy-a-v2')

        const countBeforeOffBad = requestedBatches.length
        offBad()
        await tick(35)
        assert.equal(requestedBatches.length, countBeforeOffBad)
        assert.equal(getSessionDocState(key).value, 'healthy-a-v2')

        offA()
        offC()
      },
    )
  })

  test('多路复用批级 4xx（单探针均 200）重试一次后停机且不永久毒化成员，集合变化后自动恢复', async () => {
    const validAParam = subParam(key)
    let batchCalls = 0
    await withFetchStub(
      async (input) => {
        const subs = new URL(String(input), 'http://localhost').searchParams.getAll('sub')
        if (subs.length > 1) {
          batchCalls++
          return jsonOk({ error: { code: 'validation_error', message: 'too many subs' } }, 400)
        }
        return openStream(
          subs[0] === validAParam ? snap(key, 1, 'recovered-single') : snap(statsKey, 1, 'stats-ok'),
        ).response
      },
      async () => {
        const offA = subscribeSessionDoc(key, () => {})
        const offB = subscribeSessionDoc(statsKey, () => {})
        await until(() => getSessionDocState(key).error !== undefined &&
          getSessionDocState(statsKey).error !== undefined, 200)
        assert.ok(getSessionDocState(key).error!.includes('too many subs'))
        assert.equal(batchCalls, 2)

        offB()
        await until(() => getSessionDocState(key).value === 'recovered-single', 200)
        assert.equal(getSessionDocState(key).connected, true)
        assert.equal(getSessionDocState(key).error, undefined)
        offA()
      },
    )
  })

  test('多路复用 4xx 探针遇 401 发 helmx:unauthorized；遇 5xx 转瞬态退避重连恢复', async () => {
    const unauthorized = listenUnauthorized()
    let step = 0
    try {
      await withFetchStub(
        async () => (++step === 1 ? jsonOk({ error: { message: 'missing' } }, 404) : new Response(null,
          { status: 401 })),
        async () => {
          const offA = subscribeSessionDoc(key, () => {})
          const offB = subscribeSessionDoc(statsKey, () => {})
          await until(() => unauthorized.events.length > 0, 200)
          assert.deepEqual(unauthorized.events, ['helmx:unauthorized'])
          assert.equal(getSessionDocState(key).error, undefined)
          offA()
          offB()
        },
      )
    } finally {
      unauthorized.dispose()
      resetSessionDocSubscriptions()
    }

    let attempt = 0
    await withFetchStub(
      async () => {
        attempt++
        if (attempt === 1) return jsonOk({ error: { message: 'race 404' } }, 404)
        if (attempt === 2) return jsonOk({ error: { message: 'upstream 503' } }, 503)
        return openStream(snap(key, 1, 'a-ok') + snap(statsKey, 1, 'b-ok')).response
      },
      async () => {
        const offA = subscribeSessionDoc(key, () => {})
        const offB = subscribeSessionDoc(statsKey, () => {})
        await until(() => getSessionDocState(key).value === 'a-ok' &&
          getSessionDocState(statsKey).value === 'b-ok', 200)
        assert.equal(getSessionDocState(key).connected, true)
        assert.equal(getSessionDocState(statsKey).connected, true)
        offA()
        offB()
      },
    )
  })

  test('插件重新启用 restoreSessionDocSubscriptions 恢复仍挂载订阅；绝不复活已删会话或非法键', async () => {
    let rev = 0
    await withFetchStub(
      async (input) => {
        const subs = new URL(String(input), 'http://localhost').searchParams.getAll('sub')
        rev++
        const frames = [
          ...(subs.some((s) => s.includes('runs')) ? [snap(key, 1, `runs-v${rev}`)] : []),
          ...(subs.some((s) => s.includes('stats')) ? [snap(statsKey, 1, `stats-v${rev}`)] : []),
        ]
        return openStream(frames.join('')).response
      },
      async () => {
        const offRuns = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).value === 'runs-v1')

        evictSessionDocSubscriptions('builtin:workflow')
        assert.ok(getSessionDocState(key).error!.includes('disabled'))
        assert.equal(getSessionDocState(key).hasValue, false)

        restoreSessionDocSubscriptions('builtin:workflow')
        await until(() => getSessionDocState(key).value === 'runs-v2', 200)
        assert.equal(getSessionDocState(key).connected, true)
        assert.equal(getSessionDocState(key).error, undefined)

        evictSessionDocSubscriptions('builtin:workflow')
        evictSessionDocsOfConversation(42)
        assert.ok(getSessionDocState(key).error!.includes('Conversation 42 deleted'))
        const revBeforeRestore = rev
        restoreSessionDocSubscriptions('builtin:workflow')
        await tick(35)
        assert.equal(rev, revBeforeRestore)
        assert.ok(getSessionDocState(key).error!.includes('Conversation 42 deleted'))

        const badKey: SessionDocKey = { pluginId: 'builtin:workflow', docName: '', conversationId: 42 }
        const offBad = subscribeSessionDoc(badKey, () => {})
        assert.ok(getSessionDocState(badKey).error !== undefined)
        restoreSessionDocSubscriptions('builtin:workflow')
        await tick(25)
        assert.equal(rev, revBeforeRestore)

        offBad()
        offRuns()
      },
    )
  })

  test('P1-3：session-docs 旧纪元/旧 token 401 不派发 helmx:unauthorized，随后以新 token 重连', async () => {
    const unauthorized = listenUnauthorized()
    let releaseFirst: ((res: Response) => void) | undefined
    let attempts = 0
    const bearerOf: string[] = []
    try {
      await withFetchStub(
        async (_input, init) => {
          attempts += 1
          bearerOf.push((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
          if (attempts === 1) {
            return new Promise<Response>((resolve) => {
              releaseFirst = resolve
            })
          }
          return openStream(snap(key, 1, 'fresh-ok')).response
        },
        async () => {
          const off = subscribeSessionDoc(key, () => {})
          await until(() => releaseFirst !== undefined, 200)
          setStoredToken('sd-new')
          releaseFirst!(new Response('unauthorized', { status: 401 }))

          await until(() => getSessionDocState(key).value === 'fresh-ok', 200)
          assert.equal(unauthorized.events.length, 0)
          assert.deepEqual(bearerOf, ['Bearer sd-old', 'Bearer sd-new'])
          assert.equal(getSessionDocState(key).connected, true)
          off()
        },
        'sd-old',
      )
    } finally {
      unauthorized.dispose()
    }
  })

  test('P2-4：仅返回 HTTP 200 但未下发有效 snapshot 帧即断流时不得将重连退避计数清零', async () => {
    patchSessionDocTimings({ reconnectBaseMs: 35, reconnectCapMs: 140 })
    const timestamps: number[] = []
    let attempt = 0
    try {
      await withFetchStub(
        async () => {
          attempt += 1
          timestamps.push(Date.now())
          if (attempt <= 3) {
            return new Response(new ReadableStream({ start(c) { c.close() } }), {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream' },
            })
          }
          return openStream(snap(key, 1, 'recovered')).response
        },
        async () => {
          const off = subscribeSessionDoc(key, () => {})
          await until(() => getSessionDocState(key).value === 'recovered', 500)
          assert.equal(timestamps.length, 4)
          const firstGap = timestamps[1]! - timestamps[0]!
          const secondGap = timestamps[2]! - timestamps[1]!
          const thirdGap = timestamps[3]! - timestamps[2]!
          assert.ok(secondGap > firstGap + 15)
          assert.ok(thirdGap >= 110)
          off()
        },
      )
    } finally {
      patchSessionDocTimings({ reconnectBaseMs: 10, reconnectCapMs: 40 })
    }
  })

  test('多路复用仅收到部分订阅 snapshot 即断流时不得重置重连退避，收齐全部 snapshot 后恢复', async () => {
    patchSessionDocTimings({ reconnectBaseMs: 35, reconnectCapMs: 140 })
    const timestamps: number[] = []
    let attempt = 0
    try {
      await withFetchStub(
        async () => {
          attempt += 1
          timestamps.push(Date.now())
          if (attempt <= 3) {
            // 仅下发 2 个目标中的第 1 个 snapshot 后立即关闭流，模拟服务端在半截握手处断流。
            return new Response(
              new ReadableStream<Uint8Array>({
                start(c) {
                  c.enqueue(encoder.encode(snap(key, 1, `partial-${attempt}`)))
                  c.close()
                },
              }),
              { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
            )
          }
          return openStream(snap(key, 2, 'full-a') + snap(otherConvKey, 2, 'full-b')).response
        },
        async () => {
          const off1 = subscribeSessionDoc(key, () => {})
          const off2 = subscribeSessionDoc(otherConvKey, () => {})
          await until(
            () => getSessionDocState(key).value === 'full-a' && getSessionDocState(otherConvKey).value === 'full-b',
            600,
          )
          assert.equal(timestamps.length, 4)
          const firstGap = timestamps[1]! - timestamps[0]!
          const secondGap = timestamps[2]! - timestamps[1]!
          const thirdGap = timestamps[3]! - timestamps[2]!
          assert.ok(secondGap > firstGap + 15, `expected exponential backoff on partial snapshots (${firstGap}ms -> ${secondGap}ms)`)
          assert.ok(thirdGap >= 110, `expected capped backoff on 3rd partial disconnect, got ${thirdGap}ms`)
          off1()
          off2()
        },
      )
    } finally {
      patchSessionDocTimings({ reconnectBaseMs: 10, reconnectCapMs: 40 })
    }
  })

  test('retainSessionDoc：隐藏期间保活缓存与 SSE、后台增量直达、结构相等 snapshot 免通知、超上限按 MRU 裁剪并保留缓存', async () => {
    patchSessionDocTimings({ maxMultiplexSubs: 2 })
    let fetchCount = 0
    const controllers: Array<{ push: (chunk: string) => void; subs: string[] }> = []
    const key1: SessionDocKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 101 }
    const key2: SessionDocKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 102 }
    const key3: SessionDocKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 103 }
    const restore = stubFetch(async (input) => {
      fetchCount += 1
      const subs = new URL(String(input), 'http://localhost').searchParams.getAll('sub')
      const streamObj = openStream()
      controllers.push({ push: streamObj.push, subs })
      return streamObj.response
    })
    try {
      let notify1Count = 0
      const releaseRetain1 = retainSessionDoc(key1)
      const off1 = subscribeSessionDoc(key1, () => {
        notify1Count += 1
      })
      await until(() => controllers.length === 1, 200)
      const val1 = { steps: [{ title: 'A', status: 'in_progress' }], version: 1 }
      controllers[0]!.push(snap(key1, 1, val1))
      await until(() => getSessionDocState(key1).hasValue, 200)
      const firstRef = getSessionDocState(key1).value
      const countAfterFirst = notify1Count

      off1()
      await tick(10)
      assert.equal(fetchCount, 1)
      assert.equal(getSessionDocState(key1).hasValue, true)
      assert.equal(getSessionDocState(key1).value, firstRef)

      const val1Updated = { steps: [{ title: 'A', status: 'done' }], version: 2 }
      controllers[0]!.push(upd(key1, 2, val1Updated))
      await until(() => (getSessionDocState(key1).value as typeof val1Updated | undefined)?.version === 2, 200)
      assert.equal(notify1Count, countAfterFirst)

      const off1Again = subscribeSessionDoc(key1, () => {
        notify1Count += 1
      })
      assert.deepEqual(getSessionDocState(key1).value, val1Updated)
      await tick(10)
      assert.equal(fetchCount, 1)

      off1Again()
      const releaseRetain2 = retainSessionDoc(key2)
      const off2 = subscribeSessionDoc(key2, () => {})
      await until(() => controllers.length === 2, 200)
      assert.equal(controllers[1]!.subs.length, 2)
      const ref1BeforeDupSnap = getSessionDocState(key1).value
      const countBeforeDupSnap = notify1Count
      controllers[1]!.push(snap(key1, 1, { steps: [{ title: 'A', status: 'done' }], version: 2 }))
      controllers[1]!.push(snap(key2, 1, { version: 1 }))
      await until(() => getSessionDocState(key2).hasValue, 200)
      assert.equal(getSessionDocState(key1).value, ref1BeforeDupSnap)
      assert.equal(notify1Count, countBeforeDupSnap)

      off2()
      const releaseRetain3 = retainSessionDoc(key3)
      const off3 = subscribeSessionDoc(key3, () => {})
      await until(() => controllers.length === 3, 200)
      assert.deepEqual(controllers[2]!.subs, [subParam(key2), subParam(key3)])
      assert.equal(getSessionDocState(key1).hasValue, true)
      assert.equal(getSessionDocState(key1).connected, false)
      assert.deepEqual(getSessionDocState(key1).value, val1Updated)

      off3()
      const off1Wake = subscribeSessionDoc(key1, () => {})
      assert.equal(getSessionDocState(key1).hasValue, true)
      await until(() => controllers.length === 4, 200)
      assert.ok(controllers[3]!.subs.includes(subParam(key1)))

      off1Wake()
      evictSessionDocSubscriptions('builtin:steps')
      assert.match(getSessionDocState(key1).error ?? '', /disabled/i)
      restoreSessionDocSubscriptions('builtin:steps')
      assert.equal(getSessionDocState(key1).error, undefined)

      releaseRetain1()
      releaseRetain2()
      releaseRetain3()
      assert.equal(getSessionDocState(key1).hasValue, false)
      assert.equal(getSessionDocState(key2).hasValue, false)
      assert.equal(getSessionDocState(key3).hasValue, false)
    } finally {
      patchSessionDocTimings({ maxMultiplexSubs: 64 })
      restore()
    }
  })
})
