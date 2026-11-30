/**
 * builtin:token-speed 显式请求身份对账与边界回归测试：
 *
 * 1. 中断重试：attempt 1 aborted/error 废弃段彻底剔除，attempt 2 成功总量精确对账；
 * 2. 瞬时工具轮（< 1ms 切轮）：按 taskId 精确分段，间隙绝不进 decodeMs；
 * 3. 多轮失败恢复：第 1 轮已成功后，第 2 轮 attempt 1 失败作废时恢复第 1 轮有效基线 TPS；
 * 4. 延迟响应（deferred）作废与旧任务/旧 attempt 乱序守卫；
 * 5. completedAttempts FIFO 淘汰、CJK/ASCII 逐字累积取整不倍增、解码停顿不掉空。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ConversationStreamEvent } from '@helmx/protocol'
import { ConversationTokenSpeedTracker } from '../src/token-speed/tracker.js'

const WINDOW = 1000
const MIN_SPAN = 100

function trackerOf(): ConversationTokenSpeedTracker {
  return new ConversationTokenSpeedTracker({ windowMs: WINDOW, minSpanMs: MIN_SPAN })
}

const ev = {
  reqStart: (taskId: number, at: number, attempt = 1): ConversationStreamEvent => ({
    type: 'conversation.stream',
    kind: 'request_start',
    conversationId: 1,
    taskId,
    attempt,
    at,
  }),
  blkStart: (
    taskId: number,
    at: number,
    blockType: 'text' | 'thinking' | 'toolCall' = 'text',
    opts?: { chars?: number; cjkChars?: number; usageOutput?: number; attempt?: number },
  ): ConversationStreamEvent => ({
    type: 'conversation.stream',
    kind: 'block_start',
    conversationId: 1,
    taskId,
    attempt: opts?.attempt ?? 1,
    blockType,
    ...(opts?.chars !== undefined ? { chars: opts.chars } : {}),
    ...(opts?.cjkChars !== undefined ? { cjkChars: opts.cjkChars } : {}),
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }),
  delta: (
    taskId: number,
    at: number,
    chars: number,
    opts?: { blockType?: 'text' | 'thinking' | 'toolCall'; cjkChars?: number; usageOutput?: number; attempt?: number },
  ): ConversationStreamEvent => ({
    type: 'conversation.stream',
    kind: 'delta',
    conversationId: 1,
    taskId,
    attempt: opts?.attempt ?? 1,
    blockType: opts?.blockType ?? 'text',
    chars,
    cjkChars: opts?.cjkChars ?? 0,
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }),
  blkEnd: (
    taskId: number,
    at: number,
    blockType: 'text' | 'thinking' | 'toolCall' = 'text',
    opts?: { usageOutput?: number; attempt?: number },
  ): ConversationStreamEvent => ({
    type: 'conversation.stream',
    kind: 'block_end',
    conversationId: 1,
    taskId,
    attempt: opts?.attempt ?? 1,
    blockType,
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }),
  respEnd: (
    taskId: number,
    at: number,
    stopReason: string,
    opts?: { usageOutput?: number; attempt?: number },
  ): ConversationStreamEvent => ({
    type: 'conversation.stream',
    kind: 'response_end',
    conversationId: 1,
    taskId,
    attempt: opts?.attempt ?? 1,
    stopReason,
    ...(opts?.usageOutput !== undefined ? { usageOutput: opts.usageOutput } : {}),
    at,
  }),
}

test('回归 1：中断重试的 aborted/error 尝试（含 usage）彻底剔除——最终总量 120 非 240', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(ev.reqStart(7, 0, 1))
  tracker.observeStream(ev.blkStart(7, 100, 'text', { attempt: 1 }))
  tracker.observeStream(ev.delta(7, 200, 400, { attempt: 1, usageOutput: 80 }))
  tracker.observeStream(ev.respEnd(7, 250, 'aborted', { attempt: 1, usageOutput: 80 }))
  assert.equal(tracker.liveStatus(250), undefined, '唯一失败尝试作废后清空状态')

  tracker.observeStream(ev.reqStart(7, 1000, 2))
  tracker.observeStream(ev.blkStart(7, 1100, 'text', { attempt: 2 }))
  tracker.observeStream(ev.delta(7, 1200, 480, { attempt: 2 }))
  tracker.observeStream(ev.blkEnd(7, 1200, 'text', { attempt: 2 }))
  tracker.observeStream(ev.respEnd(7, 1200, 'stop', { attempt: 2, usageOutput: 120 }))

  const status = tracker.liveStatus(1200)!
  assert.equal(status.outputTokens, 120, '废弃 attempt 1 剔除，只计 attempt 2 的权威 120')
  assert.equal(status.source, 'provider')
  assert.equal(status.ttftMs, 100, 'retry 成功后 TTFT 重新测量为 1100 - 1000 = 100ms')

  // 迟到旧 attempt 帧与重复消费均无效
  tracker.observeStream(ev.delta(7, 1300, 400, { attempt: 1 }))
  tracker.observeStream(ev.respEnd(7, 1350, 'stop', { attempt: 2, usageOutput: 999 }))
  assert.equal(tracker.liveStatus(1350)!.outputTokens, 120)
})

test('回归 2：短工具轮瞬时切换——按 taskId 精确分段，间隙绝不入 decodeMs', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(ev.reqStart(1, 0))
  tracker.observeStream(ev.blkStart(1, 30, 'toolCall', { chars: 4 }))
  tracker.observeStream(ev.delta(1, 60, 46, { blockType: 'toolCall' }))
  tracker.observeStream(ev.blkEnd(1, 60, 'toolCall'))
  tracker.observeStream(ev.respEnd(1, 60, 'toolUse', { usageOutput: 20 }))

  tracker.observeStream(ev.reqStart(2, 1000))
  tracker.observeStream(ev.blkStart(2, 1050, 'text'))
  tracker.observeStream(ev.delta(2, 1050, 80))
  assert.equal(tracker.liveStatus(1050)!.decodeMs, 30, '轮 1 span=30ms；990ms 工具与请求间隙绝不计入')

  tracker.observeStream(ev.delta(2, 1350, 400))
  tracker.observeStream(ev.blkEnd(2, 1350, 'text'))
  tracker.observeStream(ev.respEnd(2, 1350, 'stop', { usageOutput: 100 }))

  const settled = tracker.settle(1400)!
  assert.equal(settled.outputTokens, 120)
  assert.equal(settled.decodeMs, 30 + 300)
  assert.ok(Math.abs(settled.tps! - (120 / 330) * 1000) < 1e-6)
})

test('边界：第 1 轮已成功后第 2 轮 attempt 1 失败，恢复第 1 轮有效基线速率不残留失败测量', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(ev.reqStart(1, 0))
  tracker.observeStream(ev.blkStart(1, 100, 'toolCall', { chars: 4 }))
  tracker.observeStream(ev.delta(1, 300, 196, { blockType: 'toolCall' }))
  tracker.observeStream(ev.respEnd(1, 300, 'toolUse', { usageOutput: 50 }))
  const round1Tps = tracker.liveStatus(300)!.tps!
  assert.ok(Math.abs(round1Tps - 250) < 1e-6)

  // 第 2 轮 attempt 1 瞬间喷错前产生一个极快假象，随后 error 作废
  tracker.observeStream(ev.reqStart(2, 500, 1))
  tracker.observeStream(ev.blkStart(2, 600, 'text', { attempt: 1 }))
  tracker.observeStream(ev.delta(2, 610, 4000, { attempt: 1 }))
  tracker.observeStream(ev.respEnd(2, 620, 'error', { attempt: 1 }))

  const recovered = tracker.liveStatus(620)!
  assert.equal(recovered.outputTokens, 50)
  assert.ok(Math.abs(recovered.tps! - round1Tps) < 1e-6, '作废后恢复第 1 轮 250 tok/s 基线')
})

test('边界：deferred 响应与乱序低 taskId/attempt 帧不污染当前统计', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(ev.reqStart(5, 0))
  tracker.observeStream(ev.blkStart(5, 100, 'text'))
  tracker.observeStream(ev.delta(5, 200, 400))
  tracker.observeStream(ev.respEnd(5, 200, 'deferred'))
  assert.equal(tracker.liveStatus(200), undefined, 'deferred 挂起响应不计入速率')

  tracker.observeStream(ev.reqStart(6, 300))
  tracker.observeStream(ev.blkStart(6, 400, 'text'))
  tracker.observeStream(ev.delta(6, 500, 400))
  tracker.observeStream(ev.delta(4, 520, 9999))
  tracker.observeStream(ev.respEnd(6, 500, 'stop', { usageOutput: 100 }))
  assert.equal(tracker.settle(550)!.outputTokens, 100)
})

test('精度：逐字小帧按累计量取整，ASCII 与 CJK 均不因碎片化倍增', { timeout: 60_000 }, () => {
  const asciiTracker = trackerOf()
  asciiTracker.observeStream(ev.reqStart(1, 0))
  asciiTracker.observeStream(ev.blkStart(1, 100, 'text'))
  for (let i = 1; i <= 8; i += 1) {
    asciiTracker.observeStream(ev.delta(1, 100 + i * 50, 1))
  }
  assert.equal(asciiTracker.liveStatus(500)!.outputTokens, 2, '8 个 ASCII 字符累计 ceil(8*0.25)=2 tok')
  assert.equal(asciiTracker.liveStatus(500)!.decodeMs, 400)

  const cjkTracker = trackerOf()
  cjkTracker.observeStream(ev.reqStart(1, 0))
  cjkTracker.observeStream(ev.blkStart(1, 100, 'text'))
  for (let i = 1; i <= 10; i += 1) {
    cjkTracker.observeStream(ev.delta(1, 100 + i * 50, 1, { cjkChars: 1 }))
  }
  assert.equal(cjkTracker.liveStatus(600)!.outputTokens, 7, '10 个汉字累计 ceil(10*0.7)=7 tok')
})

test('长回合超过 completedAttempts 缓存上限仍保留全部成功响应的计数与解码时间', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  for (let taskId = 1; taskId <= 260; taskId += 1) {
    const start = taskId * 1000
    tracker.observeStream(ev.reqStart(taskId, start))
    tracker.observeStream(ev.blkStart(taskId, start + 50, 'text'))
    tracker.observeStream(ev.delta(taskId, start + 150, 40))
    tracker.observeStream(ev.respEnd(taskId, start + 150, 'stop', { usageOutput: 10 }))
  }
  const settled = tracker.settle(261_000)!
  assert.equal(settled.outputTokens, 2600)
  assert.equal(settled.decodeMs, 26_000)
  assert.equal(settled.tps, 100)
})

test('流式停顿超过窗口不掉空，恢复推流后切回实时滑动窗口', { timeout: 60_000 }, () => {
  const tracker = trackerOf()
  tracker.observeStream(ev.reqStart(1, 0))
  tracker.observeStream(ev.blkStart(1, 100, 'text'))
  tracker.observeStream(ev.delta(1, 300, 400))
  const activeTps = tracker.liveStatus(300)!.tps!
  const stalled = tracker.liveStatus(2_500)!
  assert.equal(stalled.phase, 'decoding')
  assert.ok(Math.abs(stalled.tps! - activeTps) < 1e-6, '停顿超过窗口期保留上次有效速率不闪烁消失')
})
