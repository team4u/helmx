/**
 * SSE 空闲看门狗：卡死连接可靠检测与 401 登出闭环回归。
 *
 * 场景：登录 token 已失效但页面闲置，连接经 Vite dev 代理保留为挂起流
 * （reader.read() 永不返回、连接也不断开），旧实现会永远停在旧页面。
 * 覆盖：
 * - readSseChunkWithDeadline 单元语义：Deadline 内 chunk 到达即返回且每次到达
 *   重置下一轮 Deadline（不误杀活跃连接）；持续无字节判 idle（卡死检测）；
 * - Provider 级闭环：挂起流 -> idle timeout中止 -> 既有重连路径 -> 重连 fetch 拿
 *   401 必须登出（清 token、authenticated=false，不静默降级、不再无限重连）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import {
  patchSseClientTimings,
  readSseChunkWithDeadline,
  resetSseClientTimings,
  sseClientTimings,
} from '../src/lib/live-state.js'
import { settle, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeSnapshot } from './helpers/fixtures.js'

const encoder = new TextEncoder()
const snapshotPayload = makeSnapshot({ bootId: 'test-boot', seq: 1 })
const snapshotChunk = () => encoder.encode(`event: snapshot\ndata: ${JSON.stringify(snapshotPayload)}\n\n`)

function readerOfChunks(chunks: string[], gapMs: number): ReadableStreamDefaultReader<Uint8Array> {
  let index = 0
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= chunks.length) {
        controller.close()
        return
      }
      if (index > 0) await new Promise((resolve) => setTimeout(resolve, gapMs))
      controller.enqueue(encoder.encode(chunks[index]!))
      index += 1
    },
  }).getReader()
}

const hangingReader = (): ReadableStreamDefaultReader<Uint8Array> =>
  new ReadableStream<Uint8Array>({ start() {} }).getReader()

test('Deadline 内 chunk 依次到达：不误杀活跃连接，耗尽后读到 done', async () => {
  const reader = readerOfChunks(['a', 'b', 'c', 'd', 'e'], 20)
  const received: string[] = []
  for (let i = 0; i < 5; i++) {
    const read = await readSseChunkWithDeadline(reader, 60)
    assert.equal(read.kind, 'chunk', `第 ${i + 1} 轮不应误判 idle`)
    assert.ok(read.kind === 'chunk' && read.chunk.done !== true)
    if (read.kind === 'chunk' && read.chunk.value) received.push(new TextDecoder().decode(read.chunk.value))
  }
  assert.equal(received.join(''), 'abcde')
  const end = await readSseChunkWithDeadline(reader, 60)
  assert.ok(end.kind === 'chunk' && end.chunk.done === true)
})

test('持续无任何字节：在 Deadline 处判 idle，且超时后取消不留未处理 rejection', async () => {
  const reader = hangingReader()
  const start = Date.now()
  const read = await readSseChunkWithDeadline(reader, 40)
  const elapsed = Date.now() - start
  assert.equal(read.kind, 'idle')
  assert.ok(elapsed >= 35 && elapsed < 2000, `actual ${elapsed}ms`)
  await reader.cancel().catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 30))
})

test('signal 取消立即 reject 并清理长空闲定时器（不挂住事件循环）', async () => {
  const reader = hangingReader()
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 15)
  const start = Date.now()
  const isAbort = (err: unknown) => err instanceof Error && err.name === 'AbortError'
  await assert.rejects(() => readSseChunkWithDeadline(reader, 60_000, controller.signal), isAbort)
  assert.ok(Date.now() - start < 1000)
  await assert.rejects(() => readSseChunkWithDeadline(reader, 60_000, controller.signal), isAbort)
  await reader.cancel().catch(() => {})
})

test('挂起流idle timeout中止并重连，重连 401 必须登出且不再无限重连', async () => {
  assert.equal(sseClientTimings.idleTimeoutMs, 30_000)
  const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
  const { useHelmxStore } = await import('../src/lib/store-context.js')
  patchSseClientTimings({ idleTimeoutMs: 80, reconnectBaseMs: 15, reconnectCapMs: 40, reconnectJitterMs: 0 })
  localStorage.setItem('helmx:token', 'stale-token')

  let eventsCalls = 0
  interface Observed {
    authenticated: boolean
    connectionError: string | null
    sseConnected: boolean
    eventsCalls: number
  }
  let observed: Observed = { authenticated: false, connectionError: null, sseConnected: false, eventsCalls: 0 }
  const history: Observed[] = []
  const Probe = (): React.ReactNode => {
    const store = useHelmxStore()
    observed = {
      authenticated: store.authenticated,
      connectionError: store.connectionError,
      sseConnected: store.sseConnected,
      eventsCalls,
    }
    history.push(observed)
    return null
  }

  try {
    await withFetchStub(
      async (input) => {
        const path = String(input)
        if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
        if (path === '/api/events' || path.startsWith('/api/events?')) {
          if (++eventsCalls === 1) {
            return new Response(
              new ReadableStream<Uint8Array>({ start(c) { c.enqueue(snapshotChunk()) } }),
              { status: 200, headers: { 'content-type': 'text/event-stream' } },
            )
          }
          return jsonOk({ error: { code: 'unauthorized', message: 'token 已失效' } }, 401)
        }
        return jsonOk([])
      },
      async () => {
        await withMountedRoot(
          React.createElement(HelmxStoreProvider, null, React.createElement(Probe)),
          async () => {
            await waitForCondition(() => history.some((o) => o.sseConnected && o.eventsCalls === 1), 15_000, 4)
            await waitForCondition(() => history.some((o) => (o.connectionError ?? '').includes('idle timeout')),
              15_000, 4)
            await waitForCondition(() => !observed.authenticated && observed.eventsCalls >= 2, 15_000, 4)
            assert.equal(eventsCalls, 2)
            assert.equal(localStorage.getItem('helmx:token'), null)
            assert.equal(observed.sseConnected, false)
            await settle(55)
            assert.equal(eventsCalls, 2)
            assert.equal(observed.authenticated, false)
          },
        )
      },
    )
  } finally {
    resetSseClientTimings()
    localStorage.removeItem('helmx:token')
  }
})

test('online 与 visibilitychange 秒醒：取消退避立即重连、陈旧流重连、健康流不误杀', async () => {
  const { HelmxStoreProvider } = await import('../src/lib/HelmxStoreProvider.js')
  const { useHelmxStore } = await import('../src/lib/store-context.js')
  const originalHiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')
  let hidden = false
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })

  patchSseClientTimings({
    idleTimeoutMs: 30_000,
    staleWakeupMs: 40,
    reconnectBaseMs: 10_000,
    reconnectCapMs: 10_000,
    reconnectJitterMs: 0,
  })
  localStorage.setItem('helmx:token', 'tok-wake')

  let eventsCalls = 0
  let sseConnected = false
  const streams: Array<{ abortable: boolean }> = []
  const Probe = (): React.ReactNode => {
    sseConnected = useHelmxStore().sseConnected
    return null
  }
  const fireVisibility = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })

  try {
    await withFetchStub(
      async (input, init) => {
        const path = String(input)
        if (path === '/api/auth/status') return jsonOk({ configured: true, authenticated: true })
        if (path === '/api/events' || path.startsWith('/api/events?')) {
          eventsCalls += 1
          if (eventsCalls <= 2) return new Response('unavailable', { status: 503 })
          const entry = { abortable: false }
          streams.push(entry)
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(snapshotChunk())
              init?.signal?.addEventListener(
                'abort',
                () => {
                  entry.abortable = true
                  try {
                    controller.close()
                  } catch {
                    // noop
                  }
                },
                { once: true },
              )
            },
          })
          return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }
        return jsonOk([])
      },
      async () => {
        await withMountedRoot(
          React.createElement(HelmxStoreProvider, null, React.createElement(Probe)),
          async () => {
            await waitForCondition(() => eventsCalls === 1, 5_000, 4)
            await settle(25)
            assert.equal(eventsCalls, 1)

            await act(async () => {
              window.dispatchEvent(new Event('online'))
            })
            await waitForCondition(() => eventsCalls === 2, 5_000, 4)
            await settle(25)

            hidden = true
            await fireVisibility()
            assert.equal(eventsCalls, 2)
            hidden = false
            await fireVisibility()
            await waitForCondition(() => sseConnected && eventsCalls === 3, 5_000, 4)

            await fireVisibility()
            await settle(20)
            assert.equal(eventsCalls, 3)

            await settle(55)
            await fireVisibility()
            await waitForCondition(() => eventsCalls === 4 && sseConnected, 5_000, 4)
            assert.equal(streams[0]?.abortable, true)
          },
        )
      },
    )
  } finally {
    resetSseClientTimings()
    localStorage.removeItem('helmx:token')
    if (originalHiddenDescriptor !== undefined) {
      Object.defineProperty(document, 'hidden', originalHiddenDescriptor)
    } else {
      delete (document as unknown as Record<string, unknown>).hidden
    }
  }
})
