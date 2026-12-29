import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React, { act, type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginSummary } from '@helmx/protocol'
import { FOLLOW_UP_CONFIG_SCHEMA } from '../../plugins/src/follow-up/contracts.js'
import { actClick, actKey, actType, buttonByText, ensureHappyDom, flushMicrotasks, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { withApiStubs as withApiMethods } from './helpers/fetch-stub.js'
import { deferred, makePlugin as makeBasePlugin } from './helpers/fixtures.js'
import { ApiClientError, coreRpc, nodesApi, pluginsApi, type PluginConfigResponse } from '../src/lib/api.js'
import { filterPlugins } from '../src/plugins/plugin-center-model.js'
import type { ResolvedTarget } from '../src/lib/types.js'
import { makeTestStore, stubStoreActions, type TestStoreOverrides } from './helpers/store.js'

ensureHappyDom()
const e = React.createElement
const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')
const { assertHas: assertMatches, EMOJI_RE, withTestStore } = await import('./helpers/center-harness.js')
const { PluginDetailDialog, PluginConfigForm } = await import('../src/plugins/PluginDetailDialog.js')

afterEach(resetHappyDom)

const makePlugin = (partial: Partial<PluginSummary> = {}): PluginSummary =>
  makeBasePlugin({ id: 'builtin:workflow', name: '工作流引擎', version: '1.2.0', enabled: true, hooks: ['before_turn', 'turn_settled'], actions: ['run', 'inspect'], tools: ['subagent', 'cleanup_worktree'], ...partial })

type DrawerProps = Partial<ComponentProps<typeof PluginDetailDialog>> & { plugin?: PluginSummary }
const drawerEl = (props: DrawerProps = {}): React.ReactElement =>
  e(PluginDetailDialog, { plugin: props.plugin ?? makePlugin(), open: true, inline: true, onClose: () => {}, onToggleEnabled: async () => {}, toggling: false, ...props })
const renderDrawerHtml = (props: DrawerProps = {}, store?: ReturnType<typeof makeTestStore>): string =>
  renderToString(store ? e(HostStoreProviders, { value: store }, drawerEl(props)) : drawerEl(props))
const renderFormHtml = (props: ComponentProps<typeof PluginConfigForm>): string => renderToString(e(PluginConfigForm, props))
const configSchema = (properties: Record<string, unknown>, required: string[] = []): PluginConfigResponse['schema'] =>
  ({ type: 'object', properties, required, additionalProperties: false })
const emptyConfig = async (): Promise<PluginConfigResponse> => ({ values: {}, schema: configSchema({}) })
const manifestOf = (pluginId: string, providers: Array<{ id: string; name: string }>) =>
  ({ pluginId, tools: [], actions: [], hooks: [], services: [], providers, routes: [] })

function withApiStubs<T>(
  { getConfig, setConfig, listDirs, rpcCall }: { getConfig?: typeof pluginsApi.getConfig; setConfig?: typeof pluginsApi.setConfig; listDirs?: typeof nodesApi.listDirs; rpcCall?: typeof coreRpc.call },
  run: () => Promise<T>,
): Promise<T> {
  return withApiMethods(pluginsApi, { getConfig: getConfig ?? pluginsApi.getConfig, setConfig: setConfig ?? pluginsApi.setConfig }, () =>
    withApiMethods(nodesApi, { listDirs: listDirs ?? nodesApi.listDirs }, () =>
      withApiMethods(coreRpc, { call: rpcCall ?? coreRpc.call }, run)))
}

const withConfigForm = <T>(
  props: ComponentProps<typeof PluginConfigForm>,
  run: Parameters<typeof withTestStore<T>>[2],
  storeOverrides: TestStoreOverrides = {},
): Promise<T> => withTestStore(e(PluginConfigForm, props), storeOverrides, run)

const optionByText = (root: ParentNode, text: string, exact = false): HTMLElement | undefined =>
  [...root.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => (exact ? el.textContent?.trim() === text : (el.textContent ?? '').includes(text)))

test('PluginDetailDialog：SSR 元信息、能力清单、open=false、无图标、右屏按钮与故障态契约', () => {
  const html = renderDrawerHtml({ plugin: makePlugin() })
  assertMatches(html, [/class="[^"]*helmx-modal[^"]*"/, /role="dialog"/, /工作流引擎/, /builtin:workflow/, /v1\.2\.0/, /subagent/, /cleanup_worktree/, /run/, /inspect/, /before_turn/, /turn_settled/, /Enabled/, /Disable plugin/])
  assert.doesNotMatch(html, EMOJI_RE)

  const requiredHtml = renderDrawerHtml({ plugin: makePlugin({ required: true }) })
  assertMatches(requiredHtml, [/System required/, /Enabled/, /cleanup_worktree/])
  assert.doesNotMatch(requiredHtml, /Disable plugin|Enable plugin|Force disable|Uninstall plugin/)

  const closedHtml = renderDrawerHtml({ open: false })
  assert.doesNotMatch(closedHtml, /class="[^"]*helmx-modal[^"]*"|工作流引擎/)

  assertMatches(renderDrawerHtml({ plugin: makePlugin({ id: 'custom:unspecified-icon', name: '自定义扩展插件', icon: undefined }) }), [/自定义扩展插件/, /custom:unspecified-icon/, /helmx-modal-title-col/, /helmx-modal-meta/, /btn-icon-sm/])

  const splitStore = makeTestStore({ uiContributions: [{ pluginId: 'custom:demo', surface: 'screen', spec: { id: 'main', label: '主视图', title: '主视图', client: { module: 'index.tsx', export: 'Main' } } }] })
  assertMatches(renderDrawerHtml({ plugin: makePlugin({ id: 'custom:demo', enabled: true }) }, splitStore), [/plugin-screen-more-btn/, /More view actions/])

  const brokenHtml = renderDrawerHtml({ plugin: makePlugin({ id: 'external:broken', name: '损坏插件', enabled: false, status: 'failed', error: { code: 'plugin_load_failed', message: '入口文件 index.ts 转译失败：SyntaxError: Unexpected token', stage: 'load' } }) })
  assertMatches(brokenHtml, [/badge badge-err/, /<span>Error<\/span>/, /callout callout-error/, /Failure stage: Module loading \(load\) · Error code:/, /plugin_load_failed/, /入口文件 index\.ts 转译失败/])
  assert.doesNotMatch(brokenHtml, EMOJI_RE)

  const okHtml = renderDrawerHtml({ plugin: makePlugin({ enabled: true, status: 'active' }) })
  assert.match(okHtml, /Enabled/)
  assert.doesNotMatch(okHtml, /故障阶段：|<span>Error<\/span>/)

  const depBrokenHtml = renderDrawerHtml({ plugin: makePlugin({ id: 'ext:dep-broken', name: '依赖故障插件', enabled: true, status: 'failed', hooks: [], actions: [], tools: [], error: { code: 'plugin_dependency_not_enabled', message: 'Dependency base was force-disabled', stage: 'enable' } }) })
  assertMatches(depBrokenHtml, [/badge badge-err/, /<span>Error<\/span>/, /plugin_dependency_not_enabled/, /Dependency base was force-disabled/, /Disable plugin/])
  assert.doesNotMatch(depBrokenHtml, /badge badge-ok/)
})

test('PluginDetailDialog：关闭/Escape、settings.panel 挂载、启停 409 硬阻断、plugin_in_use 强停与跨插件竞争隔离', async () => {
  let closeCount = 0
  await withMountedRoot(drawerEl({ onClose: () => { closeCount++ } }), async ({ container }) => {
    await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
    assert.equal(closeCount, 1)
    await actKey(document, 'Escape')
    assert.ok(closeCount >= 2)
  })

  const panelStore = makeTestStore({ uiContributions: [{ pluginId: 'builtin:workflow', surface: 'settings.panel', spec: { id: 'workflow-advanced-settings', label: '工作流高级调控', order: 10, json: { type: 'box', children: [{ type: 'text', content: '工作流内部参数调优面板' }] } } }] })
  await withApiStubs({ getConfig: emptyConfig }, () => withStoreRoot(panelStore, drawerEl(), ({ container }) => { assert.match(container.textContent ?? '', /工作流高级调控/) }))

  let toggledPlugin: PluginSummary | null = null
  await withApiStubs({ getConfig: emptyConfig }, () => withMountedRoot(drawerEl({ plugin: makePlugin({ enabled: false }), onToggleEnabled: async (p) => { toggledPlugin = p } }), async ({ rerender, container }) => {
    const enableBtn = buttonByText(container, 'Enable plugin')!
    assert.equal(enableBtn.disabled, false)
    await actClick(enableBtn)
    assert.equal((toggledPlugin as PluginSummary | null)?.id, 'builtin:workflow')

    await rerender(drawerEl({ plugin: makePlugin({ enabled: true }), onToggleEnabled: async () => { throw new ApiClientError('plugin_has_live_tasks', 'Plugin has live tasks', 409) } }))
    await actClick(buttonByText(container, 'Disable plugin')!)
    const callout = container.querySelector('.callout-error')!
    assertMatches(callout.textContent ?? '', [/plugin_has_live_tasks/, /Wait for them to finish or abort them, then retry/])
    assert.ok(container.querySelector('.callout-warn') === null && !container.textContent?.includes('Force disable'))
  }))

  // 409 plugin_in_use 确认、取消与强制停用
  const toggleCalls: Array<{ id: string; targetEnabled?: boolean; options?: { force?: boolean } }> = []
  let failInUse = true
  await withApiStubs({ getConfig: emptyConfig }, () => withMountedRoot(drawerEl({
    plugin: makePlugin({ enabled: true }),
    onToggleEnabled: async (p, targetEnabled, options) => {
      toggleCalls.push({ id: p.id, targetEnabled, options })
      if (failInUse) throw new ApiClientError('plugin_in_use', '插件存在关联资源', 409, { pluginId: p.id, usages: [{ kind: 'profile_runtime', id: 'coder', label: '角色 "coder" 绑定了运行时 herdr' }, { kind: 'cron_job', id: 'nightly', label: 'Cron 定时任务 "nightly"（每晚 02:00）' }] })
    },
  }), async ({ container }) => {
    const disableBtn = buttonByText(container, 'Disable plugin')!
    await actClick(disableBtn)
    const callout = container.querySelector('.callout-warn')!
    assertMatches(callout.textContent ?? '', [/Plugin resource confirmation/, /角色 "coder" 绑定了运行时 herdr/, /Cron 定时任务 "nightly"/])
    assert.equal(toggleCalls.length, 1)
    assert.equal(toggleCalls[0]?.options, undefined)

    await actClick(buttonByText(callout, 'Cancel')!)
    assert.ok(container.querySelector('.callout-warn') === null)
    await actClick(disableBtn)
    failInUse = false
    await actClick(buttonByText(container, 'Force disable')!)
    assert.equal(toggleCalls.length, 3)
    assert.deepEqual(toggleCalls[2]?.options, { force: true })
    assert.ok(container.querySelector('.callout-warn') === null)
  }))

  // 跨插件切换清空、丢弃迟到 409、锁定原 pluginId 强停
  const pluginA = makePlugin({ id: 'ext:alpha', name: 'Alpha Plugin', enabled: true })
  const pluginB = makePlugin({ id: 'ext:beta', name: 'Beta Plugin', enabled: true })
  const switchCalls: Array<{ id: string; targetEnabled?: boolean; options?: { force?: boolean } }> = []
  let lateGate: ReturnType<typeof deferred<void>> | undefined
  let mode: 'sync' | 'deferred' | 'allow' = 'sync'
  const onToggleEnabled = async (target: PluginSummary, targetEnabled?: boolean, options?: { force?: boolean }) => {
    switchCalls.push({ id: target.id, targetEnabled, options })
    if (mode === 'sync') throw new ApiClientError('plugin_in_use', 'in use', 409, { pluginId: target.id, usages: [{ kind: 'cron_job', id: `job-${target.id}`, label: `Usage for ${target.id}` }] })
    if (mode === 'deferred') { lateGate = deferred<void>(); await lateGate.promise }
  }
  await withApiStubs({ getConfig: emptyConfig }, () => withMountedRoot(drawerEl({ plugin: pluginA, onToggleEnabled }), async ({ rerender, container }) => {
    const renderFor = (p: PluginSummary) => rerender(drawerEl({ plugin: p, onToggleEnabled }))
    await actClick(buttonByText(container, 'Disable plugin')!)
    assert.match(container.querySelector('.callout-warn')?.textContent ?? '', /Usage for ext:alpha/)
    await renderFor(pluginB)
    assert.ok(container.querySelector('.callout-warn') === null && container.querySelector('.callout-error') === null)

    await renderFor(pluginA); mode = 'deferred'
    await actClick(buttonByText(container, 'Disable plugin')!)
    await renderFor(pluginB)
    lateGate!.reject(new ApiClientError('plugin_in_use', 'late alpha', 409, { pluginId: pluginA.id, usages: [{ kind: 'cron_job', id: 'late-a', label: 'Late usage from Alpha' }] }))
    await flushMicrotasks()
    assert.ok(container.querySelector('.callout-warn') === null)

    mode = 'sync'; await renderFor(pluginA)
    await actClick(buttonByText(container, 'Disable plugin')!)
    assert.ok(container.querySelector('.callout-warn') !== null)
    await renderFor({ ...pluginA, version: '2.0.0' }); mode = 'allow'
    await actClick(buttonByText(container, 'Force disable')!)
    assert.deepEqual(switchCalls.at(-1), { id: 'ext:alpha', targetEnabled: false, options: { force: true } })
  }))
})

test('PluginConfigForm keeps edits on refresh and cancels to the latest values without writing secrets', async () => {
  const schema = configSchema({
    name: { type: 'string', title: 'Name' },
    region: { type: 'string', title: 'Region' },
    password: { type: 'string', title: 'Password', 'x-helmx': { secret: true } },
  })
  let current = { name: 'before', region: 'north' }
  const form = () => drawerEl({ plugin: makePlugin({ id: 'ext:settings', publicConfig: current }) })
  await withApiStubs({
    getConfig: async () => ({ schema, values: { ...current, password: '******' } }),
  }, () => withMountedRoot(form(), async ({ container, rerender }) => {
    const input = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    await actType(input('Name'), 'draft')
    await actType(input('Password'), 'replacement')
    current = { name: 'updated', region: 'south' }
    await rerender(form())
    assert.deepEqual([input('Name').value, input('Region').value, input('Password').value], ['draft', 'south', 'replacement'])
    await actClick(buttonByText(container, 'Cancel'))
    assert.deepEqual([input('Name').value, input('Region').value, input('Password').value], ['updated', 'south', ''])
    assert.ok(buttonByText(container, 'Save').disabled)
  }))
})

test('PluginConfigForm shows unsaved changes in collapsed options and reveals search hits in advanced fields', async () => {
  const schema = configSchema({
    name: { type: 'string', title: 'Name' },
    note: { type: 'string', title: 'Note' },
    detail: { type: 'string', title: 'Detail', 'x-helmx': { collapsed: true } },
    a: { type: 'string' }, b: { type: 'string' }, c: { type: 'string' }, d: { type: 'string' },
  }, ['name'])
  await withConfigForm({ pluginId: 'ext:options', locale: 'en', config: { schema, values: { name: 'base' } }, onSaved: () => {} }, async ({ container }) => {
    const input = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
    const options = buttonByText(container, /Optional & advanced/)
    await actClick(options)
    await actType(input('Note'), 'draft')
    await actClick(options)
    assert.match(options.textContent ?? '', /Unsaved/)
    await actType(input('Search configuration fields'), 'Detail')
    assert.ok(input('Detail'))
    await actType(input('Search configuration fields'), '')
    await actClick(options)
    assert.equal(input('Note').value, 'draft')
    await actClick(buttonByText(container, 'Cancel'))
    assert.equal(input('Note').value, '')
    assert.doesNotMatch(options.textContent ?? '', /Unsaved/)
  })
})

test('PluginDetailDialog guards dirty closes, blocks repeated submits and keeps a failed draft until cancel', async () => {
  const gate = deferred<void>()
  let calls = 0, closes = 0
  await withApiStubs({
    getConfig: async () => ({ values: { endpoint: 'old' }, schema: configSchema({ endpoint: { type: 'string', title: 'Endpoint' } }) }),
    setConfig: async () => { calls++; await gate.promise; throw new Error('Write refused') },
  }, () => withMountedRoot(drawerEl({ onClose: () => { closes++ } }), async ({ container }) => {
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Endpoint"]')!
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!
    await actType(input, 'first')
    await actClick(close)
    assert.equal(closes, 0)
    await actClick(buttonByText(container, 'Keep editing'))
    assert.equal(input.value, 'first')
    await actClick(buttonByText(container, 'Save'))
    assert.ok(input.disabled && close.disabled && buttonByText(container, 'Cancel').disabled)
    await actKey(input, 'Enter', { ctrlKey: true })
    await actKey(document, 'Escape')
    assert.deepEqual([calls, closes], [1, 0])
    await act(async () => gate.resolve())
    assert.match(container.textContent ?? '', /Write refused/)
    assert.equal(input.value, 'first')
    await actClick(buttonByText(container, 'Cancel'))
    assert.doesNotMatch(container.textContent ?? '', /Write refused/)
    assert.equal(input.value, 'old')
    await actType(input, 'second')
    await actKey(document, 'Escape')
    assert.equal(closes, 0)
    await actClick(buttonByText(container, 'Discard changes'))
    assert.deepEqual([calls, closes], [1, 1])
  }))
})

test('PluginDetailDialog & PluginConfigForm：动态加载/保存、configGeneration、sources 重置、必填保护与双语/CSS 契约', async () => {
  // 动态加载与保存 + secret 留空
  let savedPayload: Record<string, unknown> | null = null
  await withApiStubs({
    getConfig: async () => ({ values: { timeout: 30, debug: true, apiKey: '******' }, schema: configSchema({ timeout: { type: 'number', title: '超时时间（秒）', description: '执行总超时设置' }, debug: { type: 'boolean', title: '调试模式' }, apiKey: { type: 'string', title: '访问令牌', 'x-helmx': { secret: true } } }) }),
    setConfig: async (_id, values) => { savedPayload = values; return { ok: true } },
  }, () => withMountedRoot(drawerEl({ plugin: makePlugin({ id: 'test:custom' }) }), async ({ container }) => {
    await waitForCondition(() => container.querySelector('input[type="number"]') !== null)
    const timeoutInput = container.querySelector<HTMLInputElement>('input[type="number"]')!
    assert.equal(timeoutInput.value, '30')
    assert.equal(container.querySelector<HTMLInputElement>('input[type="password"]')!.value, '')
    await actType(timeoutInput, '60')
    await actClick(buttonByText(container, 'Save')!)
    assert.deepEqual(savedPayload, { timeout: 60 })
  }))

  // configGeneration 防乱序覆盖
  const gateA = deferred<PluginConfigResponse>()
  await withApiStubs({
    getConfig: async (id) => (id === 'plugin:a' ? gateA.promise : { values: { title: 'Plugin B Title' }, schema: configSchema({ title: { type: 'string', title: 'B 插件标题' } }) }),
  }, () => withMountedRoot(drawerEl({ plugin: makePlugin({ id: 'plugin:a', name: 'Plugin A' }) }), async ({ rerender, container }) => {
    await rerender(drawerEl({ plugin: makePlugin({ id: 'plugin:b', name: 'Plugin B' }) }))
    await waitForCondition(() => (container.textContent ?? '').includes('B 插件标题'))
    gateA.resolve({ values: { title: 'Late' }, schema: configSchema({ title: { type: 'string', title: 'A 插件慢字段' } }) })
    await flushMicrotasks()
    assert.ok(!(container.textContent ?? '').includes('A 插件慢字段') && (container.textContent ?? '').includes('B 插件标题'))
  }))

  // sources 标识、重置、悬浮通知与必填保护
  const setCalls: Array<Record<string, unknown>> = []
  let reloads = 0
  const srcConfig: PluginConfigResponse = {
    values: { endpoint: 'http://10.0.0.1:9000', timeout: 8000, apiKey: '******' },
    schema: configSchema({ endpoint: { type: 'string', title: 'Endpoint', default: 'http://127.0.0.1:3425' }, timeout: { type: 'number', title: '超时', default: 5000 }, apiKey: { type: 'string', title: 'Access token', 'x-helmx': { secret: true } } }),
    sources: { endpoint: 'configured', timeout: 'default', apiKey: 'configured' },
  }
  await withApiStubs({ setConfig: async (_id, v) => { setCalls.push(v); return { ok: true } } }, () =>
    withConfigForm({ pluginId: 'test:source', pluginName: 'My Plugin', config: srcConfig, locale: 'en', onSaved: () => { reloads++ } }, async ({ container, store }) => {
      assertMatches(container.textContent ?? '', [/Configured/, /Default/])
      const resetBtns = [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('Reset') || b.textContent?.includes('Clear'))
      assert.equal(resetBtns.length, 2)
      const saveBtn = buttonByText(container, 'Save')!
      assert.equal(saveBtn.disabled, true)
      assert.deepEqual(setCalls, [])
      await actClick(buttonByText(container, 'Reset')!)
      assert.deepEqual(setCalls.at(-1), { endpoint: null })
      assert.equal(reloads, 1)
      assert.equal(container.querySelector('[role="status"]')?.textContent, 'Restored Endpoint to its default')
      await actClick(buttonByText(container, 'Clear')!)
      assert.equal(container.querySelector('[role="status"]')?.textContent, 'Cleared Access token')
      assert.deepEqual(store.getNotices(), [])
    }),
  )
  await withMountedRoot(e(PluginConfigForm, { pluginId: 'test:required', locale: 'en', onSaved: () => {}, config: { values: { token: 'abc' }, schema: configSchema({ token: { type: 'string', title: '必填令牌' } }, ['token']), sources: { token: 'configured' } } }), ({ container }) => {
    assert.match(container.textContent ?? '', /Configured/)
    assert.equal([...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('Reset') || b.textContent?.includes('Clear')).length, 0)
  })

  // 共享表单保留双语标签、来源和凭据文案
  assertMatches(renderFormHtml({ pluginId: 'builtin:herdr', locale: 'en', onSaved: () => {}, config: { values: { agentStartTimeoutMs: 15000, defaultProfile: 'coder' }, sources: { agentStartTimeoutMs: 'default', defaultProfile: 'configured' }, schema: configSchema({ agentStartTimeoutMs: { type: 'number', title: 'agent 启动超时（毫秒）' }, defaultProfile: { type: 'string', title: '默认代理配置名称' } }) } }), [
    /plugin-config-field-name">agent 启动超时（毫秒）<\/span>/, /text-subtle plugin-config-source-tag"[^>]*>Default<\/span>/,
    /badge badge-neutral plugin-config-source-tag"[^>]*><span>Configured<\/span><\/span>/,
  ])

  const glossaryCfg: PluginConfigResponse = { values: {}, schema: configSchema({ apiKey: { type: 'string', 'x-helmx': { title: { en: 'API key', 'zh-CN': '接口密钥' }, description: { en: 'Provider credential.', 'zh-CN': '供应商凭据。' }, secret: true } }, region: { type: 'string', title: 'Region' } }) }
  const zhField = renderFormHtml({ pluginId: 'community:glossary', locale: 'zh-CN', config: glossaryCfg, onSaved: () => {} })
  assertMatches(zhField, [/接口密钥/, /供应商凭据。/, /Region/]); assert.ok(!zhField.includes('API key'))
  const enField = renderFormHtml({ pluginId: 'community:glossary', locale: 'en', config: glossaryCfg, onSaved: () => {} })
  assertMatches(enField, [/API key/, /Provider credential\./]); assert.ok(!enField.includes('接口密钥'))

  const zhDrawer = renderDrawerHtml({ plugin: makePlugin({ id: 'external:broken', name: { en: 'Broken Plugin', 'zh-CN': '损坏插件' }, description: undefined, enabled: false, status: 'failed', tools: [], actions: [], hooks: [], error: { code: 'plugin_load_failed', message: 'missing entry', stage: 'load' } }) }, makeTestStore({ locale: 'zh-CN' }))
  assertMatches(zhDrawer, [/损坏插件/, /当前状态/, /异常/, /启用插件/, /插件加载或启用失败/, /故障阶段：模块加载（load） · 错误码：/, /能力清单/, /无声明工具/, /无声明动作/, /无拦截钩子/, /配置项/])
  assert.doesNotMatch(zhDrawer, /Current status|Capabilities/)

  assertMatches(renderFormHtml({ pluginId: 'test:zh-form', locale: 'zh-CN', onSaved: () => {}, config: { values: { endpoint: 'http://localhost', apiKey: '******', enabled: true }, sources: { endpoint: 'default', apiKey: 'configured' }, schema: configSchema({ endpoint: { type: 'string', 'x-helmx': { title: { en: 'Endpoint', 'zh-CN': '端点' } } }, apiKey: { type: 'string', 'x-helmx': { title: { en: 'API key', 'zh-CN': '密钥' }, secret: true } }, enabled: { type: 'boolean', 'x-helmx': { title: { en: 'Enabled', 'zh-CN': '启用' } } } }) } }), [/默认/, /已配置/, /已配置（留空保持不变）/, /清除/, /保存/, /aria-checked="true"/])
})

test('PluginConfigForm：model/node/profile/string[]/enum/directory/file 特殊控件渲染、过滤与提交', async () => {
  const savedPayloads: Array<{ id: string; values: Record<string, unknown> }> = []
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  await withApiStubs({
    setConfig: async (id, values) => { savedPayloads.push({ id, values }); return { ok: true } },
    listDirs: async (nodeId, opts) => {
      listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
      if (opts?.path === '/srv/app.json') throw new ApiClientError('not_directory', 'Not a directory', 400)
      return {
        nodeId, platform: 'posix', path: opts?.path ?? '/srv', parent: '/', home: '/srv', truncated: false,
        entries: opts?.includeFiles
          ? [{ name: 'subdir', path: '/srv/subdir', kind: 'directory' }, { name: 'app.json', path: '/srv/app.json', kind: 'file' }, { name: 'other.json', path: '/srv/other.json', kind: 'file' }]
          : [{ name: 'subdir', path: '/srv/subdir', kind: 'directory' }],
      }
    },
  }, async () => {
    // model picker
    await withConfigForm({
      pluginId: 'builtin:memory', locale: 'zh-CN', inline: true, onSaved: () => {},
      config: { values: { dreamModel: '' }, sources: { dreamModel: 'default' }, schema: configSchema({ dreamModel: { type: 'string', format: 'model', default: '', 'x-helmx': { title: { en: 'Dream model', 'zh-CN': 'Dream 整理模型' } } } }) },
    }, async ({ container }) => {
      assert.ok(container.querySelector('input[type="text"]') === null)
      const trigger = container.querySelector<HTMLButtonElement>('button.helmx-model-picker-trigger.composer-model-button')!
      assert.equal(trigger.getAttribute('aria-label'), 'Dream 整理模型')
      await actClick(trigger)
      const popover = document.body.querySelector('.composer-model-popover')!
      assert.ok(popover.querySelector('button.composer-model-level-chip') === null)
      assert.ok([...popover.querySelectorAll('button.composer-model-reset')].some((b) => (b.textContent ?? '').includes('未选择模型')))
      const rows = [...popover.querySelectorAll<HTMLElement>('button.composer-model-row-main')]
      assert.equal(rows.length, 1)
      assert.equal(rows[0]!.querySelector('.composer-model-row-name')?.textContent, 'GPT-5')
      assert.equal(rows[0]!.querySelector('.composer-model-row-source')?.textContent, 'openai')
      await actClick(rows[0]!)
      assert.equal(trigger.title, 'GPT-5 (openai/gpt-5)')
      await actClick(buttonByText(container, '保存')!)
    }, {
      models: [
        { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', label: 'GPT-5', available: true, thinkingLevels: ['off'] },
        { id: 'anthropic/claude-disabled', provider: 'anthropic', modelId: 'claude-disabled', available: true, disabled: true, thinkingLevels: ['off'] },
        { id: 'google/gemini-unconfigured', provider: 'google', modelId: 'gemini-unconfigured', available: false, thinkingLevels: ['off'] },
      ],
    })

    // node + profile select
    await withConfigForm({
      pluginId: 'community:relay', locale: 'zh-CN', inline: true, onSaved: () => {},
      config: { values: { targetNode: 'gone-node', targetProfile: 'assistant' }, sources: { targetNode: 'configured', targetProfile: 'configured' }, schema: configSchema({ targetNode: { type: 'string', format: 'node', 'x-helmx': { title: { en: 'Target node', 'zh-CN': '目标节点' } } }, targetProfile: { type: 'string', format: 'profile', 'x-helmx': { title: { en: 'Target profile', 'zh-CN': '目标 Profile' } } } }) },
    }, async ({ container }) => {
      assert.ok(container.querySelector('input[type="text"]') === null)
      const triggers = [...container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]')]
      assert.equal(triggers.length, 2)
      await actClick(triggers.find((b) => b.getAttribute('aria-label') === '目标节点')!)
      const nodeOpts = [...container.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '')
      assert.ok(nodeOpts.some((t) => t.includes('未设置')) && nodeOpts.includes('local') && nodeOpts.some((t) => t.includes('remote-1') && t.includes('离线')) && nodeOpts.some((t) => t.includes('gone-node') && t.includes('不存在')))
      await actClick(optionByText(container, 'remote-1')!)
      await actClick(triggers.find((b) => b.getAttribute('aria-label') === '目标 Profile')!)
      const profileOpts = [...container.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '')
      assert.ok(profileOpts.some((t) => t.includes('未设置')) && profileOpts.some((t) => t.includes('person assist (assistant)')) && profileOpts.includes('ops'))
      await actClick(optionByText(container, '未设置')!)
      await actClick(buttonByText(container, '保存')!)
    }, { nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'remote-1', kind: 'byom', online: false }], profiles: [{ id: 'assistant', name: 'person assist' }, { id: 'ops' }] })

    // string[] + enum MultiSelect + number enum Select
    await withConfigForm({
      pluginId: 'test:array-enum', locale: 'zh-CN', inline: true, onSaved: () => {},
      config: { schema: configSchema({ paths: { type: 'array', items: { type: 'string' }, title: '监听路径', default: ['/a'] }, scopes: { type: 'array', items: { type: 'string', enum: ['read', 'write', 'admin'] }, title: '权限范围', default: ['read'] }, level: { type: 'number', title: '并发档位', enum: [1, 2, 4], default: 2 } }), values: { paths: ['/a', '/b'], scopes: ['read'], level: 2 }, sources: { paths: 'configured', scopes: 'default', level: 'default' } },
    }, async ({ container }) => {
      const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
      assert.equal(textarea.value, '/a\n/b')
      await actType(textarea, '/a\n  /c  \n\n')
      await actClick(container.querySelector<HTMLButtonElement>('button[aria-label="并发档位"]')!)
      await actClick(optionByText(container, '4', true)!)
      assert.ok(container.querySelector('button[aria-label="权限范围"]') !== null)
      await actClick(buttonByText(container, '保存')!)
    })

    // directory / file picker
    await withConfigForm({
      pluginId: 'ext:paths', pluginName: 'Path Plugin', locale: 'en', inline: true, onSaved: () => {},
      config: { values: { workDir: '/srv', configFile: '/srv/app.json' }, sources: { workDir: 'configured', configFile: 'configured' }, schema: configSchema({ workDir: { type: 'string', title: 'Workspace directory', description: '/srv/workspace', format: 'directory' }, configFile: { type: 'string', title: 'Config file', description: '/srv/app.json', format: 'file' } }) },
    }, async ({ container }) => {
      const inputs = [...container.querySelectorAll<HTMLInputElement>('input.cwd-picker-input')]
      const browseBtns = [...container.querySelectorAll<HTMLButtonElement>('button.cwd-picker-trigger')]
      assert.deepEqual(inputs.map((i) => i.placeholder), ['/srv/workspace', '/srv/app.json'])

      await actClick(browseBtns[0]!)
      await waitForCondition(() => container.querySelector('.dir-picker-body')?.textContent?.includes('subdir') === true)
      assert.deepEqual(listCalls[0], { nodeId: 'local', path: '/srv', includeFiles: undefined })
      await actClick([...container.querySelectorAll<HTMLButtonElement>('.helmx-list-row-actions button')].find((b) => b.textContent?.includes('Use'))!)
      await waitForCondition(() => container.querySelector('.dir-picker-modal') === null)
      assert.equal(inputs[0]?.value, '/srv/subdir')

      await actClick(browseBtns[1]!)
      await waitForCondition(() => container.querySelector('.dir-picker-body')?.textContent?.includes('other.json') === true)
      assert.deepEqual(listCalls.slice(1, 3), [{ nodeId: 'local', path: '/srv/app.json', includeFiles: true }, { nodeId: 'local', path: '/srv', includeFiles: true }])
      assert.ok(container.querySelector('.callout-warn') === null)
      const otherRow = [...container.querySelectorAll('.helmx-list-row')].find((r) => r.textContent?.includes('other.json'))!
      await actClick(otherRow.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')!)
      await waitForCondition(() => container.querySelector('.dir-picker-modal') === null)
      assert.equal(inputs[1]?.value, '/srv/other.json')
      await actClick(buttonByText(container, 'Save')!)
    }, { nodes: [{ id: 'local', kind: 'local', online: true }] })
  })
  assert.deepEqual(savedPayloads, [
    { id: 'builtin:memory', values: { dreamModel: 'openai/gpt-5' } },
    { id: 'community:relay', values: { targetNode: 'remote-1', targetProfile: null } },
    { id: 'test:array-enum', values: { paths: ['/a', '/c'], level: 4 } },
    { id: 'ext:paths', values: { workDir: '/srv/subdir', configFile: '/srv/other.json' } },
  ])
})

test('Direction 9：依赖态、运行时暴露边界、safe quick check + doctor、保存前校验与清空可选数字重置恢复', async () => {
  const rpcCalls: Array<{ action: string; params: unknown }> = []
  const plugin = makeBasePlugin({ id: 'ext:notifier', name: { en: 'Notifier', 'zh-CN': '通知器' }, dependencies: ['builtin:memory'], hooks: ['input'], actions: ['ext:notifier.ping', 'ext:notifier.dispatch'], tools: ['notify_send'] })
  const depPlugin = makeBasePlugin({ id: 'builtin:memory', name: { en: 'Memory', 'zh-CN': '记忆' }, enabled: true })
  const dependentPlugin = makeBasePlugin({ id: 'ext:digest', name: { en: 'Digest', 'zh-CN': '摘要' }, dependencies: ['ext:notifier'], enabled: true })

  assert.deepEqual(filterPlugins([plugin, depPlugin], { query: 'webhook_timeout', status: 'all' }, 'en', undefined, [{
    pluginId: 'ext:notifier', pluginName: 'Notifier', enabled: true, fields: [{ key: 'webhook_timeout', path: ['webhook_timeout'], label: 'Webhook timeout', type: 'number', secret: false, required: false }],
  }]).map((p) => p.id), ['ext:notifier'])

  let saveAttempts = 0
  await withApiStubs({
    rpcCall: (async (action: string, params?: unknown) => {
      rpcCalls.push({ action, params })
      if (action === 'plugins.manifest') {
        return { pluginId: 'ext:notifier', tools: [{ id: 'notify_send', readonly: false }], actions: [{ id: 'ext:notifier.ping', idempotent: true }, { id: 'ext:notifier.dispatch', idempotent: false }], hooks: ['input'], services: ['webhook-listener'], providers: [], routes: [{ method: 'GET', path: '/webhook/health', public: true }, { method: 'POST', path: '/admin/reset', public: false }] }
      }
      if (action === 'plugins.doctor') return { ok: true, checks: [{ id: 'manifest', label: 'Manifest valid', ok: true }, { id: 'entry', label: 'Entry module resolved', ok: true }] }
      throw new Error(`Unexpected rpc: ${action}`)
    }) as typeof coreRpc.call,
    getConfig: async () => ({
      values: { maxRetries: 1, optA: '', optB: '', optC: '' },
      sources: { maxRetries: 'configured', optA: 'unset', optB: 'unset', optC: 'unset' },
      schema: configSchema({ maxRetries: { type: 'integer', minimum: 1, maximum: 10, title: 'Max retries' }, optA: { type: 'string', title: 'Webhook token', 'x-helmx': { secret: true } }, optB: { type: 'string', title: 'Endpoint path' }, optC: { type: 'string', title: 'Notes' } }, ['maxRetries']),
    }),
    setConfig: async () => { saveAttempts += 1; return { ok: true } },
  }, () => withStoreRoot(makeTestStore({ locale: 'en', plugins: [plugin, depPlugin, dependentPlugin] }), drawerEl({ plugin }), async ({ container }) => {
    await waitForCondition(() => container.textContent?.includes('Max retries') === true)
    assertMatches(container.textContent ?? '', [/Dependencies & dependents/, /Memory/, /Digest/, /Permissions & runtime exposure/])
    await actClick(buttonByText(container, 'In-process Hub execution boundary')!)
    assertMatches(container.textContent ?? '', [/GET \/webhook\/health/, /1 mutating actions/, /input \(can inspect\/block messages\)/])

    await actClick(buttonByText(container, 'Run safe quick check')!)
    await waitForCondition(() => container.querySelector('.plugin-install-doctor') !== null)
    assert.ok(rpcCalls.some((c) => c.action === 'plugins.manifest') && rpcCalls.some((c) => c.action === 'plugins.doctor'))
    assert.match(container.textContent ?? '', /All 1 dependencies active/)

    assert.ok(container.querySelector<HTMLInputElement>('input[aria-label="Search configuration fields"]') !== null)
    await actType(container.querySelector<HTMLInputElement>('input[aria-label="Max retries"]')!, '99')
    assert.match(container.textContent ?? '', /Unsaved/)
    await actClick(buttonByText(container, 'Save')!)
    assert.equal(saveAttempts, 0)
    assert.match(container.textContent ?? '', /must be between 1 and 10/)
  }))

  // 真实抽屉刷新期间保留同一对象的兄弟字段草稿，恢复叶子和整个对象各用一次 null patch。
  const writes: Array<Record<string, unknown>> = []
  const afterReset = deferred<PluginConfigResponse>()
  const deliverySchema = configSchema({
    pollSeconds: { type: 'number', default: 30, title: 'Poll seconds' }, note: { type: 'string', title: 'Note' },
    region: { type: 'string', title: 'Region' }, zone: { type: 'string', title: 'Zone' },
  })
  const baseConfig: PluginConfigResponse = {
    values: { delivery: { pollSeconds: 15, note: 'hello' } },
    sources: { delivery: { pollSeconds: 'configured', note: 'configured', region: 'unset', zone: 'unset' } },
    schema: configSchema({ delivery: { ...deliverySchema, title: 'Delivery', default: {} } }),
  }
  const resetConfig: PluginConfigResponse = {
    ...baseConfig, values: { delivery: { pollSeconds: 30, note: 'hello' } },
    sources: { delivery: { pollSeconds: 'default', note: 'configured', region: 'unset', zone: 'unset' } },
  }
  await withApiStubs({
    getConfig: async () => {
      if (writes.length === 0) return baseConfig
      if (writes.length === 1) return afterReset.promise
      if (writes.length === 2) return { ...resetConfig, values: { delivery: { pollSeconds: 30, note: 'edited-note' } } }
      return { ...resetConfig, values: { delivery: { pollSeconds: 30 } }, sources: { delivery: { pollSeconds: 'default', note: 'unset', region: 'unset', zone: 'unset' } } }
    },
    setConfig: async (_id, patch) => { writes.push(patch); return { ok: true } },
  }, () => withMountedRoot(drawerEl({ plugin: makePlugin({ id: 'ext:delivery' }) }), async ({ container }) => {
    const input = (label: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    const anchor = (path: string) => container.querySelector(`[data-search-anchor="config:ext:delivery/${path}"]`)
    await waitForCondition(() => input('Poll seconds') !== null)
    await actType(input('Note'), 'edited-note')
    await actType(input('Poll seconds'), '')
    await actClick(buttonByText(container, 'Save'))
    assert.deepEqual(writes, [])
    assert.match(container.textContent ?? '', /must be a valid finite number/)

    await actType(input('Search configuration fields'), 'Poll seconds')
    assert.ok(input('Poll seconds') !== null && input('Note') === null)
    await actClick(buttonByText(anchor('delivery/pollSeconds')!.closest('.helmx-field')!, 'Reset'))
    assert.deepEqual(writes, [{ delivery: { pollSeconds: null } }])
    assert.ok(input('Poll seconds')?.disabled)
    await act(async () => { afterReset.resolve(resetConfig) })
    assert.equal(input('Poll seconds')?.value, '30')
    await actType(input('Search configuration fields'), '')
    assert.equal(input('Note')?.value, 'edited-note')
    await actKey(input('Note'), 'Enter', { ctrlKey: true })
    assert.deepEqual(writes.at(-1), { delivery: { note: 'edited-note' } })
    await actClick(buttonByText(anchor('delivery')!.closest('.screen-section-head')!, 'Reset'))
    assert.deepEqual(writes.at(-1), { delivery: null })
  }))
})

test('Direction 10：模型供应商插件的状态卡只留一条「模型中心」入口（零插件 ID 特判），按激活态即时门控、随激活注册刷新且经中心 navigate 跳转', async () => {
  const linkSelector = '.plugin-dialog-provider-link'
  const expectProvider = async (host: HTMLElement, zh = false) => {
    await waitForCondition(() => host.querySelector(linkSelector) !== null)
    const link = buttonByText(host, zh ? '模型中心：Magpie' : 'Models: Magpie')
    assert.equal(link.title, zh ? '在模型中心打开供应商 Magpie（magpie）' : 'Open provider Magpie (magpie) in the Models center')
    return link
  }
  const providers = [{ id: 'magpie', name: 'Magpie' }]
  let manifestCalls = 0
  const gateway = makePlugin({ id: 'builtin:magpie', name: 'Magpie 网关', hooks: [], actions: ['status', 'refresh', 'quota'], tools: [] })
  const disabledGateway = makePlugin({ ...gateway, enabled: false })
  const plain = makePlugin()
  const navigated: unknown[] = []
  const rawOpened: unknown[] = []
  await withApiStubs({
    rpcCall: (async (action: string, params?: unknown) => {
      manifestCalls += 1
      if (action === 'plugins.manifest') {
        const id = (params as { id?: string })?.id
        return manifestOf(id ?? '', id === gateway.id ? providers : [])
      }
      throw new Error(`Unexpected rpc: ${action}`)
    }) as typeof coreRpc.call,
    getConfig: emptyConfig,
  }, async () => {
    // The gateway status / quota surface lives once in the Models provider drawer; the plugin drawer links there
    // through the center-owned navigate (split / right-stage semantics) instead of duplicating it.
    const store = makeTestStore({ locale: 'en', plugins: [gateway, disabledGateway] })
    stubStoreActions(store, { openTarget: (target) => { rawOpened.push(target) } })
    const navigableDrawer = (plugin: PluginSummary) => drawerEl({ plugin, navigate: (target: ResolvedTarget) => { navigated.push(target) } })
    await withStoreRoot(store, navigableDrawer(gateway), async ({ container, rerender }) => {
      const link = await expectProvider(container)
      assert.ok(container.querySelectorAll('.plugin-dialog-provider-link').length === 1)
      assert.ok(container.querySelector('.plugin-dialog-status-wrap .plugin-dialog-provider-link') !== null)
      assert.doesNotMatch(container.textContent ?? '', /Extension settings panels/)
      await actClick(link)
      assert.deepEqual<unknown>(navigated, [{ kind: 'models', providerId: 'magpie' }])
      assert.deepEqual<unknown>(rawOpened, [])

      // Disabling while the drawer is open (SSE summary flip) drops the link at once via the live gate; the manifest is
      // re-read for the new active state in the background and must not resurrect the link while the plugin is disabled...
      await rerender(navigableDrawer(disabledGateway))
      await waitForCondition(() => (container.textContent ?? '').includes('Disabled'))
      assert.ok(container.querySelector(linkSelector) === null)
      await waitForCondition(() => manifestCalls === 2)
      await flushMicrotasks()
      await act(async () => {})
      assert.ok(container.querySelector(linkSelector) === null)
      // ...and re-enabling in the same drawer re-reads the projection and restores the entry.
      await rerender(navigableDrawer(gateway))
      await expectProvider(container)
      assert.equal(manifestCalls, 3)
    })

    // Without a center navigate the link falls back to the raw openTarget.
    const fallbackStore = makeTestStore({ locale: 'en', plugins: [gateway] })
    stubStoreActions(fallbackStore, { openTarget: (target) => { rawOpened.push(target) } })
    await withStoreRoot(fallbackStore, drawerEl({ plugin: gateway }), async ({ container }) => {
      await actClick(await expectProvider(container))
      assert.deepEqual(rawOpened, [{ kind: 'models', providerId: 'magpie' }])
    })

    const zhStore = makeTestStore({ locale: 'zh-CN', plugins: [gateway] })
    await withStoreRoot(zhStore, drawerEl({ plugin: gateway }), async ({ container }) => {
      await expectProvider(container, true)
      assert.equal(EMOJI_RE.test(container.textContent ?? ''), false)
    })

    // A plugin without a declared provider keeps a clean status row (no dead link).
    await withStoreRoot(makeTestStore({ locale: 'en', plugins: [plain] }), drawerEl({ plugin: plain }), async ({ container }) => {
      await waitForCondition(() => (container.textContent ?? '').includes('Permissions & runtime exposure'))
      assert.ok(container.querySelector(linkSelector) === null)
    })
  })

  // Initially disabled: the kernel manifest projects no providers for an inactive plugin (registration-only projection).
  // Enabling in the same drawer re-reads the manifest and the entry appears without close/reopen; a late response
  // from the disabled period must not clobber the refreshed projection.
  const staleGate = deferred<void>()
  manifestCalls = 0
  await withApiStubs({
    rpcCall: (async (action: string, params?: unknown) => {
      if (action !== 'plugins.manifest') throw new Error(`Unexpected rpc: ${action}`)
      const id = (params as { id?: string })?.id ?? ''
      manifestCalls += 1
      if (manifestCalls === 1) { await staleGate.promise; return manifestOf(id, []) }
      return manifestOf(id, providers)
    }) as typeof coreRpc.call,
    getConfig: emptyConfig,
  }, async () => {
    const store = makeTestStore({ locale: 'en', plugins: [gateway, disabledGateway] })
    await withStoreRoot(store, drawerEl({ plugin: disabledGateway }), async ({ container, rerender }) => {
      await waitForCondition(() => manifestCalls === 1)
      assert.ok(container.querySelector(linkSelector) === null)
      await rerender(drawerEl({ plugin: gateway }))
      await waitForCondition(() => container.querySelector(linkSelector) !== null)
      assert.equal(manifestCalls, 2)
      staleGate.resolve()
      await flushMicrotasks()
      await act(async () => {})
      assert.ok(container.querySelector(linkSelector) !== null)
      assert.equal(buttonByText(container, 'Models: Magpie').getAttribute('title'), 'Open provider Magpie (magpie) in the Models center')
      // Disabling again hides it immediately (live gate) and re-enabling re-reads the projection once more.
      for (const [next, count] of [[disabledGateway, 3], [gateway, 4]] as const) {
        await rerender(drawerEl({ plugin: next }))
        if (next.enabled) await expectProvider(container)
        else await waitForCondition(() => manifestCalls === count)
        assert.equal(manifestCalls, count)
        assert.equal(container.querySelector(linkSelector) !== null, next.enabled)
      }
    })
  })
})

test('Direction 11：快测与重载共享同一清单代次——doctor 在途时重载换供应商，旧快测结果不得把入口写回旧供应商', async () => {
  const doctorGate = deferred<void>()
  let manifestCalls = 0
  const ext = makePlugin({ id: 'ext:gateway', name: { en: 'Gateway', 'zh-CN': '网关' }, hooks: [], actions: [], tools: [] })
  const rpcCalls: string[] = []
  await withApiStubs({
    rpcCall: (async (action: string) => {
      rpcCalls.push(action)
      if (action === 'plugins.manifest') {
        manifestCalls += 1
        // Mount + quick test read the old registration; the reload lands a new provider (same active summary).
        return manifestCalls <= 2 ? manifestOf(ext.id, [{ id: 'v1', name: 'V1' }]) : manifestOf(ext.id, [{ id: 'v2', name: 'V2' }])
      }
      if (action === 'plugins.reload') return { summary: { enabled: true, status: 'active' } }
      if (action === 'plugins.doctor') {
        await doctorGate.promise
        return { ok: true, checks: [{ id: 'manifest', label: 'Manifest valid', ok: true }] }
      }
      throw new Error(`Unexpected rpc: ${action}`)
    }) as typeof coreRpc.call,
    getConfig: emptyConfig,
  }, () => withStoreRoot(makeTestStore({ locale: 'en', plugins: [ext] }), drawerEl({ plugin: ext }), async ({ container }) => {
    const providerLinks = () => [...container.querySelectorAll('.plugin-dialog-provider-link')].map((el) => el.textContent)
    await waitForCondition(() => providerLinks().length === 1)
    assert.deepEqual(providerLinks(), ['Models: V1'])

    // Quick test: takes the old manifest, then blocks on doctor.
    await actClick(buttonByText(container, 'Run safe quick check'))
    await waitForCondition(() => manifestCalls === 2 && rpcCalls.includes('plugins.doctor'))
    assert.deepEqual(providerLinks(), ['Models: V1'])

    // Reload while doctor is in flight: the manifest sequence re-reads the new registration and the entry moves to V2.
    await actClick(buttonByText(container, 'Reload plugin'))
    await waitForCondition(() => providerLinks()[0] === 'Models: V2')
    assert.equal(manifestCalls, 3)

    // The stale quick test settles afterwards and must commit only its diagnostics, never the old projection.
    doctorGate.resolve()
    await waitForCondition(() => container.querySelector('.plugin-install-doctor') !== null)
    assert.deepEqual(providerLinks(), ['Models: V2'])
    assert.doesNotMatch(container.textContent ?? '', /Models: V1/)
    assert.equal(buttonByText(container, 'Reload plugin').disabled, false)
  }))
})

test('follow-up configuration holds the model and thinking level in the same standard picker', async () => {
  const id = 'builtin:follow-up'
  const writes: Record<string, unknown>[] = []
  const config = {
    values: { enabled: true, model: 'openai/gpt-5', thinkingLevel: 'low' },
    sources: { enabled: 'configured', model: 'configured', thinkingLevel: 'configured' } as const,
    schema: FOLLOW_UP_CONFIG_SCHEMA,
  }
  const overrides: TestStoreOverrides = { models: [
    { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', label: 'GPT-5', available: true, thinkingLevels: ['off', 'low', 'high', 'future-level'] },
    { id: 'openai/plain', provider: 'openai', modelId: 'plain', label: 'Plain Model', available: true, thinkingLevels: ['off'] },
  ] }
  await withApiStubs({ setConfig: async (_id, values) => { writes.push(values); return { ok: true } } }, async () => {
    for (const [selection, expected] of [
      ['high', { thinkingLevel: 'high' }],
      ['off', { thinkingLevel: 'off' }],
      ['GPT-5', { thinkingLevel: null }],
      ['Plain Model', { model: 'openai/plain', thinkingLevel: null }],
      ['Reset', { model: null, thinkingLevel: null }],
    ] as const) {
      await withConfigForm({ pluginId: id, locale: 'en', inline: true, config, onSaved: () => {} }, async ({ container }) => {
        const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Prediction model"]')!
        assert.ok(trigger)
        assert.match(trigger.textContent ?? '', /low/)
        assert.ok(container.querySelector('[aria-label="Thinking level"]') === null)
        if (selection === 'Reset') {
          await actClick(buttonByText(trigger.closest('.helmx-field')!, 'Reset'))
        } else {
          await actClick(trigger)
          const popover = document.body.querySelector('.composer-model-popover')!
          assert.equal(popover.querySelectorAll('.composer-model-level-chip').length, 3)
          assert.equal(buttonByText(popover, 'low')?.getAttribute('aria-pressed'), 'true')
          const option = selection === 'high' || selection === 'off' ? buttonByText(popover, selection) :
            [...popover.querySelectorAll<HTMLButtonElement>('.composer-model-row-main')].find(row => row.querySelector('.composer-model-row-name')?.textContent === selection)
          assert.ok(option, selection)
          await actClick(option)
          await actClick(buttonByText(container, 'Save')!)
        }
        assert.deepEqual(writes.at(-1), expected)
      }, overrides)
    }
  })
  assert.equal(writes.length, 5)
})
