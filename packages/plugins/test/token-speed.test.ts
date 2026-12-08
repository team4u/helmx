/**
 * builtin:token-speed 插件行为测试：
 * 1. 纯算法层（SlidingWindow、estimateTokensOf、ConversationTokenSpeedTracker 状态机）；
 * 2. 展示模型（tokenSpeedLabelOf）与边界守卫（asConversationStreamEvent）；
 * 3. 插件装配层（真 PluginHost + 事件替身：节流/尾帧补写、终态对账、失效 marker、删除/停用清理与配置热更新）。
 */
import { test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { type ConversationStreamEvent, type ConversationSummary, type PluginDefinition, COMPOSER_STATUS_SLOT, HelmxError } from '@helmx/protocol'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createTokenSpeedPlugin } from '../src/token-speed.js'
import { MemoryConfigStore, MemoryDocStore, makeConversationSummary } from './helpers/plugin-test-env.js'
import {
  DOC_WRITE_INTERVAL_MS,
  TOKEN_SPEED_DOC,
  TOKEN_SPEED_PLUGIN_ID,
  asConversationStreamEvent,
  type TokenSpeedStatus,
} from '../src/token-speed/contracts.js'
import { ConversationTokenSpeedTracker, SlidingWindow, estimateTokensOf } from '../src/token-speed/tracker.js'
import { tokenSpeedLabelOf } from '../src/token-speed/client/label.js'

const WINDOW = 1000
const MIN_SPAN = 100
const CONV = 1

const trackerOf = () => new ConversationTokenSpeedTracker({ windowMs: WINDOW, minSpanMs: MIN_SPAN })
const reqStart = (taskId: number, at: number, attempt = 1, conversationId = CONV): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'request_start', conversationId, taskId, attempt, at,
})
const blkStart = (taskId: number, at: number, blockType: 'text' | 'thinking' | 'toolCall', opts?: { chars?: number; cjkChars?: number; usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'block_start', conversationId: opts?.conversationId ?? CONV, taskId, attempt: opts?.attempt ?? 1, blockType,
  ...(opts?.chars !== undefined ? { chars: opts.chars } : {}),
  ...(opts?.cjkChars !== undefined ? { cjkChars: opts.cjkChars } : {}),
  ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
  at,
})
const chunk = (taskId: number, at: number, blockType: 'text' | 'thinking' | 'toolCall', chars: number, opts?: { cjkChars?: number; usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'delta', conversationId: opts?.conversationId ?? CONV, taskId, attempt: opts?.attempt ?? 1, blockType, chars, cjkChars: opts?.cjkChars ?? 0,
  ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
  at,
})
const blkEnd = (taskId: number, at: number, blockType: 'text' | 'thinking' | 'toolCall', opts?: { usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'block_end', conversationId: opts?.conversationId ?? CONV, taskId, attempt: opts?.attempt ?? 1, blockType,
  ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
  at,
})
const respEnd = (taskId: number, at: number, stopReason: string, opts?: { usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'response_end', conversationId: opts?.conversationId ?? CONV, taskId, attempt: opts?.attempt ?? 1, stopReason,
  ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
  at,
})
const feed = (tracker: ConversationTokenSpeedTracker, events: ConversationStreamEvent[]) => { for (const ev of events) tracker.observeStream(ev) }
const approx = (actual: number, expected: number, msg?: string) => assert.ok(Math.abs(actual - expected) < 1e-6, msg ?? `${actual} ≈ ${expected}`)

// ---------------------------------------------------------------------------
// 1. 纯算法层
// ---------------------------------------------------------------------------

test('SlidingWindow 与 estimateTokensOf：跨度/最小跨度/同段延伸/跨段不延伸/静默锚点/压缩/重置/CJK估算', () => {
  const win = new SlidingWindow(WINDOW, MIN_SPAN)
  for (let i = 0; i < 5; i += 1) win.record(i * 100, 100, 1)
  approx(win.getTps(500), 1000)
  assert.equal(win.getTps(2000), 0)

  const single = new SlidingWindow(WINDOW, MIN_SPAN)
  single.record(1000, 100, 1)
  approx(single.getTps(1000), 1000)

  const stall = new SlidingWindow(WINDOW, MIN_SPAN)
  stall.record(0, 20, 1)
  stall.record(4_000, 500, 1)
  approx(stall.getTps(4_000), 125)

  const silent = new SlidingWindow(WINDOW, MIN_SPAN)
  silent.markAnchor(100, 1)
  assert.equal(silent.getTps(100), 0)
  silent.record(5_100, 250, 1)
  approx(silent.getTps(5_100), 50)

  const cross = new SlidingWindow(WINDOW, MIN_SPAN)
  cross.record(0, 20, 1)
  cross.record(4_000, 500, 2)
  approx(cross.getTps(4_000), 5000)

  const big = new SlidingWindow(WINDOW, MIN_SPAN)
  for (let i = 0; i < 6000; i += 1) big.record(i, 1, 1)
  assert.ok(big.getTps(6000) > 0)
  big.reset()
  assert.equal(big.getTps(6000), 0)

  const expand = new SlidingWindow(1000, MIN_SPAN)
  expand.record(100, 100, 1)
  expand.record(600, 100, 1)
  expand.record(1200, 100, 1)
  approx(expand.getTps(1200), (200 * 1000) / 600)
  expand.setWindowMs(2000)
  approx(expand.getTps(1200), (300 * 1000) / 1100)

  for (const [chars, cjk, expected] of [
    [0, undefined, 0], [1, 0, 1], [400, 0, 100], [401, 0, 101], [100, 100, 70], [20, 10, Math.ceil(10 * 0.7 + 10 * 0.25)],
  ] as const) {
    assert.equal(estimateTokensOf(chars, cjk), expected)
  }
})

test('状态机：短回复/工具调用暂停/静默思考/provider usage 不双计/中途接入/整包兜底与 1-token 守卫', () => {
  // 1) 非思考短回复
  const shortT = trackerOf()
  feed(shortT, [reqStart(1, 1000), blkStart(1, 1180, 'text'), chunk(1, 1180, 'text', 20), chunk(1, 1210, 'text', 20), chunk(1, 1240, 'text', 20), blkEnd(1, 1240, 'text')])
  const shortLive = shortT.liveStatus(1240)!
  assert.deepEqual([shortLive.phase, shortLive.ttftMs, shortLive.outputTokens, shortLive.decodeMs, shortLive.source], ['decoding', 180, 15, 60, 'estimate'])
  approx(shortLive.tps!, (15 / 100) * 1000)
  shortT.observeStream(respEnd(1, 1240, 'stop', { usageOutput: 18 }))
  const shortSettled = shortT.settle(1250)!
  assert.deepEqual([shortSettled.phase, shortSettled.basis, shortSettled.outputTokens, shortSettled.decodeMs, shortSettled.source], ['settled', 'decode', 18, 60, 'provider'])
  approx(shortSettled.tps!, (18 / 60) * 1000)

  // 2) 工具调用暂停计时 + 第 2 轮继续解码
  const toolT = trackerOf()
  feed(toolT, [reqStart(1, 0), blkStart(1, 100, 'toolCall', { chars: 4 }), chunk(1, 140, 'toolCall', 40), chunk(1, 180, 'toolCall', 36), blkEnd(1, 180, 'toolCall'), respEnd(1, 180, 'toolUse', { usageOutput: 24 })])
  const duringTools = toolT.liveStatus(5_000)!
  assert.deepEqual([duringTools.phase, duringTools.decodeMs, duringTools.outputTokens], ['tools', 80, 24])
  approx(duringTools.tps!, 300)
  toolT.observeStream(reqStart(2, 5_100))
  approx(toolT.liveStatus(5_150)!.tps!, 300)
  feed(toolT, [blkStart(2, 5_200, 'text'), chunk(2, 5_200, 'text', 200), chunk(2, 5_400, 'text', 200), blkEnd(2, 5_400, 'text'), respEnd(2, 5_400, 'stop', { usageOutput: 100 })])
  const toolSettled = toolT.settle(5_450)!
  assert.deepEqual([toolSettled.basis, toolSettled.decodeMs, toolSettled.outputTokens, toolSettled.ttftMs], ['decode', 280, 124, 100])
  approx(toolSettled.tps!, (124 / 280) * 1000)

  // 3) 静默思考
  const silentT = trackerOf()
  feed(silentT, [reqStart(1, 0), blkStart(1, 100, 'thinking'), blkEnd(1, 5_100, 'thinking', { usageOutput: 250 })])
  assert.deepEqual([silentT.liveStatus(5_100)!.phase, silentT.liveStatus(5_100)!.decodeMs, silentT.liveStatus(5_100)!.outputTokens], ['decoding', 5_000, 250])
  approx(silentT.liveStatus(5_100)!.tps!, 50)
  feed(silentT, [blkStart(1, 5_100, 'text'), chunk(1, 5_300, 'text', 80), blkEnd(1, 5_300, 'text'), respEnd(1, 5_300, 'stop', { usageOutput: 270 })])
  const silentSettled = silentT.settle(5_310)!
  assert.deepEqual([silentSettled.decodeMs, silentSettled.outputTokens], [5_200, 270])
  approx(silentSettled.tps!, (270 / 5_200) * 1000)

  // 4) provider usage 优先且不双计（faux stagnant & mixed）
  const fauxT = trackerOf()
  feed(fauxT, [reqStart(1, 0), blkStart(1, 100, 'text', { usageOutput: 120 }), chunk(1, 200, 'text', 240, { usageOutput: 120 }), chunk(1, 300, 'text', 240, { usageOutput: 120 })])
  assert.deepEqual([fauxT.liveStatus(300)!.outputTokens, fauxT.liveStatus(300)!.source], [120, 'provider'])

  const mixedT = trackerOf()
  feed(mixedT, [reqStart(1, 0), blkStart(1, 100, 'text', { usageOutput: 50 }), chunk(1, 200, 'text', 400, { usageOutput: 50 })])
  assert.deepEqual([mixedT.liveStatus(200)!.outputTokens, mixedT.liveStatus(200)!.source], [100, 'mixed'])
  mixedT.observeStream(respEnd(1, 200, 'stop', { usageOutput: 130 }))
  assert.deepEqual([mixedT.settle(210)!.outputTokens, mixedT.settle(210)!.source], [130, 'provider'])

  // 5) 中途接入（无 request_start）省略 TTFT 且不伪造终态速率
  const midT = trackerOf()
  midT.observeStream(chunk(7, 100, 'text', 40, { usageOutput: 5_000 }))
  assert.deepEqual([midT.liveStatus(100)!.outputTokens, midT.liveStatus(100)!.ttftMs], [10, undefined])
  midT.observeStream(chunk(7, 200, 'text', 40, { usageOutput: 5_020 }))
  assert.equal(midT.liveStatus(200)!.outputTokens, 30)
  midT.observeStream(respEnd(7, 200, 'stop', { usageOutput: 5_020 }))
  assert.deepEqual([midT.settle(210)!.outputTokens, midT.settle(210)!.tps], [5_020, undefined])

  // 6) 整包单块响应 -> end_to_end 兜底；混合回合采用 decode；1-token 瞬回不编造速率
  const bufT = trackerOf()
  feed(bufT, [reqStart(1, 0), blkStart(1, 500, 'toolCall', { chars: 4 }), chunk(1, 500, 'toolCall', 60), blkEnd(1, 500, 'toolCall'), respEnd(1, 500, 'toolUse', { usageOutput: 25 })])
  assert.deepEqual([bufT.liveStatus(500)!.phase, bufT.liveStatus(500)!.basis, bufT.liveStatus(500)!.decodeMs], ['tools', 'end_to_end', 500])
  approx(bufT.liveStatus(500)!.tps!, 50)
  assert.equal(bufT.settle(600)!.basis, 'end_to_end')
  approx(bufT.settle(600)!.tps!, 50)

  feed(bufT, [reqStart(2, 1000), blkStart(2, 1100, 'text'), chunk(2, 1300, 'text', 200), blkEnd(2, 1300, 'text'), respEnd(2, 1300, 'stop', { usageOutput: 80 })])
  const mixedTurn = bufT.settle(1310)!
  assert.deepEqual([mixedTurn.basis, mixedTurn.outputTokens, mixedTurn.decodeMs], ['decode', 105, 200])
  approx(mixedTurn.tps!, 400)

  const singleTok = trackerOf()
  feed(singleTok, [reqStart(1, 0), blkStart(1, 150, 'text'), chunk(1, 150, 'text', 1), blkEnd(1, 150, 'text'), respEnd(1, 150, 'stop', { usageOutput: 1 })])
  assert.deepEqual([singleTok.settle(160)!.outputTokens, singleTok.settle(160)!.tps], [1, undefined])
  singleTok.resetChain()
  assert.equal(singleTok.liveStatus(200), undefined)
  assert.equal(singleTok.settle(200), undefined)
})

test('展示模型 tokenSpeedLabelOf 与事件守卫 asConversationStreamEvent', () => {
  const base = { outputTokens: 500, decodeMs: 4_000, source: 'mixed', windowMs: 1000 }
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'tools' }), null)
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 0 }), null)
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'settled', tps: Number.NaN }), null)
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 0.3 })!.text, '1 t/s')

  const live = tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 52.35, ttftMs: 180 })!
  assert.equal(live.text, '52 t/s')
  assert.match(live.title, /Live decode 52 tok\/s.*1\.0s sliding-window rate.*CJK-aware char estimate.*TTFT 180ms\)$/)
  assert.doesNotMatch(live.title, /first observed by the plugin|throttled-frame approximation/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'tools', tps: 52.35, ttftMs: 180 })!.title, /Timer paused during tools · latest decode 52 tok\/s/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'settled', tps: 125 })!.title, /Last turn decode 125 tok\/s \(settled total 500 tok, net decode time 4\.0s/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'settled', basis: 'end_to_end', tps: 50 }, 'en')!.title, /buffered single-chunk response: 500 tok over 4\.0s end-to-end incl\. request latency/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'settled', basis: 'end_to_end', tps: 50, ttftMs: 500 }, 'zh-CN')!.title, /整包响应：500 tok \/ 端到端 4\.0s，含请求等待.*首字延迟 500ms/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'decoding', source: 'provider', tps: 52.35 }, 'zh-CN')!.title, /实时解码 52 tok\/s（1\.0s 滑动窗口速率，口径 供应商 usage；不含首字延迟与工具执行；已生成 500 tok \/ 解码 4\.0s）$/)

  for (const invalid of [
    null,
    { type: 'conversation.live' },
    { type: 'conversation.stream', kind: 'request_start', conversationId: 0, taskId: 1, attempt: 1, at: 1 },
    { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: -1 },
    { type: 'conversation.stream', kind: 'block_start', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', cjkChars: 1, at: 1 },
    { type: 'conversation.stream', kind: 'delta', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', chars: 2, cjkChars: 3, at: 1 },
    { type: 'conversation.stream', kind: 'block_end', conversationId: 1, taskId: 1, attempt: 1, blockType: 'thinking', usageOutput: 0, at: 1 },
    { type: 'conversation.stream', kind: 'response_end', conversationId: 1, taskId: 1, attempt: 1, stopReason: '', at: 1 },
  ]) {
    assert.equal(asConversationStreamEvent(invalid), undefined)
  }

  const validDelta = { type: 'conversation.stream', kind: 'delta', conversationId: 2, taskId: 9, attempt: 1, blockType: 'toolCall', chars: 12, cjkChars: 2, usageOutput: 30, at: 42 }
  assert.deepEqual(asConversationStreamEvent(validDelta), validDelta)

  assert.equal(DOC_WRITE_INTERVAL_MS, 120)
  const definition: PluginDefinition = createTokenSpeedPlugin()
  assert.equal(definition.id, TOKEN_SPEED_PLUGIN_ID)
  assert.equal(typeof definition.clientRoot, 'string')
})

// ---------------------------------------------------------------------------
// 2. 插件装配层（真 PluginHost + 事件替身）
// ---------------------------------------------------------------------------

class MemorySessionDocStore {
  store = new Map<string, string>()
  writes: string[] = []
  get(p: string, n: string, cid: number) { return this.store.get(`${p}\0${n}\0${cid}`) }
  put(p: string, n: string, cid: number, v: string) { this.store.set(`${p}\0${n}\0${cid}`, v); this.writes.push(`${p}:${n}:${cid}`) }
  delete(p: string, n: string, cid: number) { this.store.delete(`${p}\0${n}\0${cid}`) }
  deletePlugin(p: string) { for (const k of [...this.store.keys()]) if (k.startsWith(`${p}\0`)) this.store.delete(k) }
  listConversationIds(p: string, n: string) {
    const prefix = `${p}\0${n}\0`
    return [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((k) => Number(k.slice(prefix.length))).filter((id) => Number.isInteger(id) && id > 0)
  }
  async flush() {}
}

class EventBackend {
  readonly listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  readonly deletedConversations = new Set<number>()
  readonly sessionDocEvents: string[] = []
  readonly base: PluginHostBackend
  constructor() {
    this.base = {
      ...createPluginHostBackendFixture(),
      onEvent: (type: string, listener: (payload: unknown) => Promise<void> | void) => {
        const set = this.listeners.get(type) ?? new Set()
        this.listeners.set(type, set)
        set.add(listener)
        return () => set.delete(listener)
      },
      emitEvent: (type: string, payload: unknown) => {
        if (type === 'plugin.session_doc.updated' && payload && typeof payload === 'object') {
          const ev = (payload as { doc?: { pluginId?: unknown; name?: unknown; conversationId?: unknown; deleted?: unknown } }).doc
          if (ev && ev.deleted !== true && typeof ev.pluginId === 'string' && typeof ev.name === 'string' && typeof ev.conversationId === 'number') {
            this.sessionDocEvents.push(`${ev.pluginId}:${ev.name}:${ev.conversationId}`)
          }
        }
        if (type === 'plugin.changed') {
          for (const fn of [...(this.listeners.get(type) ?? [])]) void fn(payload)
        }
      },
      getConversation: (id) => {
        if (this.deletedConversations.has(id)) throw new HelmxError('not_found', `会话不存在：${id}`, 404)
        return makeConversationSummary({ id, status: 'working' })
      },
    }
  }
  async dispatch(type: string, payload: unknown): Promise<void> {
    for (const fn of [...(this.listeners.get(type) ?? [])]) await fn(payload)
  }
  async stream(...events: ConversationStreamEvent[]): Promise<void> {
    for (const ev of events) await this.dispatch('conversation.stream', ev)
  }
}

const convOf = (id: number, status: ConversationSummary['status']) => makeConversationSummary({ id, status })
const markerEvent = (conversationId: number, kind: 'pi.reset' | 'pi.compaction' | 'helmx.rewind') => ({
  type: 'conversation.entry', conversationId, entry: { id: '10', kind },
})

async function openPlugin(options?: { now?: () => number }) {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-token-speed-'))
  const backend = new EventBackend()
  const sessionDocs = new MemorySessionDocStore()
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend.base,
    docs: new MemoryDocStore(),
    config: new MemoryConfigStore(),
    sessionDocs: sessionDocs as never,
  })
  await host.register(createTokenSpeedPlugin(options), { enabled: true })
  return {
    host,
    backend,
    sessionDocs,
    docOf: (cid: number) => (host.getPublicSessionDoc(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, cid)?.value as TokenSpeedStatus | null | undefined) ?? null,
    writesOf: (cid: number) => backend.sessionDocEvents.filter((k) => k === `${TOKEN_SPEED_PLUGIN_ID}:${TOKEN_SPEED_DOC}:${cid}`).length,
    close: async () => {
      try { assert.equal(sessionDocs.writes.length, 0, 'durable: false 绝不写持久化会话文档存储') }
      finally { await host.dispose(); rmSync(dataDir, { recursive: true, force: true }) }
    },
  }
}

test('插件装配：原始流驱动 sessionDoc（节流/阶段切换/失败清零/终态对账）', async () => {
  const { backend, host, docOf, writesOf, close } = await openPlugin()
  try {
    // 首测立即写 + 节流 + 阶段变化立即写
    await backend.stream(reqStart(1, 0, 1, 1))
    assert.equal(docOf(1), null)
    await backend.stream(blkStart(1, 100, 'text', { conversationId: 1 }), chunk(1, 100, 'text', 400, { conversationId: 1 }))
    assert.deepEqual([docOf(1)!.phase, docOf(1)!.outputTokens, docOf(1)!.windowMs], ['decoding', 100, 1000])
    assert.ok(docOf(1)!.tps! > 0)

    const writesAfterFirst = writesOf(1)
    await backend.stream(chunk(1, 120, 'text', 40, { conversationId: 1 }), chunk(1, 140, 'text', 40, { conversationId: 1 }))
    assert.equal(writesOf(1), writesAfterFirst)

    await backend.stream(blkEnd(1, 160, 'text', { conversationId: 1 }), respEnd(1, 160, 'toolUse', { conversationId: 1, usageOutput: 120 }))
    assert.deepEqual([docOf(1)!.phase, docOf(1)!.outputTokens], ['tools', 120])
    assert.ok(docOf(1)!.tps! > 0)
    assert.equal(writesOf(1), writesAfterFirst + 1)

    // 失败尝试立即清零
    await backend.stream(reqStart(1, 0, 1, 2), blkStart(1, 100, 'text', { conversationId: 2 }), chunk(1, 100, 'text', 400, { conversationId: 2 }))
    assert.notEqual(docOf(2), null)
    await backend.stream(respEnd(1, 150, 'error', { conversationId: 2 }))
    assert.equal(docOf(2), null)

    // 终态对账：working 中间结算不产生终态，done 结算写 settled 并覆盖估算，新回合清零
    await backend.stream(reqStart(1, 0, 1, 3), blkStart(1, 100, 'text', { conversationId: 3 }), chunk(1, 100, 'text', 400, { conversationId: 3 }), chunk(1, 500, 'text', 1600, { conversationId: 3 }), blkEnd(1, 500, 'text', { conversationId: 3 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'working'), inputs: [], outcome: 'completed', settledAt: 600 })
    assert.equal(docOf(3)?.phase ?? 'decoding', 'decoding')

    await backend.stream(respEnd(1, 500, 'stop', { conversationId: 3, usageOutput: 600 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'completed', settledAt: 700 })
    assert.deepEqual([docOf(3)!.phase, docOf(3)!.outputTokens, docOf(3)!.source], ['settled', 600, 'provider'])
    approx(docOf(3)!.tps!, (600 / 400) * 1000)

    await backend.stream(reqStart(2, 800, 1, 3), blkStart(2, 900, 'text', { conversationId: 3 }), chunk(2, 900, 'text', 40, { conversationId: 3 }))
    assert.deepEqual([docOf(3)!.phase, docOf(3)!.outputTokens], ['decoding', 10])
  } finally {
    await close()
  }
})

test('插件装配：节流尾帧延迟补写；reset/turn_settled 取消待写定时器不回写幽灵文档', async () => {
  let fakeClock = 100
  const { backend, host, docOf, writesOf, close } = await openPlugin({ now: () => fakeClock })
  try {
    const cid = 11
    await backend.stream(reqStart(1, 100, 1, cid), blkStart(1, 120, 'text', { conversationId: cid }), chunk(1, 120, 'text', 400, { conversationId: cid }))
    const writesAfterFirst = writesOf(cid)
    fakeClock = 140
    await backend.stream(chunk(1, 140, 'text', 400, { conversationId: cid }))
    assert.equal(writesOf(cid), writesAfterFirst)
    assert.equal(docOf(cid)!.outputTokens, 100)
    fakeClock = 260
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(writesOf(cid), writesAfterFirst + 1)
    assert.equal(docOf(cid)!.outputTokens, 200)

    fakeClock = 280
    await backend.stream(chunk(1, 280, 'text', 400, { conversationId: cid }))
    await backend.dispatch('conversation.entry', markerEvent(cid, 'pi.reset'))
    assert.equal(docOf(cid), null)
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(docOf(cid), null)

    fakeClock = 500
    await backend.stream(reqStart(2, 500, 1, cid))
    fakeClock = 520
    await backend.stream(blkStart(2, 520, 'text', { conversationId: cid }), chunk(2, 520, 'text', 400, { conversationId: cid }))
    fakeClock = 540
    await backend.stream(chunk(2, 540, 'text', 400, { conversationId: cid }))
    await host.runHook('turn_settled', { conversation: convOf(cid, 'error'), inputs: [], outcome: 'failed', error: 'err', settledAt: 550 })
    assert.equal(docOf(cid), null)
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(docOf(cid), null)
  } finally {
    await close()
  }
})

test('插件装配：失效 marker、删除与停用清理、配置热更新（slidingWindowMs）与迟到帧 404 防护', async () => {
  const { host, backend, docOf, writesOf, sessionDocs, close } = await openPlugin()
  try {
    const cid = 3
    for (const kind of ['pi.compaction', 'helmx.rewind', 'pi.reset'] as const) {
      await backend.stream(reqStart(2, 500, 1, cid), blkStart(2, 600, 'text', { conversationId: cid }), chunk(2, 800, 'text', 400, { conversationId: cid }), respEnd(2, 800, 'stop', { conversationId: cid, usageOutput: 100 }))
      await host.runHook('turn_settled', { conversation: convOf(cid, 'done'), inputs: [], outcome: 'completed', settledAt: 900 })
      assert.equal(docOf(cid)!.phase, 'settled')
      await backend.dispatch('conversation.entry', markerEvent(cid, kind))
      assert.equal(docOf(cid), null, `${kind} 清空文档`)
      assert.equal(sessionDocs.get(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, cid), undefined)
    }

    // 配置热更新即时刷新 windowMs 并覆盖节流挂起帧
    const cidCfg = 19
    await backend.stream(reqStart(1, 0, 1, cidCfg), blkStart(1, 100, 'text', { conversationId: cidCfg }), chunk(1, 100, 'text', 400, { conversationId: cidCfg }))
    assert.equal(docOf(cidCfg)?.windowMs, 1000)
    await backend.stream(chunk(1, 140, 'text', 400, { conversationId: cidCfg }))
    assert.equal(docOf(cidCfg)?.outputTokens, 100)
    await host.setConfig(TOKEN_SPEED_PLUGIN_ID, { slidingWindowMs: 2500 })
    assert.deepEqual([docOf(cidCfg)?.windowMs, docOf(cidCfg)?.outputTokens], [2500, 200])
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(docOf(cidCfg)?.windowMs, 2500)

    // 会话删除后迟到帧遇 404 不写入不留定时器
    backend.deletedConversations.add(cidCfg)
    await backend.dispatch('conversation.deleted', { type: 'conversation.deleted', conversationId: cidCfg })
    assert.throws(() => docOf(cidCfg), (err: unknown) => err instanceof HelmxError && err.code === 'not_found')
    const writesBeforeLate = writesOf(cidCfg)
    await backend.stream(reqStart(2, 300, 1, cidCfg), chunk(2, 320, 'text', 400, { conversationId: cidCfg }))
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(writesOf(cidCfg), writesBeforeLate)

    // UI 槽位声明 + 停用/重启用
    const registry = (host as unknown as { uiRegistry: { getUiByPlugin(id: string): Array<{ spec: { target?: string } }> } }).uiRegistry
    assert.ok(registry.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((item) => item.spec.target === COMPOSER_STATUS_SLOT))

    await host.disable(TOKEN_SPEED_PLUGIN_ID)
    await backend.stream(reqStart(1, 0, 1, 4), blkStart(1, 100, 'text', { conversationId: 4 }), chunk(1, 100, 'text', 400, { conversationId: 4 }))
    assert.equal(writesOf(4), 0)
    assert.throws(() => docOf(4), (err: unknown) => err instanceof HelmxError && err.code === 'plugin_doc_not_found')

    await host.enable(TOKEN_SPEED_PLUGIN_ID)
    assert.equal(docOf(4), null)
    assert.ok(registry.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((item) => item.spec.target === COMPOSER_STATUS_SLOT))
  } finally {
    await close()
  }
})
