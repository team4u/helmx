import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React, { type ComponentProps } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginSummary } from '@helmx/protocol'
import {
  actClick,
  actKey,
  actRender,
  actType,
  buttonByText,
  ensureHappyDom,
  flushMicrotasks,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { deferred, makePlugin as makeBasePlugin } from './helpers/fixtures.js'
import { ApiClientError, nodesApi, pluginsApi, type PluginConfigResponse } from '../src/lib/api.js'
import { buildResetFieldPayload, canResetConfigField } from '../src/modals/plugin-config-form-model.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
const e = React.createElement
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { mountWithTestStore } = await import('./helpers/center-harness.js')
const { PluginDetailDrawer, PluginConfigForm } = await import('../src/plugins/PluginDetailDrawer.js')

const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

afterEach(() => {
  resetHappyDom()
})

function makePlugin(partial: Partial<PluginSummary> = {}): PluginSummary {
  return makeBasePlugin({
    id: 'builtin:workflow',
    name: '工作流引擎',
    version: '1.2.0',
    enabled: true,
    hooks: ['before_turn', 'turn_settled'],
    actions: ['run', 'inspect'],
    tools: ['subagent', 'cleanup_worktree'],
    ...partial,
  })
}

type DrawerProps = Partial<ComponentProps<typeof PluginDetailDrawer>> & { plugin?: PluginSummary }

function drawerEl(props: DrawerProps = {}): React.ReactElement {
  return e(PluginDetailDrawer, {
    plugin: props.plugin ?? makePlugin(),
    open: true,
    inline: true,
    onClose: () => {},
    onToggleEnabled: async () => {},
    toggling: false,
    ...props,
  })
}

function renderDrawerHtml(props: DrawerProps = {}, store?: ReturnType<typeof makeTestStore>): string {
  const el = drawerEl(props)
  return renderToString(store ? e(HostStoreProviders, { value: store }, el) : el)
}

async function withApiStubs<T>(
  stubs: {
    getConfig?: typeof pluginsApi.getConfig
    setConfig?: typeof pluginsApi.setConfig
    listDirs?: typeof nodesApi.listDirs
  },
  fn: () => Promise<T>,
): Promise<T> {
  const origGet = pluginsApi.getConfig
  const origSet = pluginsApi.setConfig
  const origListDirs = nodesApi.listDirs
  if (stubs.getConfig) pluginsApi.getConfig = stubs.getConfig
  if (stubs.setConfig) pluginsApi.setConfig = stubs.setConfig
  if (stubs.listDirs) nodesApi.listDirs = stubs.listDirs
  try {
    return await fn()
  } finally {
    pluginsApi.getConfig = origGet
    pluginsApi.setConfig = origSet
    nodesApi.listDirs = origListDirs
  }
}

const emptyConfig = async (): Promise<PluginConfigResponse> => ({ values: {}, schema: {} })

function optionByText(root: ParentNode, text: string, exact = false): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
    exact ? el.textContent?.trim() === text : (el.textContent ?? '').includes(text),
  )
}

// 1. SSR 渲染：抽屉元信息、能力清单与 0 Emoji 铁律
test('PluginDetailDrawer：SSR 渲染包含抽屉主体、详细元信息与能力清单（Tools / Actions / Hooks）', () => {
  const html = renderDrawerHtml({ plugin: makePlugin() })
  for (const re of [
    /class="[^"]*primary-drawer-content[^"]*"/,
    /role="dialog"/,
    /工作流引擎/,
    /builtin:workflow/,
    /v1\.2\.0/,
    /subagent/,
    /cleanup_worktree/,
    /run/,
    /inspect/,
    /before_turn/,
    /turn_settled/,
    /Enabled/,
    /Disable plugin/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, EMOJI_RE)
})

test('PluginDetailDrawer：当 open=false 时不渲染抽屉内容', () => {
  const html = renderDrawerHtml({ open: false })
  assert.doesNotMatch(html, /class="[^"]*primary-drawer-content[^"]*"/)
  assert.doesNotMatch(html, /工作流引擎/)
})

// 2. DOM 交互：关闭按钮与 Escape 退出
test('PluginDetailDrawer：点击关闭按钮与按下 Escape 键触发 onClose 回调', async () => {
  let closeCount = 0
  await withMountedRoot(drawerEl({ onClose: () => { closeCount++ } }), async ({ container }) => {
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
    assert.ok(closeBtn, '必须存在关闭按钮')
    await actClick(closeBtn)
    assert.equal(closeCount, 1, '点击关闭按钮应触发一次 onClose')
    await actKey(document, 'Escape')
    assert.ok(closeCount >= 2, '按下 Escape 键应触发 onClose')
  })
})

// 3. 启停控制与 409 在途任务处理
test('PluginDetailDrawer：启停按钮响应用户操作并调用 onToggleEnabled', async () => {
  let toggledPlugin: PluginSummary | null = null
  await withApiStubs({ getConfig: emptyConfig }, () =>
    withMountedRoot(
      drawerEl({
        plugin: makePlugin({ enabled: false }),
        onToggleEnabled: async (p) => { toggledPlugin = p },
      }),
      async ({ rerender, container }) => {
        const toggleBtn = buttonByText(container, 'Enable plugin')
        assert.ok(toggleBtn, 'Disabled plugin should show an Enable plugin button')
        assert.equal(toggleBtn.disabled, false, '未 toggling 时按钮不应处于禁用态')
        await actClick(toggleBtn)
        assert.equal((toggledPlugin as PluginSummary | null)?.id, 'builtin:workflow')

        await rerender(
          drawerEl({
            plugin: makePlugin({ enabled: true }),
            onToggleEnabled: async () => {
              throw new ApiClientError('plugin_has_live_tasks', 'Plugin has live tasks', 409)
            },
          }),
        )
        const activeToggleBtn = buttonByText(container, 'Disable plugin')
        assert.ok(activeToggleBtn)
        await actClick(activeToggleBtn)
        const callout = container.querySelector('.callout-error')
        assert.ok(callout, '发生 409 错误时必须呈现统一 .callout-error 错误提示条')
        assert.match(callout.textContent ?? '', /plugin_has_live_tasks/)
      },
    ),
  )
})

// 4. 配置表单动态加载与保存
test('PluginDetailDrawer：根据 Schema 动态加载与渲染 PluginConfigForm，支持表单保存', async () => {
  let savedPayload: Record<string, unknown> | null = null
  await withApiStubs(
    {
      getConfig: async () => ({
        values: { timeout: 30, debug: true, apiKey: '******' },
        schema: {
          timeout: { type: 'number', label: '超时时间（秒）', description: '执行总超时设置' },
          debug: { type: 'boolean', label: '调试模式' },
          apiKey: { type: 'string', label: '访问令牌', secret: true },
        },
      }),
      setConfig: async (_id, values) => {
        savedPayload = values
        return { ok: true }
      },
    },
    () =>
      withMountedRoot(drawerEl({ plugin: makePlugin({ id: 'test:custom' }) }), async ({ container }) => {
        await waitForCondition(() => container.querySelector('input[type="number"]') !== null)

        const timeoutInput = container.querySelector<HTMLInputElement>('input[type="number"]')
        assert.ok(timeoutInput, '必须生成数字配置项输入框')
        assert.equal(timeoutInput.value, '30')

        const secretInput = container.querySelector<HTMLInputElement>('input[type="password"]')
        assert.ok(secretInput, 'Secret 字段必须生成 password 类型输入框')
        assert.equal(secretInput.value, '', '已配置的 Secret 字段初始值必须留空以防明文泄漏')

        const saveBtn = buttonByText(container, 'Save configuration')
        assert.ok(saveBtn, '必须存在保存配置按钮')
        await actType(timeoutInput, '60')
        await actClick(saveBtn)
        assert.ok(savedPayload !== null, '保存后必须调用 setConfig')
        assert.equal((savedPayload as Record<string, unknown>)['timeout'], 60)
      }),
  )
})

// 5. 并发代数请求守卫：快速切换插件废弃迟到旧响应
test('PluginDetailDrawer：快速切换插件时防并发竞争（configGeneration），迟到的旧响应不覆盖新插件视图', async () => {
  const gateA = deferred<PluginConfigResponse>()
  await withApiStubs(
    {
      getConfig: async (id) =>
        id === 'plugin:a'
          ? gateA.promise
          : {
              values: { title: 'Plugin B Title' },
              schema: { title: { type: 'string', label: 'B 插件标题' } },
            },
    },
    () =>
      withMountedRoot(
        drawerEl({ plugin: makePlugin({ id: 'plugin:a', name: 'Plugin A' }) }),
        async ({ rerender, container }) => {
          await rerender(drawerEl({ plugin: makePlugin({ id: 'plugin:b', name: 'Plugin B' }) }))
          await waitForCondition(() => (container.textContent ?? '').includes('B 插件标题'))
          assert.match(container.textContent ?? '', /B 插件标题/)

          gateA.resolve({
            values: { title: 'Plugin A Late Response' },
            schema: { title: { type: 'string', label: 'A 插件慢字段' } },
          })
          await flushMicrotasks()
          assert.doesNotMatch(container.textContent ?? '', /A 插件慢字段/)
          assert.match(container.textContent ?? '', /B 插件标题/)
        },
      ),
  )
})

// 6. 自定义扩展面板挂载
test('PluginDetailDrawer：当 store 中存在 settingsPanels 扩展时正确挂载自定义设置面板', async () => {
  const store = makeTestStore({
    uiContributions: [
      {
        pluginId: 'builtin:workflow',
        surface: 'settings.panel',
        spec: {
          id: 'workflow-advanced-settings',
          label: '工作流高级调控',
          order: 10,
          json: { type: 'box', children: [{ type: 'text', content: '工作流内部参数调优面板' }] },
        },
      },
    ],
  })
  await withApiStubs({ getConfig: emptyConfig }, () =>
    withMountedRoot(e(HostStoreProviders, { value: store }, drawerEl()), async ({ container }) => {
      assert.match(container.textContent ?? '', /工作流高级调控/)
    }),
  )
})

// 7. 故障态（failed）展示：异常徽章与结构化诊断框
test('PluginDetailDrawer：status === failed 时状态栏显示异常徽章与错误诊断详情', () => {
  const html = renderDrawerHtml({
    plugin: makePlugin({
      id: 'external:broken',
      name: '损坏插件',
      enabled: false,
      status: 'failed',
      error: {
        code: 'plugin_load_failed',
        message: '入口文件 index.ts 转译失败：SyntaxError: Unexpected token',
        stage: 'load',
      },
    }),
  })
  for (const re of [
    /badge badge-err/,
    /<span>Error<\/span>/,
    /callout callout-error/,
    /Failure stage: Module loading \(load\) · Error code:/,
    /plugin_load_failed/,
    /入口文件 index\.ts 转译失败/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, EMOJI_RE)
})

test('PluginDetailDrawer：正常插件不渲染诊断框与异常徽章', () => {
  const html = renderDrawerHtml({ plugin: makePlugin({ enabled: true, status: 'active' }) })
  assert.match(html, /Enabled/)
  assert.doesNotMatch(html, /故障阶段：/)
  assert.doesNotMatch(html, /<span>Error<\/span>/)
})

test('PluginDetailDrawer：enabled === true 且 status === failed 时优先展示异常徽章与诊断，并提供停用按钮恢复路径', () => {
  const html = renderDrawerHtml({
    plugin: makePlugin({
      id: 'ext:dep-broken',
      name: '依赖故障插件',
      enabled: true,
      status: 'failed',
      hooks: [],
      actions: [],
      tools: [],
      error: {
        code: 'plugin_dependency_not_enabled',
        message: 'Dependency base was force-disabled',
        stage: 'enable',
      },
    }),
  })
  assert.match(html, /badge badge-err/)
  assert.match(html, /<span>Error<\/span>/)
  assert.doesNotMatch(html, /badge badge-ok/, 'enabled=true 但 status=failed 不得显示 Enabled 绿标')
  assert.match(html, /plugin_dependency_not_enabled/)
  assert.match(html, /Dependency base was force-disabled/)
  assert.match(html, /Disable plugin/, '仍应提供停用按钮供用户按诊断路径停用后重启用')
})

// 8. 409 plugin_in_use 占用确认与强制停用
test('PluginDetailDrawer：停用遇 409 plugin_in_use 时展示占用清单并支持强制停用', async () => {
  const toggleCalls: Array<{ force?: boolean } | undefined> = []
  let failWithInUse = true
  const plugin = makePlugin({ enabled: true })

  await withApiStubs({ getConfig: emptyConfig }, () =>
    withMountedRoot(
      drawerEl({
        plugin,
        onToggleEnabled: async (_p, _target, options) => {
          toggleCalls.push(options)
          if (failWithInUse) {
            throw new ApiClientError('plugin_in_use', '插件存在关联的配置或持久资源，停用后相关功能将失效', 409, {
              pluginId: plugin.id,
              usages: [
                { kind: 'profile_runtime', id: 'coder', label: '角色 "coder" 绑定了运行时 herdr' },
                { kind: 'cron_job', id: 'nightly', label: 'Cron 定时任务 "nightly"（每晚 02:00）' },
              ],
            })
          }
        },
      }),
      async ({ container }) => {
        const disableBtn = buttonByText(container, 'Disable plugin')
        assert.ok(disableBtn)
        await actClick(disableBtn)

        const callout = container.querySelector('.callout-warn')
        assert.ok(callout, '409 plugin_in_use 应展示统一 .callout-warn 占用确认提示条')
        assert.match(callout.textContent ?? '', /Plugin resource confirmation/)
        assert.match(callout.textContent ?? '', /角色 "coder" 绑定了运行时 herdr/)
        assert.match(callout.textContent ?? '', /Cron 定时任务 "nightly"/)
        assert.equal(toggleCalls.length, 1)
        assert.equal(toggleCalls[0], undefined, '首次停用不携带 force')

        const cancelBtn = buttonByText(callout, 'Cancel')
        assert.ok(cancelBtn)
        await actClick(cancelBtn)
        assert.ok(container.querySelector('.callout-warn') === null, '点击取消应关闭占用确认条')

        await actClick(disableBtn)
        const forceBtn = buttonByText(container, 'Force disable')
        assert.ok(forceBtn, '占用确认条必须提供强制停用按钮')
        failWithInUse = false
        await actClick(forceBtn)
        assert.equal(toggleCalls.length, 3, '首次停用 + 重触停用 + 强制停用共三次调用')
        assert.deepEqual(toggleCalls[2], { force: true }, '强制停用应以 force: true 重试')
        assert.ok(container.querySelector('.callout-warn') === null, '强制停用成功后确认条消失')
      },
    ),
  )
})

test('PluginDetailDrawer：409 plugin_has_live_tasks 仍保持硬阻断提示且不提供强制跳过', async () => {
  await withApiStubs({ getConfig: emptyConfig }, () =>
    withMountedRoot(
      drawerEl({
        plugin: makePlugin({ enabled: true }),
        onToggleEnabled: async () => {
          throw new ApiClientError('plugin_has_live_tasks', 'Plugin has live tasks', 409)
        },
      }),
      async ({ container }) => {
        const disableBtn = buttonByText(container, 'Disable plugin')
        assert.ok(disableBtn)
        await actClick(disableBtn)
        const callout = container.querySelector('.callout-error')
        assert.ok(callout, '在途任务冲突应展示统一 .callout-error 错误提示条')
        assert.match(callout.textContent ?? '', /plugin_has_live_tasks/)
        assert.match(callout.textContent ?? '', /Wait for them to finish or abort them, then retry/)
        assert.ok(container.querySelector('.callout-warn') === null, '在途任务不得提供强制停用入口')
        assert.equal(container.textContent?.includes('Force disable'), false)
      },
    ),
  )
})

// 9. 配置表单字段来源标识（sources）与单字段重置
test('canResetConfigField / buildResetFieldPayload：来源与 secret 掩码裁决纯函数', () => {
  const stringSchema = { type: 'string' as const, label: '端点' }
  const secretSchema = { type: 'string' as const, label: '密钥', secret: true }
  assert.equal(canResetConfigField(stringSchema, 'configured'), true)
  assert.equal(canResetConfigField(secretSchema, 'configured', '******'), true)
  assert.equal(canResetConfigField(stringSchema, 'default'), false)
  assert.equal(canResetConfigField(stringSchema, 'unset'), false)
  assert.equal(canResetConfigField(secretSchema, undefined, '******'), true)
  assert.equal(canResetConfigField(secretSchema, undefined, ''), false)
  assert.equal(canResetConfigField(stringSchema, undefined, 'http://x'), false)
  assert.deepEqual(buildResetFieldPayload('timeout'), { timeout: null })
  assert.deepEqual(buildResetFieldPayload('apiKey'), { apiKey: null })
})

test('PluginConfigForm：按 sources 渲染已配置/默认标识与单字段重置按钮', async () => {
  const setConfigCalls: Array<Record<string, unknown>> = []
  let reloadCount = 0
  const config: PluginConfigResponse = {
    values: { endpoint: 'http://10.0.0.1:9000', timeout: 8000, apiKey: '******' },
    schema: {
      endpoint: { type: 'string', label: 'Endpoint', default: 'http://127.0.0.1:3425' },
      timeout: { type: 'number', label: '超时', default: 5000 },
      apiKey: { type: 'string', label: '访问令牌', secret: true },
    },
    sources: { endpoint: 'configured', timeout: 'default', apiKey: 'configured' },
  }

  await withApiStubs(
    {
      getConfig: async () => config,
      setConfig: async (_id, values) => {
        setConfigCalls.push(values)
        return { ok: true }
      },
    },
    async () =>
      withMountedRoot(
        e(PluginConfigForm, {
          pluginId: 'test:source',
          config: await pluginsApi.getConfig('test:source'),
          locale: 'en',
          onSaved: () => { reloadCount++ },
        }),
        async ({ container }) => {
          assert.match(container.textContent ?? '', /Configured/)
          assert.match(container.textContent ?? '', /Default/)
          const resetBtns = [...container.querySelectorAll('button')].filter(
            (b) => b.textContent?.includes('Reset') || b.textContent?.includes('Clear'),
          )
          assert.equal(resetBtns.length, 2, 'endpoint 重置 + apiKey 清除共两个按钮')
          assert.match(resetBtns.map((b) => b.textContent ?? '').join('|'), /Reset/)
          assert.match(resetBtns.map((b) => b.textContent ?? '').join('|'), /Clear/)

          const endpointResetBtn = resetBtns.find((b) => b.textContent?.includes('Reset'))
          assert.ok(endpointResetBtn)
          await actClick(endpointResetBtn)
          assert.deepEqual(setConfigCalls, [{ endpoint: null }])
          assert.equal(reloadCount, 1, '重置成功后必须触发 onSaved 重新拉取配置')
        },
      ),
  )
})

test('PluginConfigForm：必填且无 default 的字段不渲染重置按钮', async () => {
  await withMountedRoot(
    e(PluginConfigForm, {
      pluginId: 'test:required',
      locale: 'en',
      config: {
        values: { token: 'abc' },
        schema: { token: { type: 'string', label: '必填令牌', required: true } },
        sources: { token: 'configured' },
      },
      onSaved: () => {},
    }),
    async ({ container }) => {
      assert.match(container.textContent ?? '', /Configured/)
      const resetBtns = [...container.querySelectorAll('button')].filter(
        (b) => b.textContent?.includes('Reset') || b.textContent?.includes('Clear'),
      )
      assert.equal(resetBtns.length, 0, '必填且无默认值的字段不允许清除')
    },
  )
})

test('PluginDetailDrawer：标题与 ID 靠左对齐，零图标渲染，右上角关闭按钮具备独立类名', () => {
  const html = renderDrawerHtml({
    plugin: makePlugin({ id: 'custom:unspecified-icon', name: '自定义扩展插件', icon: undefined }),
  })
  for (const re of [
    /自定义扩展插件/,
    /custom:unspecified-icon/,
    /primary-drawer-title-col/,
    /primary-drawer-id/,
    /btn-icon-sm/,
  ]) {
    assert.match(html, re)
  }
})

test('PluginDetailDrawer：「右屏打开」按钮具备窄屏隐藏类与文案', () => {
  const store = makeTestStore({
    uiContributions: [
      {
        pluginId: 'custom:demo',
        surface: 'screen',
        spec: {
          id: 'main',
          label: '主视图',
          title: '主视图',
          client: { module: 'index.tsx', export: 'Main' },
        },
      },
    ],
  })
  const html = renderDrawerHtml({ plugin: makePlugin({ id: 'custom:demo', enabled: true }) }, store)
  assert.match(html, /split-toggle-btn plugin-drawer-split-btn/)
  assert.match(html, /Open in split/)
})

test('PluginConfigForm：长标签与「默认 / 已配置」徽章防拆字碰撞结构与 CSS 契约', () => {
  const html = renderToString(
    e(PluginConfigForm, {
      pluginId: 'builtin:herdr',
      locale: 'en',
      config: {
        values: { agentStartTimeoutMs: 15000, defaultProfile: 'coder' },
        sources: { agentStartTimeoutMs: 'default', defaultProfile: 'configured' },
        schema: {
          agentStartTimeoutMs: { type: 'number', label: 'agent 启动超时（毫秒）' },
          defaultProfile: { type: 'string', label: '默认代理配置名称' },
        },
      },
      onSaved: () => {},
    }),
  )
  assert.match(html, /helmx-field helmx-field-horizontal plugin-config-row/)
  assert.match(html, /class="helmx-field-label"><span class="plugin-config-field-label">/)
  assert.match(html, /plugin-config-field-name">agent 启动超时（毫秒）<\/span>/)
  assert.match(html, /text-subtle plugin-config-source-tag"[^>]*>Default<\/span>/)
  assert.match(html, /badge badge-neutral plugin-config-source-tag"[^>]*><span>Configured<\/span><\/span>/)
})

test('PluginConfigForm：字段 label/description 属 LocalizedText，按 locale 解析后渲染', () => {
  const config: PluginConfigResponse = {
    values: {},
    schema: {
      apiKey: {
        type: 'string',
        label: { en: 'API key', 'zh-CN': '接口密钥' },
        description: { en: 'Provider credential.', 'zh-CN': '供应商凭据。' },
        secret: true,
      },
      region: { type: 'string', label: 'Region' },
    },
  }
  const zhHtml = renderToString(
    e(PluginConfigForm, { pluginId: 'community:glossary', locale: 'zh-CN', config, onSaved: () => {} }),
  )
  assert.match(zhHtml, /接口密钥/)
  assert.match(zhHtml, /供应商凭据。/)
  assert.ok(!zhHtml.includes('API key'), 'zh-CN 下不得渲染 en 字段名')
  assert.match(zhHtml, /Region/)

  const enHtml = renderToString(
    e(PluginConfigForm, { pluginId: 'community:glossary', locale: 'en', config, onSaved: () => {} }),
  )
  assert.match(enHtml, /API key/)
  assert.match(enHtml, /Provider credential\./)
  assert.ok(!enHtml.includes('接口密钥'), 'en 下不得渲染 zh-CN 字段名')
})

test('PluginDetailDrawer & PluginConfigForm：zh-CN locale 渲染中文状态、能力清单、诊断与配置表单文案', () => {
  const failedPlugin = makePlugin({
    id: 'external:broken',
    name: { en: 'Broken Plugin', 'zh-CN': '损坏插件' },
    description: undefined,
    enabled: false,
    status: 'failed',
    tools: [],
    actions: [],
    hooks: [],
    error: { code: 'plugin_load_failed', message: 'missing entry', stage: 'load' },
  })
  const zhHtml = renderDrawerHtml({ plugin: failedPlugin }, makeTestStore({ locale: 'zh-CN' }))
  for (const re of [
    /损坏插件/,
    /加载失败/,
    /当前状态/,
    /异常/,
    /启用插件/,
    /插件加载或启用失败/,
    /故障阶段：模块加载（load） · 错误码：/,
    /能力清单/,
    /无声明工具/,
    /无声明动作/,
    /无拦截钩子/,
    /配置项/,
  ]) {
    assert.match(zhHtml, re)
  }
  assert.doesNotMatch(zhHtml, /Current status/)
  assert.doesNotMatch(zhHtml, /Capabilities/)

  const configHtml = renderToString(
    e(PluginConfigForm, {
      pluginId: 'test:zh-form',
      locale: 'zh-CN',
      config: {
        values: { endpoint: 'http://localhost', apiKey: '******', enabled: true },
        sources: { endpoint: 'default', apiKey: 'configured' },
        schema: {
          endpoint: { type: 'string', label: { en: 'Endpoint', 'zh-CN': '端点' } },
          apiKey: { type: 'string', label: { en: 'API key', 'zh-CN': '密钥' }, secret: true },
          enabled: { type: 'boolean', label: { en: 'Enabled', 'zh-CN': '启用' } },
        },
      },
      onSaved: () => {},
    }),
  )
  for (const re of [/默认/, /已配置/, /已配置（留空保持不变）/, /清除/, /保存配置/, /开启/]) {
    assert.match(configHtml, re)
  }
})

test('PluginConfigForm：format="model" 渲染宿主模型目录 Select 下拉，过滤不可用/禁用项并提交所选模型 ID', async () => {
  const savedPayloads: Array<Record<string, unknown>> = []
  await withApiStubs(
    {
      setConfig: async (_id, values) => {
        savedPayloads.push(values)
        return { ok: true }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(
        e(PluginConfigForm, {
          pluginId: 'builtin:memory',
          locale: 'zh-CN',
          inline: true,
          config: {
            values: { dreamModel: '' },
            sources: { dreamModel: 'default' },
            schema: {
              dreamModel: {
                type: 'string',
                format: 'model',
                default: '',
                label: { en: 'Dream model', 'zh-CN': 'Dream 整理模型' },
              },
            },
          },
          onSaved: () => {},
        }),
        {
          models: [
            {
              id: 'openai/gpt-5',
              provider: 'openai',
              modelId: 'gpt-5',
              label: 'GPT-5',
              available: true,
              thinkingLevels: ['off'],
            },
            {
              id: 'anthropic/claude-disabled',
              provider: 'anthropic',
              modelId: 'claude-disabled',
              available: true,
              disabled: true,
              thinkingLevels: ['off'],
            },
            {
              id: 'google/gemini-unconfigured',
              provider: 'google',
              modelId: 'gemini-unconfigured',
              available: false,
              thinkingLevels: ['off'],
            },
          ],
        },
      )
      const { container } = mounted
      try {
        assert.ok(container.querySelector('input[type="text"]') === null)
        const trigger = container.querySelector<HTMLButtonElement>(
          'button.helmx-model-picker-trigger.composer-model-button',
        )
        assert.ok(trigger !== null)
        assert.equal(trigger.getAttribute('aria-label'), 'Dream 整理模型')

        await actClick(trigger)
        const popover = document.body.querySelector('.composer-model-popover')
        assert.ok(popover !== null, '模型选择器浮层展开')
        assert.ok(popover.querySelector('button.composer-model-level-chip') === null)
        const rows = [...popover.querySelectorAll<HTMLElement>('button.composer-model-row-main')]
        const optionTexts = rows.map((el) => el.textContent ?? '')
        assert.ok(
          [...popover.querySelectorAll('button.composer-model-reset')].some((b) =>
            (b.textContent ?? '').includes('未选择模型'),
          ),
        )
        const gptRow = optionTexts.find((t) => t.includes('gpt-5'))
        assert.ok(gptRow !== undefined && gptRow.includes('openai'))
        assert.ok(!optionTexts.some((t) => t.includes('claude-disabled')))
        assert.ok(!optionTexts.some((t) => t.includes('gemini-unconfigured')))

        const gptOption = rows.find((el) => (el.textContent ?? '').includes('gpt-5'))
        assert.ok(gptOption !== undefined)
        await actClick(gptOption)
        const saveBtn = buttonByText(container, '保存配置')
        assert.ok(saveBtn !== undefined)
        await actClick(saveBtn)
        assert.deepEqual(savedPayloads, [{ dreamModel: 'openai/gpt-5' }])
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('PluginConfigForm：format="node"/"profile" 渲染宿主节点与 Profile 目录 Select，离线/缺失引用如实标注并提交所选 ID', async () => {
  const savedPayloads: Array<Record<string, unknown>> = []
  await withApiStubs(
    {
      setConfig: async (_id, values) => {
        savedPayloads.push(values)
        return { ok: true }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(
        e(PluginConfigForm, {
          pluginId: 'community:relay',
          locale: 'zh-CN',
          inline: true,
          config: {
            values: { targetNode: 'gone-node', targetProfile: 'assistant' },
            sources: { targetNode: 'configured', targetProfile: 'configured' },
            schema: {
              targetNode: { type: 'string', format: 'node', label: { en: 'Target node', 'zh-CN': '目标节点' } },
              targetProfile: {
                type: 'string',
                format: 'profile',
                label: { en: 'Target profile', 'zh-CN': '目标 Profile' },
              },
            },
          },
          onSaved: () => {},
        }),
        {
          nodes: [
            { id: 'local', kind: 'local', online: true },
            { id: 'remote-1', kind: 'byom', online: false },
          ],
          profiles: [{ id: 'assistant', name: 'person assist' }, { id: 'ops' }],
        },
      )
      const { container } = mounted
      try {
        assert.ok(container.querySelector('input[type="text"]') === null)
        const triggers = [...container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]')]
        assert.equal(triggers.length, 2)
        const nodeTrigger = triggers.find((b) => b.getAttribute('aria-label') === '目标节点')
        const profileTrigger = triggers.find((b) => b.getAttribute('aria-label') === '目标 Profile')
        assert.ok(nodeTrigger !== undefined && profileTrigger !== undefined)

        await actClick(nodeTrigger)
        const nodeOpts = [...container.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '')
        assert.ok(nodeOpts.some((t) => t.includes('未设置')))
        assert.ok(nodeOpts.some((t) => t === 'local'))
        assert.ok(nodeOpts.some((t) => t.includes('remote-1') && t.includes('离线')))
        assert.ok(nodeOpts.some((t) => t.includes('gone-node') && t.includes('不存在')))
        await actClick(optionByText(container, 'remote-1')!)

        await actClick(profileTrigger)
        const profileOpts = [...container.querySelectorAll('[role="option"]')].map((el) => el.textContent ?? '')
        assert.ok(profileOpts.some((t) => t.includes('未设置')))
        assert.ok(profileOpts.some((t) => t.includes('person assist (assistant)')))
        assert.ok(profileOpts.some((t) => t === 'ops'))
        await actClick(optionByText(container, '未设置')!)

        await actClick(buttonByText(container, '保存配置')!)
        assert.deepEqual(savedPayloads, [{ targetNode: 'remote-1', targetProfile: '' }])
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('PluginConfigForm：支持 string[]（自由多行与 enum MultiSelect）及 enum Select 渲染与提交', async () => {
  const savedPayloads: Array<Record<string, unknown>> = []
  await withApiStubs(
    {
      setConfig: async (_id, values) => {
        savedPayloads.push(values)
        return { ok: true }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(
        e(PluginConfigForm, {
          pluginId: 'test:array-enum',
          locale: 'zh-CN',
          inline: true,
          config: {
            schema: {
              paths: { type: 'string[]', label: '监听路径', default: ['/a'] },
              scopes: { type: 'string[]', label: '权限范围', enum: ['read', 'write', 'admin'], default: ['read'] },
              level: { type: 'number', label: '并发档位', enum: [1, 2, 4], default: 2 },
            },
            values: { paths: ['/a', '/b'], scopes: ['read'], level: 2 },
            sources: { paths: 'configured', scopes: 'default', level: 'default' },
          },
          onSaved: () => {},
        }),
      )
      const { container } = mounted
      try {
        const textarea = container.querySelector<HTMLTextAreaElement>('textarea')
        assert.ok(textarea !== null, 'freeform string[] field must render a textarea')
        assert.equal(textarea.value, '/a\n/b')
        await actType(textarea, '/a\n  /c  \n\n')

        const levelTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="并发档位"]')
        assert.ok(levelTrigger !== null, 'enum number field must render Select trigger')
        await actClick(levelTrigger)
        const opt4 = optionByText(container, '4', true)
        assert.ok(opt4 !== undefined)
        await actClick(opt4)

        assert.ok(container.querySelector('button[aria-label="权限范围"]') !== null)
        await actClick(buttonByText(container, '保存配置')!)
        assert.deepEqual(savedPayloads, [{ paths: ['/a', '/c'], scopes: ['read'], level: 4 }])
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('PluginDetailDrawer：切换插件清空占用确认与错误、丢弃迟到 409，并固定原目标 pluginId 执行强制停用', async () => {
  const pluginA = makePlugin({ id: 'ext:alpha', name: 'Alpha Plugin', enabled: true })
  const pluginB = makePlugin({ id: 'ext:beta', name: 'Beta Plugin', enabled: true })
  const toggleCalls: Array<{ id: string; targetEnabled?: boolean; options?: { force?: boolean } }> = []
  let lateGate: ReturnType<typeof deferred<void>> | undefined
  let mode: 'sync-in-use' | 'deferred-in-use' | 'allow' = 'sync-in-use'

  const onToggleEnabled = async (
    target: PluginSummary,
    targetEnabled?: boolean,
    options?: { force?: boolean },
  ) => {
    toggleCalls.push({ id: target.id, targetEnabled, options })
    if (mode === 'sync-in-use') {
      throw new ApiClientError('plugin_in_use', 'in use', 409, {
        pluginId: target.id,
        usages: [{ kind: 'cron_job', id: `job-${target.id}`, label: `Usage for ${target.id}` }],
      })
    }
    if (mode === 'deferred-in-use') {
      lateGate = deferred<void>()
      await lateGate.promise
    }
  }

  await withApiStubs({ getConfig: emptyConfig }, () =>
    withMountedRoot(drawerEl({ plugin: pluginA, onToggleEnabled }), async ({ rerender, container }) => {
      const renderFor = (plugin: PluginSummary) => rerender(drawerEl({ plugin, onToggleEnabled }))

      await actClick(buttonByText(container, 'Disable plugin')!)
      assert.match(container.querySelector('.callout-warn')?.textContent ?? '', /Usage for ext:alpha/)

      await renderFor(pluginB)
      assert.ok(container.querySelector('.callout-warn') === null)
      assert.ok(container.querySelector('.callout-error') === null)

      await renderFor(pluginA)
      mode = 'deferred-in-use'
      await actClick(buttonByText(container, 'Disable plugin')!)
      assert.ok(lateGate !== undefined)

      await renderFor(pluginB)
      lateGate.reject(
        new ApiClientError('plugin_in_use', 'late alpha in use', 409, {
          pluginId: pluginA.id,
          usages: [{ kind: 'cron_job', id: 'late-a', label: 'Late usage from Alpha' }],
        }),
      )
      await flushMicrotasks()
      assert.ok(container.querySelector('.callout-warn') === null, 'late 409 from Alpha must not leak into Beta')

      mode = 'sync-in-use'
      await renderFor(pluginA)
      await actClick(buttonByText(container, 'Disable plugin')!)
      assert.ok(container.querySelector('.callout-warn') !== null)

      await renderFor({ ...pluginA, version: '2.0.0' })
      mode = 'allow'
      const forceBtn = buttonByText(container, 'Force disable')
      assert.ok(forceBtn !== undefined)
      await actClick(forceBtn)
      assert.deepEqual(toggleCalls.at(-1), {
        id: 'ext:alpha',
        targetEnabled: false,
        options: { force: true },
      })
    }),
  )
})

test('PluginConfigForm：保存、重置与清除密钥均推送统一悬浮通知且不改写按钮为 Saved', async () => {
  await withApiStubs({ setConfig: async () => ({ ok: true }) }, async () => {
    const mounted = await mountWithTestStore(
      e(PluginConfigForm, {
        pluginId: 'test:custom',
        pluginName: 'My Plugin',
        locale: 'en',
        config: {
          values: { endpoint: 'http://10.0.0.1:9000', apiKey: '******' },
          sources: { endpoint: 'configured', apiKey: 'configured' },
          schema: {
            endpoint: { type: 'string', label: 'Endpoint', default: 'http://127.0.0.1:3425' },
            apiKey: { type: 'string', label: 'Access token', secret: true },
          },
        },
        onSaved: () => {},
      }),
    )
    const { container, store } = mounted
    try {
      const saveBtn = buttonByText(container, 'Save configuration')
      assert.ok(saveBtn !== undefined)
      await actClick(saveBtn)
      assert.match(saveBtn.textContent ?? '', /Save configuration/)

      await actClick(buttonByText(container, 'Reset')!)
      await actClick(buttonByText(container, 'Clear')!)

      assert.deepEqual(
        store.getNotices().map((n) => ({ level: n.level, title: n.title, body: n.body })),
        [
          { level: 'info', title: 'Plugin configuration saved', body: 'My Plugin configuration updated' },
          { level: 'info', title: 'Configuration field reset', body: 'Endpoint restored to default' },
          { level: 'info', title: 'Secret cleared', body: 'Access token cleared' },
        ],
      )
    } finally {
      await mounted.unmount()
    }
  })
})

test('PluginConfigForm：format: directory / file 渲染选择框、透传 placeholder 与 local browse，并提交纯字符串路径', async () => {
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const savedBodies: Array<{ id: string; values: Record<string, unknown> }> = []

  await withApiStubs(
    {
      setConfig: async (id, values) => {
        savedBodies.push({ id, values })
        return { ok: true }
      },
      listDirs: async (nodeId, opts) => {
        listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
        if (opts?.path === '/srv/app.json') throw new ApiClientError('not_directory', 'Not a directory', 400)
        return {
          nodeId,
          platform: 'posix',
          path: opts?.path ?? '/srv',
          parent: '/',
          home: '/srv',
          entries: opts?.includeFiles
            ? [
                { name: 'subdir', path: '/srv/subdir', kind: 'directory' },
                { name: 'app.json', path: '/srv/app.json', kind: 'file' },
                { name: 'other.json', path: '/srv/other.json', kind: 'file' },
              ]
            : [{ name: 'subdir', path: '/srv/subdir', kind: 'directory' }],
          truncated: false,
        }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(
        e(PluginConfigForm, {
          pluginId: 'ext:paths',
          pluginName: 'Path Plugin',
          locale: 'en',
          inline: true,
          config: {
            values: { workDir: '/srv', configFile: '/srv/app.json' },
            sources: { workDir: 'configured', configFile: 'configured' },
            schema: {
              workDir: {
                type: 'string',
                label: 'Workspace directory',
                description: '/srv/workspace',
                format: 'directory',
              },
              configFile: {
                type: 'string',
                label: 'Config file',
                description: '/srv/app.json',
                format: 'file',
              },
            },
          },
          onSaved: () => {},
        }),
        { nodes: [{ id: 'local', kind: 'local', online: true }] },
      )
      const { container } = mounted
      try {
        const inputs = [...container.querySelectorAll<HTMLInputElement>('input.cwd-picker-input')]
        const browseBtns = [...container.querySelectorAll<HTMLButtonElement>('button.cwd-picker-trigger')]
        assert.equal(inputs.length, 2)
        assert.equal(browseBtns.length, 2)
        assert.equal(inputs[0]?.placeholder, '/srv/workspace')
        assert.equal(inputs[1]?.placeholder, '/srv/app.json')

        await actClick(browseBtns[0]!)
        await waitForCondition(() => container.querySelector('.dir-picker-modal') !== null)
        await waitForCondition(
          () => container.querySelector('.dir-picker-body')?.textContent?.includes('subdir') === true,
        )
        assert.deepEqual(listCalls[0], { nodeId: 'local', path: '/srv', includeFiles: undefined })
        const useSubdirBtn = [...container.querySelectorAll<HTMLButtonElement>('.helmx-list-row-actions button')].find(
          (b) => b.textContent?.includes('Use'),
        )
        assert.ok(useSubdirBtn !== undefined)
        await actClick(useSubdirBtn)
        await waitForCondition(() => container.querySelector('.dir-picker-modal') === null)
        assert.equal(inputs[0]?.value, '/srv/subdir')

        await actClick(browseBtns[1]!)
        await waitForCondition(() => container.querySelector('.dir-picker-modal') !== null)
        await waitForCondition(
          () => container.querySelector('.dir-picker-body')?.textContent?.includes('other.json') === true,
        )
        assert.equal(listCalls[1]?.nodeId, 'local')
        assert.equal(listCalls[1]?.includeFiles, true)
        assert.equal(listCalls[2]?.nodeId, 'local')
        assert.equal(listCalls[2]?.path, '/srv')
        assert.equal(listCalls[2]?.includeFiles, true)
        assert.ok(container.querySelector('.callout-warn') === null)

        const otherRow = [...container.querySelectorAll('.helmx-list-row')].find((r) =>
          r.textContent?.includes('other.json'),
        )
        const useOtherBtn = otherRow?.querySelector<HTMLButtonElement>('.helmx-list-row-actions button')
        assert.ok(useOtherBtn != null)
        await actClick(useOtherBtn)
        await waitForCondition(() => container.querySelector('.dir-picker-modal') === null)
        assert.equal(inputs[1]?.value, '/srv/other.json')

        await actClick(buttonByText(container, 'Save configuration')!)
        assert.deepEqual(
          savedBodies,
          [{ id: 'ext:paths', values: { workDir: '/srv/subdir', configFile: '/srv/other.json' } }],
        )
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('Direction 9: PluginDetailDrawer renders dependency statuses, runtime exposure boundaries, safe quick check + doctor audit, and validates PluginConfigForm before save', async () => {
  const { coreRpc } = await import('../src/lib/api.js')
  const { filterPlugins } = await import('../src/plugins/plugin-center-model.js')
  const origCall = coreRpc.call
  const rpcCalls: Array<{ action: string; params: unknown }> = []
  coreRpc.call = (async (action: string, params?: unknown) => {
    rpcCalls.push({ action, params })
    if (action === 'plugins.manifest') {
      return {
        pluginId: 'ext:notifier',
        tools: [{ id: 'notify_send', readonly: false }],
        actions: [
          { id: 'ext:notifier.ping', idempotent: true },
          { id: 'ext:notifier.dispatch', idempotent: false },
        ],
        hooks: ['input'],
        routes: [
          { method: 'GET', path: '/webhook/health', public: true },
          { method: 'POST', path: '/admin/reset', public: false },
        ],
        services: ['webhook-listener'],
        providers: [],
      }
    }
    if (action === 'plugins.doctor') {
      return {
        ok: true,
        checks: [
          { id: 'manifest', label: 'Manifest valid', ok: true },
          { id: 'entry', label: 'Entry module resolved', ok: true },
        ],
      }
    }
    throw new Error(`Unexpected rpc: ${action}`)
  }) as typeof coreRpc.call

  const plugin = makeBasePlugin({
    id: 'ext:notifier',
    name: { en: 'Notifier', 'zh-CN': '通知器' },
    dependencies: ['builtin:memory'],
    hooks: ['input'],
    actions: ['ext:notifier.ping', 'ext:notifier.dispatch'],
    tools: ['notify_send'],
  })
  const depPlugin = makeBasePlugin({
    id: 'builtin:memory',
    name: { en: 'Memory', 'zh-CN': '记忆' },
    enabled: true,
  })
  const dependentPlugin = makeBasePlugin({
    id: 'ext:digest',
    name: { en: 'Digest', 'zh-CN': '摘要' },
    dependencies: ['ext:notifier'],
    enabled: true,
  })

  // 1. filterPlugins searches pluginConfigCatalog field labels & descriptions
  const filtered = filterPlugins(
    [plugin, depPlugin],
    { query: 'webhook_timeout', status: 'all' },
    'en',
    undefined,
    [
      {
        pluginId: 'ext:notifier',
        pluginName: 'Notifier',
        enabled: true,
        fields: [{ key: 'webhook_timeout', label: 'Webhook timeout', type: 'number', secret: false, required: false }],
      },
    ],
  )
  assert.deepEqual(filtered.map((p) => p.id), ['ext:notifier'])

  // 2. Mount drawer and test dependencies, exposure, safe quick check, and form pre-save validation
  let saveAttempts = 0
  await withApiStubs(
    {
      getConfig: async () => ({
        values: { maxRetries: 1, optA: '', optB: '', optC: '' },
        sources: { maxRetries: 'configured', optA: 'unset', optB: 'unset', optC: 'unset' },
        schema: {
          maxRetries: { type: 'number', integer: true, minimum: 1, maximum: 10, required: true, label: 'Max retries' },
          optA: { type: 'string', label: 'Webhook token', secret: true },
          optB: { type: 'string', label: 'Endpoint path' },
          optC: { type: 'string', label: 'Notes' },
        },
      }),
      setConfig: async () => {
        saveAttempts += 1
        return { ok: true }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(
        e(PluginDetailDrawer, {
          plugin,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async () => {},
          toggling: false,
        }),
        {
          locale: 'en',
          plugins: [plugin, depPlugin, dependentPlugin],
        },
      )
      const { container } = mounted
      try {
        await waitForCondition(() => container.textContent?.includes('Max retries') === true)

        // Dependencies & dependents visible
        assert.match(container.textContent ?? '', /Dependencies & dependents/)
        assert.match(container.textContent ?? '', /Memory/)
        assert.match(container.textContent ?? '', /Digest/)

        // Permissions & exposure boundary (including public route + input hook + mutating action)
        assert.match(container.textContent ?? '', /Permissions & runtime exposure/)
        await actClick(buttonByText(container, 'In-process Hub execution boundary')!)
        assert.match(container.textContent ?? '', /GET \/webhook\/health/)
        assert.match(container.textContent ?? '', /1 mutating actions/)
        assert.match(container.textContent ?? '', /input \(can inspect\/block messages\)/)

        // Safe quick check runs manifest + readiness + external doctor
        await actClick(buttonByText(container, 'Run safe quick check')!)
        await waitForCondition(() => container.querySelector('.plugin-install-doctor') !== null)
        assert.ok(rpcCalls.some((c) => c.action === 'plugins.manifest'))
        assert.ok(rpcCalls.some((c) => c.action === 'plugins.doctor'))
        assert.match(container.textContent ?? '', /All 1 dependencies active/)

        // 4-field PluginConfigForm renders field search & rejects out-of-range integer before save
        const cfgSearch = container.querySelector<HTMLInputElement>('input[aria-label="Search configuration fields"]')
        assert.ok(cfgSearch !== null)
        const retriesInput = container.querySelector<HTMLInputElement>('input[aria-label="Max retries"]')!
        await actType(retriesInput, '99')
        assert.match(container.textContent ?? '', /Unsaved/)
        await actClick(buttonByText(container, 'Save configuration')!)
        assert.equal(saveAttempts, 0)
        assert.match(container.textContent ?? '', /cannot exceed 10/)

        // Also check clearing an optional number field blocks submitting empty string ""
        await actType(retriesInput, '2')
        const optNumInput = container.querySelector<HTMLInputElement>('input[aria-label="Poll interval"]')
        if (optNumInput) {
          await actType(optNumInput, '')
          await actClick(buttonByText(container, 'Save configuration')!)
          assert.equal(saveAttempts, 0)
        }
      } finally {
        coreRpc.call = origCall
        await mounted.unmount()
      }
    },
  )
})

test('Direction 9 (#154): PluginConfigForm rejects cleared optional number input ("") before setConfig and supports reset recovery', async () => {
  let saveAttempts = 0
  let resetPayloads: Array<Record<string, unknown>> = []
  let onSavedCount = 0
  const baseConfig = {
    values: { pollSeconds: 15, note: 'hello' },
    sources: { pollSeconds: 'configured' as const, note: 'configured' as const },
    schema: {
      pollSeconds: { type: 'number' as const, default: 30, label: 'Poll seconds' },
      note: { type: 'string' as const, label: 'Note' },
    },
  }
  await withApiStubs(
    {
      setConfig: async (_id, patch) => {
        if (patch.pollSeconds === null) {
          resetPayloads.push(patch)
          return { ok: true }
        }
        saveAttempts += 1
        return { ok: true }
      },
    },
    async () => {
      const mounted = await mountWithTestStore(
        e(PluginConfigForm, {
          pluginId: 'ext:opt-num',
          locale: 'en',
          inline: true,
          config: baseConfig,
          onSaved: () => { onSavedCount += 1 },
        }),
        { locale: 'en' },
      )
      const { container } = mounted
      try {
        const noteInput = container.querySelector<HTMLInputElement>('input[aria-label="Note"]')!
        await actType(noteInput, 'edited-note')

        const numInput = container.querySelector<HTMLInputElement>('input[aria-label="Poll seconds"]')!
        await actType(numInput, '')
        await actClick(buttonByText(container, 'Save configuration')!)
        assert.equal(saveAttempts, 0)
        assert.match(container.textContent ?? '', /must be a valid finite number/)

        const resetBtn = container.querySelector<HTMLButtonElement>('[data-search-anchor="config:ext:opt-num/pollSeconds"] button')!
        await actClick(resetBtn)
        assert.deepEqual(resetPayloads, [{ pollSeconds: null }])
        assert.equal(onSavedCount, 1)

        // Reloading config after reset restores pollSeconds default while preserving dirty note edit
        await mounted.rerender(
          e(PluginConfigForm, {
            pluginId: 'ext:opt-num',
            locale: 'en',
            inline: true,
            config: {
              ...baseConfig,
              values: { pollSeconds: 30, note: 'hello' },
              sources: { pollSeconds: 'default' as const, note: 'configured' as const },
            },
            onSaved: () => { onSavedCount += 1 },
          }),
        )
        assert.equal(container.querySelector<HTMLInputElement>('input[aria-label="Poll seconds"]')?.value, '30')
        assert.equal(container.querySelector<HTMLInputElement>('input[aria-label="Note"]')?.value, 'edited-note')
      } finally {
        await mounted.unmount()
      }
    },
  )
})
