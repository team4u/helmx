/**
 * helmx:send 目标解析与非法回退测试（spec-action；自 packages/web/test/queued-pill 迁入）。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseSendTarget } from '../src/openui/client/spec-action.js'

test('parseSendTarget: 仅缺省与显式 current 使用默认会话；空串/空白显式拒绝', () => {
  // 字段缺省（undefined）或显式 current 才回退默认会话；null 是显式提供的非法值。
  assert.equal(parseSendTarget(undefined, 12), 12)
  assert.equal(parseSendTarget('current', 12), 12)
  assert.equal(parseSendTarget('conversation:current', 12), 12)
  assert.equal(parseSendTarget(' conversation:current ', 12), 12)
  assert.equal(parseSendTarget(7, undefined), 7)
  assert.equal(parseSendTarget('conversation:42', undefined), 42)
  assert.equal(parseSendTarget('42', undefined), 42)
  // 空串/空白串（模板求值失败产物）绝不路由到默认会话：发错会话风险。
  assert.equal(parseSendTarget('', 12), null)
  assert.equal(parseSendTarget('   ', 12), null)
  // 无默认会话时省略 target / current 显式拒绝。
  assert.equal(parseSendTarget(undefined, undefined), null)
  assert.equal(parseSendTarget('current', undefined), null)
  assert.equal(parseSendTarget(0, 12), null)
  assert.equal(parseSendTarget(1.5, 12), null)
  assert.equal(parseSendTarget('conversation:abc', 12), null)
  // 非安全整数拒绝。
  assert.equal(parseSendTarget(2 ** 53, 12), null)
  assert.equal(parseSendTarget(Number.MAX_SAFE_INTEGER, undefined), Number.MAX_SAFE_INTEGER)
})
