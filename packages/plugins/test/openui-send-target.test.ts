/**
 * helmx:send 目标解析与非法回退测试（spec-action；自 packages/web/test/queued-pill 迁入）。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createProxyMock } from '@helmx/test-kit'
import type { ActionManifest, PluginClientContext } from '@helmx/protocol/browser'
import type { ElementNode } from '@openuidev/lang-core'
import { checkTree, prepareProgram } from '../src/openui/program.js'
import { SequenceGate } from '../src/openui/client/card-runtime.js'
import { createClientCatalog, executeAction, parseSendTarget } from '../src/openui/client/spec-action.js'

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

test('客户端目录在准备、重绘和派发时检查当前动作，拒绝下线、内部与已撤销的刷新权限', async () => {
  const code = `root = Card([Button("Run", @Call("test:jobs.run", {}))], "Tasks", @Refresh("test:jobs.list", {}, "result"))
$result = []`
  const actions = new Map<string, ActionManifest>()
  const getAction = (id: string) => actions.get(id)
  const catalog = createClientCatalog(getAction)
  let calls = 0
  const host = createProxyMock<PluginClientContext>({ callAction: async () => { calls++ } })
  const action = (id: string): ActionManifest => ({
    pluginId: 'test:jobs', id, description: 'Test', inputSchema: {}, outputSchema: {}, readOnly: id === 'list',
  })
  const list = action('list')
  const run = action('run')
  actions.set('test:jobs.list', list)
  actions.set('test:jobs.run', run)
  const { ready } = prepareProgram(code, false, catalog)
  assert.ok(ready)
  const button = (ready.root.props['children'] as ElementNode[])[0]!.props['action']
  const dispatch = (raw: unknown) => executeAction(raw, {}, ready, host, getAction, 19, 'en', new SequenceGate(), () => true)
  const frame = () => checkTree(ready.render(), ready.view.store, ready.defaults, catalog)
  actions.delete('test:jobs.run')
  assert.equal(prepareProgram(code, false, catalog).ready, null)
  assert.throws(frame, /Unknown action/)
  await assert.rejects(dispatch(button), /Unknown action/)
  actions.set('test:jobs.run', { ...run, visibility: 'internal' })
  assert.throws(frame, /Internal action/)
  await assert.rejects(dispatch(button), /Internal action/)
  actions.set('test:jobs.run', { ...run, inputSchema: {
    properties: { config: { properties: { token: { type: 'string', 'x-helmx': { secret: true } } } } },
  } })
  await assert.rejects(dispatch(button), /secret/i)
  actions.set('test:jobs.run', run)
  actions.set('test:jobs.list', { ...list, readOnly: false })
  assert.equal(prepareProgram(code, false, catalog).ready, null)
  assert.throws(frame, /read-only/)
  await assert.rejects(dispatch(ready.root.props['refresh']), /read-only/)
  assert.equal(calls, 0)
  actions.set('test:jobs.list', list)
  assert.doesNotThrow(frame)
  await dispatch(button)
  assert.equal(calls, 1)
  assert.equal(prepareProgram('root = Card([Button("Open", @Open("conversation:invalid"))])', false, catalog).ready, null)
})
