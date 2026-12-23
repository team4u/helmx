/**
 * 共享 Chunk 桥（__helmx_import_chunk）行为测试：
 * preload 并发去重、拓扑求值、失败无 unhandled rejection 且可重试、evict 竞态与多插件共享表隔离、真实求值错误。
 */
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { evictPluginClientCache, PluginClientError, resetPluginClientCache } from '../src/lib/plugin-client.js'

type ImportChunk = (pluginId: string, moduleRef: string, contentHash: string, chunkName: string, preloads?: string[]) => Promise<Record<string, unknown>>
const importChunk = (globalThis as Record<string, unknown>).__helmx_import_chunk as ImportChunk
const originalFetch = globalThis.fetch
const evalLogSlot = globalThis as unknown as { __chunkEvalLog?: string[] }
const shareKey = (p: string, m: string, h: string, c: string): string => `${p}\0${m}\0${h}\0${c}`

function makeChunkFixture() {
  const sources = new Map<string, string>()
  const fetchLog: string[] = []
  let evalSeq = 0
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    const raw = String(input)
    fetchLog.push(raw)
    const pluginId = decodeURIComponent(/^\/api\/plugins\/([^/]+)\//.exec(raw)?.[1] ?? '')
    const name = decodeURIComponent(/[?&]chunk=([^&]+)/.exec(raw)?.[1] ?? '')
    const code = sources.get(`${pluginId}\0${name}`) ?? sources.get(name)
    return code === undefined
      ? new Response('not found', { status: 404 })
      : new Response(`${code}\n// eval-${++evalSeq}`, { status: 200, headers: { 'content-type': 'text/javascript' } })
  }) as typeof fetch

  return {
    fetchLog,
    addChunk(p: string, m: string, h: string, name: string, marker = name): void {
      const reg = `;(globalThis.__helmx_chunk_share ??= {})[${JSON.stringify(shareKey(p, m, h, name))}] = { v: ${JSON.stringify(marker)} };\n`
      sources.set(`${p}\0${name}`, `globalThis.__chunkEvalLog?.push(${JSON.stringify(marker)});\nexport const v = ${JSON.stringify(marker)};\n${reg}`)
    },
    addRawChunk(name: string, code: string): void { sources.set(name, code) },
  }
}

describe('plugin-client-chunks', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
    delete evalLogSlot.__chunkEvalLog
    resetPluginClientCache()
  })

  test('preload 去重、缓存命中与拓扑求值顺序', async () => {
    const fx = makeChunkFixture()
    evalLogSlot.__chunkEvalLog = []
    for (const [n, m] of [['dep1.js', 'dep1'], ['dep2.js', 'dep2'], ['main.js', 'main']] as const) fx.addChunk('p', 'index.tsx', 'h1', n, m)

    const fetch = globalThis.fetch
    const depReady = deferred()
    globalThis.fetch = async (input, init) => {
      const response = await fetch(input, init)
      if (String(input).includes('chunk=dep1.js')) await depReady.promise
      return response
    }
    const loading = importChunk('p', 'index.tsx', 'h1', 'main.js', ['dep1.js', 'dep1.js', 'dep2.js'])
    const requestsWhileBlocked = [...fx.fetchLog]
    depReady.resolve()
    assert.equal((await loading).v, 'main')
    assert.ok(requestsWhileBlocked.some((url) => url.includes('chunk=main.js')))
    assert.equal(fx.fetchLog.length, 3)
    const names = fx.fetchLog.map((u) => decodeURIComponent(/[?&]chunk=([^&]+)/.exec(u)?.[1] ?? ''))
    assert.deepEqual([...new Set(names)].sort(), ['dep1.js', 'dep2.js', 'main.js'])
    assert.deepEqual(evalLogSlot.__chunkEvalLog, ['dep1', 'dep2', 'main'])

    await importChunk('p', 'index.tsx', 'h1', 'main.js', ['dep1.js', 'dep2.js'])
    assert.equal(fx.fetchLog.length, 3)
  })

  test('preload 失败无 unhandled rejection 且可重试；真实求值错误原样抛出', async () => {
    const fx = makeChunkFixture()
    evalLogSlot.__chunkEvalLog = []
    const unhandled: unknown[] = []
    const onUnhandled = (err: unknown) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)
    try {
      fx.addChunk('p', 'index.tsx', 'h1', 'dep1.js', 'dep1')
      await assert.rejects(importChunk('p', 'index.tsx', 'h1', 'leaf.js', ['dep1.js', 'dep2.js', 'dep3.js']), (err: unknown) => err instanceof PluginClientError)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(unhandled.length, 0)

      for (const [n, m] of [['dep2.js', 'dep2'], ['dep3.js', 'dep3'], ['leaf.js', 'leaf']] as const) fx.addChunk('p', 'index.tsx', 'h1', n, m)
      assert.equal((await importChunk('p', 'index.tsx', 'h1', 'leaf.js', ['dep1.js', 'dep2.js', 'dep3.js'])).v, 'leaf')

      fx.addRawChunk('bad.js', 'throw new Error("chunk 求值失败")\nexport const v = 1\n')
      await assert.rejects(importChunk('p', 'index.tsx', 'h1', 'bad.js', []), (err: unknown) => err instanceof Error && /chunk 求值失败/.test(err.message))
    } finally { process.off('unhandledRejection', onUnhandled) }
  })

  test('evict 清理/重载、在途竞态拒绝求值与多插件共享表隔离', async () => {
    const fx = makeChunkFixture()
    evalLogSlot.__chunkEvalLog = []
    for (const p of ['pluginA', 'pluginB']) {
      fx.addChunk(p, 'index.tsx', 'samehash', 'shared.js', 'shared')
      fx.addChunk(p, 'index.tsx', 'samehash', 'leaf.js', 'leaf')
    }
    await importChunk('pluginA', 'index.tsx', 'samehash', 'leaf.js', ['shared.js'])
    await importChunk('pluginB', 'index.tsx', 'samehash', 'leaf.js', ['shared.js'])
    const share = (globalThis as Record<string, unknown>).__helmx_chunk_share as Record<string, unknown>
    const bKeys = Object.keys(share).filter((k) => k.startsWith('pluginB\0'))
    assert.ok(Object.hasOwn(share, shareKey('pluginA', 'index.tsx', 'samehash', 'leaf.js')) && bKeys.length > 0)

    evictPluginClientCache('pluginA')
    assert.equal(Object.keys(share).filter((k) => k.startsWith('pluginA\0')).length, 0)
    assert.equal(Object.keys(share).filter((k) => k.startsWith('pluginB\0')).length, bKeys.length)
    assert.equal((await importChunk('pluginB', 'index.tsx', 'samehash', 'leaf.js', ['shared.js'])).v, 'leaf')
    assert.equal((await importChunk('pluginA', 'index.tsx', 'samehash', 'leaf.js', ['shared.js'])).v, 'leaf')
    assert.ok(Object.hasOwn(share, shareKey('pluginA', 'index.tsx', 'samehash', 'leaf.js')))

    resetPluginClientCache()
    assert.equal(Object.keys(share).length, 0)

    // 在途 fetch 遇 evict 显式失效且绝不求值
    evalLogSlot.__chunkEvalLog = []
    let respondFetch!: (code: string) => void
    globalThis.fetch = (() => new Promise<Response>((r) => { respondFetch = (code) => r(new Response(code, { status: 200 })) })) as typeof fetch
    const pending = importChunk('p', 'index.tsx', 'h1', 'leaf.js', [])
    await new Promise((r) => setTimeout(r, 10))
    evictPluginClientCache('p')
    respondFetch('export const v = "stale"')
    await assert.rejects(pending, (err: unknown) => err instanceof PluginClientError && err.code === 'client_module_invalidated')
    assert.deepEqual(evalLogSlot.__chunkEvalLog, [])
    assert.equal(Object.keys(share).length, 0)
  })
})
