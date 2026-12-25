import assert from 'node:assert/strict'
import { beforeAll, test } from 'vitest'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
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
  const dataDir = await makeTempDir('helmx-openui-validate-')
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
  app.kernel.plugins.invokeAction('builtin:openui', 'validate_spec', input) as Promise<ValidateOutput>

test('validate_spec 注册公开只读 CLI 与独立可停用的两种 Markdown 扩展', async () => {
  const manifest = app.kernel.plugins.listActions().find(a => a.pluginId === 'builtin:openui' && a.id === 'validate_spec')!
  assert.equal(manifest.visibility, 'public')
  assert.equal(manifest.exposeToPrompt, false)
  assert.equal(manifest.readOnly, true)
  assert.deepEqual(manifest.cli?.command, ['openui', 'validate'])
  for (const [id, languages] of [
    ['builtin:openui', ['ui']],
    ['builtin:visual', ['visual', 'svg']],
  ] as const) {
    const contribution = app.kernel.plugins.listUi().find(u => u.pluginId === id && u.surface === 'markdown.codeBlock')
    assert.deepEqual((contribution?.spec as { languages?: string[] }).languages, languages)
    assert.ok(app.kernel.plugins.listUi().some(u => u.pluginId === id && u.surface === 'workbench.panel'))
  }
})

test('校验器拒绝目录中不存在和内部动作，刷新需只读权限', async () => {
  const actions = app.kernel.plugins.listActions()
  const internal = actions.find(a => a.visibility === 'internal')!
  const probe = (id: string, checkActions = true) => invoke(app, { code: `root = Card([Button("Go", @Call("${id}", {}))])`, checkActions })
  const result = await probe('core:nodes.list')
  assert.ok(result.ok, JSON.stringify(result.issues))
  assert.deepEqual(result.stats.components.sort(), ['Button', 'Card'])
  assert.ok(!(await probe(`${internal.pluginId}.${internal.id}`)).ok)
  assert.ok(!(await probe('test:missing.missing')).ok)
  assert.ok((await probe('test:missing.missing', false)).ok)
  for (const [id, ok] of [
    ['core:nodes.list', true],
    ['core:conversations.delete', false],
  ] as const) {
    const res = await invoke(app, { code: `root = Card([Text("ok")], "Nodes", @Refresh("${id}", {}, "result"))\n$result = []` })
    assert.equal(res.ok, ok, JSON.stringify(res.issues))
  }
  assert.ok(!(await invoke(app, { code: 'root = Card([Unknown(123)])' })).ok)
  await assert.rejects(() => invoke(app, {}))
})

test('动作标识与 run_action 一致，误用冒号时提示真实目录中的写法', async () => {
  for (const checkActions of [true, false]) {
    for (const [expression, expected] of [
      ['Card([Button("Check", @Call("builtin:openui:validate_spec", {}))])', 'builtin:openui.validate_spec'],
      ['Card([], "Nodes", @Refresh("core:nodes:list", {}, "items"))', 'core:nodes.list'],
    ] as const) {
      const code = `root = ${expression}\n$items = []`
      const result = await invoke(app, { code, checkActions })
      assert.equal(result.ok, false)
      assert.equal(result.issues[0]?.code, 'invalid_action')
      assert.ok(result.issues[0]?.message.includes(expected), JSON.stringify(result.issues))
    }
  }
})

test('根 refresh 真实传输路径：文档示例 core:nodes.list 经真实 Hub + intent=query 返回节点数组，非法 intent 400', async t => {
  const app = await openHelmxApp({ t, prefix: 'helmx-openui-refresh-' })
  const hub = await startHub({ kernel: app.kernel as never, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))
  const setup = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'openui-refresh-密码' }),
  })
  assert.ok(setup.status === 200, `auth setup ${setup.status}`)
  const { token } = (await setup.json()) as { token: string }
  const post = (query: string) =>
    fetch(`${hub.url}/api/actions/core%3Anodes/list${query}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ input: {} }),
    })

  // 卡片根 refresh（文档示例）固定以 intent:'query' 发起：真实 HTTP → 内核 prepareAction 只读门控 → 真实 nodes.list handler
  const refreshed = await post('?intent=query')
  assert.ok(refreshed.status === 200, `refresh ${refreshed.status}: ${await refreshed.clone().text()}`)
  const nodes = (await refreshed.json()) as unknown
  assert.ok(Array.isArray(nodes), 'core:nodes.list returns a bare array (CORE_ARRAY_OUTPUT_SCHEMA)')
  const local = (nodes as Array<Record<string, unknown>>).find(n => n['id'] === 'local')
  assert.ok(local !== undefined && typeof local['online'] === 'boolean', `local node present: ${JSON.stringify(local)}`)
  assert.ok(
    typeof (local!['health'] as Record<string, unknown> | undefined)?.['uptimeSec'] === 'number',
    'NodeInfo.health.uptimeSec is numeric (docs example binds it as integer seconds)',
  )

  // intent 严格三态（#161/#182）：空串与重复一律 400，且不进入 handler
  for (const bad of ['?intent=', '?intent=query&intent=query']) {
    const res = await post(bad)
    assert.ok(res.status === 400, `${bad} -> ${res.status}`)
  }
})

test('插件可独立停启，界面、校验动作和技能随对应插件撤下并恢复', async t => {
  const lifecycle = await openHelmxApp({ t, prefix: 'cards-lifecycle-' })
  const { kernel } = lifecycle
  const { plugins, skills } = kernel
  for (const [id, skill, other] of [
    ['builtin:visual', 'visual-cards', 'builtin:openui'],
    ['builtin:openui', 'generative-ui', 'builtin:visual'],
  ] as const) {
    const visible = () =>
      plugins
        .listUi()
        .filter(u => u.pluginId === id)
        .map(u => u.surface)
        .sort()
    const active = async () => (await skills.list()).some(s => s.id === skill && s.managedByPlugin === id)
    assert.ok(await active())
    await plugins.disable(id)
    assert.deepEqual(visible(), [])
    assert.ok(!(await active()))
    assert.ok(!plugins.listActions().some(a => a.pluginId === id))
    assert.ok(plugins.listUi().some(u => u.pluginId === other && u.surface === 'markdown.codeBlock'))
    await plugins.enable(id)
    assert.ok(await active())
    assert.deepEqual(visible(), ['markdown.codeBlock', 'workbench.panel'])
  }
  assert.ok((await skills.readFile('generative-ui', 'references/components.md')).includes('ChoiceGroup('))
  assert.ok((await invoke(lifecycle, { code: 'root = Card([Text("test")])' })).ok)
})

test('跳过普通动作目录检查也不能将机密传给会话或打开无效目标', async () => {
  for (const checkActions of [true, false]) {
    for (const code of [
      'root = Card([TextInput("Password",null,@Call("core:conversations.send",{text:@Event("value")}),{secret:true})])',
      'root = Card([Button("Open", @Open("conversation:invalid"))])',
    ])
      assert.ok(!(await invoke(app, { code, checkActions })).ok)
  }
})
