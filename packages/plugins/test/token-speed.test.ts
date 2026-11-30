/**
 * builtin:token-speed 插件行为测试：
 *
 * 1. 纯算法层（tracker.ts，注入时间）：滑动窗口（正常 / 最小跨度 / burst-stall
 *    延伸 / 跨段不延伸 / 静默思考锚点 / 窗口滑空 / 扩窗回溯）、CJK 感知字符估算、
 *    非思考短回复与工具调用原始流计量、加密静默思考计时、provider usage 增量优先 +
 *    stagnant/mixed 不双计 + 终态对账、中途接入基线、整包单块响应降级与单 token 守卫、
 *    settle/resetChain；
 * 2. 展示模型（label.ts）与边界守卫（asConversationStreamEvent）；
 * 3. 插件装配层（真 PluginHost + 事件替身）：conversation.stream 驱动 sessionDoc
 *    （节流、尾帧补写、阶段变化立即写、失败尝试即时清零、终态结算）、上下文失效 marker
 *    清空、会话删除清理、停用/重启用与配置热更新。
 */
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import type { ConversationStreamEvent, ConversationSummary, PluginDefinition } from '@helmx/protocol'
import { COMPOSER_STATUS_SLOT, HelmxError } from '@helmx/protocol'
import { PluginHost, type PluginHostBackend } from '@helmx/kernel'
import { createPluginHostBackendFixture } from '../../kernel/test/helpers/plugin-host-backend.js'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createTokenSpeedPlugin } from '../src/token-speed.js'
import { MemoryDocStore } from './helpers/plugin-test-env.js'
import {
  DOC_WRITE_INTERVAL_MS,
  TOKEN_SPEED_DOC,
  TOKEN_SPEED_PLUGIN_ID,
  asConversationStreamEvent,
  type TokenSpeedStatus,
} from '../src/token-speed/contracts.js'
import {
  ConversationTokenSpeedTracker,
  SlidingWindow,
  estimateTokensOf,
} from '../src/token-speed/tracker.js'
import { tokenSpeedLabelOf } from '../src/token-speed/client/label.js'

const WINDOW = 1000
const MIN_SPAN = 100
const CONV = 1

function trackerOf(): ConversationTokenSpeedTracker {
  return new ConversationTokenSpeedTracker({ windowMs: WINDOW, minSpanMs: MIN_SPAN })
}

function reqStart(taskId: number, at: number, attempt = 1, conversationId = CONV): ConversationStreamEvent {
  return { type: 'conversation.stream', kind: 'request_start', conversationId, taskId, attempt, at }
}

function blkStart(
  taskId: number,
  at: number,
  blockType: 'text' | 'thinking' | 'toolCall',
  opts?: { chars?: number; cjkChars?: number; usageOutput?: number; attempt?: number; conversationId?: number },
): ConversationStreamEvent {
  return {
    type: 'conversation.stream',
    kind: 'block_start',
    conversationId: opts?.conversationId ?? CONV,
    taskId,
    attempt: opts?.attempt ?? 1,
    blockType,
    ...(opts?.chars !== undefined ? { chars: opts.chars } : {}),
    ...(opts?.cjkChars !== undefined ? { cjkChars: opts.cjkChars } : {}),
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }
}

function chunk(
  taskId: number,
  at: number,
  blockType: 'text' | 'thinking' | 'toolCall',
  chars: number,
  opts?: { cjkChars?: number; usageOutput?: number; attempt?: number; conversationId?: number },
): ConversationStreamEvent {
  return {
    type: 'conversation.stream',
    kind: 'delta',
    conversationId: opts?.conversationId ?? CONV,
    taskId,
    attempt: opts?.attempt ?? 1,
    blockType,
    chars,
    cjkChars: opts?.cjkChars ?? 0,
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }
}

function blkEnd(
  taskId: number,
  at: number,
  blockType: 'text' | 'thinking' | 'toolCall',
  opts?: { usageOutput?: number; attempt?: number; conversationId?: number },
): ConversationStreamEvent {
  return {
    type: 'conversation.stream',
    kind: 'block_end',
    conversationId: opts?.conversationId ?? CONV,
    taskId,
    attempt: opts?.attempt ?? 1,
    blockType,
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }
}

function respEnd(
  taskId: number,
  at: number,
  stopReason: string,
  opts?: { usageOutput?: number; attempt?: number; conversationId?: number },
): ConversationStreamEvent {
  return {
    type: 'conversation.stream',
    kind: 'response_end',
    conversationId: opts?.conversationId ?? CONV,
    taskId,
    attempt: opts?.attempt ?? 1,
    stopReason,
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }
}

// ---------------------------------------------------------------------------
// 1. 纯算法层
// ---------------------------------------------------------------------------

test('SlidingWindow：spread 事件按实际跨度；最小跨度 100ms 防单点尖峰', { timeout: 60_000 }, () => {
  const win = new SlidingWindow(WINDOW, MIN_SPAN)
  for (let i = 0; i < 5; i += 1) win.record(i * 100, 100, 1)
  assert.ok(Math.abs(win.getTps(500) - 1000) < 1e-6)

  const single = new SlidingWindow(WINDOW, MIN_SPAN)
  single.record(1000, 100, 1)
  assert.ok(Math.abs(single.getTps(1000) - 1000) < 1e-6, '单点不产生 tokens/0ms 极端速率')
  assert.equal(win.getTps(2000), 0)
})

test('SlidingWindow：burst/stall 与静默锚点——同段向前延伸跨度；跨段绝不延伸', { timeout: 60_000 }, () => {
  const win = new SlidingWindow(WINDOW, MIN_SPAN)
  win.record(0, 20, 1)
  win.record(4_000, 500, 1)
  assert.ok(Math.abs(win.getTps(4_000) - 125) < 1e-6, '同段停滞期计入有效吞吐')

  const silentWin = new SlidingWindow(WINDOW, MIN_SPAN)
  silentWin.markAnchor(100, 1)
  assert.equal(silentWin.getTps(100), 0, '仅有 0-token 锚点时不产生速率')
  silentWin.record(5_100, 250, 1)
  assert.ok(Math.abs(silentWin.getTps(5_100) - 50) < 1e-6, '静默推理结束携带 usage 时从锚点起算跨度（50 tok/s）')

  const cross = new SlidingWindow(WINDOW, MIN_SPAN)
  cross.record(0, 20, 1)
  cross.record(4_000, 500, 2)
  assert.ok(Math.abs(cross.getTps(4_000) - 5000) < 1e-6, '跨段冲刷只用最小跨度，不把间隙拉进分母')
})

test('SlidingWindow：压缩不改变结果；reset 清空', { timeout: 60_000 }, () => {
  const win = new SlidingWindow(WINDOW, MIN_SPAN)
  for (let i = 0; i < 6000; i += 1) win.record(i, 1, 1)
  assert.ok(win.getTps(6000) > 0)
  win.reset()
  assert.equal(win.getTps(6000), 0)
})

test('estimateTokensOf：CJK 感知估算（CJK 0.7 tok/char，ASCII 0.25 tok/char）', { timeout: 60_000 }, () => {
  assert.equal(estimateTokensOf(0), 0)
  assert.equal(estimateTokensOf(1, 0), 1)
  assert.equal(estimateTokensOf(400, 0), 100)
  assert.equal(estimateTokensOf(401, 0), 101)
  assert.equal(estimateTokensOf(100, 100), 70, '100 个汉字按 0.7 估算为 70 tok')
  assert.equal(estimateTokensOf(20, 10), Math.ceil(10 * 0.7 + 10 * 0.25), '混合中英文按各自权重累加向上取整')
})

test('状态机：非思考短回复（60ms 解码）依然精确统计实时与终态 TPS 及精确 TTFT', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 1000))
  tracker.observeStream(blkStart(1, 1180, 'text'))
  tracker.observeStream(chunk(1, 1180, 'text', 20))
  tracker.observeStream(chunk(1, 1210, 'text', 20))
  tracker.observeStream(chunk(1, 1240, 'text', 20))
  tracker.observeStream(blkEnd(1, 1240, 'text'))
  const live = tracker.liveStatus(1240)!
  assert.equal(live.phase, 'decoding')
  assert.equal(live.ttftMs, 180, 'TTFT 精确等于 request_start(1000) -> 首块内容(1180)')
  assert.equal(live.outputTokens, 15)
  assert.equal(live.decodeMs, 60)
  assert.equal(live.source, 'estimate')
  assert.ok(Math.abs(live.tps! - (15 / 100) * 1000) < 1e-6, '60ms 跨度受 minSpanMs=100ms 钳位平滑')

  tracker.observeStream(respEnd(1, 1240, 'stop', { usageOutput: 18 }))
  const settled = tracker.settle(1250)!
  assert.equal(settled.phase, 'settled')
  assert.equal(settled.basis, 'decode')
  assert.equal(settled.outputTokens, 18)
  assert.equal(settled.decodeMs, 60)
  assert.equal(settled.source, 'provider')
  assert.ok(Math.abs(settled.tps! - (18 / 60) * 1000) < 1e-6, '60ms 真实净解码跨度 18/0.06 = 300 tok/s')
})

test('状态机：非思考短工具调用（toolCall 原始 delta 流）实时计量并在工具执行期暂停计时', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 100, 'toolCall', { chars: 4 }))
  tracker.observeStream(chunk(1, 140, 'toolCall', 40))
  tracker.observeStream(chunk(1, 180, 'toolCall', 36))
  tracker.observeStream(blkEnd(1, 180, 'toolCall'))
  tracker.observeStream(respEnd(1, 180, 'toolUse', { usageOutput: 24 }))

  const duringTools = tracker.liveStatus(5_000)!
  assert.equal(duringTools.phase, 'tools')
  assert.equal(duringTools.decodeMs, 80)
  assert.equal(duringTools.outputTokens, 24)
  assert.ok(Math.abs(duringTools.tps! - (24 / 80) * 1000) < 1e-6, '工具执行期保留第 1 轮工具调用解码速率')

  // 5 秒工具执行后第 2 轮生成最终文本
  tracker.observeStream(reqStart(2, 5_100))
  const waitingSecond = tracker.liveStatus(5_150)!
  assert.equal(waitingSecond.phase, 'decoding')
  assert.ok(Math.abs(waitingSecond.tps! - 300) < 1e-6, '第 2 轮等待首字期间保持第 1 轮有效速率')

  tracker.observeStream(blkStart(2, 5_200, 'text'))
  tracker.observeStream(chunk(2, 5_200, 'text', 200))
  tracker.observeStream(chunk(2, 5_400, 'text', 200))
  tracker.observeStream(blkEnd(2, 5_400, 'text'))
  tracker.observeStream(respEnd(2, 5_400, 'stop', { usageOutput: 100 }))

  const settled = tracker.settle(5_450)!
  assert.equal(settled.basis, 'decode')
  assert.equal(settled.decodeMs, 80 + 200, '5s 工具耗时与轮间等待绝不计入 decodeMs')
  assert.equal(settled.outputTokens, 124)
  assert.equal(settled.ttftMs, 100, 'TTFT 仍为第 1 轮首字延迟 100ms')
  assert.ok(Math.abs(settled.tps! - (124 / 280) * 1000) < 1e-6)
})

test('状态机：静默/加密思考模式（thinking_start -> 5s -> thinking_end 无 delta）正确计入解码耗时', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 100, 'thinking'))
  tracker.observeStream(blkEnd(1, 5_100, 'thinking', { usageOutput: 250 }))
  const live = tracker.liveStatus(5_100)!
  assert.equal(live.phase, 'decoding')
  assert.equal(live.decodeMs, 5_000)
  assert.equal(live.outputTokens, 250)
  assert.ok(Math.abs(live.tps! - 50) < 1e-6, '静默思考 5s 产出 250 tok -> 50 tok/s')

  tracker.observeStream(blkStart(1, 5_100, 'text'))
  tracker.observeStream(chunk(1, 5_300, 'text', 80))
  tracker.observeStream(blkEnd(1, 5_300, 'text'))
  tracker.observeStream(respEnd(1, 5_300, 'stop', { usageOutput: 270 }))
  const settled = tracker.settle(5_310)!
  assert.equal(settled.decodeMs, 5_200)
  assert.equal(settled.outputTokens, 270)
  assert.ok(Math.abs(settled.tps! - (270 / 5_200) * 1000) < 1e-6)
})

test('状态机：provider usage 优先且不因 stagnant/faux 前置 usage 双倍计数', { timeout: 60_000 }, () => {
  // 1) faux 式前置 usageOutput：start 报 120，后续 delta 仍保持 120，流式总量保持 120 不膨胀为 240
  const fauxTracker = trackerOf()
  fauxTracker.observeStream(reqStart(1, 0))
  fauxTracker.observeStream(blkStart(1, 100, 'text', { usageOutput: 120 }))
  fauxTracker.observeStream(chunk(1, 200, 'text', 240, { usageOutput: 120 }))
  fauxTracker.observeStream(chunk(1, 300, 'text', 240, { usageOutput: 120 }))
  const fauxLive = fauxTracker.liveStatus(300)!
  assert.equal(fauxLive.outputTokens, 120, '前置 usageOutput 与后续等长 delta 不得重复叠加')
  assert.equal(fauxLive.source, 'provider')

  // 2) 部分上报退回估算（mixed 口径如实标注，终态由 response_end 对账）
  const mixedTracker = trackerOf()
  mixedTracker.observeStream(reqStart(1, 0))
  mixedTracker.observeStream(blkStart(1, 100, 'text', { usageOutput: 50 }))
  mixedTracker.observeStream(chunk(1, 200, 'text', 400, { usageOutput: 50 }))
  const mixedLive = mixedTracker.liveStatus(200)!
  assert.equal(mixedLive.outputTokens, 100, '前置 50 + 累计 400 chars 估算上限 100')
  assert.equal(mixedLive.source, 'mixed')

  mixedTracker.observeStream(respEnd(1, 200, 'stop', { usageOutput: 130 }))
  const settled = mixedTracker.settle(210)!
  assert.equal(settled.outputTokens, 130)
  assert.equal(settled.source, 'provider')
})

test('状态机：中途接入（无 request_start）省略 TTFT，整条 usage 对账不进终态速率', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(chunk(7, 100, 'text', 40, { usageOutput: 5_000 }))
  let live = tracker.liveStatus(100)!
  assert.equal(live.outputTokens, 10, '首帧仅计接入后的 delta 估算，不把历史 5000 usage 算成首帧尖峰')
  assert.equal(live.ttftMs, undefined, '无 request_start 不伪造 TTFT')

  tracker.observeStream(chunk(7, 200, 'text', 40, { usageOutput: 5_020 }))
  live = tracker.liveStatus(200)!
  assert.equal(live.outputTokens, 30, '10 suffix + 20 provider delta')

  tracker.observeStream(respEnd(7, 200, 'stop', { usageOutput: 5_020 }))
  const settled = tracker.settle(210)!
  assert.equal(settled.outputTokens, 5_020, '权威总量如实保留')
  assert.equal(settled.tps, undefined, 'suffix 时长 × 整条 usage 不可配对，不伪造终态速率')
})

test('状态机：整包单块响应（decodeSpan < 20ms）混合流式与端到端诚实兜底 + 1-token 守卫', { timeout: 60_000 }, () => {
  // 1) 全回合均为整包单块（>= 2 tok, reqMs >= 100ms）-> basis: 'end_to_end'
  const buffered = trackerOf()
  buffered.observeStream(reqStart(1, 0))
  buffered.observeStream(blkStart(1, 500, 'toolCall', { chars: 4 }))
  buffered.observeStream(chunk(1, 500, 'toolCall', 60))
  buffered.observeStream(blkEnd(1, 500, 'toolCall'))
  buffered.observeStream(respEnd(1, 500, 'toolUse', { usageOutput: 25 }))
  const liveTools = buffered.liveStatus(500)!
  assert.equal(liveTools.phase, 'tools')
  assert.equal(liveTools.basis, 'end_to_end')
  assert.equal(liveTools.decodeMs, 500)
  assert.ok(Math.abs(liveTools.tps! - 50) < 1e-6, '端到端吞吐 25 tok / 0.5s = 50 tok/s，绝不报数万尖峰')

  const settledBuf = buffered.settle(600)!
  assert.equal(settledBuf.basis, 'end_to_end')
  assert.equal(settledBuf.decodeMs, 500)
  assert.ok(Math.abs(settledBuf.tps! - 50) < 1e-6)

  // 2) 混合回合：第 1 轮整包 + 第 2 轮真流式 -> 终态采用真流式 decode 口径，总量包含两轮
  buffered.observeStream(reqStart(2, 1000))
  buffered.observeStream(blkStart(2, 1100, 'text'))
  buffered.observeStream(chunk(2, 1300, 'text', 200))
  buffered.observeStream(blkEnd(2, 1300, 'text'))
  buffered.observeStream(respEnd(2, 1300, 'stop', { usageOutput: 80 }))
  const mixedTurn = buffered.settle(1310)!
  assert.equal(mixedTurn.basis, 'decode')
  assert.equal(mixedTurn.outputTokens, 105)
  assert.equal(mixedTurn.decodeMs, 200)
  assert.ok(Math.abs(mixedTurn.tps! - 400) < 1e-6)

  // 3) 1-token 瞬回（outputTokens === 1, span === 0）：物理上不存在词间解码间隔，不编造速率
  const singleTok = trackerOf()
  singleTok.observeStream(reqStart(1, 0))
  singleTok.observeStream(blkStart(1, 150, 'text'))
  singleTok.observeStream(chunk(1, 150, 'text', 1))
  singleTok.observeStream(blkEnd(1, 150, 'text'))
  singleTok.observeStream(respEnd(1, 150, 'stop', { usageOutput: 1 }))
  const singleSettled = singleTok.settle(160)!
  assert.equal(singleSettled.outputTokens, 1)
  assert.equal(singleSettled.tps, undefined)

  singleTok.resetChain()
  assert.equal(singleTok.liveStatus(200), undefined)
  assert.equal(singleTok.settle(200), undefined)
})

test('展示模型：实时/工具暂停/终态/整包口径区分；无可靠速率返回 null；中英双语切换', { timeout: 60_000 }, () => {
  const base = { outputTokens: 500, decodeMs: 4_000, source: 'mixed', windowMs: 1000 }
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'tools' }), null)
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 0 }), null)
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'settled', tps: Number.NaN }), null)
  assert.equal(tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 0.3 })!.text, '1 t/s')

  const live = tokenSpeedLabelOf({ ...base, phase: 'decoding', tps: 52.35, ttftMs: 180 })!
  assert.equal(live.text, '52 t/s')
  assert.match(live.title, /Live decode 52 tok\/s/)
  assert.match(live.title, /1\.0s sliding-window rate/)
  assert.match(live.title, /CJK-aware char estimate/)
  assert.match(live.title, /TTFT 180ms\)$/)
  assert.doesNotMatch(live.title, /first observed by the plugin/)
  assert.doesNotMatch(live.title, /throttled-frame approximation/)

  const tools = tokenSpeedLabelOf({ ...base, phase: 'tools', tps: 52.35, ttftMs: 180 })!
  assert.match(tools.title, /Timer paused during tools · latest decode 52 tok\/s/)

  const settled = tokenSpeedLabelOf({ ...base, phase: 'settled', tps: 125 })!
  assert.match(settled.title, /Last turn decode 125 tok\/s \(settled total 500 tok, net decode time 4\.0s/)

  const endToEndEn = tokenSpeedLabelOf({ ...base, phase: 'settled', basis: 'end_to_end', tps: 50 }, 'en')!
  assert.match(endToEndEn.title, /buffered single-chunk response: 500 tok over 4\.0s end-to-end incl\. request latency/)

  const endToEndZh = tokenSpeedLabelOf({ ...base, phase: 'settled', basis: 'end_to_end', tps: 50, ttftMs: 500 }, 'zh-CN')!
  assert.match(endToEndZh.title, /整包响应：500 tok \/ 端到端 4\.0s，含请求等待.*首字延迟 500ms/)

  const liveZh = tokenSpeedLabelOf({ ...base, phase: 'decoding', source: 'provider', tps: 52.35 }, 'zh-CN')!
  assert.match(liveZh.title, /实时解码 52 tok\/s（1\.0s 滑动窗口速率，口径 供应商 usage；不含首字延迟与工具执行；已生成 500 tok \/ 解码 4\.0s）$/)
})

test('事件守卫：asConversationStreamEvent 校验全部变体并拒绝非法载荷', { timeout: 60_000 }, () => {
  assert.equal(asConversationStreamEvent(null), undefined)
  assert.equal(asConversationStreamEvent({ type: 'conversation.live' }), undefined)
  assert.equal(asConversationStreamEvent({ type: 'conversation.stream', kind: 'request_start', conversationId: 0, taskId: 1, attempt: 1, at: 1 }), undefined)
  assert.equal(asConversationStreamEvent({ type: 'conversation.stream', kind: 'request_start', conversationId: 1, taskId: 1, attempt: 1, at: -1 }), undefined)
  assert.equal(asConversationStreamEvent({ type: 'conversation.stream', kind: 'block_start', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', cjkChars: 1, at: 1 }), undefined)
  assert.equal(asConversationStreamEvent({ type: 'conversation.stream', kind: 'delta', conversationId: 1, taskId: 1, attempt: 1, blockType: 'text', chars: 2, cjkChars: 3, at: 1 }), undefined)
  assert.equal(asConversationStreamEvent({ type: 'conversation.stream', kind: 'block_end', conversationId: 1, taskId: 1, attempt: 1, blockType: 'thinking', usageOutput: 0, at: 1 }), undefined)
  assert.equal(asConversationStreamEvent({ type: 'conversation.stream', kind: 'response_end', conversationId: 1, taskId: 1, attempt: 1, stopReason: '', at: 1 }), undefined)

  const okDelta = asConversationStreamEvent({
    type: 'conversation.stream',
    kind: 'delta',
    conversationId: 2,
    taskId: 9,
    attempt: 1,
    blockType: 'toolCall',
    chars: 12,
    cjkChars: 2,
    usageOutput: 30,
    at: 42,
  })
  assert.deepEqual(okDelta, {
    type: 'conversation.stream',
    kind: 'delta',
    conversationId: 2,
    taskId: 9,
    attempt: 1,
    blockType: 'toolCall',
    chars: 12,
    cjkChars: 2,
    usageOutput: 30,
    at: 42,
  })
})

// ---------------------------------------------------------------------------
// 2. 插件装配层（真 PluginHost + 事件替身）
// ---------------------------------------------------------------------------

class MemorySessionDocStore {
  store = new Map<string, string>()
  writes: string[] = []
  get(pluginId: string, name: string, conversationId: number): string | undefined {
    return this.store.get(`${pluginId}\0${name}\0${conversationId}`)
  }
  put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    this.store.set(`${pluginId}\0${name}\0${conversationId}`, valueJson)
    this.writes.push(`${pluginId}:${name}:${conversationId}`)
  }
  delete(pluginId: string, name: string, conversationId: number): void {
    this.store.delete(`${pluginId}\0${name}\0${conversationId}`)
  }
  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}\0`
    for (const key of [...this.store.keys()]) if (key.startsWith(prefix)) this.store.delete(key)
  }
  listConversationIds(pluginId: string, name: string): number[] {
    const prefix = `${pluginId}\0${name}\0`
    const out: number[] = []
    for (const key of this.store.keys()) {
      if (!key.startsWith(prefix)) continue
      const id = Number(key.slice(prefix.length))
      if (Number.isInteger(id) && id > 0) out.push(id)
    }
    return out
  }
  async flush(): Promise<void> {}
}

class EventBackend {
  readonly listeners = new Map<string, Set<(payload: unknown) => unknown>>()
  readonly deletedConversations = new Set<number>()
  readonly sessionDocEvents: string[] = []
  readonly base: PluginHostBackend
  constructor() {
    const listeners = this.listeners
    const deleted = this.deletedConversations
    const sessionDocEvents = this.sessionDocEvents
    this.base = {
      ...createPluginHostBackendFixture(),
      onEvent(type: string, listener: (payload: unknown) => unknown): () => void {
        let set = listeners.get(type)
        if (set === undefined) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(listener)
        return () => set!.delete(listener)
      },
      emitEvent(type: string, payload: unknown): void {
        if (type === 'plugin.session_doc.updated' && payload !== null && typeof payload === 'object') {
          const wrapper = payload as {
            doc?: { pluginId?: unknown; name?: unknown; conversationId?: unknown; deleted?: unknown }
          }
          const event = wrapper.doc
          if (
            event !== undefined &&
            event.deleted !== true &&
            typeof event.pluginId === 'string' &&
            typeof event.name === 'string' &&
            typeof event.conversationId === 'number'
          ) {
            sessionDocEvents.push(`${event.pluginId}:${event.name}:${event.conversationId}`)
          }
        }
        if (type === 'plugin.changed') {
          for (const listener of [...(listeners.get(type) ?? [])]) {
            void listener(payload)
          }
        }
      },
      getConversation(id: number): ConversationSummary {
        if (deleted.has(id)) throw new HelmxError('not_found', `会话不存在：${id}`, 404)
        return conversationOf(id, 'working')
      },
    }
  }
  async dispatch(type: string, payload: unknown): Promise<void> {
    for (const listener of [...(this.listeners.get(type) ?? [])]) await listener(payload)
  }
}

function conversationOf(id: number, status: ConversationSummary['status']): ConversationSummary {
  return {
    id,
    title: `conv-${id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: '',
    status,
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 0,
    updatedAt: 0,
  }
}

function markerEvent(conversationId: number, kind: 'pi.reset' | 'pi.compaction' | 'helmx.rewind'): unknown {
  return { type: 'conversation.entry', conversationId, entry: { id: '10', kind } }
}

interface Harness {
  host: PluginHost
  backend: EventBackend
  sessionDocs: MemorySessionDocStore
  docOf: (conversationId: number) => TokenSpeedStatus | null
  writesOf: (conversationId: number) => number
  close: () => Promise<void>
}

async function openPlugin(options?: { now?: () => number }): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-token-speed-'))
  const backend = new EventBackend()
  const docs = new MemoryDocStore()
  const sessionDocs = new MemorySessionDocStore()
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend.base,
    docs,
    sessionDocs: sessionDocs as never,
  })
  await host.register(createTokenSpeedPlugin(options), { enabled: true })
  return {
    host,
    backend,
    sessionDocs,
    docOf: (conversationId) =>
      (host.getPublicSessionDoc(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, conversationId)?.value as TokenSpeedStatus | null | undefined) ?? null,
    writesOf: (conversationId) =>
      backend.sessionDocEvents.filter((key) => key === `${TOKEN_SPEED_PLUGIN_ID}:${TOKEN_SPEED_DOC}:${conversationId}`).length,
    close: async () => {
      try {
        assert.equal(sessionDocs.writes.length, 0, 'durable: false 绝不写持久化会话文档存储')
      } finally {
        await host.dispose()
        rmSync(dataDir, { recursive: true, force: true })
      }
    },
  }
}

test('插件装配：原始流事件驱动 sessionDoc（首测立即写 + 节流 + 阶段变化立即写 + 失败尝试即时清零）', { timeout: 60_000 }, async () => {
  const { backend, docOf, writesOf, close } = await openPlugin()
  try {
    const cid = 1
    await backend.dispatch('conversation.stream', reqStart(1, 0, 1, cid))
    assert.equal(docOf(cid), null)
    await backend.dispatch('conversation.stream', blkStart(1, 100, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 100, 'text', 400, { conversationId: cid }))
    const first = docOf(cid)!
    assert.equal(first.phase, 'decoding')
    assert.equal(first.outputTokens, 100)
    assert.ok(first.tps! > 0)
    assert.equal(first.windowMs, 1000)

    const writesAfterFirst = writesOf(cid)
    await backend.dispatch('conversation.stream', chunk(1, 120, 'text', 40, { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 140, 'text', 40, { conversationId: cid }))
    assert.equal(writesOf(cid), writesAfterFirst, '同阶段节流窗口内不写')

    await backend.dispatch('conversation.stream', blkEnd(1, 160, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', respEnd(1, 160, 'toolUse', { conversationId: cid, usageOutput: 120 }))
    const tools = docOf(cid)!
    assert.equal(tools.phase, 'tools')
    assert.equal(tools.outputTokens, 120)
    assert.ok(typeof tools.tps === 'number' && tools.tps > 0, '工具阶段保留最近有效速率')
    assert.equal(writesOf(cid), writesAfterFirst + 1)

    // 独立会话的唯一尝试在重试前失败：sessionDoc 立即清空为 null，不残留过期速率
    const cidFail = 2
    await backend.dispatch('conversation.stream', reqStart(1, 0, 1, cidFail))
    await backend.dispatch('conversation.stream', blkStart(1, 100, 'text', { conversationId: cidFail }))
    await backend.dispatch('conversation.stream', chunk(1, 100, 'text', 400, { conversationId: cidFail }))
    assert.notEqual(docOf(cidFail), null)
    await backend.dispatch('conversation.stream', respEnd(1, 150, 'error', { conversationId: cidFail }))
    assert.equal(docOf(cidFail), null, '失败尝试结束立刻清除过期读数')
  } finally {
    await close()
  }
})

test('插件装配：节流尾帧延迟补写；reset/turn_settled 取消待写定时器不回写幽灵文档', { timeout: 60_000 }, async () => {
  let fakeClock = 100
  const { backend, host, docOf, writesOf, close } = await openPlugin({ now: () => fakeClock })
  try {
    const cid = 11
    await backend.dispatch('conversation.stream', reqStart(1, 100, 1, cid))
    await backend.dispatch('conversation.stream', blkStart(1, 120, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 120, 'text', 400, { conversationId: cid }))
    const writesAfterFirst = writesOf(cid)
    fakeClock = 140
    await backend.dispatch('conversation.stream', chunk(1, 140, 'text', 400, { conversationId: cid }))
    assert.equal(writesOf(cid), writesAfterFirst)
    assert.equal(docOf(cid)!.outputTokens, 100)
    fakeClock = 260
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(writesOf(cid), writesAfterFirst + 1, '窗口尾部自动补写最后一跳')
    assert.equal(docOf(cid)!.outputTokens, 200)

    fakeClock = 280
    await backend.dispatch('conversation.stream', chunk(1, 280, 'text', 400, { conversationId: cid }))
    assert.equal(writesOf(cid), writesAfterFirst + 1)
    await backend.dispatch('conversation.entry', markerEvent(cid, 'pi.reset'))
    assert.equal(docOf(cid), null)
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(docOf(cid), null, 'reset 后已取消待写定时器，绝不复活旧数据')

    fakeClock = 500
    await backend.dispatch('conversation.stream', reqStart(2, 500, 1, cid))
    fakeClock = 520
    await backend.dispatch('conversation.stream', blkStart(2, 520, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(2, 520, 'text', 400, { conversationId: cid }))
    const writesBeforeThrottle = writesOf(cid)
    fakeClock = 540
    await backend.dispatch('conversation.stream', chunk(2, 540, 'text', 400, { conversationId: cid }))
    assert.equal(writesOf(cid), writesBeforeThrottle)
    await host.runHook('turn_settled', { conversation: conversationOf(cid, 'error'), inputs: [], outcome: 'failed', error: 'err', settledAt: 550 })
    assert.equal(docOf(cid), null)
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(docOf(cid), null, 'failed 后待写定时器已取消，不复活测量')
  } finally {
    await close()
  }
})

test('插件装配：终态对账——response_end usage 到达 + turn_settled 结算写 settled', { timeout: 60_000 }, async () => {
  const { backend, host, docOf, close } = await openPlugin()
  try {
    const cid = 2
    await backend.dispatch('conversation.stream', reqStart(1, 0, 1, cid))
    await backend.dispatch('conversation.stream', blkStart(1, 100, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 100, 'text', 400, { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 500, 'text', 1600, { conversationId: cid }))
    await backend.dispatch('conversation.stream', blkEnd(1, 500, 'text', { conversationId: cid }))
    await host.runHook('turn_settled', {
      conversation: conversationOf(cid, 'working'),
      inputs: [],
      outcome: 'completed',
      settledAt: 600,
    })
    assert.equal(docOf(cid)?.phase ?? 'decoding', 'decoding', 'working 中间结算不产生终态')

    await backend.dispatch('conversation.stream', respEnd(1, 500, 'stop', { conversationId: cid, usageOutput: 600 }))
    await host.runHook('turn_settled', {
      conversation: conversationOf(cid, 'done'),
      inputs: [],
      outcome: 'completed',
      settledAt: 700,
    })
    const settled = docOf(cid)!
    assert.equal(settled.phase, 'settled')
    assert.equal(settled.outputTokens, 600, '估算被最终 usage 对账覆盖')
    assert.equal(settled.source, 'provider')
    assert.ok(Math.abs(settled.tps! - (600 / 400) * 1000) < 1e-6, '600 tok / 0.4s 解码净耗时')

    await backend.dispatch('conversation.stream', reqStart(2, 800, 1, cid))
    await backend.dispatch('conversation.stream', blkStart(2, 900, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(2, 900, 'text', 40, { conversationId: cid }))
    const next = docOf(cid)!
    assert.equal(next.phase, 'decoding')
    assert.equal(next.outputTokens, 10, '新回合计数从零开始')
  } finally {
    await close()
  }
})

test('插件装配：会话删除与停用彻底清理；上下文失效 marker 清空', { timeout: 60_000 }, async () => {
  const { host, backend, docOf, writesOf, sessionDocs, close } = await openPlugin()
  try {
    const cid = 3
    await backend.dispatch('conversation.stream', reqStart(1, 0, 1, cid))
    await backend.dispatch('conversation.stream', blkStart(1, 100, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 100, 'text', 400, { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 300, 'text', 400, { conversationId: cid }))
    await backend.dispatch('conversation.stream', respEnd(1, 300, 'stop', { conversationId: cid, usageOutput: 200 }))
    await host.runHook('turn_settled', { conversation: conversationOf(cid, 'done'), inputs: [], outcome: 'completed', settledAt: 400 })
    assert.equal(docOf(cid)!.phase, 'settled')

    for (const kind of ['pi.compaction', 'helmx.rewind', 'pi.reset'] as const) {
      await backend.dispatch('conversation.stream', reqStart(2, 500, 1, cid))
      await backend.dispatch('conversation.stream', blkStart(2, 600, 'text', { conversationId: cid }))
      await backend.dispatch('conversation.stream', chunk(2, 800, 'text', 400, { conversationId: cid }))
      await backend.dispatch('conversation.stream', respEnd(2, 800, 'stop', { conversationId: cid, usageOutput: 100 }))
      await host.runHook('turn_settled', { conversation: conversationOf(cid, 'done'), inputs: [], outcome: 'completed', settledAt: 900 })
      assert.equal(docOf(cid)!.phase, 'settled')
      await backend.dispatch('conversation.entry', markerEvent(cid, kind))
      assert.equal(docOf(cid), null, `${kind} 清空文档`)
      assert.equal(sessionDocs.get(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, cid), undefined)
    }

    await backend.dispatch('conversation.stream', reqStart(3, 1000, 1, cid))
    await backend.dispatch('conversation.stream', blkStart(3, 1100, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(3, 1100, 'text', 400, { conversationId: cid }))
    backend.deletedConversations.add(cid)
    await backend.dispatch('conversation.deleted', { type: 'conversation.deleted', conversationId: cid })
    assert.throws(
      () => docOf(cid),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found',
    )
    const writesBefore = writesOf(cid)
    await backend.dispatch('conversation.stream', chunk(3, 1200, 'text', 400, { conversationId: cid }))
    assert.equal(writesOf(cid), writesBefore)

    const registry = (host as unknown as { uiRegistry: { getUiByPlugin(id: string): Array<{ spec: { target?: string } }> } }).uiRegistry
    assert.ok(registry.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((item) => item.spec.target === COMPOSER_STATUS_SLOT))

    await host.disable(TOKEN_SPEED_PLUGIN_ID)
    await backend.dispatch('conversation.stream', reqStart(1, 0, 1, 4))
    await backend.dispatch('conversation.stream', blkStart(1, 100, 'text', { conversationId: 4 }))
    await backend.dispatch('conversation.stream', chunk(1, 100, 'text', 400, { conversationId: 4 }))
    assert.equal(writesOf(4), 0)
    assert.throws(
      () => docOf(4),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_doc_not_found',
    )

    await host.enable(TOKEN_SPEED_PLUGIN_ID)
    assert.equal(docOf(4), null)
    assert.ok(registry.getUiByPlugin(TOKEN_SPEED_PLUGIN_ID).some((item) => item.spec.target === COMPOSER_STATUS_SLOT))
  } finally {
    await close()
  }
})

test('文档写入节流常量与窗口配置存在性', { timeout: 60_000 }, () => {
  assert.equal(DOC_WRITE_INTERVAL_MS, 120)
  const definition: PluginDefinition = createTokenSpeedPlugin()
  assert.equal(definition.id, TOKEN_SPEED_PLUGIN_ID)
  assert.equal(typeof definition.clientRoot, 'string')
})

test('配置热更新：修改 slidingWindowMs 经 plugin.changed 即时热生效并覆盖节流待写帧，扩大窗口回溯已保留样本', { timeout: 60_000 }, async () => {
  const sw = new SlidingWindow(1000, MIN_SPAN)
  sw.record(100, 100, 1)
  sw.record(600, 100, 1)
  sw.record(1200, 100, 1)
  assert.ok(Math.abs(sw.getTps(1200) - (200 * 1000) / 600) < 1e-6)
  sw.setWindowMs(2000)
  assert.ok(Math.abs(sw.getTps(1200) - (300 * 1000) / 1100) < 1e-6, '扩窗后应立即重新计入已保留样本')

  const { MemoryConfigStore } = await import('./helpers/plugin-test-env.js')
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-token-speed-cfg-'))
  const backend = new EventBackend()
  const docs = new MemoryDocStore()
  const config = new MemoryConfigStore()
  const sessionDocs = new MemorySessionDocStore()
  const host = new PluginHost({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    host: backend.base,
    docs,
    config,
    sessionDocs: sessionDocs as never,
  })
  const docOf = (cid: number) =>
    (host.getPublicSessionDoc(TOKEN_SPEED_PLUGIN_ID, TOKEN_SPEED_DOC, cid)?.value as TokenSpeedStatus | null | undefined) ?? null
  try {
    await host.register(createTokenSpeedPlugin(), { enabled: true })
    const cid = 19
    await backend.dispatch('conversation.stream', reqStart(1, 0, 1, cid))
    await backend.dispatch('conversation.stream', blkStart(1, 100, 'text', { conversationId: cid }))
    await backend.dispatch('conversation.stream', chunk(1, 100, 'text', 400, { conversationId: cid }))
    assert.equal(docOf(cid)?.windowMs, 1000)

    await backend.dispatch('conversation.stream', chunk(1, 140, 'text', 400, { conversationId: cid }))
    assert.equal(docOf(cid)?.outputTokens, 100, '节流期内尚未落盘')

    await host.setConfig(TOKEN_SPEED_PLUGIN_ID, { slidingWindowMs: 2500 })
    assert.equal(docOf(cid)?.windowMs, 2500, 'setConfig 后经 plugin.changed 即时刷新运行会话 windowMs')
    assert.equal(docOf(cid)?.outputTokens, 200, '挂起尾帧按新 windowMs 立即发布')

    await new Promise((r) => setTimeout(r, 160))
    assert.equal(docOf(cid)?.windowMs, 2500, '旧节流定时器不得倒灌旧 windowMs')

    backend.deletedConversations.add(cid)
    await backend.dispatch('conversation.deleted', { type: 'conversation.deleted', conversationId: cid })
    const writesBeforeLate = backend.sessionDocEvents.length
    await backend.dispatch('conversation.stream', reqStart(2, 300, 1, cid))
    await backend.dispatch('conversation.stream', chunk(2, 320, 'text', 400, { conversationId: cid }))
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(backend.sessionDocEvents.length, writesBeforeLate, '已删会话迟到帧遇 404 后不残留定时器与写入')
  } finally {
    await host.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
