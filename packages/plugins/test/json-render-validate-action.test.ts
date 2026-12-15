/**
 * builtin:json-render `validate_spec` Action 集成测试（真实 createHelmx 组合，零 mock）。
 *
 * 覆盖：动作注册（public / exposeToPrompt:false / idempotent / CLI 命令与 --spec-file）、双输入互斥与必填、
 * 原始 JSON 解析失败诊断、与同源契约一致的路径诊断、按实时动作目录诊断未注册/internal 动作、输出形状（limits/components/actionTypes）。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { SPEC_LIMITS, SPEC_COMPONENT_NAMES, SPEC_ACTION_TYPES } from '../src/json-render/spec-contract.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

interface ValidateOutput {
  ok: boolean
  issues: Array<{ path: string; code: string; message: string; severity: 'error' | 'warning' }>
  stats: { nodes: number; depth: number; components: string[] }
  limits: Record<string, number>
  components: string[]
  actionTypes: string[]
}

const invoke = (app: Awaited<ReturnType<typeof openHelmxApp>>, input: unknown): Promise<ValidateOutput> =>
  app.kernel.plugins.invokeAction('builtin:json-render', 'validate_spec', input) as Promise<ValidateOutput>

test('validate_spec 注册为 public 幂等动作，带 CLI（json-render validate + --spec-file），默认不进提示词', async (t) => {
  const app = await openHelmxApp({ t, prefix: 'helmx-jr-validate-' })
  const manifest = app.kernel.plugins.listActions().find((a) => a.pluginId === 'builtin:json-render' && a.id === 'validate_spec')
  assert.ok(manifest, 'validate_spec must be registered')
  assert.equal(manifest.visibility, 'public')
  assert.equal(manifest.exposeToPrompt, false)
  assert.equal(manifest.idempotent, true)
  assert.deepEqual(manifest.cli?.command, ['json-render', 'validate'])
  assert.deepEqual(manifest.cli?.positional, [{ field: 'specJson', required: false }])
  assert.deepEqual(manifest.cli?.jsonFileFields, ['spec'])
  assert.equal(app.kernel.plugins.listActions().filter((a) => a.pluginId === 'builtin:json-render').length, 1, '插件只注册这一个动作')

  // 右侧工作台「固定卡片」面板（@workspace client/workspace/workbench.tsx::JsonRenderWorkbenchPanel）
  const panel = app.kernel.plugins.listUi().find((u) => u.pluginId === 'builtin:json-render' && u.surface === 'workbench.panel')
  assert.ok(panel, 'workbench.panel must be registered')
  const spec = panel.spec as Record<string, unknown>
  assert.equal(spec['id'], 'pinned-cards')
  assert.deepEqual(spec['client'], { module: 'workspace/workbench.tsx', export: 'JsonRenderWorkbenchPanel' })
  assert.deepEqual(spec['label'], { en: 'JSON Cards', 'zh-CN': 'JSON 卡片' })
})

test('validate_spec：spec 对象 / specJson 原文均可，二者互斥且至少一个；原文解析失败成为 spec_not_object 诊断', async (t) => {
  const app = await openHelmxApp({ t, prefix: 'helmx-jr-validate-' })
  const good = await invoke(app, { spec: { component: 'Card', title: 't', children: ['hello', { component: 'Text', text: 'x' }] } })
  assert.equal(good.ok, true)
  assert.deepEqual(good.issues, [])
  assert.deepEqual(good.stats, { nodes: 3, depth: 2, components: ['Card', 'Text'] })

  const raw = await invoke(app, { specJson: '{"component":"Text","text":"{$state.mode}"}' })
  assert.equal(raw.ok, true)
  assert.equal(raw.issues.some((i) => i.code === 'scope_not_declared' && i.path === '/text'), true, '未声明 state 的作用域引用给出 warning')

  const broken = await invoke(app, { specJson: '{"component":"Text",' })
  assert.equal(broken.ok, false)
  assert.deepEqual(broken.issues.map((i) => [i.path, i.code, i.severity]), [['', 'spec_not_object', 'error']])
  assert.match(broken.issues[0]!.message, /not valid JSON/)

  await assert.rejects(() => invoke(app, {}), /requires either spec|specJson/)
  await assert.rejects(() => invoke(app, { spec: {}, specJson: '{}' }), /only one of spec or specJson/)

  const output = await invoke(app, { spec: { component: 'Stack', children: [{ component: 'Text' }, { component: 'Text', text: 'ok' }] } })
  assert.equal(output.ok, false)
  assert.deepEqual(output.issues.map((i) => [i.path, i.code]), [['/children/0/text', 'required_prop_missing']])
  assert.deepEqual(output.limits, SPEC_LIMITS)
  assert.deepEqual(output.components, [...SPEC_COMPONENT_NAMES])
  assert.deepEqual(output.actionTypes, [...SPEC_ACTION_TYPES])
})

test('validate_spec：按实时动作目录诊断 helmx:action 引用——未注册告警、internal 动作阻断、checkActions=false 跳过', async (t) => {
  const app = await openHelmxApp({ t, prefix: 'helmx-jr-validate-' })
  const live = app.kernel.plugins.listActions()
  const internal = live.find((a) => a.visibility === 'internal')
  assert.ok(internal, 'fixture expects at least one internal action (builtin:worktree.acquire_worktree)')
  const publicAction = live.find((a) => a.visibility !== 'internal' && a.pluginId !== 'builtin:json-render')!
  const known = `${publicAction.pluginId}:${publicAction.id}`
  const unknown = `${publicAction.pluginId}:__not_registered__`
  const forbidden = `${internal.pluginId}:${internal.id}`

  const probe = (actionId: string) => invoke(app, { spec: { component: 'Button', label: 'x', action: { type: 'helmx:action', pluginId: publicAction.pluginId, actionId } } })

  const okRes = await probe(publicAction.id)
  assert.equal(okRes.ok, true, JSON.stringify(okRes.issues))
  assert.equal(okRes.issues.some((i) => i.code === 'path_not_found'), false)

  const unknownRes = await probe('__not_registered__')
  assert.equal(unknownRes.ok, true, '未注册仅告警，不阻断')
  assert.ok(unknownRes.issues.some((i) => i.code === 'path_not_found' && i.path === '/action/actionId' && i.message.includes(unknown)))

  const skipped = await invoke(app, { spec: { component: 'Button', label: 'x', action: { type: 'helmx:action', pluginId: publicAction.pluginId, actionId: '__not_registered__' } }, checkActions: false })
  assert.equal(skipped.issues.some((i) => i.code === 'path_not_found'), false)

  const blocked = await invoke(app, { spec: { component: 'Button', label: 'x', action: { type: 'helmx:action', pluginId: internal.pluginId, actionId: internal.id } } })
  assert.equal(blocked.ok, false)
  assert.ok(blocked.issues.some((i) => i.code === 'dangerous_input' && i.path === '/action/actionId' && i.message.includes(forbidden)))

  const dangerous = await invoke(app, { spec: { component: 'Button', label: 'x', action: { type: 'helmx:open', target: 'javascript:alert(1)' } } })
  assert.ok(dangerous.issues.some((i) => i.code === 'dangerous_input' && i.path === '/action/target'))

  const stateKey = await invoke(app, { spec: { component: 'Button', label: 'x', action: { type: 'state:set', key: '__proto__', value: 1 } } })
  assert.ok(stateKey.issues.some((i) => i.code === 'invalid_state_key' && i.path === '/action/key'))
})
