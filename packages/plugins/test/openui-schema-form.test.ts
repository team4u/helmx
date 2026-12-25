import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { HostModelsSlice, HostNodesSlice, HostProfilesSlice } from '@helmx/protocol'
import { buttonByText, mustQuery } from '@helmx/test-kit/dom'
import { setupOpenUiFixtures } from './helpers/openui-fixtures.js'

const { mount, dom } = await setupOpenUiFixtures()
const submit = (container: HTMLElement) => mustQuery<HTMLButtonElement>(container, 'button[type="submit"]')

const deploySchema = {
  type: 'object', required: ['tag', 'env', 'retries'],
  properties: {
    tag: { type: 'string', title: 'Release Tag' },
    env: { type: 'string', title: 'Environment', enum: ['staging', 'prod'] },
    retries: { type: 'integer', title: 'Retries', minimum: 1, maximum: 5 },
    dryRun: { type: 'boolean', title: 'Dry Run', default: false },
    scopes: { type: 'array', title: 'Scopes', items: { type: 'string', enum: ['lint', 'test', 'build'] }, minItems: 1 },
    paths: { type: 'array', title: 'Paths', items: { type: 'string' }, default: ['packages/plugins'] },
    model: { type: 'string', format: 'model', title: 'Review Model' },
    node: { type: 'string', format: 'node', title: 'Target Node', default: 'local' },
    profile: { type: 'string', format: 'profile', title: 'Profile' },
    repoDir: { type: 'string', format: 'directory', title: 'Repo Dir' },
    configFile: { type: 'string', format: 'file', title: 'Config File' },
    meta: { type: 'object', title: 'Extra JSON' },
  },
}

test('SchemaForm 校验、宿主选择器、草稿保留与初值重置，提交保留事件原始类型', async (t) => {
  const nodes: HostNodesSlice = [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-1', kind: 'byom', online: true }]
  const profiles: HostProfilesSlice = [{ id: 'ops', name: 'Ops Engineer' }]
  const models: HostModelsSlice = { models: [{ id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', available: true, thinkingLevels: ['off'] }] }
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const h = await mount(t, `root = Card([form, Button("Tick", @Set($tick, $tick + 1)), Text("tick=" + $tick), reset])
$tick = 0
$seed = {env:"prod",retries:2,scopes:["lint","test"]}
schema = ${JSON.stringify(deploySchema)}
form = SchemaForm(schema, @Call("builtin:workflow.run", {args:@Event("form"),value:@Event("value"),retries:@Event("form.retries"),dryRun:@Event("form.dryRun")}), {title:"Deploy Release",description:"Confirm target parameters",submitLabel:"Launch Deploy",browseNodeId:"gpu-1",initialValues:$seed})
reset = Button("Change defaults", @Set($seed, {env:"staging",retries:4,scopes:["build"]}))`, {
    host: {
      getModels: () => models, subscribeModels: () => () => {},
      getNodes: () => nodes, subscribeNodes: () => () => {},
      getProfiles: () => profiles, subscribeProfiles: () => () => {},
      listNodeDirs: async (nodeId, opts) => {
        listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
        return { nodeId, platform: 'posix', home: '/srv/app', path: opts?.path ?? '/srv/app', parent: '/srv', entries: [{ name: 'config.yaml', path: '/srv/app/config.yaml', kind: 'file' }], truncated: false }
      },
    },
  })
  const { container } = h
  assert.match(container.textContent, /Deploy Release/)
  assert.match(container.textContent, /Confirm target parameters/)
  assert.equal(container.querySelectorAll('select:not([aria-hidden="true"])').length, 0)
  assert.ok(container.querySelectorAll('button[role="combobox"]').length >= 3)
  assert.ok(container.querySelector('button.helmx-model-picker-trigger[aria-label="Review Model"]'))
  assert.ok(container.querySelector('button[aria-label="Target Node"]'))
  assert.ok(container.querySelector('button[aria-label="Profile"]'))
  const browse = container.querySelectorAll('button.cwd-picker-trigger')
  assert.equal(browse.length, 2)
  await dom.actClick(browse[1])
  await dom.waitForCondition(() => listCalls.length > 0)
  assert.deepEqual(listCalls[0], { nodeId: 'gpu-1', path: undefined, includeFiles: true })
  await dom.actClick(document.querySelector('.dir-picker-footer-actions button:not(.btn-primary)'))

  const retries = () => mustQuery<HTMLInputElement>(container, 'input[type="number"]')
  const tag = () => mustQuery<HTMLInputElement>(container, 'input[aria-label="Release Tag"]')
  const meta = () => mustQuery<HTMLTextAreaElement>(container, 'textarea[aria-label="Extra JSON"]')
  assert.equal(retries().value, '2')
  await dom.actType(retries(), '9')
  await dom.actType(meta(), '{not-json}')
  assert.equal(submit(container).textContent.trim(), 'Launch Deploy')
  await dom.actClick(submit(container))
  assert.equal(h.calls.length, 0)
  assert.match(container.textContent, /Release Tag is required/)
  assert.match(container.textContent, /Retries must be between 1 and 5/)
  assert.match(container.textContent, /Invalid JSON for Extra JSON/)
  await dom.actClick(buttonByText(container, /^Tick$/))
  assert.match(container.textContent, /tick=1/)
  assert.equal(retries().value, '9')
  assert.equal(meta().value, '{not-json}')

  await dom.actType(tag(), 'v2.4.0')
  await dom.actType(retries(), '3')
  await dom.actType(meta(), '{"ticket":108}')
  assert.doesNotMatch(container.textContent, /Release Tag is required/)
  await dom.actClick(submit(container))
  const payload = { tag: 'v2.4.0', env: 'prod', retries: 3, dryRun: false, scopes: ['lint', 'test'], paths: ['packages/plugins'], node: 'local', meta: { ticket: 108 } }
  assert.deepEqual(h.calls, [{ pluginId: 'builtin:workflow', actionId: 'run', input: { args: payload, value: payload, retries: 3, dryRun: false }, conversationId: 19 }])
  await dom.actClick(buttonByText(container, 'Change defaults'))
  assert.equal(retries().value, '4')
  assert.equal(tag().value, '')
})

test('SchemaForm 诊断无效类型和空字段，动态 schema 更新后可提交', async (t) => {
  for (const locale of ['en', 'zh-CN'] as const) {
    const h = await mount(t, `root = Card([SchemaForm($schema, @Call("my-plugin.run",{payload:@Event("form"),name:@Event("form.name")})), empty, load])
$schema = {type:"array",items:{type:"string"}}
empty = Button("Clear", @Set($schema, {type:"object",properties:{}}))
load = Button("Load", @Set($schema, {type:"object",required:["name"],properties:{name:{type:"string",default:"alpha"}}}))`, { locale })
    assert.match(h.container.textContent, locale === 'en' ? /type: "object"/ : /type 必须为 "object"/)
    assert.ok(h.container.querySelector('form') === null)
    await dom.actClick(buttonByText(h.container, /^Clear$/))
    assert.match(h.container.textContent, locale === 'en' ? /no supported fields/ : /未在 properties 中声明任何受支持字段/)
    await dom.actClick(buttonByText(h.container, /^Load$/))
    await dom.actClick(submit(h.container))
    assert.deepEqual(h.calls, [{ pluginId: 'my-plugin', actionId: 'run', input: { payload: { name: 'alpha' }, name: 'alpha' }, conversationId: 19 }])
  }
})

test('SchemaForm 拒绝内联与绑定的嵌套机密字段，初值不得超出总行数或静默丢弃额外字段', async (t) => {
  const secret = { type: 'object', properties: { extra: { type: 'object', 'x-helmx': { widget: 'json' }, anyOf: [{ properties: { token: { type: 'string', writeOnly: true } } }] } } }
  for (const bound of [true, false]) {
    const schema = JSON.stringify(secret)
    const h = await mount(t, `root = Card([SchemaForm(${bound ? '$schema' : schema}, @Send("submit"))])${bound ? `\n$schema = ${schema}` : ''}`)
    await dom.actClick(buttonByText(h.container, 'Technical details'))
    assert.match(mustQuery(h.container, 'pre').textContent, /secret/i)
    assert.ok(h.container.querySelector('form') === null)
  }
  const rows = { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } } } }
  const initial = { first: Array.from({ length: 32 }, () => ({ name: 'a' })), second: Array.from({ length: 33 }, () => ({ name: 'b' })) }
  const h = await mount(t, `root = Card([SchemaForm($schema, @Send("submit"), {initialValues:$values})])
$schema = ${JSON.stringify({ type: 'object', properties: { first: rows, second: rows } })}
$values = ${JSON.stringify(initial)}`)
  assert.match(h.container.textContent, /initial values.*row limit/)
  assert.ok(h.container.querySelector('form') === null)
  await h.render(`root = Card([SchemaForm(schema, @Send("submit"), {initialValues:{settings:{name:"keep",extra:"do not discard"}}})])
schema = ${JSON.stringify({ type: 'object', properties: { settings: rows.items } })}`)
  assert.match(h.container.textContent, /initial values do not match/)
  assert.ok(h.container.querySelector('form') === null)
  assert.deepEqual(h.sends, [])
})

test('SchemaForm 校验通过后写入 $deploy，失败时显示原位错误，重试提交最新草稿', async (t) => {
  let attempts = 0
  const h = await mount(t, `root = Card([form, Text("submitted=" + $deploy.env)])
$deploy = {env:"none"}
schema = {type:"object",required:["env"],properties:{env:{type:"string",title:"Env"},retries:{type:"integer",default:2}}}
form = SchemaForm(schema, @Call("builtin:workflow.run",{args:@Event("form")}), {title:"Deploy",bind:"deploy"})`, {
    invoke: async () => {
      if (++attempts === 1) throw new Error('cluster unreachable')
      return { ok: true }
    },
  })
  const field = mustQuery<HTMLInputElement>(h.container, 'input[aria-label="Env"]')
  await dom.actClick(submit(h.container))
  assert.match(h.container.textContent, /submitted=none/)
  assert.equal(h.calls.length, 0)
  await dom.actType(field, 'prod')
  await dom.actClick(submit(h.container))
  assert.match(h.container.textContent, /submitted=prod/)
  assert.match(h.container.textContent, /cluster unreachable/)
  await dom.actType(field, 'staging')
  await dom.actClick(buttonByText(h.container, 'Retry'))
  assert.deepEqual(h.calls.map(call => call.input), [{ args: { env: 'prod', retries: 2 } }, { args: { env: 'staging', retries: 2 } }])
  assert.match(h.container.textContent, /submitted=staging/)
  assert.doesNotMatch(h.container.textContent, /cluster unreachable/)
  assert.match(h.container.textContent, /Submitted/)
})

test('SchemaForm 用 @Send 发送当前草稿，嵌入只读预览禁止提交和修改', async (t) => {
  const code = `root = Card([SchemaForm(schema, @Send(@Event("form.message")), {title:"Preview Form"})])
schema = {type:"object",required:["message"],properties:{message:{type:"string",default:"Inspect branch main"}}}`
  const h = await mount(t, code)
  await dom.actType(h.container.querySelector('input'), 'Inspect branch release')
  await dom.actClick(submit(h.container))
  assert.deepEqual(h.sends, [{ conversationId: 19, text: 'Inspect branch release' }])
  const preview = await mount(t, code, { chrome: 'embedded', readOnlyPreview: true })
  assert.ok(preview.container.querySelector('.openui-card-wrap--embedded'))
  assert.ok(submit(preview.container).disabled)
  assert.ok(mustQuery<HTMLInputElement>(preview.container, 'input').disabled)
  assert.match(preview.container.textContent, /Read-only preview/)
  await dom.actClick(submit(preview.container))
  await dom.actKey(mustQuery(preview.container, 'form'), 'Enter', { ctrlKey: true })
  assert.deepEqual(preview.calls, [])
  assert.deepEqual(preview.sends, [])
  assert.deepEqual(preview.notices, [])
})

test('缺失表单字段时阻止派发，补齐后重试读取新值并保留连字符字段名', async (t) => {
  const h = await mount(t, `root = Card([SchemaForm(schema, @Call("test:deploy.check", {dir:@Event("form.target-dir")}))])
schema = {type:"object",properties:{"target-dir":{type:"string",title:"Target dir"}}}`)
  await dom.actClick(submit(h.container))
  assert.equal(h.calls.length, 0)
  assert.match(h.container.textContent, /Missing event field form.target-dir/)
  await dom.actType(h.container.querySelector('input'), '/srv/app')
  await dom.actClick(buttonByText(h.container, 'Retry'))
  assert.deepEqual(h.calls, [{ pluginId: 'test:deploy', actionId: 'check', input: { dir: '/srv/app' }, conversationId: 19 }])
  assert.doesNotMatch(h.container.textContent, /Missing event field/)
})

test('嵌入预览遇到无效表单源码时显示诊断，不挂载可交互的外壳或控件', async (t) => {
  const h = await mount(t, 'root = Card([SchemaForm()])', { chrome: 'embedded', readOnlyPreview: true })
  assert.ok(mustQuery(h.container, '[role="alert"]').textContent)
  assert.ok(!h.container.querySelector('pre'))
  await dom.actClick(buttonByText(h.container, 'Technical details'))
  assert.match(mustQuery(h.container, 'pre').textContent, /schema/i)
  assert.doesNotMatch(h.container.textContent, /Request regeneration/)
  assert.ok(h.container.querySelector('.openui-shell, form, input') === null)
  assert.deepEqual(h.sends, [])
  assert.deepEqual(h.calls, [])
})
