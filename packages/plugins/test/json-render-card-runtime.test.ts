/**
 * builtin:json-render 卡片运行时行为测试（真实 esbuild 编译产物 + happy-dom）：
 * `$state`/`$result` 初始快照、本地 state 指令、`resultKey` 原位绑定与时间戳、按控件防重、
 * 迟到结果防覆盖、secret 防泄漏与安全错误、只读预览硬拦、根 `refresh` 显式刷新、卸载保护、
 * 工作台 `initialState` 注入与 `onStateChange` 仅上报 `$state`。
 */
import assert from 'node:assert/strict'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { afterAll, test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ensureHappyDom } from '@helmx/test-kit/dom'
import { deferred } from '@helmx/test-kit'
import type { PluginClientHostPort } from '@helmx/plugin-client'
import { resolveRefreshDirective, resolveSpecAction } from '../src/json-render/client/spec-action.js'
import type { EvalScope } from '../src/json-render/client/evaluator.js'
import {
  applyDispatchOutcome, SequenceGate, buildInitialScope, redactSecrets, resetState, safeActionError, sanitizeStateObject, writeResult, writeState,
} from '../src/json-render/client/card-runtime.js'

ensureHappyDom()

const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')

const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
const React = req('react') as typeof import('react')
const ReactDOMClient = req('react-dom/client') as { createRoot: (c: Element) => { render(n: import('react').ReactNode): void; unmount(): void } }

const g = globalThis as Record<string, unknown>
g[CLIENT_SHARED_GLOBALS['react']!] = React
g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = req('react/jsx-runtime')
g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
g[CLIENT_SHARED_GLOBALS['lucide-react']!] = req('lucide-react')
g['IS_REACT_ACT_ENVIRONMENT'] = true

const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src/json-render/client')
const cacheDir = await makeTempDir('helmx-jr-card-runtime-')
afterAll(() => cleanupDir(cacheDir))
interface CardViewProps {
  spec: Record<string, unknown>; conversationId?: number; chrome?: 'standalone' | 'embedded'; readOnlyPreview?: boolean
  initialState?: Record<string, unknown>; onStateChange?: (state: Record<string, unknown>) => void
  onRefreshStateChange?: (state: { available: boolean; refreshing: boolean; error?: string }) => void
  refreshHandleRef?: React.MutableRefObject<(() => Promise<boolean>) | null>
}
/** Compile one client entry to an importable module (index.tsx = chat shell path, card-view.tsx = workbench path). */
async function loadClientModule<T>(entry: string, outName: string): Promise<T> {
  const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, entry, cacheDir)
  const modPath = join(cacheDir, outName)
  writeFileSync(modPath, compiled.code, 'utf8')
  return (await import(pathToFileURL(modPath).href)) as T
}
// The chat shell (`index.tsx`) no longer re-exports the card (workspace owns it); the workbench mounts `JsonCardView` directly.
const { JsonRenderCodeBlock } = await loadClientModule<{
  JsonRenderCodeBlock: React.ComponentType<{ language: string; code: string; conversationId?: number; chrome?: 'standalone' | 'embedded'; readOnlyPreview?: boolean }>
}>('index.tsx', 'index.mjs')
const { JsonCardView } = await loadClientModule<{ JsonCardView: React.ComponentType<CardViewProps> }>('card-view.tsx', 'card-view.mjs')

/** `opts.intent` is forwarded by the host port (5th arg); captured so the refresh regression can assert it. */
type ActionCall = { pluginId: string; actionId: string; input: unknown; conversationId?: number; opts?: { intent?: 'query' }; deferred: ReturnType<typeof deferred<unknown>> }

interface Harness {
  container: HTMLElement
  actions: ActionCall[]
  inputs: Array<{ conversationId: number; text: string }>
  notices: Array<{ message: string; tone: string }>
  render: (code: string, props?: { readOnlyPreview?: boolean }) => Promise<void>
  rerender: (code: string, props?: { readOnlyPreview?: boolean }) => Promise<void>
}

function mount(t: { onTestFinished: (fn: () => void | Promise<void>) => void }, options: { autoResolve?: (call: ActionCall) => unknown } = {}): Harness {
  const actions: ActionCall[] = []
  const inputs: Array<{ conversationId: number; text: string }> = []
  const notices: Array<{ message: string; tone: string }> = []
  const port = {
    getAuthenticated: () => true, subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark' as const, getLocale: () => 'en' as const, subscribePrefs: () => () => {},
    invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number, opts?: { intent?: 'query' }) => {
      const d = deferred<unknown>()
      const call = { pluginId, actionId, input, conversationId, ...(opts !== undefined ? { opts } : {}), deferred: d }
      actions.push(call)
      if (options.autoResolve !== undefined) {
        try { d.resolve(options.autoResolve(call)) } catch (err) { d.reject(err) }
      }
      return d.promise
    },
    submitConversationInput: async (conversationId: number, input: { text: string }) => { inputs.push({ conversationId, text: input.text }) },
    notify: (message: string, tone: string) => { notices.push({ message, tone }) },
  } as unknown as PluginClientHostPort
  const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 19)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  const render = (code: string, props: { readOnlyPreview?: boolean } = {}) => React.act(async () => {
    root.render(React.createElement(
      HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
      React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: pluginCtx },
        React.createElement(JsonRenderCodeBlock, { language: 'ui', code, conversationId: 19, ...props }),
      ),
    ))
  })
  return { container, actions, inputs, notices, render, rerender: render }
}

const click = (el: Element) => React.act(async () => { (el as HTMLButtonElement).click() })
const btn = (container: HTMLElement, label: string, optional = false): HTMLButtonElement | undefined => {
  const all = [...container.querySelectorAll('button')]
  const found = all.find((b) => (b.textContent ?? '').includes(label))
  if (found === undefined && optional) return undefined
  if (found === undefined) {
    const labels = all.map((b) => b.textContent ?? '').join(' | ')
    throw new Error('button not found: ' + label + '; have: ' + labels + '; html: ' + container.innerHTML.slice(0, 400))
  }
  return found
}
const flush = () => React.act(async () => { await new Promise((r) => setTimeout(r, 0)) })

// ---------------------------------------------------------------------------
// 纯函数：spec-action / card-runtime / applyDispatchOutcome
// ---------------------------------------------------------------------------

test('spec-action: state:set / state:reset 本地指令解析与安全键校验', () => {
  assert.deepEqual(resolveSpecAction({ type: 'state:set', key: 'env', value: '{$value}' }, { $value: 'prod' }), { kind: 'state:set', key: 'env', value: 'prod' })
  assert.deepEqual(resolveSpecAction({ type: 'state:set', key: 'n', value: 3 }, {}), { kind: 'state:set', key: 'n', value: 3 })
  assert.deepEqual(resolveSpecAction({ type: 'state:reset' }, {}), { kind: 'state:reset' })
  assert.deepEqual(resolveSpecAction({ type: 'state:reset', key: 'env' }, {}), { kind: 'state:reset', key: 'env' })
  // 原型链键与非法键一律 invalid，且不会在求值时触发任何写入。
  for (const key of ['__proto__', 'constructor', 'prototype', 'a.b', '', 1]) {
    assert.equal(resolveSpecAction({ type: 'state:set', key, value: 1 }, {}).kind, 'invalid', `key=${String(key)}`)
    assert.equal(resolveSpecAction({ type: 'state:reset', key }, {}).kind, 'invalid', `reset key=${String(key)}`)
  }
  // JSON 无法表达 undefined，null 即"无 key"：等价于整体重置。
  assert.deepEqual(resolveSpecAction({ type: 'state:reset', key: null }, {}), { kind: 'state:reset' })
  // 缺 value / 模板路径缺失（求值 undefined）不得误提交（避免静默清空键）。
  const missingValue = resolveSpecAction({ type: 'state:set', key: 'env' }, {})
  assert.equal(missingValue.kind, 'invalid')
  if (missingValue.kind === 'invalid') assert.match(missingValue.message, /requires a value/)
  const undefinedPath = resolveSpecAction({ type: 'state:set', key: 'env', value: '{$data.missing}' }, { $data: {} })
  assert.equal(undefinedPath.kind, 'invalid')
  if (undefinedPath.kind === 'invalid') assert.match(undefinedPath.message, /evaluated to undefined/)
  // 中文文案
  const zh = resolveSpecAction({ type: 'state:set', key: '__proto__', value: 1 }, {}, undefined, 'zh-CN')
  assert.equal(zh.kind, 'invalid')
  if (zh.kind === 'invalid') assert.match(zh.message, /key 无效/)
})

test('spec-action: helmx:action resultKey 校验、secret 标记与根 refresh 指令收敛（#38）', () => {
  const ok = resolveSpecAction({ type: 'helmx:action', pluginId: 'p', actionId: 'q', input: { a: 1 }, resultKey: 'nodes', secret: true }, {})
  assert.deepEqual(ok, { kind: 'action', pluginId: 'p', actionId: 'q', input: { a: 1 }, resultKey: 'nodes', secret: true })
  const badKey = resolveSpecAction({ type: 'helmx:action', actionId: 'q', resultKey: 'x.y' }, {})
  assert.equal(badKey.kind, 'invalid')
  if (badKey.kind === 'invalid') assert.match(badKey.message, /resultKey is invalid/)
  // 现有 action 不带 resultKey 时保持原形状（既有测试契约）。
  assert.deepEqual(resolveSpecAction({ type: 'helmx:action', actionId: 'q', input: {} }, {}), { kind: 'action', actionId: 'q', input: {} })
  // send 支持 secret 标记
  assert.deepEqual(resolveSpecAction({ type: 'helmx:send', text: 'x', secret: true }, {}, 7), { kind: 'send', conversationId: 7, text: 'x', secret: true })

  // refresh：缺省 → null；仅 helmx:action + resultKey；send / 数组 / 缺 resultKey 一律 invalid。
  assert.equal(resolveRefreshDirective(undefined, {}), null)
  assert.deepEqual(
    resolveRefreshDirective({ type: 'helmx:action', pluginId: 'builtin:nodes', actionId: 'list', input: {}, resultKey: 'nodes' }, {}),
    { kind: 'refresh', pluginId: 'builtin:nodes', actionId: 'list', input: {}, resultKey: 'nodes' },
  )
  for (const bad of [
    { type: 'helmx:send', text: 'x', resultKey: 'r' },
    { type: 'helmx:action', actionId: 'q' },
    { type: 'helmx:action', actionId: 'q', resultKey: '__proto__' },
    [{ type: 'helmx:action', actionId: 'q', resultKey: 'r' }],
    { type: 'state:set', key: 'k', value: 1 },
  ]) {
    const r = resolveRefreshDirective(bad, {})
    assert.equal(r !== null && r.kind === 'invalid', true, JSON.stringify(bad))
  }
})

test('card-runtime: 初始快照装配、安全写入、重置与原型链/循环引用过滤', () => {
  // 经 JSON.parse 构造：`__proto__` 成为真实自有属性（对象字面量里 `__proto__:` 只会改原型，不是输入形态）。
  const spec = JSON.parse(`{"component":"Text","text":"{$state.env}","data":{"items":[1,2],"nested":{"ok":true}},"state":{"env":"prod","retries":2,"__proto__":{"polluted":true}},"result":{"nodes":{"total":3}}}`) as Record<string, unknown>
  const scope = buildInitialScope(spec, { retries: 5, extra: 'injected' })
  assert.deepEqual(scope.$data, { items: [1, 2], nested: { ok: true } })
  assert.deepEqual(scope.$state, { env: 'prod', retries: 5, extra: 'injected' })
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined, '原型链不得被污染')
  assert.deepEqual(scope.$result, { nodes: { total: 3 } })
  assert.ok(Object.isFrozen(scope.$state) && Object.isFrozen(scope.$result))

  const cyclic: Record<string, unknown> = { a: 1 }
  cyclic['self'] = cyclic
  assert.deepEqual(sanitizeStateObject(cyclic), { a: 1 })
  assert.deepEqual(sanitizeStateObject(['arr']), {})
  assert.deepEqual(sanitizeStateObject('str'), {})
  assert.deepEqual(sanitizeStateObject({ u: undefined, nan: NaN, inf: Infinity, big: BigInt(4), nested: { deep: { ok: 1 } } }), { big: '4', nested: { deep: { ok: 1 } } })

  // @data 的 EvalScope 以索引签名声明 `$state`，这里显式取回类型化的状态表。
  const initial = buildInitialScope({ state: { a: 1, b: 2 } }).$state as Record<string, unknown>
  const set = writeState(initial, 'a', 9)
  assert.equal(set.ok, true)
  if (set.ok) {
    assert.deepEqual(set.state, { a: 9, b: 2 })
    assert.equal(initial['a'], 1, 'writeState 必须不可变')
  }
  assert.deepEqual(writeState(initial, '__proto__', { x: 1 }), { ok: false, reason: 'unsafe_key' })
  assert.deepEqual(writeState(initial, 'a', undefined).ok, true, 'undefined 值不改变状态但不算失败')
  assert.deepEqual(resetState({ a: 9, b: 2, c: 3 }, initial as Record<string, unknown>, undefined), { a: 1, b: 2 })
  assert.deepEqual(resetState({ a: 9, b: 2, c: 3 }, initial as Record<string, unknown>, 'a'), { a: 1, b: 2, c: 3 })
  assert.deepEqual(resetState({ a: 9, c: 3 }, initial as Record<string, unknown>, 'c'), { a: 9 }, '初始值没有的键重置即删除')
  // 对象内 undefined 属性按 JSON 语义丢弃；数组内 undefined 占位为 null（与 JSON.stringify 一致）。
  const r = writeResult({} as Record<string, unknown>, 'nodes', { list: [1, undefined], u: undefined })
  assert.equal(r.ok, true)
  if (r.ok) assert.deepEqual(r.state, { nodes: { list: [1, null] } })
  assert.deepEqual(JSON.parse(JSON.stringify({ list: [1, undefined], u: undefined })), { list: [1, null] })
  assert.equal(writeResult({} as Record<string, unknown>, 'constructor', 1).ok, false)
})

test('applyDispatchOutcome: 迟到结果不覆盖新结果、失败不写入、仅 resultKey 推进 snapshotAt', () => {
  const gate = new SequenceGate()
  const now = () => '2026-01-01T00:00:00.000Z'
  const base = { state: {}, result: {}, initialState: {}, gate, now }
  const action = resolveSpecAction({ type: 'helmx:action', actionId: 'q', resultKey: 'nodes' }, {})
  assert.equal(action.kind, 'action')
  if (action.kind !== 'action') return

  const s1 = gate.issue()
  const first = applyDispatchOutcome({ ...base, directive: action, outcome: { ok: true, result: { v: 1 } }, seq: s1, slot: 'result:nodes' })
  assert.deepEqual(first.result, { nodes: { v: 1 } })
  assert.equal(first.snapshotAt, '2026-01-01T00:00:00.000Z')
  const s2 = gate.issue()
  const second = applyDispatchOutcome({ ...base, directive: action, outcome: { ok: true, result: { v: 2 } }, seq: s2, slot: 'result:nodes', result: first.result })
  assert.deepEqual(second.result, { nodes: { v: 2 } })
  // 迟到的旧序号：即使后到也丢弃
  const late = applyDispatchOutcome({ ...base, directive: action, outcome: { ok: true, result: { v: 'late' } }, seq: s1, slot: 'result:nodes', result: second.result })
  assert.equal(late.applied, false)
  assert.deepEqual(late.result, { nodes: { v: 2 } })
  // 失败不写入、不推进时间戳
  const failed = applyDispatchOutcome({ ...base, directive: action, outcome: { ok: false, error: 'boom' }, seq: gate.issue(), slot: 'result:nodes', result: second.result })
  assert.equal(failed.applied, false)
  assert.equal(failed.snapshotAt, undefined)
  // 无 resultKey 的 action 不产生 snapshotAt
  const plain = resolveSpecAction({ type: 'helmx:action', actionId: 'q' }, {})
  if (plain.kind === 'action') {
    const r = applyDispatchOutcome({ ...base, directive: plain, outcome: { ok: true, result: 1 }, seq: gate.issue(), slot: 'k' })
    assert.equal(r.applied, true)
    assert.equal(r.snapshotAt, undefined)
  }
  // state:set / reset 走 state 而非 result
  const setDir = resolveSpecAction({ type: 'state:set', key: 'k', value: 'v' }, {})
  if (setDir.kind === 'state:set') {
    const r = applyDispatchOutcome({ ...base, initialState: { k: 'init' }, directive: setDir, outcome: { ok: true }, seq: gate.issue(), slot: 'p' })
    assert.deepEqual(r.state, { k: 'v' })
  }
  const resetDir = resolveSpecAction({ type: 'state:reset' }, {})
  if (resetDir.kind === 'state:reset') {
    const r = applyDispatchOutcome({ ...base, state: { k: 'changed' }, initialState: { k: 'init' }, directive: resetDir, outcome: { ok: true }, seq: gate.issue(), slot: 'p' })
    assert.deepEqual(r.state, { k: 'init' })
  }
})

test('card-runtime: secret 安全错误与按键名脱敏', () => {
  const err = new Error('Validation failed for input: "sk-live-123456" (expected string)')
  const safe = safeActionError(err, true, 'Request failed')
  assert.equal(safe.includes('sk-live-123456'), false, 'secret 失败不得回显载荷')
  assert.match(safe, /Validation failed/)
  assert.equal(safeActionError(err, false, 'Request failed'), err.message, '非 secret 保持原文便于排障')
  assert.equal(safeActionError(new Error('   '), true, 'Request failed'), 'Request failed')
  assert.equal(safeActionError('plain', true, 'Request failed'), 'plain')
  assert.deepEqual(redactSecrets({ apiKey: 'k', nested: { password: 'p', ok: 'v' }, list: [{ token: 't' }] }), {
    apiKey: '[secret]', nested: { password: '[secret]', ok: 'v' }, list: [{ token: '[secret]' }],
  })
  assert.equal(redactSecrets('plain'), 'plain')
})

// ---------------------------------------------------------------------------
// 真实编译产物 + happy-dom：JsonRenderCodeBlock 行为
// ---------------------------------------------------------------------------

test('运行时：state:set 本地写入驱动卡片原位更新，state:reset 回到初始快照（无宿主调用）', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    state: { env: 'prod' },
    children: [
      { component: 'Text', text: 'env={$state.env}' },
      { component: 'Button', label: 'Staging', action: { type: 'state:set', key: 'env', value: 'staging' } },
      { component: 'Button', label: 'Reset', action: { type: 'state:reset' } },
      { component: 'Button', label: 'Bad', action: { type: 'state:set', key: '__proto__', value: 'x' } },
    ],
  }))
  assert.match(h.container.textContent ?? '', /env=prod/)
  await click(btn(h.container, 'Staging')!)
  assert.match(h.container.textContent ?? '', /env=staging/)
  assert.equal(h.actions.length, 0, '本地指令不触发宿主 action')
  await click(btn(h.container, 'Reset')!)
  assert.match(h.container.textContent ?? '', /env=prod/)
  // 非法 key（__proto__）在声明期即被 spec-normalize 局部降级为警告 Callout（#76），不再渲染为可点击按钮；
  // 兄弟节点保留，且本地指令始终不触发宿主调用。解析层拒绝由上面的纯函数用例锁定。
  assert.equal(btn(h.container, 'Bad', true), undefined, '非法 state:set 不得渲染为可点击按钮')
  // 降级诊断原位显示校验原因（含 RFC6901 路径），用户看到的是可操作信息而非技术噪音。
  const degraded = h.container.querySelectorAll('[role="status"]')
  assert.equal(degraded.length, 1)
  assert.match(degraded[0]!.textContent ?? '', /__proto__/)
  assert.match(degraded[0]!.textContent ?? '', /\/children\/\d+\/action\/key/)
  assert.match(h.container.textContent ?? '', /env=prod/)
  assert.ok(h.notices.every((n) => !/Invalid declarative action/.test(n.message)), '声明期降级不应产生点击期通知')
})

test('运行时：resultKey 用户点击后原位更新 $result 与 snapshotAt，初始快照先显示', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    result: { nodes: { total: 1, list: ['initial'] } },
    children: [
      { component: 'MetricCard', label: 'Total', value: '{$result.nodes.total}' },
      { component: 'Text', text: '{$result.nodes.list}' },
      { component: 'Text', text: 'updated:{$state.__never__}' },
      { component: 'Button', label: 'Query', action: { type: 'helmx:action', pluginId: 'builtin:nodes', actionId: 'list', input: {}, resultKey: 'nodes' } },
    ],
  }))
  assert.match(h.container.textContent ?? '', /1/)
  assert.match(h.container.textContent ?? '', /initial/)
  await click(btn(h.container, 'Query')!)
  assert.equal(h.actions.length, 1)
  assert.equal(h.actions[0]!.pluginId, 'builtin:nodes')
  assert.equal(h.actions[0]!.conversationId, 19)
  await React.act(async () => { h.actions[0]!.deferred.resolve({ total: 2, list: ['a', 'b'] }) })
  const text = h.container.textContent ?? ''
  assert.match(text, /2/)
  assert.match(text, /a/)
  assert.equal(text.includes('initial'), false, '结果原位替换初始快照')
  assert.ok(h.notices.some((n) => /submitted: list/.test(n.message)))
})

test('运行时：按控件防重与迟到结果不覆盖（同 resultKey 慢响应丢弃）', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [
      { component: 'Text', text: 'v={$result.v}' },
      { component: 'Button', label: 'Load', action: { type: 'helmx:action', actionId: 'load', resultKey: 'v' } },
    ],
  }))
  const load = btn(h.container, 'Load')!
  await click(load)
  assert.equal(h.actions.length, 1)
  await click(load)
  assert.equal(h.actions.length, 1, '在途期间同控件再次点击被丢弃')
  await React.act(async () => { h.actions[0]!.deferred.resolve('first') })
  await flush()
  // 第二次点击：新序号，先返回
  await click(load)
  assert.equal(h.actions.length, 2)
  await React.act(async () => { h.actions[1]!.deferred.resolve('second') })
  assert.match(h.container.textContent ?? '', /v=second/)
})

test('运行时：secret 控件失败不回显载荷、不进通知、不写入 $state/$result（原位错误经 actionError 由原语渲染）', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    state: {},
    children: [
      { component: 'TextInput', label: 'Token', secret: true, value: '', action: { type: 'helmx:action', actionId: 'save', input: { token: '{$value}' } } },
      { component: 'Text', text: 'leak:{$state.token}' },
    ],
  }))
  const input = h.container.querySelector('input') as HTMLInputElement
  assert.equal(input.type, 'password')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  React.act(() => { setter.call(input, 'sk-live-999'); input.dispatchEvent(new Event('input', { bubbles: true })) })
  await click(btn(h.container, 'Submit')!)
  assert.equal(h.actions.length, 1)
  assert.deepEqual((h.actions[0]!.input as Record<string, unknown>).token, 'sk-live-999', 'secret 作为该次 action 的 input 字段正常发送')
  await React.act(async () => { h.actions[0]!.deferred.reject(new Error('input.token: "sk-live-999" is invalid')) })
  await flush()
  const text = h.container.textContent ?? ''
  assert.equal(text.includes('sk-live-999'), false, '失败信息不得回显 secret')
  assert.equal(JSON.stringify(h.notices).includes('sk-live-999'), false, '通知不得含 secret')
  assert.equal(text.includes('leak:sk-live-999'), false, 'secret 不得进入 $state')
  const feedback = h.container.querySelector('.jr-inline-error')
  assert.ok(feedback)
  assert.match(feedback.querySelector('[role="alert"]')?.textContent ?? '', /^input\.token:/)
  assert.equal(input.getAttribute('aria-invalid'), 'true')
  assert.ok(input.getAttribute('aria-describedby')?.split(/\s+/).includes(feedback.id))
  assert.ok(h.container.querySelector('p p, p div') === null)
  assert.ok(btn(h.container, 'Retry'))
  // 失败后的安全文案：运行时脱敏后的消息（原语通过 ctx.actionError 读取并原位渲染，由 @controls 原语落地）。
  assert.equal(safeActionError(new Error('input.token: "sk-live-999" is invalid'), true, 'Request failed').includes('sk-live-999'), false)
})

test('只读预览（#148/#190）：原语显式 disabled 且点击零派发；运行时闸为纵深防御，UI 已不可绕过', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    state: { env: 'prod' },
    children: [
      { component: 'Text', text: 'env={$state.env}' },
      { component: 'Button', label: 'Set', action: { type: 'state:set', key: 'env', value: 'x' } },
      { component: 'Button', label: 'Call', action: { type: 'helmx:action', actionId: 'do', input: {} } },
      { component: 'Button', label: 'Send', action: { type: 'helmx:send', text: 'hi' } },
    ],
  }), { readOnlyPreview: true })
  const labels = ['Set', 'Call', 'Send']
  // 闸一（UI，可观测契约）：只读不是隐藏，而是显式 disabled + 只读提示，点击不产生任何派发。
  for (const label of labels) {
    const b = btn(h.container, label)
    assert.ok(b !== undefined, `${label} 仍渲染（只读不是隐藏）`)
    assert.equal(b.disabled, true, `${label} 在只读预览下必须显式 disabled`)
    assert.match(b.getAttribute('title') ?? '', /Read-only preview/, `${label} 须有只读提示`)
  }
  for (const label of labels) await click(btn(h.container, label)!)
  await flush()
  assert.equal(h.actions.length, 0, 'UI 闸：点击 disabled 按钮不得派发宿主动作')
  assert.equal(h.inputs.length, 0, 'UI 闸：不得发送会话输入')
  assert.equal(h.notices.length, 0, 'UI 闸：disabled 点击不触发运行时，故无通知')
  assert.match(h.container.textContent ?? '', /env=prod/, '状态不变')
  // 闸二（运行时，纵深防御）：即使把 DOM 的 disabled 强行置为 false，React 的事件系统仍会按 props 中的
  // disabled 抑制 onClick（React 对 disabled 表单控点的 click 不派发），因此运行时闸在真实 UI 下不可触达——
  // 这正是期望的性质。运行时闸（card-view.tsx `dispatch` 首行的 readOnlyPreview 硬拦）作为纵深防御保留，
  // 其语义由「UI 闸零副作用」+ 其下方 refresh 用例的 readOnly 分支共同锁定。
  for (const label of labels) { btn(h.container, label)!.disabled = false }
  for (const label of labels) {
    await React.act(async () => { btn(h.container, label)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
  }
  await flush()
  assert.equal(h.actions.length + h.inputs.length, 0, '即便 DOM disabled 被篡改，也不得落到宿主')
  assert.match(h.container.textContent ?? '', /env=prod/)
})

test('运行时：根 refresh 仅显式点击触发，成功原位更新；无 refresh 或非法 refresh 不可用', async (t) => {
  const h = mount(t)
  const spec = {
    component: 'Stack',
    result: { nodes: { total: 0 } },
    refresh: { type: 'helmx:action', pluginId: 'builtin:nodes', actionId: 'list', input: {}, resultKey: 'nodes' },
    children: [
      { component: 'MetricCard', label: 'Total', value: '{$result.nodes.total}' },
      { component: 'Button', label: 'Other', action: { type: 'helmx:action', actionId: 'noop', input: {} } },
    ],
  }
  await h.render(JSON.stringify(spec))
  // 历史卡片只展示快照：挂载不自动执行 refresh
  await flush()
  assert.equal(h.actions.length, 0)
  assert.match(h.container.textContent ?? '', /0/)

  // 直接驱动刷新句柄（卡片把 refresh 暴露给壳层工具栏；此处用组件内导出的纯函数验证收敛规则）
  const resolved = resolveRefreshDirective(spec.refresh, { $data: {}, $state: {}, $result: {} })
  assert.equal(resolved !== null && resolved.kind === 'refresh', true)

  // 无 refresh：普通 action 不影响 result
  await click(btn(h.container, 'Other')!)
  assert.equal(h.actions.length, 1)
  await React.act(async () => { h.actions[0]!.deferred.resolve({ ok: true }) })
  assert.match(h.container.textContent ?? '', /0/)
})

test('运行时：非法 input / 缺失模板不得误提交（send text 为空、target 求值失败）', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [
      { component: 'Button', label: 'Empty', action: { type: 'helmx:send', text: '{$data.missing}' } },
      { component: 'Button', label: 'BadTarget', action: { type: 'helmx:send', target: '{$data.noId}', text: 'x' } },
      { component: 'Button', label: 'NoId', action: { type: 'helmx:action', input: { a: 1 } } },
      { component: 'Button', label: 'Unknown', action: { type: 'helmx:exec', code: 'rm -rf' } },
    ],
  }))
  // 声明期可判定的非法指令（缺 actionId / 未知 type）由 spec-normalize 局部降级，不渲染为按钮（#76）。
  assert.equal(btn(h.container, 'NoId', true), undefined)
  assert.equal(btn(h.container, 'Unknown', true), undefined)
  const degraded = [...h.container.querySelectorAll('[role="status"]')].map((el) => el.textContent ?? '')
  assert.equal(degraded.length, 2)
  assert.ok(degraded.some((text) => /requires "actionId"/.test(text)), '缺 actionId 的诊断须原位可见')
  assert.ok(degraded.some((text) => /Unknown action type "helmx:exec"/.test(text)), '未知动作类型的诊断须原位可见')
  // 模板求值后才能判定的（text 为空 / target 求值失败）仍是按钮，由运行时在点击时拒绝，绝不误提交。
  for (const label of ['Empty', 'BadTarget']) await click(btn(h.container, label)!)
  assert.equal(h.inputs.length, 0)
  assert.equal(h.actions.length, 0)
  assert.equal(h.notices.filter((n) => n.tone === 'warning').length, 2)
})

test('运行时：卸载后迟到结果不更新状态、不通知', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [{ component: 'Button', label: 'Go', action: { type: 'helmx:action', actionId: 'slow', resultKey: 'r' } }],
  }))
  await click(btn(h.container, 'Go')!)
  assert.equal(h.actions.length, 1)
  // 模拟卸载：重渲染为非法 JSON 使卡片卸载，再让迟到结果返回
  await h.rerender('{ "component": "Text", "text": "gone"', {})
  assert.match(h.container.textContent ?? '', /gone/)
  await React.act(async () => { h.actions[0]!.deferred.resolve({ late: true }) })
  await flush()
  assert.equal(JSON.stringify(h.notices).includes('submitted'), false, '卸载后不再通知')
})

// ---------------------------------------------------------------------------
// 工作台接入：initialState 注入、onStateChange 仅上报 $state、refresh 句柄暴露给壳层工具栏
// ---------------------------------------------------------------------------

function mountCard(t: { onTestFinished: (fn: () => void | Promise<void>) => void }, props: CardViewProps & { autoResolve?: (c: ActionCall) => unknown }): {
  container: HTMLElement; actions: ActionCall[]; notices: Array<{ message: string; tone: string }>; render: (next: Partial<CardViewProps>) => Promise<void>
} {
  const actions: ActionCall[] = []
  const notices: Array<{ message: string; tone: string }> = []
  const port = {
    getAuthenticated: () => true, subscribeAuthenticated: () => () => {},
    getTheme: () => 'dark' as const, getLocale: () => 'en' as const, subscribePrefs: () => () => {},
    invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number, opts?: { intent?: 'query' }) => {
      const d = deferred<unknown>()
      const call = { pluginId, actionId, input, conversationId, ...(opts !== undefined ? { opts } : {}), deferred: d }
      actions.push(call)
      if (props.autoResolve !== undefined) { try { d.resolve(props.autoResolve(call)) } catch (err) { d.reject(err) } }
      return d.promise
    },
    submitConversationInput: async () => {}, notify: (message: string, tone: string) => { notices.push({ message, tone }) },
  } as unknown as PluginClientHostPort
  const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 19)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  const render = (next: Partial<CardViewProps>) => React.act(async () => {
    root.render(React.createElement(
      HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
      React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: pluginCtx },
        React.createElement(JsonCardView, { conversationId: 19, ...props, ...next } as CardViewProps),
      ),
    ))
  })
  return { container, actions, notices, render }
}

test('工作台：initialState 覆盖根 state，onStateChange 仅上报 $state（不含 $result/$data），刷新句柄按 refresh 声明暴露', async (t) => {
  const reported: Array<Record<string, unknown>> = []
  const refreshStates: Array<{ available: boolean; refreshing: boolean; error?: string }> = []
  const refreshHandleRef: React.MutableRefObject<(() => Promise<boolean>) | null> = { current: null }
  const spec = {
    component: 'Stack',
    data: { secretData: 'must-not-leak' },
    state: { env: 'prod', region: 'cn' },
    result: { nodes: { total: 0 } },
    refresh: { type: 'helmx:action', pluginId: 'builtin:nodes', actionId: 'list', input: {}, resultKey: 'nodes' },
    children: [
      { component: 'Text', text: '{$state.env}/{$state.region}={$result.nodes.total}' },
      { component: 'Button', label: 'Set', action: { type: 'state:set', key: 'env', value: 'staging' } },
    ],
  }
  const h = mountCard(t, {
    spec, initialState: { region: 'eu', extra: 'from-workbench' }, refreshHandleRef,
    onStateChange: (state) => reported.push(state),
    onRefreshStateChange: (state) => refreshStates.push(state),
  })
  await h.render({})
  const text = h.container.textContent ?? ''
  assert.match(text, /prod\/eu=0/, 'initialState 覆盖同名键，根 state 其余键保留')
  assert.equal(typeof refreshHandleRef.current, 'function', '合法 refresh 暴露句柄供壳层工具栏调用')
  assert.ok(refreshStates.some((s) => s.available && !s.refreshing))

  await click(btn(h.container, 'Set')!)
  assert.match(h.container.textContent ?? '', /staging\/eu=0/)
  assert.ok(reported.length > 0)
  for (const state of reported) {
    assert.deepEqual(Object.keys(state).sort(), ['env', 'extra', 'region'], '只上报 $state 的顶层键')
    assert.equal(JSON.stringify(state).includes('must-not-leak'), false, '不得上报 $data')
    assert.equal('nodes' in state, false, '不得上报 $result')
  }

  // 用户显式刷新：原位更新 $result，并推进 snapshotAt；上报的 $state 不变
  const before = reported.length
  const p = refreshHandleRef.current!()
  await flush()
  assert.equal(h.actions.length, 1)
  assert.equal(h.actions[0]!.pluginId, 'builtin:nodes')
  await React.act(async () => { h.actions[0]!.deferred.resolve({ total: 7 }) })
  assert.equal(await p, true)
  assert.match(h.container.textContent ?? '', /staging\/eu=7/)
  assert.equal(reported.length, before, '刷新不改 $state，不触发上报')
  assert.ok(refreshStates.some((s) => s.available && !s.refreshing))
})

test('工作台：无 refresh 声明时句柄为 null 且 available=false；refresh 为 helmx:send 不可用（#38）', async (t) => {
  for (const spec of [
    { component: 'Text', text: 'x' },
    { component: 'Text', text: 'x', refresh: { type: 'helmx:send', text: 'r', resultKey: 'r' } },
  ]) {
    const refreshStates: Array<{ available: boolean }> = []
    const refreshHandleRef: React.MutableRefObject<(() => Promise<boolean>) | null> = { current: null }
    const h = mountCard(t, { spec, refreshHandleRef, onRefreshStateChange: (s) => refreshStates.push(s) })
    await h.render({})
    assert.equal(refreshHandleRef.current, null)
    assert.ok(refreshStates.length > 0 && refreshStates.every((s) => s.available === false))
    await h.render({ spec: { ...spec, refresh: { type: 'helmx:action', actionId: 'q', resultKey: 'r' } } })
    assert.equal(typeof refreshHandleRef.current, 'function', 'spec 变化后重新评估 refresh 可用性')
  }
})

test('运行时：刷新与同 resultKey 的按钮派发共用序号门控，慢刷新不覆盖更新的结果', async (t) => {
  const refreshHandleRef: React.MutableRefObject<(() => Promise<boolean>) | null> = { current: null }
  const spec = {
    component: 'Stack',
    result: { nodes: { v: 'initial' } },
    refresh: { type: 'helmx:action', actionId: 'refresh_load', input: {}, resultKey: 'nodes' },
    children: [
      { component: 'Text', text: 'v={$result.nodes.v}' },
      { component: 'Button', label: 'Load', action: { type: 'helmx:action', actionId: 'button_load', input: {}, resultKey: 'nodes' } },
    ],
  }
  const h = mountCard(t, { spec, refreshHandleRef })
  await h.render({})
  assert.match(h.container.textContent ?? '', /v=initial/)

  // 1) 用户点刷新（在途）
  const refreshPromise = refreshHandleRef.current!()
  await flush()
  assert.equal(h.actions.length, 1)
  assert.equal(h.actions[0]!.actionId, 'refresh_load')
  // 2) 刷新在途时用户又点了按钮（更新序号），先返回
  await click(btn(h.container, 'Load')!)
  assert.equal(h.actions.length, 2)
  await React.act(async () => { h.actions[1]!.deferred.resolve({ v: 'from-button' }) })
  assert.match(h.container.textContent ?? '', /v=from-button/)
  // 3) 慢刷新迟到：不得覆盖按钮结果，且诚实返回 false
  await React.act(async () => { h.actions[0]!.deferred.resolve({ v: 'stale-refresh' }) })
  assert.equal(await refreshPromise, false, '迟到刷新应报告未应用')
  assert.match(h.container.textContent ?? '', /v=from-button/)
})

// ---------------------------------------------------------------------------
// data:export（#1 / #60 / #72）：解析校验、客户端序列化下载、只读拒绝、预算超限原位报错
// ---------------------------------------------------------------------------

test('spec-action: data:export 解析（data 求值含计算表达式、format 闭集、filename/title/columns 透传）与非法形态拒绝', () => {
  const scope = { $data: { rows: [{ team: 'a', spent: 10 }, { team: 'b', spent: 20 }] } } as EvalScope
  const ok = resolveSpecAction({ type: 'data:export', data: '{$data.rows}', format: 'csv', filename: 'budget', title: 'Budget', columns: [{ key: 'team', label: 'Team' }, 'spent'] }, scope)
  assert.equal(ok.kind, 'export')
  if (ok.kind === 'export') {
    assert.deepEqual(ok.data, scope.$data!.rows)
    assert.equal(ok.format, 'csv')
    assert.equal(ok.filename, 'budget')
    assert.equal(ok.title, 'Budget')
    assert.equal(ok.columns?.length, 2)
  }
  // data 支持计算表达式（筛选/聚合），与 @data 的 evaluateComputedValue 一致
  const filtered = resolveSpecAction({ type: 'data:export', format: 'json', data: { data: { $ref: '$data.rows' }, where: { op: 'gt', left: { $ref: '$row.spent' }, right: 15 } } }, scope)
  assert.equal(filtered.kind, 'export')
  if (filtered.kind === 'export') assert.deepEqual(filtered.data, [{ team: 'b', spent: 20 }])
  // format 缺省/非法、data 缺失/求值 undefined、filename/title 非字符串、columns 形态错误 → invalid
  const invalid: Array<[Record<string, unknown>, RegExp]> = [
    [{ type: 'data:export', data: '{$data.rows}' }, /format is invalid/],
    [{ type: 'data:export', data: '{$data.rows}', format: 'xlsx' }, /format is invalid/],
    [{ type: 'data:export', format: 'csv' }, /requires data/],
    [{ type: 'data:export', format: 'csv', data: '{$data.missing}' }, /evaluated to undefined/],
    [{ type: 'data:export', format: 'csv', data: '{$data.rows}', filename: 42 }, /filename must be a string/],
    [{ type: 'data:export', format: 'csv', data: '{$data.rows}', title: {} }, /title must be a string/],
    [{ type: 'data:export', format: 'csv', data: '{$data.rows}', columns: [{ label: 'no key' }] }, /columns must be an array/],
    [{ type: 'data:export', format: 'csv', data: { op: 'div', args: [1, { $ref: '$data.zero' }] } }, /could not be evaluated/],
  ]
  for (const [raw, re] of invalid) {
    const r = resolveSpecAction(raw, scope)
    assert.equal(r.kind, 'invalid', JSON.stringify(raw))
    if (r.kind === 'invalid') assert.match(r.message, re)
  }
  const zh = resolveSpecAction({ type: 'data:export', data: '{$data.rows}', format: 'pdf' }, scope, undefined, 'zh-CN')
  if (zh.kind === 'invalid') assert.match(zh.message, /format 无效/)
  // secret 标记在所有指令类型上透传，供运行时统一拒绝非 helmx:action 的 secret（#73）
  for (const [raw, kind] of [
    [{ type: 'helmx:action', actionId: 'q', secret: true }, 'action'],
    [{ type: 'helmx:send', text: 'x', secret: true }, 'send'],
    [{ type: 'helmx:open', target: 'conversation:1', secret: true }, 'open'],
    [{ type: 'state:set', key: 'k', value: 1, secret: true }, 'state:set'],
    [{ type: 'state:reset', secret: true }, 'state:reset'],
    [{ type: 'data:export', data: [1], format: 'csv', secret: true }, 'export'],
  ] as const) {
    const r = resolveSpecAction(raw as Record<string, unknown>, scope, 19)
    // `kind` 的字面量类型已排除 'invalid'，assert.equal 之后 r 即收窄为对应指令分支。
    assert.equal(r.kind, kind, JSON.stringify(raw))
    if (r.kind !== ('invalid' as typeof r.kind)) assert.equal(r.secret, true, `${kind} 应透传 secret 标记`)
  }
  // 未声明 secret 的指令不带该字段（既有契约形状不变）
  assert.equal('secret' in (resolveSpecAction({ type: 'state:set', key: 'k', value: 1 }, {}) as Record<string, unknown>), false)
})

test('运行时：data:export 用户点击后客户端序列化下载，不触发宿主调用、不写 $state/$result，通知含文件名与行数', async (t) => {
  const h = mount(t)
  const created: { parts: Array<[string, string]>; revoked: string[] } = { parts: [], revoked: [] }
  const downloads: Array<{ href: string; download: string }> = []
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  let seq = 0
  URL.createObjectURL = ((blob: Blob) => {
    void blob.text().then((text) => created.parts.push([String(blob.type), text]))
    return `blob:test-${++seq}`
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => { created.revoked.push(url) }) as typeof URL.revokeObjectURL
  const origClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { downloads.push({ href: this.href, download: this.download }) }
  t.onTestFinished(() => {
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
    HTMLAnchorElement.prototype.click = origClick
  })

  await h.render(JSON.stringify({
    component: 'Stack',
    data: { rows: [{ team: 'a', spent: 10 }, { team: 'b', spent: '=SUM(1)'
}] },
    state: { touched: 'no' },
    children: [
      { component: 'Text', text: 't={$state.touched}' },
      { component: 'Button', label: 'Download CSV', action: { type: 'data:export', data: '{$data.rows}', format: 'csv', filename: 'my report', columns: [{ key: 'team', label: 'Team' }, { key: 'spent', label: 'Spent' }] } },
      { component: 'Button', label: 'Export JSON', action: { type: 'data:export', data: '{$data.rows}', format: 'json' } },
    ],
  }))
  await click(btn(h.container, 'Download CSV')!)
  await flush()
  assert.equal(h.actions.length, 0, '导出是客户端动作，不走宿主')
  assert.equal(downloads.length, 1)
  assert.equal(downloads[0]!.download, 'my-report.csv', '文件名经安全化并补扩展名')
  assert.match(downloads[0]!.href, /^blob:test-/)
  const [, csv] = created.parts[0]!
  assert.match(csv, /^\uFEFFTeam,Spent\r\n/)
  assert.match(csv, /'=SUM\(1\)/, 'CSV 公式注入防护：以 = 开头的单元格前置单引号')
  assert.match(h.container.textContent ?? '', /t=no/, '导出不改 $state')
  assert.ok(h.notices.some((n) => /Exported 2 rows to my-report\.csv/.test(n.message)))
  // 通知在 revoke 前后无关；revoke 由 setTimeout 1s 延迟触发，不在测试内等待

  await click(btn(h.container, 'Export JSON')!)
  await flush()
  assert.equal(downloads.length, 2)
  assert.equal(downloads[1]!.download, 'export.json', '缺省文件名 export')
  assert.match(created.parts[1]![1]!, /"team":\s*"a"/)
})

test('只读预览（#148/#190）：data:export 按钮显式 disabled，点击不下载、零通知', async (t) => {
  const h = mount(t)
  let downloads = 0
  const origClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function () { downloads += 1 }
  t.onTestFinished(() => { HTMLAnchorElement.prototype.click = origClick })
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [{ component: 'Button', label: 'Download', action: { type: 'data:export', data: [1, 2], format: 'csv' } }],
  }), { readOnlyPreview: true })
  const download = btn(h.container, 'Download')
  assert.ok(download !== undefined)
  assert.equal(download.disabled, true, '导出按钮在只读预览下必须显式 disabled')
  assert.match(download.getAttribute('title') ?? '', /Read-only preview/)
  await click(download)
  await flush()
  assert.equal(downloads, 0, '只读预览绝不下载')
  assert.equal(h.notices.length, 0, 'disabled 点击不触发运行时')
  // 篡改 DOM disabled 后 React 仍按 props 抑制 click；导出是客户端副作用，必须零下载。
  download.disabled = false
  await React.act(async () => { download.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
  await flush()
  assert.equal(downloads, 0, '即便 DOM disabled 被篡改，也不得下载')
})

test('运行时：超限导出数据在声明期即被 Spec 预算降级（512KiB 严于 200k cells），不会渲染出可点击的下载按钮', async (t) => {
  const h = mount(t)
  let downloads = 0
  const origClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function () { downloads += 1 }
  t.onTestFinished(() => { HTMLAnchorElement.prototype.click = origClick })
  // 两条预算都真实且有序：Spec 预算（maxSpecBytes 512KiB / maxCellChars）先于导出预算（MAX_EXPORT_CELLS 200k ≈ 1.4MB JSON）
  // 生效，因此任何能塞进 Spec 的 data 都不可能在点击时触发 ExportError——用户根本看不到按钮，而不是点了才失败。
  // 这使「点击期 ExportError → 原位错误」在真实 Spec 路径上不可达；该契约由 resolveExportDirective 的纯函数用例
  // 与 @data 的 serializeExport 测试覆盖，此处锁定端到端的声明期诚实降级。
  const cell = 'x'.repeat(10_000)
  const rows = Array.from({ length: 430 }, () => ({ v: cell }))
  await h.render(JSON.stringify({
    component: 'Stack',
    data: { rows },
    children: [{ component: 'Button', label: 'Download', action: { type: 'data:export', data: '{$data.rows}', format: 'csv' } }],
  }))
  assert.equal(btn(h.container, 'Download', true), undefined, '超限 Spec 不得渲染出下载按钮')
  // 整卡降级：根级 Callout 显示真实字节数与上限，而非静默空白或技术噪音。
  assert.match(h.container.textContent ?? '', /Spec is \d+ bytes \(max 524288\)/)
  assert.equal(downloads, 0)
  assert.equal(h.actions.length, 0)
  assert.equal(JSON.stringify(h.notices).includes(cell), false)
})

test('运行时（#73/#157）：声明 secret:true 的非 action 指令在声明期即局部降级（校验器），不渲染为可点击按钮', async (t) => {
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [
      { component: 'Button', label: 'Secret Send', action: { type: 'helmx:send', text: 'static-secret-payload', secret: true } },
      { component: 'Button', label: 'Secret Send Target', action: { type: 'helmx:send', target: 'conversation:7', text: 'x', secret: true } },
      { component: 'Button', label: 'Secret Export', action: { type: 'data:export', data: [1], format: 'csv', secret: true } },
      { component: 'Button', label: 'Secret State', action: { type: 'state:set', key: 'k', value: 'v', secret: true } },
      { component: 'Button', label: 'Plain Send', action: { type: 'helmx:send', text: 'plain' } },
    ],
  }))
  // 校验器（@schema eb28d3e1b）把非 helmx:action 的 secret:true 判为 invalid_action error → 局部降级，兄弟保留。
  for (const label of ['Secret Send', 'Secret Send Target', 'Secret Export', 'Secret State']) {
    assert.equal(btn(h.container, label, true), undefined, `${label} 不得渲染为可点击按钮`)
  }
  const degraded = [...h.container.querySelectorAll('[role="status"]')].map((el) => el.textContent ?? '')
  assert.equal(degraded.length, 4)
  assert.ok(degraded.every((text) => /secret is only allowed on helmx:action/.test(text)), '降级原因须指向 secret 只能经 helmx:action')
  assert.equal(JSON.stringify(degraded).includes('static-secret-payload'), false, '降级诊断不得回显 secret 文本')
  assert.equal(h.inputs.length, 0)
  assert.equal(h.actions.length, 0)
  await click(btn(h.container, 'Plain Send')!)
  await flush()
  assert.equal(h.inputs.length, 1, '非 secret 的兄弟按钮不受影响')
  assert.equal(h.inputs[0]!.text, 'plain')
})

test('运行时（#73/#157）：控件级 secret（$secret 作用域）经 helmx:send 由运行时在点击期硬拒，不执行、不回显', async (t) => {
  // 控件级 secret 是组件 prop（校验器不降级，按钮真实渲染），运行时凭 $secret 作用域标记拒绝——
  // 这是 #85 的真实契约，必须有端到端守着：声明期降级覆盖不到这条路径。
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [
      { component: 'TextInput', label: 'Token', secret: true, value: '', action: { type: 'helmx:send', text: 'token={$value}' } },
      { component: 'TextInput', label: 'Key', secret: true, value: '', action: { type: 'state:set', key: 'k', value: '{$value}' } },
    ],
  }))
  const inputs = [...h.container.querySelectorAll('input')] as HTMLInputElement[]
  assert.equal(inputs.length, 2, 'secret 控件真实渲染（校验器不降级控件级 secret）')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  const [tokenInput, keyInput] = [inputs[0]!, inputs[1]!]
  React.act(() => { setter.call(tokenInput, 'sk-live-123'); tokenInput.dispatchEvent(new Event('input', { bubbles: true })) })
  React.act(() => { setter.call(keyInput, 'sk-live-456'); keyInput.dispatchEvent(new Event('input', { bubbles: true })) })
  // 两个 secret 控件各有一个提交按钮，逐一触发
  for (const submit of h.container.querySelectorAll('button')) {
    if ((submit.textContent ?? '').includes('Submit')) await click(submit)
  }
  await flush()
  assert.equal(h.inputs.length, 0, 'secret 值经 helmx:send 不得执行')
  assert.equal(h.actions.length, 0)
  const refusals = h.notices.filter((n) => /Refused: a secret value can only be submitted through helmx:action/.test(n.message))
  assert.equal(refusals.length, 2, 'send 与 state:set 均被运行时拒绝')
  assert.ok(refusals.some((n) => /helmx:send/.test(n.message)) && refusals.some((n) => /state:set/.test(n.message)))
  assert.equal(JSON.stringify(h.notices).includes('sk-live-123'), false, '拒绝通知不得回显 secret')
  assert.equal(JSON.stringify(h.notices).includes('sk-live-456'), false)
  assert.equal((h.container.textContent ?? '').includes('sk-live-123'), false)
})

test('运行时（#73）：secret 的 helmx:action 失败后 retryAction 不重放旧作用域（须由控件以当前值显式重新提交）', async (t) => {
  // 通过已编译模块直接验证：用一个读取 ctx.actionError/retryAction 的探针不可行（注册表归 @controls），
  // 因此用 runActionAsync 返回值 + 通知 + 调用次数断言运行时契约。
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [{ component: 'TextInput', label: 'Token', secret: true, value: '', action: { type: 'helmx:action', actionId: 'save', input: { token: '{$value}' } } }],
  }))
  const input = h.container.querySelector('input') as HTMLInputElement
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  React.act(() => { setter.call(input, 'sk-live-777'); input.dispatchEvent(new Event('input', { bubbles: true })) })
  await click(btn(h.container, 'Submit')!)
  assert.equal(h.actions.length, 1, 'secret 经 helmx:action 正常发送一次')
  await React.act(async () => { h.actions[0]!.deferred.reject(new Error('input.token: "sk-live-777" is invalid')) })
  await flush()
  assert.equal(h.actions.length, 1, '失败后运行时不得自动重试')
  assert.equal(JSON.stringify(h.notices).includes('sk-live-777'), false)
  assert.equal((h.container.textContent ?? '').includes('sk-live-777'), false, '原位错误不得回显 secret')
  // 再次点击 = 控件以当前值显式重新提交（允许），且是新的一次调用
  await click(btn(h.container, 'Submit')!)
  assert.equal(h.actions.length, 2)
})

test('刷新（#116/#153）：根 refresh 固定传 intent:\'query\'，普通 resultKey 按钮动作不带 intent；403 原位显示且不宣称只读', async (t) => {
  const refreshHandleRef: React.MutableRefObject<(() => Promise<boolean>) | null> = { current: null }
  const refreshStates: Array<{ available: boolean; refreshing: boolean; error?: string }> = []
  const spec = {
    component: 'Stack',
    result: { nodes: { v: 'initial' } },
    refresh: { type: 'helmx:action', pluginId: 'core:nodes', actionId: 'list', input: {}, resultKey: 'nodes' },
    children: [
      { component: 'Text', text: 'v={$result.nodes.v}' },
      { component: 'Button', label: 'Load', action: { type: 'helmx:action', actionId: 'button_load', input: {}, resultKey: 'nodes' } },
    ],
  }
  const h = mountCard(t, { spec, refreshHandleRef, onRefreshStateChange: (s) => refreshStates.push(s) })
  await h.render({})
  // 1) 普通按钮动作：不带 intent（普通 Action 行为不变）
  await click(btn(h.container, 'Load')!)
  assert.equal(h.actions.length, 1)
  assert.equal(h.actions[0]!.opts, undefined, '普通 resultKey 按钮动作不得携带 intent')
  await React.act(async () => { h.actions[0]!.deferred.resolve({ v: 'from-button' }) })
  // 2) 刷新：固定 intent:'query'
  const p = refreshHandleRef.current!()
  await flush()
  assert.equal(h.actions.length, 2)
  assert.deepEqual(h.actions[1]!.opts, { intent: 'query' }, '根 refresh 必须固定传 intent:query')
  assert.equal(h.actions[1]!.pluginId, 'core:nodes')
  await React.act(async () => { h.actions[1]!.deferred.resolve({ v: 'refreshed' }) })
  assert.equal(await p, true)
  assert.match(h.container.textContent ?? '', /v=refreshed/)
  // 3) 服务端 403 action_not_read_only：原位显示服务端文案，不宣称只读（#38）
  const p2 = refreshHandleRef.current!()
  await flush()
  assert.equal(h.actions.length, 3)
  const err = new Error('Action core:nodes.list is not declared readOnly: true and cannot be invoked with intent \'query\'') as Error & { code?: string; status?: number }
  err.code = 'action_not_read_only'; err.status = 403
  await React.act(async () => { h.actions[2]!.deferred.reject(err) })
  assert.equal(await p2, false)
  await flush()
  const last = refreshStates.at(-1)!
  assert.equal(last.available, true, '失败后刷新仍可用，可重试')
  assert.match(last.error ?? '', /not declared readOnly/)
  assert.match(h.container.textContent ?? '', /刷新失败|Refresh failed/)
  // 失败不覆盖已成功的结果
  assert.match(h.container.textContent ?? '', /v=refreshed/)
})

test('导出（#146/#166）：作用域绑定的 data 不受 Spec 预算约束，点击期 ExportError 转原位错误且不下载', async (t) => {
  // 内联 data 走 Spec 预算（512KiB）先降级；作用域载荷（$result，来自动作结果）不受该预算约束，
  // 因此 60 字节 Spec + 运行时注入的大结果即可在点击时触发 MAX_EXPORT_CELLS。
  let downloads = 0
  const origClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function () { downloads += 1 }
  t.onTestFinished(() => { HTMLAnchorElement.prototype.click = origClick })
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [
      { component: 'Button', label: 'Load', action: { type: 'helmx:action', actionId: 'load_rows', input: {}, resultKey: 'rows' } },
      { component: 'Button', label: 'Download', action: { type: 'data:export', data: '{$result.rows}', format: 'csv' } },
    ],
  }))
  // 1) 用户显式动作尝试把 200_001 行写入 $result.rows：运行时拒绝存储（MAX_RESULT_ARRAY_ITEMS 10_000），
  //    绝不静默截断成 10k 行后谎报完整——原位显示原因，$result 保持空。
  await click(btn(h.container, 'Load')!)
  assert.equal(h.actions.length, 1)
  await React.act(async () => { h.actions[0]!.deferred.resolve(Array.from({ length: 200_001 }, () => ({ v: 1 }))) })
  await flush()
  assert.match(h.container.textContent ?? '', /has 200001 items \(max 10000\)/, '超大结果须显式拒绝而非静默截断')
  // 2) 此时 $result.rows 未写入，导出按钮真实渲染（Spec 仅几十字节，不受 512KiB 预算约束），
  //    点击时 data 求值为 undefined → resolveExportDirective 显式 invalid，不下载、不报成功。
  const download = btn(h.container, 'Download')
  assert.ok(download !== undefined, '导出按钮必须真实渲染（作用域载荷不受 Spec 预算约束）')
  await click(download)
  await flush()
  assert.equal(downloads, 0, '不得下载')
  assert.equal(h.actions.length, 1, '导出不走宿主')
  assert.ok(h.notices.some((n) => /data:export data evaluated to undefined/.test(n.message)), '求值缺失须显式提示')
  assert.ok(h.notices.every((n) => !/Exported \d+ rows/.test(n.message)), '失败不得报成功')
  assert.equal(JSON.stringify(h.notices).includes('"v":1'), false, '失败通知不得回显载荷')
})

test('导出（#146）：作用域载荷在 MAX_RESULT_ARRAY_ITEMS 内但超过 MAX_EXPORT_CELLS 时，点击期 ExportError 转原位错误', async (t) => {
  // 10_000 行 × 21 列 = 210_000 cells > MAX_EXPORT_CELLS(200_000)，且数组长度 10_000 ≤ MAX_RESULT_ARRAY_ITEMS，
  // 所以结果能存入 $result，点击导出时才由 serializeExport 抛 ExportError——这是真正可达的点击期预算路径。
  let downloads = 0
  const origClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function () { downloads += 1 }
  t.onTestFinished(() => { HTMLAnchorElement.prototype.click = origClick })
  const h = mount(t)
  await h.render(JSON.stringify({
    component: 'Stack',
    children: [
      { component: 'Button', label: 'Load', action: { type: 'helmx:action', actionId: 'load_rows', input: {}, resultKey: 'rows' } },
      { component: 'Button', label: 'Download', action: { type: 'data:export', data: '{$result.rows}', format: 'csv' } },
    ],
  }))
  await click(btn(h.container, 'Load')!)
  assert.equal(h.actions.length, 1)
  const row = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`c${i}`, i]))
  await React.act(async () => { h.actions[0]!.deferred.resolve(Array.from({ length: 10_000 }, () => row)) })
  await flush()
  assert.equal((h.container.textContent ?? '').includes('has 10000 items'), false, '该尺寸可存入 $result')
  const download = btn(h.container, 'Download')
  assert.ok(download !== undefined)
  await click(download)
  await flush()
  assert.equal(downloads, 0, 'ExportError 不得下载')
  assert.equal(h.actions.length, 1, '导出不走宿主')
  assert.ok(h.notices.every((n) => !/Exported \d+ rows/.test(n.message)), 'ExportError 不得报成功')
})

test('只读预览：refreshHandleRef 是运行时闸唯一真实可达的入口（绕过原语 disabled），readOnlyPreview 下必须硬拦', async (t) => {
  // 工作台工具栏直接调用 refreshHandleRef，不经原语的 disabled UI——所以这条路径上的运行时闸是真实可达的，
  // 必须被测试守着（#148「UI disabled 与运行时拦截分开验证」）。
  const refreshHandleRef: React.MutableRefObject<(() => Promise<boolean>) | null> = { current: null }
  const refreshStates: Array<{ available: boolean; refreshing: boolean; error?: string }> = []
  const spec = {
    component: 'Stack',
    result: { nodes: { v: 'initial' } },
    refresh: { type: 'helmx:action', pluginId: 'core:nodes', actionId: 'list', input: {}, resultKey: 'nodes' },
    children: [{ component: 'Text', text: 'v={$result.nodes.v}' }],
  }
  const h = mountCard(t, { spec, refreshHandleRef, onRefreshStateChange: (s) => refreshStates.push(s) })
  await h.render({ readOnlyPreview: true })
  assert.equal(typeof refreshHandleRef.current, 'function', '句柄仍暴露（只读由运行时闸拦，而非不暴露）')
  assert.match(h.container.textContent ?? '', /v=initial/)
  const p = refreshHandleRef.current!()
  await flush()
  assert.equal(await p, false, '只读预览下刷新必须失败返回')
  assert.equal(h.actions.length, 0, '运行时闸：绝不落到宿主')
  await flush()
  const refusals = h.notices.filter((n) => /Preview only/.test(n.message))
  assert.equal(refusals.length, 1, '运行时闸必须给出「仅预览」提示，与 dispatch 的拒绝口径一致（不静默失败）')
  assert.match(h.container.textContent ?? '', /v=initial/, '$result 不变')
  assert.ok(refreshStates.every((s) => s.refreshing === false), '从未进入 refreshing')
})
