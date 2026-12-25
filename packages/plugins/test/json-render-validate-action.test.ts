/**
 * builtin:json-render `validate_spec` Action 集成测试（真实 createHelmx 组合，零 mock）。
 *
 * 覆盖：动作注册（public / exposeToPrompt:false / idempotent / CLI 命令与 --spec-file）、双输入互斥与必填、
 * 原始 JSON 解析失败诊断、与同源契约一致的路径诊断、按实时动作目录诊断未注册/internal 动作、输出形状（limits/components/actionTypes）。
 */
import assert from 'node:assert/strict'
import { beforeAll, test } from 'vitest'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { SPEC_LIMITS, SPEC_COMPONENT_NAMES, SPEC_ACTION_TYPES } from '../src/json-render/spec-contract.js'
import { startHub } from '@helmx/hub-http'
import { openHelmxApp } from './helpers/hub-app-harness.js'

interface ValidateOutput {
  ok: boolean
  issues: Array<{ path: string; code: string; message: string; severity: 'error' | 'warning' }>
  stats: { nodes: number; depth: number; components: string[] }
  limits: Record<string, number>
  components: string[]
  actionTypes: string[]
}

// Catalog and validation are read-only. The authenticated HTTP test owns a separate Hub.
let app: Awaited<ReturnType<typeof openHelmxApp>>
beforeAll(async () => {
  const dataDir = await makeTempDir('helmx-jr-validate-')
  try {
    app = await openHelmxApp({ dataDir })
  } catch (error) {
    await cleanupDir(dataDir)
    throw error
  }
  return async () => {
    await app.close()
    await cleanupDir(dataDir)
  }
})

const invoke = (app: Awaited<ReturnType<typeof openHelmxApp>>, input: unknown): Promise<ValidateOutput> =>
  app.kernel.plugins.invokeAction('builtin:json-render', 'validate_spec', input) as Promise<ValidateOutput>

test('validate_spec 注册为 public 幂等动作，带 CLI（json-render validate + --spec-file），默认不进提示词', async () => {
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

test('validate_spec：spec 对象 / specJson 原文均可，二者互斥且至少一个；原文解析失败成为 spec_not_object 诊断', async () => {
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

test('validate_spec：根 refresh 用真实 ActionManifest.readOnly 给静态前置反馈（只读无提示、非只读 warning、checkActions=false 纯结构）', async () => {
  const nodesList = app.kernel.plugins.listActions().find((a) => a.pluginId === 'core:nodes' && a.id === 'list')
  assert.ok(nodesList, 'core:nodes.list must be registered')
  assert.equal(nodesList.readOnly, true, '@querygate marks core:nodes.list readOnly')
  const readOnlyIds = app.kernel.plugins.listActions().filter((a) => a.readOnly === true).map((a) => `${a.pluginId}:${a.id}`)
  const notReadOnly = app.kernel.plugins.listActions().find((a) => a.visibility === 'public' && a.readOnly !== true && a.pluginId !== 'builtin:json-render')
  assert.ok(notReadOnly, 'fixture expects a public non-readOnly action')
  const writer = `${notReadOnly.pluginId}:${notReadOnly.id}`
  const refresh = (actionId: string, pluginId: string) => ({ type: 'helmx:action', pluginId, actionId, resultKey: 'nodes' })
  const spec = (r: unknown) => ({ component: 'Text', text: 'x', refresh: r })

  // 只读动作（真实目录）：零 readOnly 提示
  const ro = await invoke(app, { spec: spec(refresh('list', 'core:nodes')) })
  assert.equal(ro.ok, true, JSON.stringify(ro.issues))
  assert.equal(ro.issues.some((i) => i.code === 'action_not_read_only' || i.code === 'path_not_found'), false, JSON.stringify(ro.issues))

  // 非只读动作：仅 warning，ok 仍为 true（服务端 intent:'query' 门控才是权威）
  const notRo = await invoke(app, { spec: spec(refresh(notReadOnly.id, notReadOnly.pluginId)) })
  assert.equal(notRo.ok, true)
  const issue = notRo.issues.find((i) => i.code === 'action_not_read_only')
  assert.ok(issue && issue.severity === 'warning' && issue.path === '/refresh/actionId' && issue.message.includes(writer), JSON.stringify(notRo.issues))

  // checkActions:false：纯结构检查，不查目录（无 readOnly 提示、无未注册提示）
  const structural = await invoke(app, { spec: spec(refresh('list', 'core:nodes')), checkActions: false })
  assert.equal(structural.ok, true)
  assert.equal(structural.issues.length, 0, JSON.stringify(structural.issues))

  // 至少一个真实只读动作可用于文档刷新示例
  assert.ok(readOnlyIds.length > 0, 'runtime must expose at least one readOnly action for refresh examples')
})

test('根 refresh 真实传输路径：文档示例 core:nodes.list 经真实 Hub + intent=query 返回节点数组，非法 intent 400', { timeout: 60_000 }, async (t) => {
  const app = await openHelmxApp({ t, prefix: 'helmx-jr-refresh-' })
  const hub = await startHub({ kernel: app.kernel as never, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))
  const setup = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'json-render-refresh-密码' }),
  })
  assert.ok(setup.status === 200, `auth setup ${setup.status}`)
  const { token } = (await setup.json()) as { token: string }
  const post = (query: string) =>
    fetch(`${hub.url}/api/actions/core%3Anodes/list${query}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ input: {} }),
    })

  // 卡片根 refresh（文档示例）固定以 intent:'query' 发起：真实 HTTP → 内核 prepareAction 只读门控 → 真实 nodes.list handler
  const refreshed = await post('?intent=query')
  assert.ok(refreshed.status === 200, `refresh ${refreshed.status}: ${await refreshed.clone().text()}`)
  const nodes = (await refreshed.json()) as unknown
  assert.ok(Array.isArray(nodes), 'core:nodes.list returns a bare array (CORE_ARRAY_OUTPUT_SCHEMA)')
  const local = (nodes as Array<Record<string, unknown>>).find((n) => n['id'] === 'local')
  assert.ok(local !== undefined && typeof local['online'] === 'boolean', `local node present: ${JSON.stringify(local)}`)
  assert.ok(typeof (local!['health'] as Record<string, unknown> | undefined)?.['uptimeSec'] === 'number', 'NodeInfo.health.uptimeSec is numeric (docs example binds it as integer seconds)')

  // intent 严格三态（#161/#182）：空串与重复一律 400，且不进入 handler
  for (const bad of ['?intent=', '?intent=query&intent=query']) {
    const res = await post(bad)
    assert.ok(res.status === 400, `${bad} -> ${res.status}`)
  }
})

test('validate_spec：按实时动作目录诊断 helmx:action 引用——未注册告警、internal 动作阻断、checkActions=false 跳过', async () => {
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
