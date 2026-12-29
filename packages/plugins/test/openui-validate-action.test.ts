import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeAll, test } from 'vitest'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { isJsonObject, type ActionManifest } from '@helmx/protocol'
import { createOpenUiPlugin } from '../src/openui.js'
import { createVisualPlugin } from '../src/visual.js'
import { createWorktreePlugin } from '../src/worktree.js'
import { validateOpenUi } from '../src/openui/validate.js'
import { startHub } from '@helmx/hub-http'
import { openHelmxApp } from './helpers/hub-app-harness.js'

type ValidateOutput = ReturnType<typeof validateOpenUi>

// HTTP 只读查询复用目录。停启测试单独装配，避免改动共享目录。
let app: Awaited<ReturnType<typeof openHelmxApp>>
beforeAll(async () => {
  const dataDir = await makeTempDir('helmx-openui-validate-')
  try {
    // worktree 提供真实的 internal 动作，用于验证目录访问限制。
    app = await openHelmxApp({ dataDir, builtinFactories: [createWorktreePlugin, createOpenUiPlugin, createVisualPlugin] })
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
    ['builtin:visual', ['visual', 'svg', 'html-preview']],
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
  const lifecycle = await openHelmxApp({ t, prefix: 'cards-lifecycle-', builtinFactories: [createOpenUiPlugin, createVisualPlugin] })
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
    assert.deepEqual(visible(), ['markdown.codeBlock', 'tool.view', 'workbench.panel'])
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

test('validate_spec 与共享入口按真实动作契约定位静态入参', async () => {
  const actions = app.kernel.plugins.listActions()
  const code = `root = Card([Text("ready")])
  unused = @Call("core:conversations.get", {
    conversationId: "oops"
  })`
  const result = await invoke(app, { code })
  assert.deepEqual(result, validateOpenUi(code, actions))
  assert.equal(result.ok, false)
  const issue = result.issues[0]!
  assert.equal(issue.code, 'invalid_input')
  assert.equal(issue.path, '/unused/input/conversationId')
  assert.deepEqual([issue.line, issue.column], [3, 21])
  assert.match(issue.suggestion, /conversationId/)
  assert.doesNotMatch(JSON.stringify(result), /oops/)
  const absent = await invoke(app, { code: 'root = Card([Button("Get", @Call("core:conversations.get"))])' })
  assert.equal(absent.ok, false)
  assert.match(absent.issues[0]!.message, /conversationId/)
})

test('静态输入覆盖不可达分支、别名、数组和混合事件中的必填键与额外键', () => {
  const manifest: ActionManifest = {
    pluginId: 'test', id: 'save', description: 'Save', readOnly: true, outputSchema: {},
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['id', 'rows'],
      properties: {
        id: { type: 'integer', minimum: 1 },
        rows: { type: 'array', items: { type: 'object', required: ['n'], properties: { n: { type: 'integer', minimum: 1 } } } },
      },
    },
  }
  const validate = (input: string) => validateOpenUi(`root = Card([true ? Text("ok") : SchemaForm({type:"object",properties:{}}, @Call("test.save", alias))])
$choice = "later"
alias = payload
payload = ${input}`, [manifest])
  for (const valid of ['@Event("form")', '{id:$choice, rows:[{n:@Event("value")}] }', '{id:1, rows:[]}', '{id:@Event("form.id"), rows:$choice}']) {
    const result = validate(valid)
    assert.ok(result.ok, JSON.stringify(result.issues))
  }
  for (const [input, field] of [
    ['{id:@Event("value")}', '/rows'],
    ['{id:1, rows:[], extra:@Event("value")}', '/extra'],
    ['{id:0, rows:@Event("form.rows")}', '/id'],
    ['{id:1 - 1, rows:[]}', '/id'],
    ['{id:$choice, rows:[{n:@Event("value")},{n:"bad"}]}', '/rows/1/n'],
    ['{id:@Event("value"), rows:[{}]}', '/rows/0/n'],
  ] as const) {
    const result = validate(input)
    assert.equal(result.ok, false, input)
    const issue = result.issues[0]!
    assert.equal(issue.path, `/root/input${field}`)
    assert.equal(issue.line, 4)
    if (input.includes('"bad"')) assert.equal(issue.column, `payload = ${input}`.indexOf('"bad"') + 1)
  }
  const refresh = validateOpenUi('root = Card([], "refresh", @Refresh("test.save", {id:1}, "result"))\n$result = []', [manifest])
  assert.equal(refresh.issues[0]!.path, '/root/input/rows')
})

test('纯内置函数沿用渲染求值，动态 ID 不影响会话分页参数互斥', () => {
  const actions = app.kernel.plugins.listActions()
  const validate = (fields: string) => validateOpenUi(`root = Card([Button("Get", @Call("core:conversations.get", {${fields}}))])
$id = 0
$view = "summary"
$items = []
empty = []`, actions)
  for (const fields of [
    'conversationId:@Count([1])', 'conversationId:@Count($items)', 'conversationId:$id, limit:1, view:$view',
  ]) assert.ok(validate(fields).ok, fields)
  for (const expression of ['@Count([])', '@Round(@Sum(empty))', '@First([0, 1])', '@Count(@Filter([{n:1}], "n", "==", 2))']) {
    const result = validate(`conversationId:${expression}`)
    const issue = result.issues[0]!
    assert.equal(issue?.path, '/root/input/conversationId', expression)
    assert.equal(issue.column, 'root = Card([Button("Get", @Call("core:conversations.get", {conversationId:'.length + 1)
  }
  for (const fields of [
    'conversationId:$id, limit:1, turns:2', 'conversationId:$id, limit:$id, turns:$id',
    'conversationId:$id, view:"summary", limit:1', 'conversationId:$id, cursor:"older", aroundEntryId:1',
  ]) {
    assert.equal(validate(fields).issues[0]?.code, 'invalid_input', fields)
  }
})

test('混合输入按当前分支判断静态约束，子树保留根 schema 的引用', () => {
  const manifest: ActionManifest = {
    pluginId: 'test', id: 'save', description: 'Save', outputSchema: {},
    inputSchema: {
      $defs: { id: { type: 'integer', minimum: 1 } },
      properties: {
        row: { properties: { id: { $ref: '#/$defs/id' } } },
        ids: { type: 'array', uniqueItems: true },
      },
      anyOf: [{ required: ['row'] }, { required: ['ids'] }],
      if: { required: ['mode'], properties: { mode: { const: 'both' } } },
      // eslint-disable-next-line unicorn/no-thenable -- JSON Schema keyword with an object value.
      then: { required: ['row', 'ids'] },
      not: { required: ['flag'], properties: { flag: { const: null } } },
    },
  }
  const validate = (fields: string) => validateOpenUi(`root = Card([Button("Go", @Call("test.save", {flag:$x, ${fields}}))])
$x = 1`, [manifest])
  for (const fields of ['mode:$x, row:{id:1}', 'ids:[$x, 1, 2]', 'mode:"both", row:$x, ids:$x']) {
    assert.ok(validate(fields).ok, fields)
  }
  for (const [fields, path] of [
    ['row:{id:0}', '/row/id'], ['mode:"both", ids:$x', '/row'], ['mode:$x', '/row'], ['ids:[$x, 1, 1]', '/ids'],
  ] as const) assert.equal(validate(fields).issues[0]?.path, `/root/input${path}`, fields)
})

test('长键名下的数组按需定位，动态项不会耗尽底层校验器的错误上限', () => {
  const manifest: ActionManifest = {
    pluginId: 'test', id: 'save', description: 'Save', outputSchema: {},
    inputSchema: { type: 'object', additionalProperties: { type: 'array', items: { type: 'integer' } } },
  }
  const validate = (items: string, key = 'a/~'.repeat(2600)) => validateOpenUi(`root = Card([Button("Go", @Call("test.save", {"${key}":rows}))])
rows = [${items}]
$x = 1`, [manifest])
  const emptyKey = validate('1,"bad"', '').issues[0]!
  assert.equal(emptyKey.path, '/root/input//1')
  assert.equal(emptyKey.column, 'rows = [1,'.length + 1)
  for (const item of ['1', '$x']) {
    const prefix = `${item},`.repeat(1999)
    assert.ok(validate(`${prefix}1`).ok)
    const issue = validate(`${prefix}"bad"`).issues[0]!
    assert.ok(issue?.path === `/root/input/${'a~1~0'.repeat(2600)}/1999`, item)
    assert.deepEqual([issue.line, issue.column], [2, `rows = [${prefix}`.length + 1])
  }
})

test('导航、机密与动作错误定位真实源码，忽略注释、转义文本与同名调用', () => {
  const manifest: ActionManifest = {
    pluginId: 'test', id: 'write', description: 'Write', outputSchema: {},
    inputSchema: { type: 'object', properties: { token: { type: 'string', 'x-helmx': { secret: true } } } },
  }
  for (const [expr, token, reason] of [
    ['Button("x", @Call("test.unknown", {}))', '"test.unknown"', 'invalid_action'],
    ['Button("x", @Open("conversation:invalid"))', '"conversation:invalid"', 'invalid_target'],
    ['Button("x", @Send("go", 9007199254740992))', '9007199254740992', 'invalid_target'],
    ['Button("x", @Call("test.write", {token:"do-not-echo"}))', '"do-not-echo"', 'invalid_secret'],
    ['Unknown("x")', 'Unknown', 'unknown-component'],
  ] as const) {
    const line = `  true ? Text("abc\\"${reason}") : ${expr}`
    const code = [`# ${expr}`, 'root = Card([Button("go", @Call("test.write", {})),', line, '])'].join('\r\n')
    const result = validateOpenUi(code, [manifest])
    const issue = result.issues[0]!
    assert.equal(issue.code, reason)
    assert.deepEqual([issue.line, issue.column], [3, line.indexOf(token) + 1])
    assert.ok(issue.suggestion.length)
    assert.doesNotMatch(JSON.stringify(result), /do-not-echo/)
  }
})

test('validate_spec 在动作启停后读取实时目录，校验成功也不调用处理器', async () => {
  let calls = 0
  await app.kernel.plugins.register({
    id: 'test:openui-probe', name: 'OpenUI probe',
    definePlugin(ctx) {
      ctx.action({
        id: 'run', description: 'Probe', inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
        handler() { calls++; return {} },
      })
    },
  })
  const input = { code: 'root = Card([Button("Run", @Call("test:openui-probe.run", {}))])' }
  assert.ok((await invoke(app, input)).ok)
  await app.kernel.plugins.disable('test:openui-probe')
  assert.equal((await invoke(app, input)).issues[0]?.code, 'invalid_action')
  await app.kernel.plugins.enable('test:openui-probe')
  assert.ok((await invoke(app, input)).ok)
  assert.equal(calls, 0)
})

test('直接交付只返回短确认与警告，拒绝跳过校验，失败诊断不重复整份源码', async t => {
  const plugins = app.kernel.plugins
  const secret = 'card-redaction-test-key'
  t.onTestFinished(app.kernel.stash.addRedaction(secret))
  const ui = { language: 'ui', code: `root = Card([Text("${'x'.repeat(17000)}")])` }
  const svg = { language: 'svg', code: '<svg viewBox="0 0 560 100"><text font-size="11">Hello</text></svg>' }
  for (const [id, source, tool] of [['builtin:openui', ui, 'present_ui'], ['builtin:visual', svg, 'present_visual']] as const) {
    const invoke = (input: unknown) => plugins.invokeAction(id, 'present', input)
    const manifest = plugins.listActions().find(a => a.pluginId === id && a.id === 'present')
    assert.ok(manifest?.readOnly && manifest.toolName === tool)
    assert.ok(plugins.listUi().some(view => view.pluginId === id && view.surface === 'tool.view' &&
      isJsonObject(view.spec) && view.spec.actionId === 'present' && view.spec.placement === 'answer'))
    const receipt = await invoke(source) as { accepted: boolean; language: string; inputSha256: string; warnings: string[] }
    assert.ok(receipt.accepted && receipt.language === source.language && !('code' in receipt))
    assert.equal(receipt.inputSha256, createHash('sha256').update(JSON.stringify({ code: source.code, language: source.language })).digest('hex'))
    assert.ok(!JSON.stringify(receipt).includes(source.code))
    assert.deepEqual(await plugins.executeTool(tool, { code: source.code, language: source.language }, { conversationId: 1 }), receipt)
    if (source === svg) assert.match(receipt.warnings[0]!, /small_text/)
    const sensitive = { ...source, code: source.code.replace(source === svg ? 'Hello' : 'xxx', secret) }
    await assert.rejects(() => invoke(sensitive), (e: Error) => /Remove secrets/.test(e.message) && !e.message.includes(secret))
    await assert.rejects(() => invoke({ ...source, checkActions: false }))
    await assert.rejects(() => invoke({ ...source, code: 'bogus' }), /Card rejected.*L1:/)
  }
  await assert.rejects(() => plugins.invokeAction('builtin:openui', 'present', {
    language: 'ui', code: 'root = Card([Text("Hello")])\nunused = @Call("test.missing",{})',
  }), /L2:.*invalid_action/)
})
