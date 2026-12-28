import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import { encodeSessionDocSubParam, type SessionDocMultiplexFrame } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import {
  evictSessionDocSubscriptions,
  evictSessionDocsOfConversation,
  getSessionDocState,
  patchSessionDocTimings,
  reconcileSessionDocs,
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

const defaultTimings = { ...sessionDocTimings }
const encoder = new TextEncoder()

const sseResponse = (frames: string[]) =>
  new Response(new ReadableStream<Uint8Array>({ start(c) { for (const f of frames) c.enqueue(encoder.encode(f)) } }), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  })

function openStream(firstFrame?: string) {
  let closed = false
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined
  const response = new Response(new ReadableStream<Uint8Array>({
    start(c) { ctrl = c; if (firstFrame !== undefined) c.enqueue(encoder.encode(firstFrame)) },
    cancel() { closed = true },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  return { response, closed: () => closed, push: (frame: string) => { if (!closed) ctrl?.enqueue(encoder.encode(frame)) } }
}

const mFrame = (action: SessionDocMultiplexFrame['action'], seq: number, doc: Record<string, unknown>, target?: Partial<{ pluginId: string; name: string; conversationId: number }>) =>
  `event: ${action}\ndata: ${JSON.stringify({ action, pluginId: target?.pluginId ?? String(doc['pluginId']), name: target?.name ?? String(doc['name']), conversationId: target?.conversationId ?? Number(doc['conversationId']), seq, doc })}\n\n`
const docObj = (k: SessionDocKey, extra: Record<string, unknown> = {}) => ({ pluginId: k.pluginId, name: k.docName, conversationId: k.conversationId, ...extra })
const snap = (k: SessionDocKey, seq: number, value: unknown) => mFrame('snapshot', seq, docObj(k, { value }))
const upd = (k: SessionDocKey, seq: number, value: unknown) => mFrame('updated', seq, docObj(k, { value }))
const del = (k: SessionDocKey, seq: number, value: unknown) => mFrame('deleted', seq, docObj(k, { value, deleted: true }))
const subParam = (k: SessionDocKey) => encodeSessionDocSubParam({ pluginId: k.pluginId, name: k.docName, conversationId: k.conversationId })

const key: SessionDocKey = { pluginId: 'builtin:workflow', docName: 'runs', conversationId: 42 }
const statsKey: SessionDocKey = { pluginId: 'builtin:workflow', docName: 'stats', conversationId: 42 }
const otherConvKey: SessionDocKey = { pluginId: 'builtin:token-speed', docName: 'speed', conversationId: 7 }
const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms))
const until = async (cond: () => boolean, rounds = 60) => { for (let i = 0; i < rounds && !cond(); i++) await tick() }

describe('session-docs', () => {
  beforeAll(() => { patchSessionDocTimings({ reconnectBaseMs: 10, reconnectCapMs: 40, subscribeDebounceMs: 0, idleTimeoutMs: 30_000 }) })
  afterEach(() => { resetSessionDocSubscriptions() })
  afterAll(() => { resetSessionDocTimings() })

  test('同一监听器的两次订阅独立释放，重置前的释放句柄不影响新订阅', () => {
    let calls = 0
    const listener = () => { calls++ }
    const first = subscribeSessionDoc(key, listener)
    const second = subscribeSessionDoc(key, listener)
    evictSessionDocSubscriptions(key.pluginId)
    assert.equal(calls, 2)
    first()
    first()
    restoreSessionDocSubscriptions(key.pluginId)
    assert.equal(calls, 3)
    resetSessionDocSubscriptions()
    const fresh = subscribeSessionDoc(key, listener)
    second()
    evictSessionDocSubscriptions(key.pluginId)
    assert.equal(calls, 4)
    fresh()
    assert.equal(getSessionDocState(key).error, undefined)
  })

  test('整批重新启用与会话删除并发时，只发布最终状态，已删会话不会复活', () => {
    const removed = { ...key, conversationId: 99 }
    const events: Array<[number, string | undefined]> = []
    for (const k of [key, removed]) subscribeSessionDoc(k, () => events.push([k.conversationId, getSessionDocState(k).error]))
    evictSessionDocSubscriptions(key.pluginId)
    events.length = 0
    const activePluginIds = new Set([key.pluginId])
    reconcileSessionDocs({ activePluginIds, invalidatedDocPluginIds: activePluginIds }, new Set([removed.conversationId]))
    restoreSessionDocSubscriptions(key.pluginId)
    assert.deepEqual(events, [[42, undefined], [99, 'Conversation 99 deleted; conversation document subscription aborted']])
  })

  test('ref-count、Bearer、多元组防抖复用、update/delete/单调 seq 与单 tuple 帧错隔离', async () => {
    const reqs: Array<{ path: string; init: RequestInit | undefined }> = []
    const s1 = openStream(snap(key, 1, { runs: [] }))
    await withFetchStub(async (input, init) => { reqs.push({ path: String(input), init }); return s1.response }, async () => {
      const off1 = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).hasValue)
      const u = new URL(reqs[0]!.path, 'http://localhost')
      assert.deepEqual([reqs.length, u.pathname, u.searchParams.getAll('sub'), (reqs[0]!.init?.headers as Record<string, string>)?.Authorization], [1, '/api/session-docs/events', [subParam(key)], 'Bearer tok-1'])
      const off2 = subscribeSessionDoc(key, () => {})
      await tick()
      assert.deepEqual([reqs.length, getSessionDocState(key).hasValue, getSessionDocState(key).value], [1, true, { runs: [] }])
      off1()
      await tick()
      assert.equal(getSessionDocState(key).hasValue, true)
      off2()
      await tick()
      assert.deepEqual([s1.closed(), getSessionDocState(key).hasValue], [true, false])
    }, 'tok-1')

    await withFetchStub(async (input, init) => { reqs.push({ path: String(input), init }); return openStream(snap(key, 2, { runs: [1] })).response }, async () => {
      const off3 = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).hasValue)
      assert.equal(reqs.length, 2)
      off3()
    }, 'tok-1')

    // Multi-tuple debounce + per-tuple seq isolation
    assert.deepEqual([defaultTimings.subscribeDebounceMs, defaultTimings.idleTimeoutMs], [50, 30_000])
    patchSessionDocTimings({ subscribeDebounceMs: 20 })
    const mReqs: string[] = []
    let activeStream: ReturnType<typeof openStream> | undefined
    try {
      await withFetchStub(async (input) => {
        mReqs.push(String(input))
        activeStream = openStream(snap(key, 10, 'runs-10') + snap(statsKey, 5, 'stats-5') + snap(otherConvKey, 1, 'speed-1'))
        return activeStream.response
      }, async () => {
        const [offA, offB, offC] = [subscribeSessionDoc(key, () => {}), subscribeSessionDoc(statsKey, () => {}), subscribeSessionDoc(otherConvKey, () => {})]
        assert.equal(mReqs.length, 0)
        await until(() => getSessionDocState(key).hasValue && getSessionDocState(statsKey).hasValue && getSessionDocState(otherConvKey).hasValue)
        assert.equal(mReqs.length, 1)
        assert.deepEqual(new URL(mReqs[0]!, 'http://localhost').searchParams.getAll('sub').sort(), [subParam(key), subParam(statsKey), subParam(otherConvKey)].sort())

        activeStream!.push(upd(key, 20, 'runs-20'))
        activeStream!.push(upd(statsKey, 6, 'stats-6'))
        activeStream!.push(upd(key, 15, 'runs-old'))
        await until(() => getSessionDocState(statsKey).value === 'stats-6')
        assert.deepEqual([getSessionDocState(key).value, getSessionDocState(statsKey).value], ['runs-20', 'stats-6'])

        activeStream!.push(snap(statsKey, 2, 'stats-reset'))
        activeStream!.push(upd(statsKey, 3, 'stats-3'))
        activeStream!.push(upd(key, 18, 'runs-18-stale'))
        await until(() => getSessionDocState(statsKey).value === 'stats-3')
        assert.equal(getSessionDocState(key).value, 'runs-20')

        const offA2 = subscribeSessionDoc(key, () => {})
        await tick(40)
        assert.equal(mReqs.length, 1)
        for (const off of [offA, offA2, offB, offC]) off()
        await tick(40)
        assert.ok(activeStream!.closed())
      })
    } finally { patchSessionDocTimings({ subscribeDebounceMs: 0 }) }

    // update + delete reset + monotonic seq + malformed frame isolation
    await withFetchStub(async (input) => {
      assert.ok(String(input).startsWith('/api/session-docs/events?sub='))
      return sseResponse([snap(key, 1, { n: 1 }), upd(key, 2, { n: 2 }), del(key, 3, { n: 0 })])
    }, async () => {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).deleted)
      assert.deepEqual([getSessionDocState(key).value, getSessionDocState(key).deleted], [{ n: 0 }, true])
      off()
    })
    await withFetchStub(async () => sseResponse([snap(key, 10, 'v10'), upd(key, 20, 'v20'), upd(key, 15, 'v15-old'), upd(key, 33, 'v33')]), async () => {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).value === 'v33')
      assert.deepEqual([getSessionDocState(key).value, getSessionDocState(key).error], ['v33', undefined])
      off()
    })
    await withFetchStub(async () => sseResponse([mFrame('snapshot', 1, { pluginId: 'other:plugin', name: 'runs', conversationId: 42, value: 1 }, { pluginId: key.pluginId, name: key.docName, conversationId: 42 }), snap(statsKey, 1, 'healthy')]), async () => {
      const [off, offS] = [subscribeSessionDoc(key, () => {}), subscribeSessionDoc(statsKey, () => {})]
      await until(() => getSessionDocState(key).error !== undefined && getSessionDocState(statsKey).hasValue)
      assert.ok(getSessionDocState(key).error!.includes('target mismatch') && getSessionDocState(statsKey).value === 'healthy')
      off(); offS()
    })
    for (const [frame, msg] of [[mFrame('snapshot', 1, docObj(key)), 'missing the value field'], [mFrame('snapshot', -1, docObj(key, { value: 1 })), 'frame invalid']] as const) {
      await withFetchStub(async () => sseResponse([frame]), async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).error !== undefined)
        assert.ok(getSessionDocState(key).error!.includes(msg))
        off()
      })
    }
  })

  test('空闲看门狗、404/403/401/5xx/fetch 异常退避、evict/restore 与 retry 代际隔离', async () => {
    // Watchdog timeout reconnect
    patchSessionDocTimings({ idleTimeoutMs: 30 })
    let wdAttempt = 0
    const hanging = openStream(snap(key, 1, 'stale'))
    try {
      await withFetchStub(async () => (++wdAttempt === 1 ? hanging.response : sseResponse([snap(key, 2, 'recovered')])), async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).value === 'stale')
        await until(() => getSessionDocState(key).value === 'recovered', 200)
        assert.ok(wdAttempt >= 2 && hanging.closed())
        off()
      })
    } finally { patchSessionDocTimings({ idleTimeoutMs: 30_000 }) }

    // 404 & 403 terminal errors (no reconnect)
    for (const [status, body, expectedMsg] of [
      [404, { error: { code: 'plugin_doc_not_found', message: '文档不存在' } }, 'Conversation document subscription unavailable'],
      [403, { error: { code: 'forbidden', message: '无权访问' } }, '无权访问'],
    ] as const) {
      let calls = 0
      await withFetchStub(async () => ++calls === 1 ? openStream(snap(key, 1, 'previously available')).response : jsonOk(body, status), async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        assert.equal(getSessionDocState(key).value, 'previously available')
        retrySessionDoc(key)
        await until(() => getSessionDocState(key).error !== undefined)
        assert.ok(getSessionDocState(key).error!.includes(expectedMsg) && !getSessionDocState(key).hasValue)
        assert.equal(getSessionDocState(key).value, undefined)
        await tick(45)
        assert.equal(calls, 2)
        off()
      })
    }

    // 401 emits helmx:unauthorized once; 5xx backs off & recovers; fetch TypeError stops on unsubscribe
    let c401 = 0
    const unauth = listenUnauthorized()
    try {
      await withFetchStub(async () => ++c401 === 1 ? openStream(snap(key, 1, 'previously available')).response : new Response(null, { status: 401 }), async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => getSessionDocState(key).hasValue)
        assert.equal(getSessionDocState(key).value, 'previously available')
        retrySessionDoc(key)
        await until(() => unauth.events.length > 0)
        assert.deepEqual([unauth.events.length, getSessionDocState(key).error, getSessionDocState(key).value], [1, undefined, undefined])
        await tick(45)
        assert.equal(c401, 2)
        off()
      })
    } finally { unauth.dispose() }

    let a500 = 0
    await withFetchStub(async () => (++a500 === 1 ? new Response(null, { status: 500 }) : sseResponse([snap(key, 1, { authoritative: true })])), async () => {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).hasValue, 200)
      assert.deepEqual([getSessionDocState(key).value, a500], [{ authoritative: true }, 2])
      off()
    })

    let errCalls = 0
    await withFetchStub(async () => { errCalls++; throw new TypeError('fetch failed') }, async () => {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).error !== undefined)
      assert.ok(getSessionDocState(key).error!.includes('subscription interrupted'))
      off()
      const afterOff = errCalls
      await tick(45)
      assert.equal(errCalls, afterOff)
    })

    // evict / restore / deleted-conv & bad-key guard / reset
    let rev = 0
    await withFetchStub(async (input) => {
      const subs = new URL(String(input), 'http://localhost').searchParams.getAll('sub')
      rev++
      return openStream([...(subs.some((s) => s.includes('runs')) ? [snap(key, 1, `runs-v${rev}`)] : []), ...(subs.some((s) => s.includes('stats')) ? [snap(statsKey, 1, `stats-v${rev}`)] : [])].join('')).response
    }, async () => {
      const off1 = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).value === 'runs-v1')
      evictSessionDocSubscriptions('builtin:workflow')
      assert.ok(getSessionDocState(key).error!.includes('disabled') && !getSessionDocState(key).hasValue)
      restoreSessionDocSubscriptions('builtin:workflow')
      await until(() => getSessionDocState(key).value === 'runs-v2', 200)
      assert.deepEqual([getSessionDocState(key).connected, getSessionDocState(key).error], [true, undefined])

      evictSessionDocSubscriptions('builtin:workflow')
      evictSessionDocsOfConversation(42)
      assert.ok(getSessionDocState(key).error!.includes('Conversation 42 deleted'))
      const revBefore = rev
      restoreSessionDocSubscriptions('builtin:workflow')
      await tick(35)
      assert.ok(rev === revBefore && getSessionDocState(key).error!.includes('Conversation 42 deleted'))

      const badKey: SessionDocKey = { pluginId: 'builtin:workflow', docName: '', conversationId: 42 }
      const offBad = subscribeSessionDoc(badKey, () => {})
      assert.ok(getSessionDocState(badKey).error !== undefined)
      restoreSessionDocSubscriptions('builtin:workflow')
      await tick(25)
      assert.equal(rev, revBefore)
      offBad(); off1()
      await tick()
      assert.equal(getSessionDocState(key).hasValue, false)

      const offReset = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).hasValue)
      resetSessionDocSubscriptions()
      assert.equal(getSessionDocState(key).hasValue, false)
      offReset()
    })

    // retry generation isolation & old abort non-interference
    const oldGate = deferred<Response>()
    let firstFetch = true
    const oldStream = openStream(snap(key, 3, 'stale-old'))
    await withFetchStub(() => {
      if (firstFetch) { firstFetch = false; return oldGate.promise }
      return Promise.resolve(sseResponse([snap(key, 7, 'fresh')]))
    }, async () => {
      const off = subscribeSessionDoc(key, () => {})
      await tick()
      retrySessionDoc(key)
      await until(() => getSessionDocState(key).value === 'fresh')
      oldGate.resolve(oldStream.response)
      for (let i = 0; i < 11; i++) await tick()
      assert.ok(getSessionDocState(key).value === 'fresh' && oldStream.closed())
      off()
    })

    let rAttempt = 0
    await withFetchStub(() => Promise.resolve(++rAttempt === 1 ? openStream(snap(key, 1, 'old')).response : sseResponse([snap(key, 2, 'new')])), async () => {
      const off = subscribeSessionDoc(key, () => {})
      await until(() => getSessionDocState(key).value === 'old')
      retrySessionDoc(key)
      await until(() => getSessionDocState(key).value === 'new')
      await tick()
      assert.deepEqual([getSessionDocState(key).connected, getSessionDocState(key).error, rAttempt], [true, undefined, 2])
      off()
    })
  })

  test('多路复用 4xx 隔离/批级 4xx 恢复/4xx 探针遇 401&5xx、P1-3 旧纪元 401、P2-4 半握手退避与 retainSessionDoc MRU 裁剪', async () => {
    // 4xx isolates only bad sub, keeps healthy stream alive
    const badKey: SessionDocKey = { pluginId: 'missing:plugin', docName: 'ghost', conversationId: 42 }
    const [badP, validAP, validCP] = [subParam(badKey), subParam(key), subParam(otherConvKey)]
    const batches: string[][] = []
    let healthyStream: ReturnType<typeof openStream> | undefined
    await withFetchStub(async (input) => {
      const subs = new URL(String(input), 'http://localhost').searchParams.getAll('sub')
      batches.push(subs)
      if (subs.includes(badP)) return jsonOk({ error: { code: 'not_found', message: 'ghost doc missing' } }, 404)
      const opened = openStream([...(subs.includes(validAP) ? [snap(key, 1, 'healthy-a')] : []), ...(subs.includes(validCP) ? [snap(otherConvKey, 1, 'healthy-c')] : [])].join(''))
      if (subs.length === 2 && subs.includes(validAP) && subs.includes(validCP)) healthyStream = opened
      return opened.response
    }, async () => {
      const [offA, offBad, offC] = [subscribeSessionDoc(key, () => {}), subscribeSessionDoc(badKey, () => {}), subscribeSessionDoc(otherConvKey, () => {})]
      await until(() => getSessionDocState(key).value === 'healthy-a' && getSessionDocState(otherConvKey).value === 'healthy-c' && getSessionDocState(badKey).error !== undefined, 200)
      assert.deepEqual([getSessionDocState(key).connected, getSessionDocState(key).error, getSessionDocState(otherConvKey).connected, getSessionDocState(badKey).connected], [true, undefined, true, false])
      assert.ok(getSessionDocState(badKey).error!.includes('ghost doc missing') && healthyStream !== undefined)
      healthyStream!.push(upd(key, 2, 'healthy-a-v2'))
      await until(() => getSessionDocState(key).value === 'healthy-a-v2')
      const beforeOff = batches.length
      offBad()
      await tick(35)
      assert.deepEqual([batches.length, getSessionDocState(key).value], [beforeOff, 'healthy-a-v2'])
      offA(); offC()
    })

    // Batch-level 4xx recovers when set shrinks
    let batchCalls = 0
    await withFetchStub(async (input) => {
      const subs = new URL(String(input), 'http://localhost').searchParams.getAll('sub')
      if (subs.length > 1) { batchCalls++; return jsonOk({ error: { code: 'validation_error', message: 'too many subs' } }, 400) }
      return openStream(subs[0] === validAP ? snap(key, 1, 'recovered-single') : snap(statsKey, 1, 'stats-ok')).response
    }, async () => {
      const [offA, offB] = [subscribeSessionDoc(key, () => {}), subscribeSessionDoc(statsKey, () => {})]
      await until(() => getSessionDocState(key).error !== undefined && getSessionDocState(statsKey).error !== undefined, 200)
      assert.ok(getSessionDocState(key).error!.includes('too many subs') && batchCalls === 2)
      offB()
      await until(() => getSessionDocState(key).value === 'recovered-single', 200)
      assert.deepEqual([getSessionDocState(key).connected, getSessionDocState(key).error], [true, undefined])
      offA()
    })

    // 4xx probe -> 401 unauthorized; 4xx probe -> 503 transient reconnect
    const unauth = listenUnauthorized()
    let step = 0
    try {
      await withFetchStub(async () => (++step === 1 ? jsonOk({ error: { message: 'missing' } }, 404) : new Response(null, { status: 401 })), async () => {
        const [offA, offB] = [subscribeSessionDoc(key, () => {}), subscribeSessionDoc(statsKey, () => {})]
        await until(() => unauth.events.length > 0, 200)
        assert.deepEqual([unauth.events, getSessionDocState(key).error], [['helmx:unauthorized'], undefined])
        offA(); offB()
      })
    } finally { unauth.dispose(); resetSessionDocSubscriptions() }

    let p503 = 0
    await withFetchStub(async () => {
      p503++
      if (p503 === 1) return jsonOk({ error: { message: 'race 404' } }, 404)
      if (p503 === 2) return jsonOk({ error: { message: 'upstream 503' } }, 503)
      return openStream(snap(key, 1, 'a-ok') + snap(statsKey, 1, 'b-ok')).response
    }, async () => {
      const [offA, offB] = [subscribeSessionDoc(key, () => {}), subscribeSessionDoc(statsKey, () => {})]
      await until(() => getSessionDocState(key).value === 'a-ok' && getSessionDocState(statsKey).value === 'b-ok', 200)
      assert.deepEqual([getSessionDocState(key).connected, getSessionDocState(statsKey).connected], [true, true])
      offA(); offB()
    })

    // P1-3: stale-token 401 reconnects with new token without emitting unauthorized
    const unauth2 = listenUnauthorized()
    const firstGate = deferred<Response>()
    let tAttempt = 0
    const bearers: string[] = []
    try {
      await withFetchStub(async (_input, init) => {
        tAttempt++
        bearers.push((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
        return tAttempt === 1 ? firstGate.promise : openStream(snap(key, 1, 'fresh-ok')).response
      }, async () => {
        const off = subscribeSessionDoc(key, () => {})
        await until(() => tAttempt === 1, 200)
        setStoredToken('sd-new')
        firstGate.resolve(new Response('unauthorized', { status: 401 }))
        await until(() => getSessionDocState(key).value === 'fresh-ok', 200)
        assert.deepEqual([unauth2.events.length, bearers, getSessionDocState(key).connected], [0, ['Bearer sd-old', 'Bearer sd-new'], true])
        off()
      }, 'sd-old')
    } finally { unauth2.dispose() }

    // P2-4: empty 200 close & partial-snapshot close preserve exponential backoff
    for (const partial of [false, true]) {
      resetSessionDocSubscriptions()
      patchSessionDocTimings({ reconnectBaseMs: 35, reconnectCapMs: 140 })
      const ts: number[] = []
      let att = 0
      try {
        await withFetchStub(async () => {
          att++
          ts.push(Date.now())
          if (att <= 3) {
            return new Response(new ReadableStream<Uint8Array>({ start(c) { if (partial) c.enqueue(encoder.encode(snap(key, 1, `partial-${att}`))); c.close() } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
          }
          return openStream(partial ? snap(key, 2, 'full-a') + snap(otherConvKey, 2, 'full-b') : snap(key, 1, 'recovered')).response
        }, async () => {
          const off1 = subscribeSessionDoc(key, () => {})
          const off2 = partial ? subscribeSessionDoc(otherConvKey, () => {}) : undefined
          await until(() => (partial ? getSessionDocState(key).value === 'full-a' && getSessionDocState(otherConvKey).value === 'full-b' : getSessionDocState(key).value === 'recovered'), 600)
          assert.equal(ts.length, 4)
          assert.ok(ts[2]! - ts[1]! > ts[1]! - ts[0]! + 15 && ts[3]! - ts[2]! >= 110)
          off1(); off2?.()
        })
      } finally { patchSessionDocTimings({ reconnectBaseMs: 10, reconnectCapMs: 40 }) }
    }

    // retainSessionDoc keepalive, background delta, structural dedupe, MRU cap trimming
    resetSessionDocSubscriptions()
    patchSessionDocTimings({ maxMultiplexSubs: 2 })
    let fetchCount = 0
    const ctrls: Array<{ push: (chunk: string) => void; subs: string[] }> = []
    const [k1, k2, k3] = [101, 102, 103].map((conversationId): SessionDocKey => ({ pluginId: 'builtin:steps', docName: 'steps', conversationId })) as [SessionDocKey, SessionDocKey, SessionDocKey]
    const restore = stubFetch(async (input) => {
      fetchCount++
      const s = openStream()
      ctrls.push({ push: s.push, subs: new URL(String(input), 'http://localhost').searchParams.getAll('sub') })
      return s.response
    })
    try {
      let notify1 = 0
      const rel1 = retainSessionDoc(k1)
      const off1 = subscribeSessionDoc(k1, () => { notify1++ })
      await until(() => ctrls.length === 1, 200)
      ctrls[0]!.push(snap(k1, 1, { steps: [{ title: 'A', status: 'in_progress' }], version: 1 }))
      await until(() => getSessionDocState(k1).hasValue, 200)
      const firstRef = getSessionDocState(k1).value
      const afterFirst = notify1

      off1()
      await tick(10)
      assert.ok(fetchCount === 1 && getSessionDocState(k1).hasValue && getSessionDocState(k1).value === firstRef)

      const v2 = { steps: [{ title: 'A', status: 'done' }], version: 2 }
      ctrls[0]!.push(upd(k1, 2, v2))
      await until(() => (getSessionDocState(k1).value as typeof v2 | undefined)?.version === 2, 200)
      assert.equal(notify1, afterFirst)

      const off1Again = subscribeSessionDoc(k1, () => { notify1++ })
      assert.deepEqual(getSessionDocState(k1).value, v2)
      await tick(10)
      assert.equal(fetchCount, 1)

      const connectedNotifyCount = notify1
      const rel2 = retainSessionDoc(k2)
      const off2 = subscribeSessionDoc(k2, () => {})
      await until(() => ctrls.length === 2, 200)
      const refBeforeDup = getSessionDocState(k1).value
      const cntBeforeDup = notify1
      assert.equal(getSessionDocState(k1).connected, false, 'Replacement stream has not confirmed this document')
      assert.equal(cntBeforeDup, connectedNotifyCount + 1)
      ctrls[1]!.push(snap(k1, 1, { steps: [{ title: 'A', status: 'done' }], version: 2 }))
      ctrls[1]!.push(snap(k2, 1, { version: 1 }))
      await until(() => getSessionDocState(k2).hasValue, 200)
      assert.ok(ctrls[1]!.subs.length === 2 && getSessionDocState(k1).value === refBeforeDup && notify1 === cntBeforeDup + 1)
      ctrls[1]!.push(snap(k1, 1, { steps: [{ title: 'A', status: 'done' }], version: 2 }))
      await tick()
      assert.equal(notify1, cntBeforeDup + 1)

      off1Again()
      off2()
      const rel3 = retainSessionDoc(k3)
      const off3 = subscribeSessionDoc(k3, () => {})
      await until(() => ctrls.length === 3, 200)
      assert.deepEqual([ctrls[2]!.subs, getSessionDocState(k1).hasValue, getSessionDocState(k1).connected, getSessionDocState(k1).value], [[subParam(k2), subParam(k3)], true, false, v2])

      off3()
      const off1Wake = subscribeSessionDoc(k1, () => {})
      assert.equal(getSessionDocState(k1).hasValue, true)
      await until(() => ctrls.length === 4, 200)
      assert.ok(ctrls[3]!.subs.includes(subParam(k1)))
      off1Wake()
      evictSessionDocSubscriptions('builtin:steps')
      assert.match(getSessionDocState(k1).error ?? '', /disabled/i)
      restoreSessionDocSubscriptions('builtin:steps')
      assert.equal(getSessionDocState(k1).error, undefined)

      rel1(); rel2(); rel3()
      assert.deepEqual([getSessionDocState(k1).hasValue, getSessionDocState(k2).hasValue, getSessionDocState(k3).hasValue], [false, false, false])
    } finally {
      patchSessionDocTimings({ maxMultiplexSubs: 64 })
      restore()
    }
  })
})
