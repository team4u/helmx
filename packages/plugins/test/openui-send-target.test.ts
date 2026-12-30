/**
 * helmx:send 目标解析与非法回退测试（spec-action；自 packages/web/test/queued-pill 迁入）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { createProxyMock } from '@helmx/test-kit'
import type { ActionManifest, PluginClientContext } from '@helmx/protocol/browser'
import type { ElementNode } from '@openuidev/lang-core'
import { conversationResource } from '@helmx/protocol'
import { createContextReceiptPlugin, CONTEXT_RECEIPT_PLUGIN_ID } from '../src/context-receipt.js'
import { createMermaidPlugin } from '../src/mermaid.js'
import { createOpenUiPlugin } from '../src/openui.js'
import { createStepsPlugin, STEPS_PLUGIN_ID, STEPS_TOOL_UPDATE } from '../src/steps.js'
import { createVisualPlugin } from '../src/visual.js'
import { openMinimalRuntime } from './helpers/plugin-test-env.js'
import { checkTree, prepareProgram } from '../src/openui/program.js'
import { SequenceGate } from '../src/openui/client/card-runtime.js'
import { createClientCatalog, executeAction, parseSendTarget } from '../src/openui/client/spec-action.js'

test('parseSendTarget: 仅缺省与显式 current 使用默认会话；空串/空白显式拒绝', () => {
  // 字段缺省（undefined）或显式 current 才回退默认会话；null 是显式提供的非法值。
  for (const current of [undefined, 'current', 'conversation:current', ' conversation:current ']) {
    assert.equal(parseSendTarget(current, 12), 12)
    assert.equal(parseSendTarget(current), null)
  }
  for (const id of [7, Number.MAX_SAFE_INTEGER]) assert.equal(parseSendTarget(id), id)
  for (const target of ['conversation:42', '42']) assert.equal(parseSendTarget(target), 42)
  // An explicit invalid target must never deliver to the default conversation.
  for (const target of [null, '', '   ', 0, 1.5, 'conversation:abc', 2 ** 53]) {
    assert.equal(parseSendTarget(target, 12), null, String(target))
  }
})

test('卡片检查不执行动作，点击与刷新经宿主重新授权，插件停用撤下工具、动作和渲染器', async t => {
  const { kernel, dataDir, faux } = await openMinimalRuntime([createOpenUiPlugin(), createVisualPlugin(), createMermaidPlugin(), createStepsPlugin(), createContextReceiptPlugin()], { t })
  const { plugins, conversations } = kernel
  const { id } = await conversations.createConversation({ title: 'Card' })
  const target = { conversationId: id }
  await plugins.executeTool(STEPS_TOOL_UPDATE, { steps: [{ title: 'Keep', status: 'pending' }] }, target)
  const code = `root = Card([Button("Clear", @Call("builtin:steps.clear", {})), Button("Ask", @Send("retry"))], "Progress", @Refresh("builtin:context-receipt.get", {}, "result"))
$result = {}`
  const dir = join(dataDir, 'resource-access')
  mkdirSync(dir)
  const restrict = (role: string) => writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects:
    ['user:owner', `agent:${id}`].map(subject => ({ id: subject, groups: [], grants: [{ scope: conversationResource(id), role }] })),
  }))
  restrict('None')
  const query = { surface: 'http', authKind: 'user', intent: 'query' } as const
  for (const [plugin, tool, action, source] of [
    ['builtin:openui', 'present_ui', 'validate_spec', { language: 'ui', code }],
    ['builtin:visual', 'present_visual', 'validate', { language: 'visual', code: '<p>Hello</p>' }],
  ] as const) {
    const validator = action === 'validate_spec' ? { code } : source
    assert.ok((await plugins.invokeAction(plugin, action, validator, target, query) as { ok: boolean }).ok)
    const receipt = await plugins.invokeAction(plugin, 'present', source, target, query)
    assert.deepEqual(await plugins.executeTool(tool, source, target), receipt)
    assert.ok(plugins.listActions().filter(a => a.pluginId === plugin).every(a => a.readOnly && !a.resource && !a.stable))
  }
  const catalog = createClientCatalog(key => plugins.listActions().find(a => `${a.pluginId}.${a.id}` === key))
  const { ready } = prepareProgram(code, false, catalog)
  assert.ok(ready)
  const calls: string[] = []
  const host = createProxyMock<PluginClientContext>({
    callAction(action, input, options) {
      assert.equal(options?.conversationId, id)
      assert.equal(options?.pluginId, action === 'get' ? CONTEXT_RECEIPT_PLUGIN_ID : STEPS_PLUGIN_ID)
      calls.push(`${action}/${options?.intent ?? 'execute'}`)
      return plugins.invokeAction(options.pluginId, action, input, target, { surface: 'http', authKind: 'user', intent: options.intent })
    },
    async submitInput(text, options) {
      assert.equal(options?.conversationId, id)
      calls.push('send')
      await plugins.invokeAction('core:conversations', 'send', { ...target, text }, target, { surface: 'http', authKind: 'user' })
    },
  } satisfies Pick<PluginClientContext, 'callAction' | 'submitInput'>)
  const dispatch = (raw: unknown) => executeAction(raw, {}, ready, host, catalog, id, 'en', new SequenceGate(), () => true)
  const buttons = ready.root.props['children'] as ElementNode[]
  await assert.rejects(dispatch(ready.root.props['refresh']), { code: 'resource_forbidden' })
  restrict('Viewer')
  await dispatch(ready.root.props['refresh'])
  for (const button of buttons) await assert.rejects(dispatch(button.props['action']), { code: 'resource_forbidden' })
  assert.deepEqual(calls, ['get/query', 'get/query', 'clear/execute', 'send'])
  assert.equal(faux.state.callCount, 0)
  const view = await plugins.invokeAction(STEPS_PLUGIN_ID, 'get', target, {}, query) as { steps: unknown[] }
  assert.equal(view.steps.length, 1)
  await plugins.disable(CONTEXT_RECEIPT_PLUGIN_ID)
  await assert.rejects(dispatch(ready.root.props['refresh']), /Unknown action/)
  assert.equal(calls.length, 4)
  for (const [plugin, tool] of [['builtin:mermaid'], ['builtin:openui', 'present_ui'], ['builtin:visual', 'present_visual']] as const) {
    const visible = () => plugins.listUi().some(item => item.pluginId === plugin && item.surface === 'markdown.codeBlock')
    assert.ok(visible())
    if (!tool) assert.ok(!plugins.listActions().some(a => a.pluginId === plugin))
    await plugins.disable(plugin)
    assert.ok(!visible() && !plugins.listActions().some(a => a.pluginId === plugin))
    if (tool) {
      assert.ok(!plugins.listTools().some(item => item.name === tool))
      await assert.rejects(plugins.executeTool(tool, {}, target), { code: 'unknown_tool' })
    }
    await plugins.enable(plugin)
    assert.ok(visible())
  }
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
  const dispatch = (raw: unknown) => executeAction(raw, {}, ready, host, catalog, 19, 'en', new SequenceGate(), () => true)
  const frame = () => checkTree(ready.render(), ready.view.store, ready.defaults, catalog)
  for (const [replacement, reason] of [
    [undefined, /Unknown action/],
    [{ ...run, visibility: 'internal' }, /Internal action/],
    [{ ...run, inputSchema: { properties: { config: { properties: { token: { type: 'string', 'x-helmx': { secret: true } } } } } } }, /secret/i],
    [{ ...list, readOnly: false }, /read-only/],
  ] as const) {
    actions.set('test:jobs.run', run)
    if (replacement) actions.set(`test:jobs.${replacement.id}`, replacement)
    else actions.delete('test:jobs.run')
    assert.equal(prepareProgram(code, false, catalog).ready, null)
    assert.throws(frame, reason)
    await assert.rejects(dispatch(replacement?.id === 'list' ? ready.root.props['refresh'] : button), reason)
  }
  assert.equal(calls, 0)
  actions.set('test:jobs.list', list)
  assert.doesNotThrow(frame)
  await dispatch(button)
  assert.equal(calls, 1)
  assert.equal(prepareProgram('root = Card([Button("Open", @Open("conversation:invalid"))])', false, catalog).ready, null)
})
