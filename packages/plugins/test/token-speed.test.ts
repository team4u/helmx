import { test, vi, type TestContext } from 'vitest'
import assert from 'node:assert/strict'
import { type ConversationStreamEvent, type ConversationSummary, type PluginDefinition, COMPOSER_STATUS_SLOT, HelmxError } from '@helmx/protocol'
import { createTokenSpeedPlugin } from '../src/token-speed.js'
import { makeConversationSummary, openPluginHostHarness } from './helpers/plugin-test-env.js'
import { DOC_WRITE_INTERVAL_MS, TOKEN_SPEED_DOC, TOKEN_SPEED_PLUGIN_ID, asConversationStreamEvent, type TokenSpeedStatus } from '../src/token-speed/contracts.js'
import { type ConversationTokenSpeedTracker, SlidingWindow, estimateTokensOf } from '../src/token-speed/tracker.js'
import { tokenSpeedLabelOf } from '../src/token-speed/client/label.js'

import { WINDOW, MIN_SPAN, trackerOf, reqStart, blkStart, chunk, blkEnd, respEnd } from './helpers/token-speed-events.js'

const feed = (t: ConversationTokenSpeedTracker, evs: ConversationStreamEvent[]) => { for (const ev of evs) t.observeStream(ev) }
const approx = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≈ ${b}`)

test('SlidingWindow、estimateTokensOf、状态机全景与展示/事件守卫', () => {
  const win = new SlidingWindow(WINDOW, MIN_SPAN)
  for (let i = 0; i < 5; i += 1) win.record(i * 100, 100, 'estimate')
  assert.deepEqual(win.sample(500), { tokens: 400, ms: 400, source: 'estimate' })
  assert.equal(win.sample(2000), undefined)
  const stall = new SlidingWindow(WINDOW, MIN_SPAN)
  stall.record(0, 20, 'estimate'); stall.record(4_000, 500, 'provider')
  assert.equal(stall.sample(4_000), undefined)
  const big = new SlidingWindow(WINDOW, MIN_SPAN)
  for (let i = 0; i < 6000; i += 1) big.record(i, 1, 'estimate')
  assert.ok(big.sample(6000)); big.reset(); assert.equal(big.sample(6000), undefined)
  const expand = new SlidingWindow(WINDOW, MIN_SPAN)
  expand.record(100, 100, 'estimate'); expand.record(600, 100, 'estimate'); expand.record(1200, 100, 'provider')
  assert.deepEqual(expand.sample(1200), { tokens: 100, ms: 600, source: 'provider' })
  expand.setWindowMs(2000)
  assert.deepEqual(expand.sample(1200), { tokens: 200, ms: 1100, source: 'mixed' })
  for (const [c, cjk, exp] of [[0, undefined, 0], [1, 0, 1], [400, 0, 100], [401, 0, 101], [100, 100, 70], [20, 10, Math.ceil(10 * 0.7 + 10 * 0.25)]] as const) assert.equal(estimateTokensOf(c, cjk), exp)

  // State machine: short reply, tool pause, silent thinking, provider usage, mid-stream, buffered end_to_end, 1-token
  const shortT = trackerOf()
  feed(shortT, [reqStart(1, 1000), blkStart(1, 1180, 'text'), chunk(1, 1180, 'text', 20), chunk(1, 1210, 'text', 20), chunk(1, 1240, 'text', 20), blkEnd(1, 1240, 'text')])
  const sl = shortT.liveStatus(1240)!; assert.deepEqual([sl.phase, sl.ttftMs, sl.outputTokens, sl.rate, sl.source], ['decoding', 180, 15, undefined, 'estimate'])
  shortT.observeStream(respEnd(1, 1240, 'stop', { usageOutput: 18 }))
  const ss = shortT.settle(1250)!; assert.deepEqual([ss.phase, ss.rate?.basis, ss.outputTokens, ss.rate?.ms, ss.source], ['settled', 'decode', 18, 60, 'provider']); approx(ss.rate!.tps, 300)

  const toolT = trackerOf()
  feed(toolT, [reqStart(1, 0), blkStart(1, 100, 'toolCall', { chars: 4 }), chunk(1, 140, 'toolCall', 40), chunk(1, 180, 'toolCall', 36), blkEnd(1, 180, 'toolCall'), respEnd(1, 180, 'toolUse', { usageOutput: 24 })])
  const dt = toolT.liveStatus(5_000)!; assert.deepEqual([dt.phase, dt.rate?.ms, dt.outputTokens], ['tools', 80, 24]); approx(dt.rate!.tps, 300)
  toolT.observeStream(reqStart(2, 5_100)); assert.equal(toolT.liveStatus(5_150)!.rate, undefined)
  feed(toolT, [blkStart(2, 5_200, 'text'), chunk(2, 5_200, 'text', 200), chunk(2, 5_400, 'text', 200), blkEnd(2, 5_400, 'text'), respEnd(2, 5_400, 'stop', { usageOutput: 100 })])
  const ts = toolT.settle(5_450)!; assert.deepEqual([ts.rate?.basis, ts.rate?.ms, ts.outputTokens, ts.ttftMs], ['decode', 280, 124, 100]); approx(ts.rate!.tps, (124 / 280) * 1000)

  const silT = trackerOf()
  feed(silT, [reqStart(1, 0), blkStart(1, 100, 'thinking'), blkEnd(1, 5_100, 'thinking', { usageOutput: 250 })])
  assert.deepEqual([silT.liveStatus(5_100)!.phase, silT.liveStatus(5_100)!.rate, silT.liveStatus(5_100)!.outputTokens], ['decoding', undefined, 250])
  feed(silT, [blkStart(1, 5_100, 'text'), chunk(1, 5_100, 'text', 40), chunk(1, 5_300, 'text', 40), blkEnd(1, 5_300, 'text'), respEnd(1, 5_300, 'stop', { usageOutput: 270 })])
  assert.deepEqual([silT.settle(5_310)!.rate?.ms, silT.settle(5_310)!.outputTokens], [5_200, 270]); approx(silT.settle(5_310)!.rate!.tps, (270 / 5_200) * 1000)

  const fauxT = trackerOf(); feed(fauxT, [reqStart(1, 0), blkStart(1, 100, 'text', { usageOutput: 120 }), chunk(1, 200, 'text', 240, { usageOutput: 120 }), chunk(1, 300, 'text', 240, { usageOutput: 120 })])
  assert.deepEqual([fauxT.liveStatus(300)!.outputTokens, fauxT.liveStatus(300)!.source], [120, 'provider'])
  const mixT = trackerOf(); feed(mixT, [reqStart(1, 0), blkStart(1, 100, 'text', { usageOutput: 50 }), chunk(1, 200, 'text', 400, { usageOutput: 50 })])
  assert.deepEqual([mixT.liveStatus(200)!.outputTokens, mixT.liveStatus(200)!.source], [100, 'mixed'])
  mixT.observeStream(respEnd(1, 200, 'stop', { usageOutput: 130 }))
  assert.deepEqual([mixT.settle(210)!.outputTokens, mixT.settle(210)!.source], [130, 'provider'])

  const midT = trackerOf(); midT.observeStream(chunk(7, 100, 'text', 40, { usageOutput: 5_000 }))
  assert.deepEqual([midT.liveStatus(100)!.outputTokens, midT.liveStatus(100)!.ttftMs], [10, undefined])
  midT.observeStream(chunk(7, 200, 'text', 40, { usageOutput: 5_020 })); assert.equal(midT.liveStatus(200)!.outputTokens, 30)
  midT.observeStream(respEnd(7, 200, 'stop', { usageOutput: 5_020 })); assert.deepEqual([midT.settle(210)!.outputTokens, midT.settle(210)!.rate], [5_020, undefined])

  const bufT = trackerOf(); feed(bufT, [reqStart(1, 0), blkStart(1, 500, 'toolCall', { chars: 4 }), chunk(1, 500, 'toolCall', 60), blkEnd(1, 500, 'toolCall'), respEnd(1, 500, 'toolUse', { usageOutput: 25 })])
  assert.deepEqual([bufT.liveStatus(500)!.phase, bufT.liveStatus(500)!.rate?.basis, bufT.liveStatus(500)!.rate?.ms], ['tools', 'end_to_end', 500]); approx(bufT.liveStatus(500)!.rate!.tps, 50)
  assert.equal(bufT.settle(600)!.rate?.basis, 'end_to_end'); approx(bufT.settle(600)!.rate!.tps, 50)
  feed(bufT, [reqStart(2, 1000), blkStart(2, 1100, 'text'), chunk(2, 1100, 'text', 120), chunk(2, 1300, 'text', 200), blkEnd(2, 1300, 'text'), respEnd(2, 1300, 'stop', { usageOutput: 80 })])
  const mt = bufT.settle(1310)!; assert.deepEqual([mt.rate?.basis, mt.outputTokens, mt.rate?.ms], ['decode', 105, 200]); approx(mt.rate!.tps, 400)

  const oneT = trackerOf(); feed(oneT, [reqStart(1, 0), blkStart(1, 150, 'text'), chunk(1, 150, 'text', 1), blkEnd(1, 150, 'text'), respEnd(1, 150, 'stop', { usageOutput: 1 })])
  assert.deepEqual([oneT.settle(160)!.outputTokens, oneT.settle(160)!.rate], [1, undefined])

  const base: TokenSpeedStatus = { phase: 'decoding', outputTokens: 500, source: 'mixed', windowMs: 1000, updatedAt: 0 }
  assert.deepEqual(tokenSpeedLabelOf(base), { text: '— t/s', title: 'Waiting for enough output to measure speed' })
  const rate = { tps: 125, tokens: 100, ms: 800, source: 'provider', basis: 'decode', excludesUnobservedReasoning: true } as const
  assert.deepEqual(tokenSpeedLabelOf({ ...base, phase: 'settled', rate }, 'zh-CN'), {
    text: '125 t/s', title: '最近回合解码 125 tok/s（100 token / 800 ms · 供应商 usage · 扣除未能计时的推理 token · 累计输出 500 token）',
  })

  const frame = reqStart(1, 1)
  for (const bad of [
    null, { type: 'conversation.live' }, { ...frame, conversationId: 0 }, { ...frame, at: -1 },
    blkStart(1, 1, 'text', { cjkChars: 1 }), chunk(1, 1, 'text', 2, { cjkChars: 3 }),
    blkEnd(1, 1, 'thinking', { usageOutput: 0 }), respEnd(1, 1, ''),
    respEnd(1, 1, 'stop', { usageOutput: 10, usageReasoning: 11 }),
  ]) {
    assert.equal(asConversationStreamEvent(bad), undefined)
  }
  const validDelta = { type: 'conversation.stream', kind: 'delta', conversationId: 2, taskId: 9, attempt: 1, blockType: 'toolCall', chars: 12, cjkChars: 2, usageOutput: 30, at: 42 }
  assert.deepEqual(asConversationStreamEvent(validDelta), validDelta)
  const def: PluginDefinition = createTokenSpeedPlugin()
  assert.deepEqual([DOC_WRITE_INTERVAL_MS, def.id, typeof def.clientRoot], [120, TOKEN_SPEED_PLUGIN_ID, 'string'])
})

async function openPlugin(t: TestContext, now?: () => number) {
  const deleted = new Set<number>()
  const { host, sessionDocs, dispatchEvent: dispatch, emittedEvents, backend } = await openPluginHostHarness(t, {
    prefix: 'helmx-token-speed-', plugins: [createTokenSpeedPlugin({ now })],
    backend: { getConversation(id) {
      if (deleted.has(id)) throw new HelmxError('not_found', `conv ${id}`, 404)
      return makeConversationSummary({ id, status: 'working' })
    } },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => { vi.useRealTimers() })
  const emit = backend.emitEvent
  backend.emitEvent = (type: string, payload: unknown) => {
    emit(type, payload)
    if (type === 'plugin.changed') void dispatch(type, payload)
  }
  const stream = async (...events: ConversationStreamEvent[]) => {
    for (const event of events) await dispatch('conversation.stream', event)
  }
  return {
    host, deleted, sessionDocs, dispatch, stream,
    start: (conversationId: number) => stream(reqStart(1, 0, 1, conversationId), blkStart(1, 100, 'text', { conversationId }), chunk(1, 100, 'text', 400, { conversationId })),
    docOf: (cid: number) => host.getPublicSessionDoc(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, cid).value as TokenSpeedStatus | null,
    writesOf: (cid: number) => emittedEvents.filter(({ type, payload }) => {
      const doc = (payload as { doc?: { pluginId: string; name: string; conversationId: number; deleted?: boolean } })?.doc
      return type === 'plugin.session_doc.updated' && doc?.pluginId === TOKEN_SPEED_PLUGIN_ID && doc.name === TOKEN_SPEED_DOC && doc.conversationId === cid && doc.deleted !== true
    }).length,
  }
}

const convOf = (id: number, status: ConversationSummary['status']) => makeConversationSummary({ id, status })
const markerEvent = (conversationId: number, kind: 'pi.reset' | 'pi.compaction' | 'helmx.rewind') => ({ type: 'conversation.entry', conversationId, entry: { id: 10, kind } })

test('插件装配：节流/尾帧补写/取消定时器、终态对账、失效 marker、热更新、删除 404 防护与停用/重启用', async t => {
  const { host, deleted, sessionDocs, dispatch, stream, docOf, writesOf, start } = await openPlugin(t)
  try {
    await stream(reqStart(1, 0, 1, 1))
    assert.deepEqual([docOf(1)?.phase, docOf(1)?.outputTokens, docOf(1)?.rate], ['decoding', 0, undefined])
    await stream(blkStart(1, 100, 'text', { conversationId: 1 }), chunk(1, 100, 'text', 400, { conversationId: 1 }))
    assert.deepEqual([docOf(1)!.phase, docOf(1)!.outputTokens, docOf(1)!.windowMs, docOf(1)!.rate], ['decoding', 100, 1000, undefined])
    const w1 = writesOf(1)
    await stream(chunk(1, 120, 'text', 40, { conversationId: 1 }), chunk(1, 140, 'text', 40, { conversationId: 1 }))
    assert.equal(writesOf(1), w1)
    await stream(blkEnd(1, 160, 'text', { conversationId: 1 }), respEnd(1, 160, 'toolUse', { conversationId: 1, usageOutput: 120 }))
    assert.deepEqual([docOf(1)!.phase, docOf(1)!.outputTokens, docOf(1)!.rate!.tps > 0, writesOf(1)], ['tools', 120, true, w1 + 1])

    await stream(reqStart(2, 180, 1, 1))
    assert.deepEqual([docOf(1)?.phase, docOf(1)?.outputTokens, docOf(1)?.rate, docOf(1)?.previousRate?.tps], ['decoding', 120, undefined, 3000])

    await start(2)
    assert.notEqual(docOf(2), null)
    await stream(respEnd(1, 150, 'error', { conversationId: 2 }))
    assert.equal(docOf(2), null)

    await stream(reqStart(1, 0, 1, 3), blkStart(1, 100, 'text', { conversationId: 3 }), chunk(1, 100, 'text', 400, { conversationId: 3 }), chunk(1, 500, 'text', 1600, { conversationId: 3 }), blkEnd(1, 500, 'text', { conversationId: 3 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'working'), inputs: [], outcome: 'completed', settledAt: 600 })
    assert.equal(docOf(3)?.phase ?? 'decoding', 'decoding')
    await stream(respEnd(1, 500, 'stop', { conversationId: 3, usageOutput: 600 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'completed', settledAt: 700 })
    assert.deepEqual([docOf(3)!.phase, docOf(3)!.outputTokens, docOf(3)!.source], ['settled', 600, 'provider'])
    approx(docOf(3)!.rate!.tps, 1500)
    await stream(reqStart(2, 800, 1, 3))
    assert.deepEqual([docOf(3)?.phase, docOf(3)?.outputTokens, docOf(3)?.rate, docOf(3)?.previousRate?.tps], ['decoding', 0, undefined, 1500])
    await stream(blkStart(2, 900, 'text', { conversationId: 3 }), chunk(2, 900, 'text', 4, { conversationId: 3 }))
    assert.deepEqual([docOf(3)?.phase, docOf(3)?.outputTokens, docOf(3)?.rate], ['decoding', 1, undefined])
    await stream(respEnd(2, 900, 'stop', { conversationId: 3, usageOutput: 1 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'completed', settledAt: 910 })
    assert.deepEqual([docOf(3)?.phase, docOf(3)?.outputTokens, docOf(3)?.rate, docOf(3)?.previousRate?.tps], ['settled', 1, undefined, 1500])

    await stream(reqStart(3, 1000, 1, 3), chunk(3, 1100, 'text', 200, { conversationId: 3 }), chunk(3, 1300, 'text', 200, { conversationId: 3 }))
    assert.deepEqual([docOf(3)?.rate?.tps, docOf(3)?.previousRate], [250, undefined])
    await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'aborted', settledAt: 1400 })
    assert.deepEqual([docOf(3)?.phase, docOf(3)?.rate, docOf(3)?.previousRate?.tps], ['settled', undefined, 1500])

    await stream(reqStart(4, 1500, 1, 3), chunk(4, 1600, 'text', 200, { conversationId: 3 }), chunk(4, 1800, 'text', 200, { conversationId: 3 }), respEnd(4, 1800, 'stop', { conversationId: 3, usageOutput: 100 }))
    await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'completed', settledAt: 1810 })
    assert.deepEqual([docOf(3)?.rate?.tps, docOf(3)?.previousRate], [500, undefined])

    for (const kind of ['pi.compaction', 'helmx.rewind', 'pi.reset'] as const) {
      await stream(reqStart(2, 500, 1, 3), blkStart(2, 600, 'text', { conversationId: 3 }), chunk(2, 800, 'text', 400, { conversationId: 3 }), respEnd(2, 800, 'stop', { conversationId: 3, usageOutput: 100 }))
      await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'completed', settledAt: 900 })
      assert.equal(docOf(3)!.phase, 'settled')
      await dispatch('conversation.entry', markerEvent(3, kind))
      assert.deepEqual([docOf(3), sessionDocs.get(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, 3)], [null, undefined])
      await stream(reqStart(3, 1000, 1, 3))
      assert.deepEqual([docOf(3)?.rate, docOf(3)?.previousRate], [undefined, undefined])
      await host.runHook('turn_settled', { conversation: convOf(3, 'done'), inputs: [], outcome: 'aborted', settledAt: 1001 })
    }

    await start(19)
    assert.equal(docOf(19)?.windowMs, 1000)
    await stream(chunk(1, 140, 'text', 400, { conversationId: 19 }))
    assert.equal(docOf(19)?.outputTokens, 100)
    await host.setConfig(TOKEN_SPEED_PLUGIN_ID, { slidingWindowMs: 2500 })
    assert.deepEqual([docOf(19)?.windowMs, docOf(19)?.outputTokens], [2500, 200])
    vi.advanceTimersByTime(DOC_WRITE_INTERVAL_MS)
    assert.equal(docOf(19)?.windowMs, 2500)

    deleted.add(19)
    await dispatch('conversation.deleted', { type: 'conversation.deleted', conversationId: 19 })
    assert.throws(() => docOf(19), (e: unknown) => e instanceof HelmxError && e.code === 'not_found')
    const wLate = writesOf(19)
    await stream(reqStart(2, 300, 1, 19), chunk(2, 320, 'text', 400, { conversationId: 19 }))
    vi.advanceTimersByTime(DOC_WRITE_INTERVAL_MS)
    assert.equal(writesOf(19), wLate)

    const reg = (host as unknown as { uiRegistry: { getUiByPlugin(id: string): Array<{ spec: { target?: string } }> } }).uiRegistry
    assert.ok(reg.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((i) => i.spec.target === COMPOSER_STATUS_SLOT))
    await host.disable(TOKEN_SPEED_PLUGIN_ID)
    await start(4)
    assert.equal(writesOf(4), 0)
    assert.throws(() => docOf(4), (e: unknown) => e instanceof HelmxError && e.code === 'plugin_doc_not_found')
    await host.enable(TOKEN_SPEED_PLUGIN_ID)
    assert.equal(docOf(4), null)
    assert.ok(reg.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((i) => i.spec.target === COMPOSER_STATUS_SLOT))
  } finally { assert.equal(sessionDocs.writes.length, 0) }
})

test('Trailing-edge flush & timer cancellation on pi.reset / failed turn_settled', async t => {
  let clk = 100
  const p2 = await openPlugin(t, () => clk)
  try {
    const cid = 11
    await p2.stream(reqStart(1, 100, 1, cid), blkStart(1, 120, 'text', { conversationId: cid }), chunk(1, 120, 'text', 400, { conversationId: cid }))
    const w0 = p2.writesOf(cid)
    clk = 140; await p2.stream(chunk(1, 140, 'text', 400, { conversationId: cid }))
    assert.deepEqual([p2.writesOf(cid), p2.docOf(cid)!.outputTokens], [w0, 100])
    clk = 260; vi.advanceTimersByTime(DOC_WRITE_INTERVAL_MS)
    assert.deepEqual([p2.writesOf(cid), p2.docOf(cid)!.outputTokens], [w0 + 1, 200])

    clk = 280; await p2.stream(chunk(1, 280, 'text', 400, { conversationId: cid }))
    await p2.dispatch('conversation.entry', markerEvent(cid, 'pi.reset'))
    assert.equal(p2.docOf(cid), null)
    vi.advanceTimersByTime(DOC_WRITE_INTERVAL_MS); assert.equal(p2.docOf(cid), null)

    clk = 500; await p2.stream(reqStart(2, 500, 1, cid))
    clk = 520; await p2.stream(blkStart(2, 520, 'text', { conversationId: cid }), chunk(2, 520, 'text', 400, { conversationId: cid }))
    clk = 540; await p2.stream(chunk(2, 540, 'text', 400, { conversationId: cid }))
    await p2.host.runHook('turn_settled', { conversation: convOf(cid, 'error'), inputs: [], outcome: 'failed', error: 'err', settledAt: 550 })
    assert.equal(p2.docOf(cid), null)
    vi.advanceTimersByTime(DOC_WRITE_INTERVAL_MS); assert.equal(p2.docOf(cid), null)
  } finally { assert.equal(p2.sessionDocs.writes.length, 0) }
})
