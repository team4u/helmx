/**
 * builtin:token-speed 显式请求身份对账与边界回归测试：
 *
 * 1. 中断重试：attempt 1 aborted/error 废弃段彻底剔除，attempt 2 成功总量精确对账；
 * 2. 瞬时工具轮（< 1ms 切轮）：按 taskId 精确分段，间隙绝不进 decodeMs；
 * 3. 多轮失败重试：失败段用量作废，保留此前的有效测速；
 * 4. 延迟响应（deferred）作废与旧任务/旧 attempt 乱序守卫；
 * 5. 长回合合计、字符累计估算、流式停顿、集中推送和未计时推理。
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { trackerOf, reqStart, blkStart, chunk, blkEnd, respEnd } from './helpers/token-speed-events.js'

test('回归 1：中断重试的 aborted/error 尝试（含 usage）彻底剔除——最终总量 120 非 240', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(7, 0, 1))
  tracker.observeStream(blkStart(7, 100, 'text', { attempt: 1 }))
  tracker.observeStream(chunk(7, 200, 'text', 400, { attempt: 1, usageOutput: 80 }))
  tracker.observeStream(respEnd(7, 250, 'aborted', { attempt: 1, usageOutput: 80 }))
  assert.equal(tracker.liveStatus(250), undefined, '唯一失败尝试作废后清空状态')

  tracker.observeStream(reqStart(7, 1000, 2))
  tracker.observeStream(blkStart(7, 1100, 'text', { attempt: 2 }))
  tracker.observeStream(chunk(7, 1100, 'text', 180, { attempt: 2 }))
  tracker.observeStream(chunk(7, 1200, 'text', 300, { attempt: 2 }))
  tracker.observeStream(blkEnd(7, 1200, 'text', { attempt: 2 }))
  tracker.observeStream(respEnd(7, 1200, 'stop', { attempt: 2, usageOutput: 120 }))

  const status = tracker.liveStatus(1200)!
  assert.equal(status.outputTokens, 120, '废弃 attempt 1 剔除，只计 attempt 2 的权威 120')
  assert.equal(status.source, 'provider')
  assert.equal(status.ttftMs, 100, 'retry 成功后 TTFT 重新测量为 1100 - 1000 = 100ms')

  // 迟到旧 attempt 帧与重复消费均无效
  tracker.observeStream(chunk(7, 1300, 'text', 400, { attempt: 1 }))
  tracker.observeStream(respEnd(7, 1350, 'stop', { attempt: 2, usageOutput: 999 }))
  assert.equal(tracker.liveStatus(1350)!.outputTokens, 120)
})

test('回归 2：短工具轮瞬时切换——按 taskId 精确分段，间隙绝不入 decodeMs', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 30, 'toolCall', { chars: 4 }))
  tracker.observeStream(chunk(1, 40, 'toolCall', 18))
  tracker.observeStream(chunk(1, 60, 'toolCall', 28))
  tracker.observeStream(blkEnd(1, 60, 'toolCall'))
  tracker.observeStream(respEnd(1, 60, 'toolUse', { usageOutput: 20 }))

  tracker.observeStream(reqStart(2, 1000))
  tracker.observeStream(blkStart(2, 1050, 'text'))
  tracker.observeStream(chunk(2, 1050, 'text', 80))
  assert.equal(tracker.liveStatus(1050)!.rate, undefined, '下一段还没有足够的实时样本')

  tracker.observeStream(chunk(2, 1350, 'text', 400))
  tracker.observeStream(blkEnd(2, 1350, 'text'))
  tracker.observeStream(respEnd(2, 1350, 'stop', { usageOutput: 100 }))

  const settled = tracker.settle(1400)!
  assert.equal(settled.outputTokens, 120)
  assert.equal(settled.rate?.ms, 30 + 300)
  assert.ok(Math.abs(settled.rate!.tps - (120 / 330) * 1000) < 1e-6)
})

test('失败重试恢复最近一次已结算的测速，丢弃失败段的数据', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 100, 'toolCall', { chars: 4 }))
  tracker.observeStream(chunk(1, 100, 'toolCall', 96))
  tracker.observeStream(chunk(1, 300, 'toolCall', 100))
  tracker.observeStream(respEnd(1, 300, 'toolUse', { usageOutput: 50 }))
  const round1Tps = tracker.liveStatus(300)!.rate!.tps
  assert.ok(Math.abs(round1Tps - 250) < 1e-6)

  tracker.observeStream(reqStart(2, 500, 1))
  assert.equal(tracker.liveStatus(500)?.previousRate?.tps, 250)
  tracker.observeStream(chunk(2, 610, 'text', 400, { attempt: 1 }))
  tracker.observeStream(chunk(2, 810, 'text', 400, { attempt: 1 }))
  assert.equal(tracker.liveStatus(810)?.rate?.tps, 500)
  tracker.observeStream(respEnd(2, 820, 'error', { attempt: 1 }))

  const waiting = tracker.liveStatus(820)!
  assert.deepEqual([waiting.phase, waiting.outputTokens, waiting.rate, waiting.previousRate?.tps], ['decoding', 50, undefined, 250])
  const interrupted = tracker.settle(830, true)
  assert.deepEqual([interrupted?.phase, interrupted?.rate, interrupted?.previousRate?.tps], ['settled', undefined, 250])
})

test('边界：deferred 响应与乱序低 taskId/attempt 帧不污染当前统计', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(5, 0))
  tracker.observeStream(blkStart(5, 100, 'text'))
  tracker.observeStream(chunk(5, 200, 'text', 400))
  tracker.observeStream(respEnd(5, 200, 'deferred'))
  assert.equal(tracker.liveStatus(200), undefined, 'deferred 挂起响应不计入速率')

  tracker.observeStream(reqStart(6, 300))
  tracker.observeStream(blkStart(6, 400, 'text'))
  tracker.observeStream(chunk(6, 500, 'text', 400))
  tracker.observeStream(chunk(4, 520, 'text', 9999))
  tracker.observeStream(respEnd(6, 500, 'stop', { usageOutput: 100 }))
  assert.equal(tracker.settle(550)!.outputTokens, 100)
})

test('精度：逐字小帧按累计量取整，ASCII 与 CJK 均不因碎片化倍增', () => {
  for (const [chars, cjkChars, tokens] of [[8, 0, 2], [10, 1, 7]] as const) {
    const tracker = trackerOf()
    tracker.observeStream(reqStart(1, 0))
    tracker.observeStream(blkStart(1, 100, 'text'))
    for (let i = 1; i <= chars; i += 1) tracker.observeStream(chunk(1, 100 + i * 50, 'text', 1, { cjkChars }))
    const status = tracker.liveStatus(100 + chars * 50)!
    assert.equal(status.outputTokens, tokens, `${chars} 个${cjkChars ? '汉字' : 'ASCII 字符'}按累计量取整`)
  }
})

test('长回合保留全部成功响应的计数与解码时间', () => {
  const tracker = trackerOf()
  for (let taskId = 1; taskId <= 260; taskId += 1) {
    const start = taskId * 1000
    tracker.observeStream(reqStart(taskId, start))
    tracker.observeStream(blkStart(taskId, start + 50, 'text'))
    tracker.observeStream(chunk(taskId, start + 50, 'text', 20))
    tracker.observeStream(chunk(taskId, start + 150, 'text', 20))
    tracker.observeStream(respEnd(taskId, start + 150, 'stop', { usageOutput: 10 }))
  }
  const settled = tracker.settle(261_000)!
  assert.equal(settled.outputTokens, 2600)
  assert.equal(settled.rate?.ms, 26_000)
  assert.equal(settled.rate?.tps, 100)
})

test('流式停顿超过窗口不掉空，恢复推流后切回实时滑动窗口', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 100, 'text'))
  tracker.observeStream(chunk(1, 100, 'text', 200))
  tracker.observeStream(chunk(1, 300, 'text', 200))
  const activeTps = tracker.liveStatus(300)!.rate!.tps
  const stalled = tracker.liveStatus(2_500)!
  assert.equal(stalled.phase, 'decoding')
  assert.ok(Math.abs(stalled.rate!.tps - activeTps) < 1e-6, '停顿超过窗口期保留上次有效速率不闪烁消失')
})

test('短突发、集中推送和单块延迟关闭均按端到端时间计算', () => {
  for (const [first, second, end] of [[8_200, 8_430, 8_455], [400, 3_400, 3_500], [1_000, 1_000, 1_050]] as const) {
    const tracker = trackerOf()
    tracker.observeStream(reqStart(1, 0))
    tracker.observeStream(blkStart(1, first, 'text'))
    tracker.observeStream(chunk(1, first, 'text', 32))
    assert.equal(tracker.liveStatus(first)?.rate, undefined)
    tracker.observeStream(chunk(1, second, 'text', 1536))
    assert.equal(tracker.liveStatus(second)?.rate, undefined)
    tracker.observeStream(blkEnd(1, end, 'text'))
    tracker.observeStream(respEnd(1, end, 'stop', { usageOutput: 392 }))
    const settled = tracker.settle(end)!
    assert.equal(settled.ttftMs, first)
    assert.deepEqual(settled.rate, { basis: 'end_to_end', tokens: 392, ms: end, tps: 392_000 / end, source: 'provider' })
  }
})

test('流式和整包混合时只汇总可测段，整段用量提前到达时仍可估算实时速率', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 8_200, 'text', { usageOutput: 392 }))
  for (let at = 8_200; at <= 12_200; at += 500) {
    tracker.observeStream(chunk(1, at, 'text', 176))
  }
  const live = tracker.liveStatus(12_200)!
  assert.deepEqual(live.rate, { basis: 'decode', tps: 88, tokens: 88, ms: 1_000, source: 'estimate' })
  tracker.observeStream(respEnd(1, 12_200, 'toolUse', { usageOutput: 392 }))
  assert.equal(tracker.liveStatus(12_200)?.rate?.tps, 98)

  tracker.observeStream(reqStart(2, 20_000))
  tracker.observeStream(chunk(2, 20_500, 'toolCall', 1_600))
  tracker.observeStream(respEnd(2, 20_500, 'stop', { usageOutput: 400 }))
  const settled = tracker.settle(20_600)!
  assert.equal(settled.outputTokens, 792)
  assert.deepEqual(settled.rate, { basis: 'decode', tps: 98, tokens: 392, ms: 4_000, source: 'provider' })
})

test('瞬时推理摘要无法计时，结算只使用正文和工具调用 token', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 4_900, 'thinking'))
  tracker.observeStream(chunk(1, 4_900, 'thinking', 500))
  tracker.observeStream(blkEnd(1, 5_000, 'thinking'))
  for (let at = 5_000; at <= 6_500; at += 375) tracker.observeStream(chunk(1, at, 'text', 160))
  tracker.observeStream(respEnd(1, 6_500, 'stop', { usageOutput: 2200, usageReasoning: 2000 }))
  const settled = tracker.settle(6_500)!
  assert.equal(settled.outputTokens, 2200)
  assert.deepEqual(settled.rate, {
    basis: 'decode', tps: 200_000 / 1_500, tokens: 200, ms: 1_500, source: 'provider', excludesUnobservedReasoning: true,
  })
})

test('有可计时起点的静默推理保留在解码速度中', () => {
  const tracker = trackerOf()
  tracker.observeStream(reqStart(1, 0))
  tracker.observeStream(blkStart(1, 100, 'thinking'))
  tracker.observeStream(blkEnd(1, 5_100, 'thinking'))
  tracker.observeStream(chunk(1, 5_100, 'text', 40))
  tracker.observeStream(chunk(1, 5_300, 'text', 40))
  tracker.observeStream(respEnd(1, 5_300, 'stop', { usageOutput: 270, usageReasoning: 250 }))
  const settled = tracker.settle(5_300)!
  assert.deepEqual(settled.rate, { basis: 'decode', tps: 270_000 / 5_200, tokens: 270, ms: 5_200, source: 'provider' })
})
