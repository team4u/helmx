/**
 * usePluginSessionDoc / usePluginSessionDocDiagnostics / usePluginSessionDocState
 * 真实 React 消费路径测试（createRoot + act，happy-dom 宿主，不 mock hooks）：
 * - StrictMode 双挂载-卸载-重挂载后订阅恢复（refcount 正确重建流）；
 * - 多文档订阅合并为单条 `/api/session-docs/events?sub=...` 多路复用流；
 * - store 对象引用频繁更换（模拟全局 SSE 引发 Provider 重渲染）不退订重开流；
 * - delete 帧 value=initial（reset 语义）：单值 hook 一致暴露初值；
 * - 401 时请求携带 Bearer（鉴权修复回归）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { KeepAliveBoundary } from '@helmx/ui'
import {
  getSessionDocState,
  patchSessionDocTimings,
  resetSessionDocSubscriptions,
  resetSessionDocTimings,
} from '../src/lib/session-docs.js'
import {
  usePluginSessionDocDiagnostics,
  usePluginSessionDocState,
  usePluginSessionDocValue,
  type PluginDocState,
} from '@helmx/plugin-client'
import { createPluginClientHostPort } from '../src/lib/plugin-client-host.js'
import { mountDomRoot, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeTestStore } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { TestStoreProvider } from './helpers/host-store.js'

const e = React.createElement
const encoder = new TextEncoder()

const multiplexFrame = (
  action: 'snapshot' | 'updated' | 'deleted',
  seq: number,
  doc: Record<string, unknown>,
  target?: Partial<{ pluginId: string; name: string; conversationId: number }>,
): string => {
  const pluginId = target?.pluginId ?? String(doc['pluginId'])
  const name = target?.name ?? String(doc['name'])
  const conversationId = target?.conversationId ?? Number(doc['conversationId'])
  return `event: ${action}\ndata: ${JSON.stringify({ action, pluginId, name, conversationId, seq, doc })}\n\n`
}

function sseFramesResponse(
  frames: string[],
  onController?: (ctrl: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        onController?.(controller)
        for (const frame of frames) controller.enqueue(encoder.encode(frame))
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

async function waitAct(cond: () => boolean, rounds = 30): Promise<void> {
  for (let i = 0; i < rounds && !cond(); i++) await act(async () => {})
}

describe('session-docs-hooks', () => {
  beforeAll(() => {
    patchSessionDocTimings({ subscribeDebounceMs: 0 })
  })
  afterAll(() => {
    resetSessionDocTimings()
  })
  afterEach(() => {
    resetSessionDocSubscriptions()
  })

  type ProbeResult = {
    value: unknown
    diagnostics: { error?: string; connected: boolean; deleted: boolean; hasValue: boolean }
  }

  async function mountProbes(
    initialStore: HelmxExternalStore,
    opts: { strict?: boolean; extraDocName?: string } = {},
  ): Promise<{
    reads: () => ProbeResult
    rerenderStore: (store: HelmxExternalStore) => Promise<void>
    unmount: () => void
  }> {
    const reads: ProbeResult[] = []
    function Probes(): React.ReactNode {
      reads.push({
        value: usePluginSessionDocValue('runs', { pluginId: 'builtin:workflow', conversationId: 42 }),
        diagnostics: usePluginSessionDocDiagnostics('runs', { pluginId: 'builtin:workflow', conversationId: 42 }),
      })
      usePluginSessionDocValue(opts.extraDocName ?? 'stats', { pluginId: 'builtin:workflow', conversationId: 42 })
      return e('div', null, 'probe')
    }
    const wrap = (store: HelmxExternalStore) => {
      const tree = e(TestStoreProvider, { value: store }, e(Probes))
      return opts.strict ? e(React.StrictMode, undefined, tree) : tree
    }
    const mounted = await mountDomRoot(wrap(initialStore))
    return {
      reads: () => reads[reads.length - 1]!,
      rerenderStore: (store) => mounted.rerender(wrap(store)),
      unmount: mounted.unmount,
    }
  }

  test('宿主端口在 store 变更后保留订阅与加载函数身份', () => {
    const store = makeTestStore()
    const initial = createPluginClientHostPort(store)
    store.updateLive((prev) => ({ ...prev, conversations: [] }))
    const updated = createPluginClientHostPort(store)
    for (const key of [
      'subscribeSessionDoc',
      'getSessionDocState',
      'ensurePluginDoc',
      'getPluginSessionDoc',
      'loadConversationDetail',
      'invokePluginAction',
    ] as const) {
      assert.equal(updated[key], initial[key], key)
    }
  })

  test('StrictMode 挂载-卸载-重挂载：订阅恢复且引用稳定（不无限重渲染）', async () => {
    await withFetchStub(
      async () =>
        sseFramesResponse([
          multiplexFrame('snapshot', 1, {
            pluginId: 'builtin:workflow',
            name: 'runs',
            conversationId: 42,
            value: { n: 1 },
          }),
        ]),
      async () => {
        const { reads, unmount } = await mountProbes(makeTestStore(), { strict: true, extraDocName: 'runs' })
        try {
          await waitAct(() => reads().value !== undefined)
          assert.deepEqual(reads().value, { n: 1 }, 'StrictMode 重挂载后订阅恢复')
        } finally {
          unmount()
        }
      },
    )
  })

  test('store 引用更换（全局 SSE 重渲染）不退订重开流，且多文档合并为单条请求', async () => {
    let streamOpens = 0
    let capturedUrl = ''
    await withFetchStub(
      async (input) => {
        streamOpens++
        capturedUrl = String(input)
        return sseFramesResponse([
          multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: 1 }),
          multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'stats', conversationId: 42, value: 2 }),
        ])
      },
      async () => {
        const { reads, rerenderStore, unmount } = await mountProbes(makeTestStore())
        try {
          await waitAct(() => reads().value !== undefined)
          assert.equal(reads().value, 1)
          assert.equal(streamOpens, 1, '同组件多个 sessionDoc hook 合并为单条多路复用流')
          const subs = new URL(capturedUrl, 'http://localhost').searchParams.getAll('sub').sort()
          assert.deepEqual(subs, ['builtin:workflow/runs/42', 'builtin:workflow/stats/42'])
          const before = streamOpens
          await rerenderStore(makeTestStore({ conversations: [] }))
          await rerenderStore(makeTestStore({ sseConnected: false }))
          await act(async () => {})
          assert.equal(streamOpens, before, 'store 换引用未退订重开流')
          assert.equal(reads().value, 1, '值保持')
        } finally {
          unmount()
        }
      },
    )
  })

  test('delete 帧初值契约：单值 hook 一致暴露 initial', async () => {
    await withFetchStub(
      async () =>
        sseFramesResponse([
          multiplexFrame('snapshot', 1,
            { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: { n: 5 } }),
          multiplexFrame('deleted', 2, {
            pluginId: 'builtin:workflow',
            name: 'runs',
            conversationId: 42,
            value: { n: 0 },
            deleted: true,
          }),
        ]),
      async () => {
        const { reads, unmount } = await mountProbes(makeTestStore(), { extraDocName: 'runs' })
        try {
          await waitAct(() => reads().diagnostics.deleted)
          assert.equal(reads().diagnostics.deleted, true, 'deleted 标记到达')
          assert.deepEqual(reads().value, { n: 0 }, '单值 hook 返回 delete 帧初值而非 undefined')
        } finally {
          unmount()
        }
      },
    )
  })

  test('订阅请求携带 Bearer（鉴权回归）', async () => {
    let capturedAuth: string | undefined
    await withFetchStub(
      async (_input, init) => {
        capturedAuth = (init?.headers as Record<string, string>)?.Authorization
        return sseFramesResponse([
          multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: 1 }),
        ])
      },
      async () => {
        const { reads, unmount } = await mountProbes(makeTestStore())
        try {
          await waitAct(() => reads().value !== undefined)
          assert.equal(reads().value, 1)
          assert.equal(capturedAuth, 'Bearer probe-token')
        } finally {
          unmount()
        }
      },
      'probe-token',
    )
  })

  test('usePluginSessionDocState：三态 loading -> error -> retry() -> ready 端到端链路', async () => {
    let attempt = 0
    await withFetchStub(
      async () => {
        attempt += 1
        if (attempt === 1) return jsonOk({ error: { message: 'session doc unavailable' } }, 404)
        return sseFramesResponse([
          multiplexFrame('snapshot', 1, {
            pluginId: 'builtin:workflow',
            name: 'runs',
            conversationId: 42,
            value: { ok: true },
          }),
        ])
      },
      async () => {
        let latest: PluginDocState<{ ok: boolean }> | undefined
        const statuses: string[] = []
        function StateProbe(): React.ReactNode {
          latest = usePluginSessionDocState<{ ok: boolean }>('runs', 42)
          statuses.push(latest.status)
          return e('div', null, latest.status)
        }
        await withMountedRoot(e(TestStoreProvider, { value: makeTestStore() }, e(StateProbe)), async () => {
          assert.equal(statuses[0], 'loading', '首帧未到达前为 loading')
          await waitAct(() => latest?.status === 'error')
          assert.equal(latest?.status, 'error', '4xx 不可用显式进入 error 态')
          assert.match(latest?.error ?? '', /session doc unavailable/)
          act(() => {
            latest!.retry()
          })
          await waitAct(() => latest?.status === 'ready')
          assert.equal(latest?.status, 'ready', 'retry() 重建多路复用流后恢复 ready')
          assert.deepEqual(latest?.data, { ok: true })
          assert.equal(attempt, 2)
        })
      },
      'probe-token',
    )
  })

  test('KeepAliveBoundary 内隐藏/唤醒零重连且首帧同步命中最新快照，边界卸载后确定性释放', async () => {
    let fetchCount = 0
    let activeController: ReadableStreamDefaultController<Uint8Array> | undefined
    const stepsKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 77 }
    await withFetchStub(
      async () => {
        fetchCount += 1
        return sseFramesResponse(
          [
            multiplexFrame('snapshot', 1, {
              pluginId: 'builtin:steps',
              name: 'steps',
              conversationId: 77,
              value: { version: 1, label: 'initial' },
            }),
          ],
          (ctrl) => {
            activeController = ctrl
          },
        )
      },
      async () => {
        const observed: Array<{ active: boolean; status: string; version?: number }> = []
        function StepsProbe({ active, conversationId }: { active: boolean; conversationId: number }): React.ReactNode {
          const state = usePluginSessionDocState<{ version: number; label: string }>('steps', {
            pluginId: 'builtin:steps',
            conversationId,
          })
          observed.push({ active, status: state.status, version: state.data?.version })
          return e('div', { 'data-version': state.data?.version ?? 'none' }, state.data?.label ?? 'empty')
        }

        const store = makeTestStore()
        const tree = (active: boolean) =>
          e(TestStoreProvider, { value: store },
            e(KeepAliveBoundary, { active, children: e(StepsProbe, { active, conversationId: 77 }) }))
        const mounted = await mountDomRoot(tree(true))
        try {
          await waitAct(() => getSessionDocState(stepsKey).hasValue === true)
          assert.equal(fetchCount, 1)
          assert.equal(mounted.host.querySelector('[data-version="1"]')?.textContent, 'initial')

          await mounted.rerender(tree(false))
          await act(async () => {})
          assert.equal(fetchCount, 1)
          assert.equal(getSessionDocState(stepsKey).hasValue, true)

          await act(async () => {
            activeController!.enqueue(
              encoder.encode(
                multiplexFrame('updated', 2, {
                  pluginId: 'builtin:steps',
                  name: 'steps',
                  conversationId: 77,
                  value: { version: 2, label: 'updated-while-hidden' },
                }),
              ),
            )
          })
          await waitAct(() => (getSessionDocState(stepsKey).value as { version?: number } | undefined)?.version === 2)

          observed.length = 0
          await mounted.rerender(tree(true))
          await act(async () => {})
          assert.equal(fetchCount, 1)
          assert.ok(observed.length > 0)
          assert.equal(observed[0]?.status, 'ready')
          assert.equal(observed[0]?.version, 2)
          assert.equal(mounted.host.querySelector('[data-version="2"]')?.textContent, 'updated-while-hidden')
        } finally {
          mounted.unmount()
        }
        assert.equal(getSessionDocState(stepsKey).hasValue, false)
      },
      'probe-token',
    )
  })
})
