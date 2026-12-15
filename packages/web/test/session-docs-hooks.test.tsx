import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { KeepAliveBoundary } from '@helmx/ui'
import {
  getSessionDocState, patchSessionDocTimings, resetSessionDocSubscriptions, resetSessionDocTimings,
} from '../src/lib/session-docs.js'
import {
  usePluginSessionDocDiagnostics, usePluginSessionDocState, usePluginSessionDocValue, type PluginDocState,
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
  action: 'snapshot' | 'updated' | 'deleted', seq: number, doc: Record<string, unknown>,
  target?: Partial<{ pluginId: string; name: string; conversationId: number }>,
): string => `event: ${action}\ndata: ${JSON.stringify({
  action, pluginId: target?.pluginId ?? String(doc['pluginId']), name: target?.name ?? String(doc['name']),
  conversationId: target?.conversationId ?? Number(doc['conversationId']), seq, doc,
})}\n\n`

const sseFramesResponse = (frames: string[], onCtrl?: (c: ReadableStreamDefaultController<Uint8Array>) => void) =>
  new Response(new ReadableStream<Uint8Array>({
    start(controller) { onCtrl?.(controller); for (const f of frames) controller.enqueue(encoder.encode(f)) },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })

async function waitAct(cond: () => boolean, rounds = 30): Promise<void> {
  for (let i = 0; i < rounds && !cond(); i++) await act(async () => {})
}

describe('session-docs-hooks', () => {
  beforeAll(() => patchSessionDocTimings({ subscribeDebounceMs: 0 }))
  afterAll(() => resetSessionDocTimings())
  afterEach(() => resetSessionDocSubscriptions())

  type ProbeResult = { value: unknown; diagnostics: { error?: string; connected: boolean; deleted: boolean; hasValue: boolean } }

  async function mountProbes(initialStore: HelmxExternalStore, opts: { strict?: boolean; extraDocName?: string } = {}) {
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
    return { reads: () => reads[reads.length - 1]!, rerenderStore: (s: HelmxExternalStore) => mounted.rerender(wrap(s)), unmount: mounted.unmount }
  }

  test('宿主端口身份稳定、StrictMode 恢复、多文档复用与 store 换引用不重连、delete 初值与 Bearer 鉴权', async () => {
    // 1. Host port identity
    const store = makeTestStore()
    const initial = createPluginClientHostPort(store)
    store.updateLive((prev) => ({ ...prev, conversations: [] }))
    const updated = createPluginClientHostPort(store)
    for (const k of ['subscribeSessionDoc', 'getSessionDocState', 'ensurePluginDoc', 'getPluginSessionDoc', 'loadConversationDetail', 'invokePluginAction'] as const) {
      assert.equal(updated[k], initial[k], k)
    }

    // 2. StrictMode double-mount recovery
    await withFetchStub(
      async () => sseFramesResponse([multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: { n: 1 } })]),
      async () => {
        const p = await mountProbes(makeTestStore(), { strict: true, extraDocName: 'runs' })
        try { await waitAct(() => p.reads().value !== undefined); assert.deepEqual(p.reads().value, { n: 1 }) } finally { p.unmount() }
      },
    )
    resetSessionDocSubscriptions()

    // 3. Multiplex single stream + store ref swap stability + Bearer auth
    let streamOpens = 0, capturedUrl = '', capturedAuth: string | undefined
    await withFetchStub(
      async (input, init) => {
        streamOpens++; capturedUrl = String(input); capturedAuth = (init?.headers as Record<string, string>)?.Authorization
        return sseFramesResponse([
          multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: 1 }),
          multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'stats', conversationId: 42, value: 2 }),
        ])
      },
      async () => {
        const p = await mountProbes(makeTestStore())
        try {
          await waitAct(() => p.reads().value !== undefined)
          assert.ok(p.reads().value === 1 && streamOpens === 1 && capturedAuth === 'Bearer probe-token')
          assert.deepEqual(new URL(capturedUrl, 'http://localhost').searchParams.getAll('sub').sort(), ['builtin:workflow/runs/42', 'builtin:workflow/stats/42'])
          await p.rerenderStore(makeTestStore({ conversations: [] }))
          await p.rerenderStore(makeTestStore({ sseConnected: false }))
          await act(async () => {})
          assert.ok(streamOpens === 1 && p.reads().value === 1)
        } finally { p.unmount() }
      },
      'probe-token',
    )
    resetSessionDocSubscriptions()

    // 4. delete frame initial value contract
    await withFetchStub(
      async () => sseFramesResponse([
        multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: { n: 5 } }),
        multiplexFrame('deleted', 2, { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: { n: 0 }, deleted: true }),
      ]),
      async () => {
        const p = await mountProbes(makeTestStore(), { extraDocName: 'runs' })
        try {
          await waitAct(() => p.reads().diagnostics.deleted)
          assert.ok(p.reads().diagnostics.deleted)
          assert.deepEqual(p.reads().value, { n: 0 })
        } finally { p.unmount() }
      },
    )
  })

  test('usePluginSessionDocState 三态 retry 链路 + KeepAliveBoundary 隐藏/唤醒零重连与卸载释放', async () => {
    let attempt = 0
    await withFetchStub(
      async () => {
        attempt += 1
        if (attempt === 1) return jsonOk({ error: { message: 'session doc unavailable' } }, 404)
        return sseFramesResponse([multiplexFrame('snapshot', 1, { pluginId: 'builtin:workflow', name: 'runs', conversationId: 42, value: { ok: true } })])
      },
      async () => {
        let latest: PluginDocState<{ ok: boolean }> | undefined
        const statuses: string[] = []
        function StateProbe() {
          latest = usePluginSessionDocState<{ ok: boolean }>('runs', 42)
          statuses.push(latest.status)
          return e('div', null, latest.status)
        }
        await withMountedRoot(e(TestStoreProvider, { value: makeTestStore() }, e(StateProbe)), async () => {
          assert.equal(statuses[0], 'loading')
          await waitAct(() => latest?.status === 'error')
          assert.ok(latest?.status === 'error' && /session doc unavailable/.test(latest?.error ?? ''))
          act(() => latest!.retry())
          await waitAct(() => latest?.status === 'ready')
          assert.deepEqual(latest?.data, { ok: true })
          assert.equal(attempt, 2)
        })
      },
      'probe-token',
    )
    resetSessionDocSubscriptions()

    // KeepAliveBoundary zero reconnect & deterministic cleanup
    let fetchCount = 0
    let activeCtrl: ReadableStreamDefaultController<Uint8Array> | undefined
    const stepsKey = { pluginId: 'builtin:steps', docName: 'steps', conversationId: 77 }
    await withFetchStub(
      async () => {
        fetchCount += 1
        return sseFramesResponse([multiplexFrame('snapshot', 1, { pluginId: 'builtin:steps', name: 'steps', conversationId: 77, value: { version: 1, label: 'initial' } })], (c) => { activeCtrl = c })
      },
      async () => {
        const observed: Array<{ active: boolean; status: string; version?: number }> = []
        function StepsProbe({ active, conversationId }: { active: boolean; conversationId: number }) {
          const state = usePluginSessionDocState<{ version: number; label: string }>('steps', { pluginId: 'builtin:steps', conversationId })
          observed.push({ active, status: state.status, version: state.data?.version })
          return e('div', { 'data-version': state.data?.version ?? 'none' }, state.data?.label ?? 'empty')
        }
        const store = makeTestStore()
        const tree = (active: boolean) => e(TestStoreProvider, { value: store }, e(KeepAliveBoundary, { active, children: e(StepsProbe, { active, conversationId: 77 }) }))
        const mounted = await mountDomRoot(tree(true))
        try {
          await waitAct(() => getSessionDocState(stepsKey).hasValue)
          assert.ok(fetchCount === 1 && mounted.host.querySelector('[data-version="1"]')?.textContent === 'initial')

          await mounted.rerender(tree(false)); await act(async () => {})
          assert.ok(fetchCount === 1 && getSessionDocState(stepsKey).hasValue)

          await act(async () => {
            activeCtrl!.enqueue(encoder.encode(multiplexFrame('updated', 2, { pluginId: 'builtin:steps', name: 'steps', conversationId: 77, value: { version: 2, label: 'updated-while-hidden' } })))
          })
          await waitAct(() => (getSessionDocState(stepsKey).value as { version?: number } | undefined)?.version === 2)

          observed.length = 0
          await mounted.rerender(tree(true)); await act(async () => {})
          assert.ok(fetchCount === 1 && observed.length > 0 && observed[0]?.status === 'ready' && observed[0]?.version === 2)
          assert.equal(mounted.host.querySelector('[data-version="2"]')?.textContent, 'updated-while-hidden')
        } finally { mounted.unmount() }
        assert.equal(getSessionDocState(stepsKey).hasValue, false)
      },
      'probe-token',
    )
  })
})
