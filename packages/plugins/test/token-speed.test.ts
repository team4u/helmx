import { test } from 'vitest'
import assert from 'node:assert/strict'
import { type ConversationStreamEvent, type ConversationSummary, type PluginDefinition, COMPOSER_STATUS_SLOT, HelmxError } from '@helmx/protocol'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { createPluginHostBackendFixture } from '@helmx/kernel/testing'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createTokenSpeedPlugin } from '../src/token-speed.js'
import { MemoryConfigStore, MemoryDocStore, MemorySessionDocStore, cleanupDir, makeConversationSummary, makeTempDir } from './helpers/plugin-test-env.js'
import { DOC_WRITE_INTERVAL_MS, TOKEN_SPEED_DOC, TOKEN_SPEED_PLUGIN_ID, asConversationStreamEvent, type TokenSpeedStatus } from '../src/token-speed/contracts.js'
import { ConversationTokenSpeedTracker, SlidingWindow, estimateTokensOf } from '../src/token-speed/tracker.js'
import { tokenSpeedLabelOf } from '../src/token-speed/client/label.js'

const WINDOW = 1000, MIN_SPAN = 100, CONV = 1
const trackerOf = () => new ConversationTokenSpeedTracker({ windowMs: WINDOW, minSpanMs: MIN_SPAN })
const reqStart = (taskId: number, at: number, attempt = 1, conversationId = CONV): ConversationStreamEvent => ({ type: 'conversation.stream', kind: 'request_start', conversationId, taskId, attempt, at })
const blkStart = (taskId: number, at: number, blockType: 'text' | 'thinking' | 'toolCall', o?: { chars?: number; cjkChars?: number; usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'block_start', conversationId: o?.conversationId ?? CONV, taskId, attempt: o?.attempt ?? 1, blockType,
  ...(o?.chars !== undefined ? { chars: o.chars } : {}), ...(o?.cjkChars !== undefined ? { cjkChars: o.cjkChars } : {}), ...(o?.usageOutput !== undefined ? { usageOutput: o.usageOutput } : {}), at,
})
const chunk = (taskId: number, at: number, blockType: 'text' | 'thinking' | 'toolCall', chars: number, o?: { cjkChars?: number; usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'delta', conversationId: o?.conversationId ?? CONV, taskId, attempt: o?.attempt ?? 1, blockType, chars, cjkChars: o?.cjkChars ?? 0, ...(o?.usageOutput !== undefined ? { usageOutput: o.usageOutput } : {}), at,
})
const blkEnd = (taskId: number, at: number, blockType: 'text' | 'thinking' | 'toolCall', o?: { usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'block_end', conversationId: o?.conversationId ?? CONV, taskId, attempt: o?.attempt ?? 1, blockType, ...(o?.usageOutput !== undefined ? { usageOutput: o.usageOutput } : {}), at,
})
const respEnd = (taskId: number, at: number, stopReason: string, o?: { usageOutput?: number; attempt?: number; conversationId?: number }): ConversationStreamEvent => ({
  type: 'conversation.stream', kind: 'response_end', conversationId: o?.conversationId ?? CONV, taskId, attempt: o?.attempt ?? 1, stopReason, ...(o?.usageOutput !== undefined ? { usageOutput: o.usageOutput } : {}), at,
})
const feed = (t: ConversationTokenSpeedTracker, evs: ConversationStreamEvent[]) => { for (const ev of evs) t.observeStream(ev) }
const approx = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≈ ${b}`)

test('SlidingWindow、estimateTokensOf、状态机全景与展示/事件守卫', () => {
  const win = new SlidingWindow(WINDOW, MIN_SPAN)
  for (let i = 0; i < 5; i += 1) win.record(i * 100, 100, 1)
  approx(win.getTps(500), 1000); assert.equal(win.getTps(2000), 0)
  const single = new SlidingWindow(WINDOW, MIN_SPAN); single.record(1000, 100, 1); approx(single.getTps(1000), 1000)
  const stall = new SlidingWindow(WINDOW, MIN_SPAN); stall.record(0, 20, 1); stall.record(4_000, 500, 1); approx(stall.getTps(4_000), 125)
  const silent = new SlidingWindow(WINDOW, MIN_SPAN); silent.markAnchor(100, 1); assert.equal(silent.getTps(100), 0); silent.record(5_100, 250, 1); approx(silent.getTps(5_100), 50)
  const cross = new SlidingWindow(WINDOW, MIN_SPAN); cross.record(0, 20, 1); cross.record(4_000, 500, 2); approx(cross.getTps(4_000), 5000)
  const big = new SlidingWindow(WINDOW, MIN_SPAN); for (let i = 0; i < 6000; i += 1) big.record(i, 1, 1); assert.ok(big.getTps(6000) > 0); big.reset(); assert.equal(big.getTps(6000), 0)
  const expand = new SlidingWindow(1000, MIN_SPAN); expand.record(100, 100, 1); expand.record(600, 100, 1); expand.record(1200, 100, 1); approx(expand.getTps(1200), 200_000 / 600); expand.setWindowMs(2000); approx(expand.getTps(1200), 300_000 / 1100)
  for (const [c, cjk, exp] of [[0, undefined, 0], [1, 0, 1], [400, 0, 100], [401, 0, 101], [100, 100, 70], [20, 10, Math.ceil(10 * 0.7 + 10 * 0.25)]] as const) assert.equal(estimateTokensOf(c, cjk), exp)

  // State machine: short reply, tool pause, silent thinking, provider usage, mid-stream, buffered end_to_end, 1-token
  const shortT = trackerOf()
  feed(shortT, [reqStart(1, 1000), blkStart(1, 1180, 'text'), chunk(1, 1180, 'text', 20), chunk(1, 1210, 'text', 20), chunk(1, 1240, 'text', 20), blkEnd(1, 1240, 'text')])
  const sl = shortT.liveStatus(1240)!; assert.deepEqual([sl.phase, sl.ttftMs, sl.outputTokens, sl.decodeMs, sl.source], ['decoding', 180, 15, 60, 'estimate']); approx(sl.tps!, 150)
  shortT.observeStream(respEnd(1, 1240, 'stop', { usageOutput: 18 }))
  const ss = shortT.settle(1250)!; assert.deepEqual([ss.phase, ss.basis, ss.outputTokens, ss.decodeMs, ss.source], ['settled', 'decode', 18, 60, 'provider']); approx(ss.tps!, 300)

  const toolT = trackerOf()
  feed(toolT, [reqStart(1, 0), blkStart(1, 100, 'toolCall', { chars: 4 }), chunk(1, 140, 'toolCall', 40), chunk(1, 180, 'toolCall', 36), blkEnd(1, 180, 'toolCall'), respEnd(1, 180, 'toolUse', { usageOutput: 24 })])
  const dt = toolT.liveStatus(5_000)!; assert.deepEqual([dt.phase, dt.decodeMs, dt.outputTokens], ['tools', 80, 24]); approx(dt.tps!, 300)
  toolT.observeStream(reqStart(2, 5_100)); approx(toolT.liveStatus(5_150)!.tps!, 300)
  feed(toolT, [blkStart(2, 5_200, 'text'), chunk(2, 5_200, 'text', 200), chunk(2, 5_400, 'text', 200), blkEnd(2, 5_400, 'text'), respEnd(2, 5_400, 'stop', { usageOutput: 100 })])
  const ts = toolT.settle(5_450)!; assert.deepEqual([ts.basis, ts.decodeMs, ts.outputTokens, ts.ttftMs], ['decode', 280, 124, 100]); approx(ts.tps!, (124 / 280) * 1000)

  const silT = trackerOf()
  feed(silT, [reqStart(1, 0), blkStart(1, 100, 'thinking'), blkEnd(1, 5_100, 'thinking', { usageOutput: 250 })])
  assert.deepEqual([silT.liveStatus(5_100)!.phase, silT.liveStatus(5_100)!.decodeMs, silT.liveStatus(5_100)!.outputTokens], ['decoding', 5_000, 250]); approx(silT.liveStatus(5_100)!.tps!, 50)
  feed(silT, [blkStart(1, 5_100, 'text'), chunk(1, 5_300, 'text', 80), blkEnd(1, 5_300, 'text'), respEnd(1, 5_300, 'stop', { usageOutput: 270 })])
  assert.deepEqual([silT.settle(5_310)!.decodeMs, silT.settle(5_310)!.outputTokens], [5_200, 270]); approx(silT.settle(5_310)!.tps!, (270 / 5_200) * 1000)

  const fauxT = trackerOf(); feed(fauxT, [reqStart(1, 0), blkStart(1, 100, 'text', { usageOutput: 120 }), chunk(1, 200, 'text', 240, { usageOutput: 120 }), chunk(1, 300, 'text', 240, { usageOutput: 120 })])
  assert.deepEqual([fauxT.liveStatus(300)!.outputTokens, fauxT.liveStatus(300)!.source], [120, 'provider'])
  const mixT = trackerOf(); feed(mixT, [reqStart(1, 0), blkStart(1, 100, 'text', { usageOutput: 50 }), chunk(1, 200, 'text', 400, { usageOutput: 50 })])
  assert.deepEqual([mixT.liveStatus(200)!.outputTokens, mixT.liveStatus(200)!.source], [100, 'mixed'])
  mixT.observeStream(respEnd(1, 200, 'stop', { usageOutput: 130 }))
  assert.deepEqual([mixT.settle(210)!.outputTokens, mixT.settle(210)!.source], [130, 'provider'])

  const midT = trackerOf(); midT.observeStream(chunk(7, 100, 'text', 40, { usageOutput: 5_000 }))
  assert.deepEqual([midT.liveStatus(100)!.outputTokens, midT.liveStatus(100)!.ttftMs], [10, undefined])
  midT.observeStream(chunk(7, 200, 'text', 40, { usageOutput: 5_020 })); assert.equal(midT.liveStatus(200)!.outputTokens, 30)
  midT.observeStream(respEnd(7, 200, 'stop', { usageOutput: 5_020 })); assert.deepEqual([midT.settle(210)!.outputTokens, midT.settle(210)!.tps], [5_020, undefined])

  const bufT = trackerOf(); feed(bufT, [reqStart(1, 0), blkStart(1, 500, 'toolCall', { chars: 4 }), chunk(1, 500, 'toolCall', 60), blkEnd(1, 500, 'toolCall'), respEnd(1, 500, 'toolUse', { usageOutput: 25 })])
  assert.deepEqual([bufT.liveStatus(500)!.phase, bufT.liveStatus(500)!.basis, bufT.liveStatus(500)!.decodeMs], ['tools', 'end_to_end', 500]); approx(bufT.liveStatus(500)!.tps!, 50)
  assert.equal(bufT.settle(600)!.basis, 'end_to_end'); approx(bufT.settle(600)!.tps!, 50)
  feed(bufT, [reqStart(2, 1000), blkStart(2, 1100, 'text'), chunk(2, 1300, 'text', 200), blkEnd(2, 1300, 'text'), respEnd(2, 1300, 'stop', { usageOutput: 80 })])
  const mt = bufT.settle(1310)!; assert.deepEqual([mt.basis, mt.outputTokens, mt.decodeMs], ['decode', 105, 200]); approx(mt.tps!, 400)

  const oneT = trackerOf(); feed(oneT, [reqStart(1, 0), blkStart(1, 150, 'text'), chunk(1, 150, 'text', 1), blkEnd(1, 150, 'text'), respEnd(1, 150, 'stop', { usageOutput: 1 })])
  assert.deepEqual([oneT.settle(160)!.outputTokens, oneT.settle(160)!.tps], [1, undefined])
  oneT.resetChain(); assert.deepEqual([oneT.liveStatus(200), oneT.settle(200)], [undefined, undefined])

  // Label formatting & event guard
  const base = { outputTokens: 500, decodeMs: 4_000, source: 'mixed', windowMs: 1000 }
  assert.deepEqual([tokenSpeedLabelOf({ ...base, phase: 'tools' }), tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 0 }), tokenSpeedLabelOf({ ...base, phase: 'settled', tps: Number.NaN }), tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 0.3 })?.text], [null, null, null, '1 t/s'])
  const live = tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 52.35, ttftMs: 180 })!
  assert.ok(live.text === '52 t/s' && /Live decode 52 tok\/s.*1\.0s sliding-window rate.*CJK-aware char estimate.*TTFT 180ms\)$/.test(live.title) && !/first observed by the plugin|throttled-frame approximation/.test(live.title))
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'tools', tps: 52.35, ttftMs: 180 })!.title, /Timer paused during tools · latest decode 52 tok\/s/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'settled', tps: 125 })!.title, /Last turn decode 125 tok\/s \(settled total 500 tok, net decode time 4\.0s/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'settled', basis: 'end_to_end', tps: 50 }, 'en')!.title, /buffered single-chunk response: 500 tok over 4\.0s end-to-end incl\. request latency/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'settled', basis: 'end_to_end', tps: 50, ttftMs: 500 }, 'zh-CN')!.title, /整包响应：500 tok \/ 端到端 4\.0s，含请求等待.*首字延迟 500ms/)
  assert.match(tokenSpeedLabelOf({ ...base, phase: 'decoding', source: 'provider', tps: 52.35 }, 'zh-CN')!.title, /实时解码 52 tok\/s（1\.0s 滑动窗口速率，口径 供应商 usage；不含首字延迟与工具执行；已生成 500 tok \/ 解码 4\.0s）$/)

  for (const bad of [null, { type: 'conversation.live' }, { type: 'conversation.stream', kind: 'request_start', conversationId: 0, taskId: 1, attempt: 1, at: 1 }, { type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: -1 }, { type: 'conversation.stream', kind: 'block_start', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', cjkChars: 1, at: 1 }, { type: 'conversation.stream', kind: 'delta', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', chars: 2, cjkChars: 3, at: 1 }, { type: 'conversation.stream', kind: 'block_end', conversationId: 1, taskId: 1, attempt: 1, blockType: 'thinking', usageOutput: 0, at: 1 }, { type: 'conversation.stream', kind: 'response_end', conversationId: 1, taskId: 1, attempt: 1, stopReason: '', at: 1 }]) {
    assert.equal(asConversationStreamEvent(bad), undefined)
  }
  const validDelta = { type: 'conversation.stream', kind: 'delta', conversationId: 2, taskId: 9, attempt: 1, blockType: 'toolCall', chars: 12, cjkChars: 2, usageOutput: 30, at: 42 }
  assert.deepEqual(asConversationStreamEvent(validDelta), validDelta)
  const def: PluginDefinition = createTokenSpeedPlugin()
  assert.deepEqual([DOC_WRITE_INTERVAL_MS, def.id, typeof def.clientRoot], [120, TOKEN_SPEED_PLUGIN_ID, 'string'])
})

async function openPlugin(options?: { now?: () => number }) {
  const dataDir = await makeTempDir('helmx-token-speed-')
  const listeners = new Map<string, Set<(p: unknown) => unknown>>(), deleted = new Set<number>(), events: string[] = []
  const sessionDocs = new MemorySessionDocStore()
  const base: PluginHostBackend = {
    ...createPluginHostBackendFixture(),
    onEvent: (t: string, fn: (p: unknown) => Promise<void> | void) => { const s = listeners.get(t) ?? new Set(); listeners.set(t, s); s.add(fn); return () => s.delete(fn) },
    emitEvent: (t: string, p: unknown) => {
      if (t === 'plugin.session_doc.updated' && p && typeof p === 'object') {
        const d = (p as { doc?: { pluginId?: unknown; name?: unknown; conversationId?: unknown; deleted?: unknown } }).doc
        if (d && d.deleted !== true && typeof d.pluginId === 'string' && typeof d.name === 'string' && typeof d.conversationId === 'number') events.push(`${d.pluginId}:${d.name}:${d.conversationId}`)
      }
      if (t === 'plugin.changed') for (const fn of [...(listeners.get(t) ?? [])]) void fn(p)
    },
    getConversation: (id) => { if (deleted.has(id)) throw new HelmxError('not_found', `conv ${id}`, 404); return makeConversationSummary({ id, status: 'working' }) },
  }
  const host = new PluginHost({ buildProvider: createPluginBuildProvider(), dataDir, host: base, docs: new MemoryDocStore(), config: new MemoryConfigStore(), sessionDocs })
  await host.register(createTokenSpeedPlugin(options), { enabled: true })
  const dispatch = async (t: string, p: unknown) => { for (const fn of [...(listeners.get(t) ?? [])]) await fn(p) }
  return {
    host, deleted, sessionDocs, dispatch,
    stream: async (...evs: ConversationStreamEvent[]) => { for (const ev of evs) await dispatch('conversation.stream', ev) },
    docOf: (cid: number) => (host.getPublicSessionDoc(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, cid)?.value as TokenSpeedStatus | null | undefined) ?? null,
    writesOf: (cid: number) => events.filter((k) => k === `${TOKEN_SPEED_PLUGIN_ID}:${TOKEN_SPEED_DOC}:${cid}`).length,
    close: async () => { try { assert.equal(sessionDocs.writes.length, 0) } finally { await host.dispose(); await cleanupDir(dataDir) } },
  }
}

const convOf = (id: number, status: ConversationSummary['status']) => makeConversationSummary({ id, status })
const markerEvent = (conversationId: number, kind: 'pi.reset' | 'pi.compaction' | 'helmx.rewind') => ({ type: 'conversation.entry', conversationId, entry: { id: '10', kind } })

test('插件装配：节流/尾帧补写/取消定时器、终态对账、失效 marker、热更新、删除 404 防护与停用/重启用', async () => {
  const { host, deleted, sessionDocs, dispatch, stream, docOf, writesOf, close } = await openPlugin()
  try {
    await stream(reqStart(1, 0, 1, 1))
    assert.equal(docOf(1), null)
    await stream(blkStart(1, 100, 'text', { conversationId: 1 }), chunk(1, 100, 'text', 400, { conversationId: 1 }))
    assert.deepEqual([docOf(1)!.phase, docOf(1)!.outputTokens, docOf(1)!.windowMs, docOf(1)!.tps! > 0], ['decoding', 100, 1000, true])
    const w1 = writesOf(1)
    await stream(chunk(1, 120, 'text', 40, { conversationId: 1 }), chunk(1, 140, 'text', 40, { conversationId: 1 }))
    assert.equal(writesOf(1), w1)
    await stream(blkEnd(1, 160, 'text', { conversationId: 1 }), respEnd(1, 160, 'toolUse', { conversationId: 1, usageOutput: 120 }))
    assert.deepEqual([docOf(1)!.phase, docOf(1)!.outputTokens, docOf(1)!.tps! > 0, writesOf(1)], ['tools', 120, true, w1 + 1])

    await stream(reqStart(1, 0, 1, 2), blkStart(1, 100, 'text', { conversationId: 2 }), chunk(1, 100, 'text', 400, { conversationId: 2 }))
    assert.notEqual(docOf(2), null)
    await stream(respEnd(1, 150, 'error', { conversationId: 2 }))
    assert.equal(docOf(2), null)

    await stream(reqStart(1, 0, 1, 3), blkStart(1, 100, 'text', { conversationId: 3 }), chunk(1, 100, 'text', 400, { conversationId: 3 }), chunk(1, 500, 'text', 1600, { conversationId: 3 }), blkEnd(1, 500, 'text', { conversationId: 3 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'working'), inputs: [], outcome: 'completed', settledAt: 600 })
    assert.equal(docOf(3)?.phase ?? 'decoding', 'decoding')
    await stream(respEnd(1, 500, 'stop', { conversationId: 3, usageOutput: 600 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'completed', settledAt: 700 })
    assert.deepEqual([docOf(3)!.phase, docOf(3)!.outputTokens, docOf(3)!.source], ['settled', 600, 'provider'])
    approx(docOf(3)!.tps!, 1500)
    await stream(reqStart(2, 800, 1, 3), blkStart(2, 900, 'text', { conversationId: 3 }), chunk(2, 900, 'text', 40, { conversationId: 3 }))
    assert.deepEqual([docOf(3)!.phase, docOf(3)!.outputTokens], ['decoding', 10])

    for (const kind of ['pi.compaction', 'helmx.rewind', 'pi.reset'] as const) {
      await stream(reqStart(2, 500, 1, 3), blkStart(2, 600, 'text', { conversationId: 3 }), chunk(2, 800, 'text', 400, { conversationId: 3 }), respEnd(2, 800, 'stop', { conversationId: 3, usageOutput: 100 }))
      await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'completed', settledAt: 900 })
      assert.equal(docOf(3)!.phase, 'settled')
      await dispatch('conversation.entry', markerEvent(3, kind))
      assert.deepEqual([docOf(3), sessionDocs.get(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, 3)], [null, undefined])
    }

    await stream(reqStart(1, 0, 1, 19), blkStart(1, 100, 'text', { conversationId: 19 }), chunk(1, 100, 'text', 400, { conversationId: 19 }))
    assert.equal(docOf(19)?.windowMs, 1000)
    await stream(chunk(1, 140, 'text', 400, { conversationId: 19 }))
    assert.equal(docOf(19)?.outputTokens, 100)
    await host.setConfig(TOKEN_SPEED_PLUGIN_ID, { slidingWindowMs: 2500 })
    assert.deepEqual([docOf(19)?.windowMs, docOf(19)?.outputTokens], [2500, 200])
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(docOf(19)?.windowMs, 2500)

    deleted.add(19)
    await dispatch('conversation.deleted', { type: 'conversation.deleted', conversationId: 19 })
    assert.throws(() => docOf(19), (e: unknown) => e instanceof HelmxError && e.code === 'not_found')
    const wLate = writesOf(19)
    await stream(reqStart(2, 300, 1, 19), chunk(2, 320, 'text', 400, { conversationId: 19 }))
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(writesOf(19), wLate)

    const reg = (host as unknown as { uiRegistry: { getUiByPlugin(id: string): Array<{ spec: { target?: string } }> } }).uiRegistry
    assert.ok(reg.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((i) => i.spec.target === COMPOSER_STATUS_SLOT))
    await host.disable(TOKEN_SPEED_PLUGIN_ID)
    await stream(reqStart(1, 0, 1, 4), blkStart(1, 100, 'text', { conversationId: 4 }), chunk(1, 100, 'text', 400, { conversationId: 4 }))
    assert.equal(writesOf(4), 0)
    assert.throws(() => docOf(4), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_doc_not_found')
    await host.enable(TOKEN_SPEED_PLUGIN_ID)
    assert.equal(docOf(4), null)
    assert.ok(reg.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((i) => i.spec.target === COMPOSER_STATUS_SLOT))
  } finally { await close() }

  // Trailing-edge flush & timer cancellation on pi.reset / failed turn_settled
  let clk = 100
  const p2 = await openPlugin({ now: () => clk })
  try {
    const cid = 11
    await p2.stream(reqStart(1, 100, 1, cid), blkStart(1, 120, 'text', { conversationId: cid }), chunk(1, 120, 'text', 400, { conversationId: cid }))
    const w0 = p2.writesOf(cid)
    clk = 140; await p2.stream(chunk(1, 140, 'text', 400, { conversationId: cid }))
    assert.deepEqual([p2.writesOf(cid), p2.docOf(cid)!.outputTokens], [w0, 100])
    clk = 260; await new Promise((r) => setTimeout(r, 160))
    assert.deepEqual([p2.writesOf(cid), p2.docOf(cid)!.outputTokens], [w0 + 1, 200])

    clk = 280; await p2.stream(chunk(1, 280, 'text', 400, { conversationId: cid }))
    await p2.dispatch('conversation.entry', markerEvent(cid, 'pi.reset'))
    assert.equal(p2.docOf(cid), null)
    await new Promise((r) => setTimeout(r, 160)); assert.equal(p2.docOf(cid), null)

    clk = 500; await p2.stream(reqStart(2, 500, 1, cid))
    clk = 520; await p2.stream(blkStart(2, 520, 'text', { conversationId: cid }), chunk(2, 520, 'text', 400, { conversationId: cid }))
    clk = 540; await p2.stream(chunk(2, 540, 'text', 400, { conversationId: cid }))
    await p2.host.runHook('turn_settled', { conversation: convOf(cid, 'error'), inputs: [], outcome: 'failed', error: 'err', settledAt: 550 })
    assert.equal(p2.docOf(cid), null)
    await new Promise((r) => setTimeout(r, 160)); assert.equal(p2.docOf(cid), null)
  } finally { await p2.close() }
})
