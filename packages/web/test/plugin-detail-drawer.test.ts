import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginSummary } from '@helmx/protocol'
import { ensureHappyDom, flushMicrotasks, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { ApiClientError, nodesApi, pluginsApi, type PluginConfigResponse } from '../src/lib/api.js'
import {
  buildResetFieldPayload,
  canResetConfigField,
} from '../src/modals/plugin-config-form-model.js'
import { groupUiContributions } from '../src/lib/types.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()
const ReactDOMClient = await import('react-dom/client')
const e = React.createElement

// 动态导入待测组件与携带 Radix 的 Provider（必须晚于 ensureHappyDom()）
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { PluginDetailDrawer, PluginConfigForm } = await import('../src/plugins/PluginDetailDrawer.js')

afterEach(() => {
  resetHappyDom()
}, { timeout: 60_000 })

// ---------------------------------------------------------------------------
// 辅助工具与 Mock 插件数据
// ---------------------------------------------------------------------------

function makePlugin(partial: Partial<PluginSummary> = {}): PluginSummary {
  return {
    id: 'builtin:workflow',
    name: '工作流引擎',
    version: '1.2.0',
    enabled: true,
    hooks: ['before_turn', 'turn_settled'],
    actions: ['run', 'inspect'],
    tools: ['subagent', 'cleanup_worktree'],
    ...partial,
  }
}

/** 触发 React 受控 input 的 onChange 事件 */
function typeIntoInput(input: HTMLInputElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  const tracker = (input as unknown as { _valueTracker?: { getValue(): string; setValue(v: string): void } })._valueTracker
  const prev = tracker?.getValue() ?? ''
  setter?.call(input, text)
  tracker?.setValue(prev)
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

// ---------------------------------------------------------------------------
// 1. SSR 渲染测试：抽屉元信息、能力清单透视与 0 Emoji 铁律
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：SSR 渲染包含抽屉主体、详细元信息与能力清单（Tools / Actions / Hooks）', { timeout: 60_000 }, () => {
  const plugin = makePlugin({
    id: 'builtin:workflow',
    name: '工作流引擎',
    version: '1.2.0',
    enabled: true,
    tools: ['subagent', 'cleanup_worktree'],
    actions: ['run', 'inspect'],
    hooks: ['before_turn', 'turn_settled'],
  })

  const html = renderToString(
    e(PluginDetailDrawer, {
      plugin,
      open: true,
      inline: true,
      onClose: () => {},
      onToggleEnabled: async () => {},
      toggling: false,
    }),
  )

  // 1. 抽屉主体类名与 ARIA 语义
  assert.match(html, /class="[^"]*primary-drawer-content[^"]*"/)
  assert.match(html, /role="dialog"/)

  // 2. 插件详细元信息：名称、唯一 ID 与版本
  assert.match(html, /工作流引擎/)
  assert.match(html, /builtin:workflow/)
  assert.match(html, /v1\.2\.0/)

  // 3. 能力清单透视：Tools 清单、Actions 清单、Hooks 清单
  assert.match(html, /subagent/)
  assert.match(html, /cleanup_worktree/)
  assert.match(html, /run/)
  assert.match(html, /inspect/)
  assert.match(html, /before_turn/)
  assert.match(html, /turn_settled/)

  // 4. 启停控制与状态
  assert.match(html, /Enabled/)
  assert.match(html, /Disable plugin/)

  // 5. 铁律：全界面 0 Emoji 表情
  assert.doesNotMatch(html, /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)
})

test('PluginDetailDrawer：当 open=false 时不渲染抽屉内容', { timeout: 60_000 }, () => {
  const plugin = makePlugin()

  const html = renderToString(
    e(PluginDetailDrawer, {
      plugin,
      open: false,
      inline: true,
      onClose: () => {},
      onToggleEnabled: async () => {},
      toggling: false,
    }),
  )

  assert.doesNotMatch(html, /class="[^"]*primary-drawer-content[^"]*"/)
  assert.doesNotMatch(html, /工作流引擎/)
})

// ---------------------------------------------------------------------------
// 2. DOM 交互测试：关闭按钮与 Escape 退出
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：点击关闭按钮与按下 Escape 键触发 onClose 回调', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  let closeCount = 0
  const plugin = makePlugin()

  await act(async () => {
    root.render(
      e(PluginDetailDrawer, {
        plugin,
        open: true,
        inline: true,
        onClose: () => {
          closeCount++
        },
        onToggleEnabled: async () => {},
        toggling: false,
      }),
    )
  })

  // 查找关闭按钮（带有 aria-label="关闭"）
  const closeBtn = container.querySelector('button[aria-label="Close"]') as HTMLButtonElement | null
  assert.ok(closeBtn, '必须存在关闭按钮')

  await act(async () => {
    closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
  assert.equal(closeCount, 1, '点击关闭按钮应触发一次 onClose')

  // 测试 Escape 键监听
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  assert.ok(closeCount >= 2, '按下 Escape 键应触发 onClose')

  await act(async () => {
    root.unmount()
  })
  container.remove()
})

// ---------------------------------------------------------------------------
// 3. 启停控制测试：点击切换启停与 409 在途任务处理
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：启停按钮响应用户操作并调用 onToggleEnabled', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig
  pluginsApi.getConfig = async () => ({ values: {}, schema: {} })

  try {
    let toggledPlugin: PluginSummary | null = null
    const plugin = makePlugin({ enabled: false })

    await act(async () => {
      root.render(
        e(PluginDetailDrawer, {
          plugin,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async (p) => {
            toggledPlugin = p
          },
          toggling: false,
        }),
      )
    })

    // 启用按钮
    const toggleBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Enable plugin'),
    ) as HTMLButtonElement | undefined
    assert.ok(toggleBtn, 'Disabled plugin should show an Enable plugin button')
    assert.equal(toggleBtn.disabled, false, '未 toggling 时按钮不应处于禁用态')

    await act(async () => {
      toggleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    assert.equal((toggledPlugin as PluginSummary | null)?.id, 'builtin:workflow', '点击启用应触发 onToggleEnabled 并传递当前插件')

    // 测试 409 在途冲突提示
    const activePlugin = makePlugin({ enabled: true })
    await act(async () => {
      root.render(
        e(PluginDetailDrawer, {
          plugin: activePlugin,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async () => {
            const err = new ApiClientError('plugin_has_live_tasks', 'Plugin has live tasks', 409)
            throw err
          },
          toggling: false,
        }),
      )
    })

    const activeToggleBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Disable plugin'),
    ) as HTMLButtonElement | undefined
    assert.ok(activeToggleBtn)

    await act(async () => {
      activeToggleBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    // 验证错误提示框出现且包含在途任务解释
    const callout = container.querySelector('.callout-error')
    assert.ok(callout, '发生 409 错误时必须呈现统一 .callout-error 错误提示条')
    assert.match(callout.textContent || '', /plugin_has_live_tasks/)
  } finally {
    pluginsApi.getConfig = originalGetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 4. 配置表单动态加载与保存测试
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：根据 Schema 动态加载与渲染 PluginConfigForm，支持表单保存', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig
  const originalSetConfig = pluginsApi.setConfig

  let savedPayload: Record<string, unknown> | null = null

  pluginsApi.getConfig = async (id: string) => {
    return {
      values: {
        timeout: 30,
        debug: true,
        apiKey: '******',
      },
      schema: {
        timeout: {
          type: 'number',
          label: '超时时间（秒）',
          description: '执行总超时设置',
        },
        debug: {
          type: 'boolean',
          label: '调试模式',
        },
        apiKey: {
          type: 'string',
          label: '访问令牌',
          secret: true,
        },
      },
    }
  }

  pluginsApi.setConfig = async (id: string, values: Record<string, unknown>) => {
    savedPayload = values
    return { ok: true }
  }

  try {
    const plugin = makePlugin({ id: 'test:custom' })

    await act(async () => {
      root.render(
        e(PluginDetailDrawer, {
          plugin,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async () => {},
          toggling: false,
        }),
      )
    })

    // 等待配置加载 effect 结算
    await waitForCondition(() => container.querySelector('input[type="number"]') !== null)

    // 验证各字段生成
    const timeoutInput = container.querySelector('input[type="number"]') as HTMLInputElement | null
    assert.ok(timeoutInput, '必须生成数字配置项输入框')
    assert.equal(timeoutInput.value, '30')

    const secretInput = container.querySelector('input[type="password"]') as HTMLInputElement | null
    assert.ok(secretInput, 'Secret 字段必须生成 password 类型输入框')
    assert.equal(secretInput.value, '', '已配置的 Secret 字段初始值必须留空以防明文泄漏')

    // 查找保存按钮
    const saveBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Save configuration'),
    ) as HTMLButtonElement | undefined
    assert.ok(saveBtn, '必须存在保存配置按钮')

    // 修改输入并保存
    await act(async () => {
      typeIntoInput(timeoutInput, '60')
    })

    await act(async () => {
      saveBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    // 检查 setConfig 是否收到正确数据
    assert.ok(savedPayload !== null, '保存后必须调用 setConfig')
    assert.equal((savedPayload as Record<string, unknown>)['timeout'], 60)
  } finally {
    pluginsApi.getConfig = originalGetConfig
    pluginsApi.setConfig = originalSetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 5. 并发代数请求守卫测试：快速切换插件时废弃迟到的旧响应
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：快速切换插件时防并发竞争（configGeneration），迟到的旧响应不覆盖新插件视图', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig

  let resolvePluginA: ((res: PluginConfigResponse) => void) | null = null

  pluginsApi.getConfig = async (id: string) => {
    if (id === 'plugin:a') {
      return new Promise<PluginConfigResponse>((resolve) => {
        resolvePluginA = resolve
      })
    }
    return {
      values: { title: 'Plugin B Title' },
      schema: {
        title: { type: 'string', label: 'B 插件标题' },
      },
    }
  }

  try {
    const pluginA = makePlugin({ id: 'plugin:a', name: 'Plugin A' })
    const pluginB = makePlugin({ id: 'plugin:b', name: 'Plugin B' })

    // 1. 先载入插件 A（其 getConfig 挂起未决）
    await act(async () => {
      root.render(
        e(PluginDetailDrawer, {
          plugin: pluginA,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async () => {},
          toggling: false,
        }),
      )
    })

    // 2. 快速切换至插件 B（其 getConfig 立即完成）
    await act(async () => {
      root.render(
        e(PluginDetailDrawer, {
          plugin: pluginB,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async () => {},
          toggling: false,
        }),
      )
    })

    await waitForCondition(() => (container.textContent || '').includes('B 插件标题'))

    // 此时页面应显示 Plugin B 的配置字段
    assert.match(container.textContent || '', /B 插件标题/)

    // 3. 此时插件 A 的慢请求才到达并 resolve
    await act(async () => {
      if (resolvePluginA) {
        resolvePluginA({
          values: { title: 'Plugin A Late Response' },
          schema: {
            title: { type: 'string', label: 'A 插件慢字段' },
          },
        })
      }
    })
    await flushMicrotasks()

    // 4. 验证：插件 A 的迟到响应绝未覆盖插件 B 的界面
    assert.doesNotMatch(container.textContent || '', /A 插件慢字段/)
    assert.match(container.textContent || '', /B 插件标题/)
  } finally {
    pluginsApi.getConfig = originalGetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 6. 自定义扩展面板挂载测试（settingsPanels -> PluginUiView）
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：当 store 中存在 settingsPanels 扩展时正确挂载自定义设置面板', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig
  pluginsApi.getConfig = async () => ({ values: {}, schema: {} })

  try {
    const plugin = makePlugin({ id: 'builtin:workflow' })

    const store = makeTestStore({
      uiContributions: [
        {
          pluginId: 'builtin:workflow',
          surface: 'settings.panel',
          spec: {
            id: 'workflow-advanced-settings',
            label: '工作流高级调控',
            order: 10,
            json: {
              type: 'box',
              children: [{ type: 'text', content: '工作流内部参数调优面板' }],
            },
          },
        },
      ],
    })

    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(PluginDetailDrawer, {
            plugin,
            open: true,
            inline: true,
            onClose: () => {},
            onToggleEnabled: async () => {},
            toggling: false,
          }),
        ),
      )
    })

    // 验证设置面板标题挂载区域
    const bodyText = container.textContent || ''
    assert.match(bodyText, /工作流高级调控/)
  } finally {
    pluginsApi.getConfig = originalGetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 7. 故障态（failed）展示：异常徽章与结构化诊断框
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：status === failed 时状态栏显示异常徽章与错误诊断详情', { timeout: 60_000 }, () => {
  const plugin = makePlugin({
    id: 'external:broken',
    name: '损坏插件',
    enabled: false,
    status: 'failed',
    error: {
      code: 'plugin_load_failed',
      message: '入口文件 index.ts 转译失败：SyntaxError: Unexpected token',
      stage: 'load',
    },
  })

  const html = renderToString(
    e(PluginDetailDrawer, {
      plugin,
      open: true,
      inline: true,
      onClose: () => {},
      onToggleEnabled: async () => {},
      toggling: false,
    }),
  )

  // 1. 当前状态栏不再仅显示「已停用」，而是异常徽章
  assert.match(html, /badge badge-err/)
  assert.match(html, /<span>Error<\/span>/)

  // 2. 显式错误诊断框：阶段 + 错误码 + 完整消息
  assert.match(html, /callout callout-error/)
  assert.match(html, /Failure stage: Module loading \(load\) · Error code:/)
  assert.match(html, /plugin_load_failed/)
  assert.match(html, /入口文件 index\.ts 转译失败/)

  // 3. 铁律：全界面 0 Emoji
  assert.doesNotMatch(html, /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)
})

test('PluginDetailDrawer：正常插件不渲染诊断框与异常徽章', { timeout: 60_000 }, () => {
  const html = renderToString(
    e(PluginDetailDrawer, {
      plugin: makePlugin({ enabled: true, status: 'active' }),
      open: true,
      inline: true,
      onClose: () => {},
      onToggleEnabled: async () => {},
      toggling: false,
    }),
  )

  assert.match(html, /Enabled/)
  assert.doesNotMatch(html, /故障阶段：/)
  assert.doesNotMatch(html, /<span>Error<\/span>/)
})

test('PluginDetailDrawer：enabled === true 且 status === failed 时优先展示异常徽章与诊断，并提供停用按钮恢复路径', { timeout: 60_000 }, () => {
  const plugin = makePlugin({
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
  })

  const html = renderToString(
    e(PluginDetailDrawer, {
      plugin,
      open: true,
      inline: true,
      onClose: () => {},
      onToggleEnabled: async () => {},
      toggling: false,
    }),
  )

  assert.match(html, /badge badge-err/)
  assert.match(html, /<span>Error<\/span>/)
  assert.doesNotMatch(html, /badge badge-ok/, 'enabled=true 但 status=failed 不得显示 Enabled 绿标')
  assert.match(html, /plugin_dependency_not_enabled/)
  assert.match(html, /Dependency base was force-disabled/)
  assert.match(html, /Disable plugin/, '仍应提供停用按钮供用户按诊断路径停用后重启用')
})

// ---------------------------------------------------------------------------
// 8. 409 plugin_in_use 占用确认与强制停用
// ---------------------------------------------------------------------------

test('PluginDetailDrawer：停用遇 409 plugin_in_use 时展示占用清单并支持强制停用', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig
  pluginsApi.getConfig = async () => ({ values: {}, schema: {} })

  const toggleCalls: Array<{ force?: boolean } | undefined> = []

  try {
    const plugin = makePlugin({ enabled: true })
    let failWithInUse = true

    await act(async () => {
      root.render(
        e(PluginDetailDrawer, {
          plugin,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async (_p, _target, options) => {
            toggleCalls.push(options)
            if (failWithInUse) {
              throw new ApiClientError(
                'plugin_in_use',
                '插件存在关联的配置或持久资源，停用后相关功能将失效',
                409,
                {
                  pluginId: plugin.id,
                  usages: [
                    { kind: 'profile_runtime', id: 'coder', label: '角色 "coder" 绑定了运行时 herdr' },
                    { kind: 'cron_job', id: 'nightly', label: 'Cron 定时任务 "nightly"（每晚 02:00）' },
                  ],
                },
              )
            }
          },
          toggling: false,
        }),
      )
    })

    // 点击停用插件
    const disableBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Disable plugin'),
    ) as HTMLButtonElement | undefined
    assert.ok(disableBtn)

    await act(async () => {
      disableBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    // 占用确认条出现并列出所有占用项
    const callout = container.querySelector('.callout-warn')
    assert.ok(callout, '409 plugin_in_use 应展示统一 .callout-warn 占用确认提示条')
    assert.match(callout.textContent || '', /Plugin resource confirmation/)
    assert.match(callout.textContent || '', /角色 "coder" 绑定了运行时 herdr/)
    assert.match(callout.textContent || '', /Cron 定时任务 "nightly"/)
    assert.equal(toggleCalls.length, 1)
    assert.equal(toggleCalls[0], undefined, '首次停用不携带 force')

    // 取消按钮：关闭确认条且不触发强制停用
    const cancelBtn = Array.from(callout.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Cancel'),
    ) as HTMLButtonElement | undefined
    assert.ok(cancelBtn)
    await act(async () => {
      cancelBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    assert.ok(container.querySelector('.callout-warn') === null, '点击取消应关闭占用确认条')

    // 重新触发停用，这次点击「强制停用」
    await act(async () => {
      disableBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    const forceBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Force disable'),
    ) as HTMLButtonElement | undefined
    assert.ok(forceBtn, '占用确认条必须提供强制停用按钮')

    failWithInUse = false
    await act(async () => {
      forceBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    assert.equal(toggleCalls.length, 3, '首次停用 + 重触停用 + 强制停用共三次调用')
    assert.deepEqual(toggleCalls[2], { force: true }, '强制停用应以 force: true 重试')
    assert.ok(container.querySelector('.callout-warn') === null, '强制停用成功后确认条消失')
  } finally {
    pluginsApi.getConfig = originalGetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginDetailDrawer：409 plugin_has_live_tasks 仍保持硬阻断提示且不提供强制跳过', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig
  pluginsApi.getConfig = async () => ({ values: {}, schema: {} })

  try {
    const plugin = makePlugin({ enabled: true })

    await act(async () => {
      root.render(
        e(PluginDetailDrawer, {
          plugin,
          open: true,
          inline: true,
          onClose: () => {},
          onToggleEnabled: async () => {
            throw new ApiClientError('plugin_has_live_tasks', 'Plugin has live tasks', 409)
          },
          toggling: false,
        }),
      )
    })

    const disableBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Disable plugin'),
    ) as HTMLButtonElement | undefined
    assert.ok(disableBtn)

    await act(async () => {
      disableBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    const callout = container.querySelector('.callout-error')
    assert.ok(callout, '在途任务冲突应展示统一 .callout-error 错误提示条')
    assert.match(callout.textContent || '', /plugin_has_live_tasks/)
    assert.match(callout.textContent || '', /Wait for them to finish or abort them, then retry/)
    assert.ok(container.querySelector('.callout-warn') === null, '在途任务不得提供强制停用入口')
    assert.equal(container.textContent?.includes('Force disable'), false)
  } finally {
    pluginsApi.getConfig = originalGetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

// ---------------------------------------------------------------------------
// 9. 配置表单字段来源标识（sources）与单字段重置
// ---------------------------------------------------------------------------

test('canResetConfigField / buildResetFieldPayload：来源与 secret 掩码裁决纯函数', { timeout: 60_000 }, () => {
  const stringSchema = { type: 'string' as const, label: '端点' }
  const secretSchema = { type: 'string' as const, label: '密钥', secret: true }

  // source === 'configured' 一律可重置
  assert.equal(canResetConfigField(stringSchema, 'configured'), true)
  assert.equal(canResetConfigField(secretSchema, 'configured', '******'), true)
  // default / unset 不可重置
  assert.equal(canResetConfigField(stringSchema, 'default'), false)
  assert.equal(canResetConfigField(stringSchema, 'unset'), false)
  // 宿主省略 sources（hub-http 插件路由端口允许缺省 getConfigSources）：已配置 secret（掩码非空串）仍可清除
  assert.equal(canResetConfigField(secretSchema, undefined, '******'), true)
  assert.equal(canResetConfigField(secretSchema, undefined, ''), false)
  assert.equal(canResetConfigField(stringSchema, undefined, 'http://x'), false)

  // 重置载荷
  assert.deepEqual(buildResetFieldPayload('timeout'), { timeout: null })
  assert.deepEqual(buildResetFieldPayload('apiKey'), { apiKey: null })
})

test('PluginConfigForm：按 sources 渲染已配置/默认标识与单字段重置按钮', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig
  const originalSetConfig = pluginsApi.setConfig

  const setConfigCalls: Array<Record<string, unknown>> = []
  let reloadCount = 0

  pluginsApi.getConfig = async (_id: string) => ({
    values: {
      endpoint: 'http://10.0.0.1:9000',
      timeout: 8000,
      apiKey: '******',
    },
    schema: {
      endpoint: { type: 'string', label: 'Endpoint', default: 'http://127.0.0.1:3425' },
      timeout: { type: 'number', label: '超时', default: 5000 },
      apiKey: { type: 'string', label: '访问令牌', secret: true },
    },
    sources: {
      endpoint: 'configured',
      timeout: 'default',
      apiKey: 'configured',
    },
  })

  pluginsApi.setConfig = async (_id: string, values: Record<string, unknown>) => {
    setConfigCalls.push(values)
    return { ok: true }
  }

  try {
    await act(async () => {
      root.render(
        e(PluginConfigForm, {
          pluginId: 'test:source',
          config: await pluginsApi.getConfig('test:source'),
          locale: 'en',
          onSaved: () => {
            reloadCount++
          },
        }),
      )
    })

    // 1. 来源标识：endpoint 已配置徽章 / timeout 默认文案
    assert.match(container.textContent || '', /Configured/)
    assert.match(container.textContent || "", /Default/)

    // 2. 重置按钮仅出现在可重置字段旁：endpoint（configured）与 apiKey（secret 已配置）
    const resetBtns = Array.from(container.querySelectorAll('button')).filter((btn) =>
      btn.textContent?.includes('Reset') || btn.textContent?.includes('Clear'),
    )
    assert.equal(resetBtns.length, 2, 'endpoint 重置 + apiKey 清除共两个按钮')
    assert.match(resetBtns.map((b) => b.textContent || '').join('|'), /Reset/)
    assert.match(resetBtns.map((b) => b.textContent || '').join('|'), /Clear/)

    // 3. 点击 endpoint 的重置按钮：发送 { endpoint: null } 并触发 onSaved 重载
    const endpointResetBtn = resetBtns.find((btn) => btn.textContent?.includes('Reset'))
    assert.ok(endpointResetBtn)
    await act(async () => {
      endpointResetBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    assert.equal(setConfigCalls.length, 1)
    assert.deepEqual(setConfigCalls[0], { endpoint: null })
    assert.equal(reloadCount, 1, '重置成功后必须触发 onSaved 重新拉取配置')
  } finally {
    pluginsApi.getConfig = originalGetConfig
    pluginsApi.setConfig = originalSetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginConfigForm：必填且无 default 的字段不渲染重置按钮', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  try {
    await act(async () => {
      root.render(
        e(PluginConfigForm, {
          pluginId: 'test:required',
          locale: 'en',
          config: {
            values: { token: 'abc' },
            schema: {
              token: { type: 'string', label: '必填令牌', required: true },
            },
            sources: { token: 'configured' },
          },
          onSaved: () => {},
        }),
      )
    })

    assert.match(container.textContent || '', /Configured/)
    const resetBtns = Array.from(container.querySelectorAll('button')).filter((btn) =>
      btn.textContent?.includes('Reset') || btn.textContent?.includes('Clear'),
    )
    assert.equal(resetBtns.length, 0, '必填且无默认值的字段不允许清除')
  } finally {
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginDetailDrawer：标题与 ID 靠左对齐，零图标渲染，右上角关闭按钮具备独立类名', { timeout: 60_000 }, () => {
  const plugin = makePlugin({
    id: 'custom:unspecified-icon',
    name: '自定义扩展插件',
    icon: undefined,
  })

  const html = renderToString(
    e(PluginDetailDrawer, {
      plugin,
      open: true,
      inline: true,
      onClose: () => {},
      onToggleEnabled: async () => {},
      toggling: false,
    }),
  )

  // 1. 标题与 ID 渲染
  assert.match(html, /自定义扩展插件/)
  assert.match(html, /custom:unspecified-icon/)
  assert.match(html, /primary-drawer-title-col/)
  assert.match(html, /primary-drawer-id/)

  // 2. 右上角关闭按钮
  assert.match(html, /btn-icon-sm/)
})

test('PluginDetailDrawer：「右屏打开」按钮具备窄屏隐藏类与文案', { timeout: 60_000 }, () => {
  const store = makeTestStore({
    uiContributions: [
      { pluginId: 'custom:demo', surface: 'screen', spec: { id: 'main', label: '主视图', title: '主视图', client: { module: 'index.tsx', export: 'Main' } } },
    ],
  })
  const html = renderToString(
    e(
      HostStoreProviders,
      { value: store },
      e(PluginDetailDrawer, {
        plugin: makePlugin({ id: 'custom:demo', enabled: true }),
        open: true,
        inline: true,
        onClose: () => {},
        onToggleEnabled: async () => {},
        toggling: false,
      }),
    ),
  )
  assert.match(html, /split-toggle-btn plugin-drawer-split-btn/)
  assert.match(html, /Open in split/)
})

test('PluginConfigForm：长标签与「默认 / 已配置」徽章防拆字碰撞结构与 CSS 契约', { timeout: 60_000 }, () => {
  const html = renderToString(
    e(PluginConfigForm, {
      pluginId: 'builtin:herdr',
      locale: 'en',
      config: {
        values: {
          agentStartTimeoutMs: 15000,
          defaultProfile: 'coder',
        },
        sources: {
          agentStartTimeoutMs: 'default',
          defaultProfile: 'configured',
        },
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

test('PluginConfigForm：字段 label/description 属 LocalizedText，按 locale 解析后渲染', { timeout: 60_000 }, () => {
  const config: PluginConfigResponse = {
    values: {},
    schema: {
      apiKey: { type: 'string', label: { en: 'API key', 'zh-CN': '接口密钥' }, description: { en: 'Provider credential.', 'zh-CN': '供应商凭据。' }, secret: true },
      region: { type: 'string', label: 'Region' },
    },
  }
  const zhHtml = renderToString(e(PluginConfigForm, { pluginId: 'community:glossary', locale: 'zh-CN', config, onSaved: () => {} }))
  assert.match(zhHtml, /接口密钥/)
  assert.match(zhHtml, /供应商凭据。/)
  assert.ok(!zhHtml.includes('API key'), 'zh-CN 下不得渲染 en 字段名')
  // 纯字符串 label（向后兼容）原样；缺当前语言键回落 en
  assert.match(zhHtml, /Region/)
  const enHtml = renderToString(e(PluginConfigForm, { pluginId: 'community:glossary', locale: 'en', config, onSaved: () => {} }))
  assert.match(enHtml, /API key/)
  assert.match(enHtml, /Provider credential\./)
  assert.ok(!enHtml.includes('接口密钥'), 'en 下不得渲染 zh-CN 字段名')
})

test('PluginDetailDrawer & PluginConfigForm：zh-CN locale 渲染中文状态、能力清单、诊断与配置表单文案', { timeout: 60_000 }, () => {
  const failedPlugin = makePlugin({
    id: 'external:broken',
    name: { en: 'Broken Plugin', 'zh-CN': '损坏插件' },
    description: undefined,
    enabled: false,
    status: 'failed',
    tools: [],
    actions: [],
    hooks: [],
    error: {
      code: 'plugin_load_failed',
      message: 'missing entry',
      stage: 'load',
    },
  })

  const zhStore = makeTestStore({ locale: 'zh-CN' })
  const zhHtml = renderToString(
    e(
      HostStoreProviders,
      { value: zhStore },
      e(PluginDetailDrawer, {
        plugin: failedPlugin,
        open: true,
        inline: true,
        onClose: () => {},
        onToggleEnabled: async () => {},
        toggling: false,
      }),
    ),
  )

  assert.match(zhHtml, /损坏插件/)
  assert.match(zhHtml, /加载失败/)
  assert.match(zhHtml, /当前状态/)
  assert.match(zhHtml, /异常/)
  assert.match(zhHtml, /启用插件/)
  assert.match(zhHtml, /插件加载或启用失败/)
  assert.match(zhHtml, /故障阶段：模块加载（load） · 错误码：/)
  assert.match(zhHtml, /能力清单/)
  assert.match(zhHtml, /无声明工具/)
  assert.match(zhHtml, /无声明动作/)
  assert.match(zhHtml, /无拦截钩子/)
  assert.match(zhHtml, /配置项/)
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
  assert.match(configHtml, /默认/)
  assert.match(configHtml, /已配置/)
  assert.match(configHtml, /已配置（留空保持不变）/)
  assert.match(configHtml, /清除/)
  assert.match(configHtml, /保存配置/)
  assert.match(configHtml, /开启/)
})

test('PluginConfigForm：format="model" 渲染宿主模型目录 Select 下拉，过滤不可用/禁用项并提交所选模型 ID', { timeout: 60_000 }, async () => {
  const store = makeTestStore({
    models: [
      { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', label: 'GPT-5', available: true, thinkingLevels: ['off'] },
      { id: 'anthropic/claude-disabled', provider: 'anthropic', modelId: 'claude-disabled', available: true, disabled: true, thinkingLevels: ['off'] },
      { id: 'google/gemini-unconfigured', provider: 'google', modelId: 'gemini-unconfigured', available: false, thinkingLevels: ['off'] },
    ],
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalSetConfig = pluginsApi.setConfig
  const savedPayloads: Array<Record<string, unknown>> = []
  pluginsApi.setConfig = async (_id: string, values: Record<string, unknown>) => {
    savedPayloads.push(values)
    return { ok: true }
  }

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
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
        ),
      )
    })

    // 1. 不再渲染普通文本输入框，而是共享 ModelPickerControl 触发按钮（无思考档位 chips）
    assert.ok(container.querySelector('input[type="text"]') === null, 'format="model" 不应渲染普通文本输入')
    const trigger = container.querySelector('button.helmx-model-picker-trigger.composer-model-button') as HTMLButtonElement | null
    assert.ok(trigger !== null, '应渲染共享模型选择器表单态触发按钮')
    assert.equal(trigger.getAttribute('aria-label'), 'Dream 整理模型')

    // 2. 打开选择器检查过滤与纯 model-id 语义：含「未选择模型」重置行与可用模型，
    //    不含未配置/禁用模型，也不渲染思考档位 chips（showThinkingLevels=false）
    await act(async () => {
      trigger.click()
    })
    const popover = document.body.querySelector('.composer-model-popover')
    assert.ok(popover !== null, '模型选择器浮层展开')
    assert.ok(popover.querySelector('button.composer-model-level-chip') === null, '纯 model-id 配置不渲染思考档位 chips')
    const optionTexts = Array.from(popover.querySelectorAll('button.composer-model-row-main')).map(
      (el) => el.textContent ?? '',
    )
    assert.ok(Array.from(popover.querySelectorAll('button.composer-model-reset')).some((b) => (b.textContent ?? '').includes('未选择模型')), '重置行应为未选择模型')
    const gptRow = optionTexts.find((t) => t.includes('gpt-5'))
    assert.ok(gptRow !== undefined && gptRow.includes('openai'), '应列出可用模型（名称 gpt-5 + 来源 openai）')
    assert.ok(!optionTexts.some((t) => t.includes('claude-disabled')), '不应列出已禁用模型')
    assert.ok(!optionTexts.some((t) => t.includes('gemini-unconfigured')), '不应列出未配置模型')

    // 3. 选择模型并保存：提交选中的 model ID
    const gptOption = Array.from(popover.querySelectorAll('button.composer-model-row-main')).find(
      (el) => (el.textContent ?? '').includes('gpt-5'),
    ) as HTMLElement | undefined
    assert.ok(gptOption !== undefined)
    await act(async () => {
      gptOption.click()
    })
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('保存配置'))
    assert.ok(saveBtn !== undefined)
    await act(async () => {
      saveBtn.click()
    })
    assert.equal(savedPayloads.length, 1)
    assert.deepEqual(savedPayloads[0], { dreamModel: 'openai/gpt-5' })
  } finally {
    pluginsApi.setConfig = originalSetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginConfigForm：format="node"/"profile" 渲染宿主节点与 Profile 目录 Select，离线/缺失引用如实标注并提交所选 ID', { timeout: 60_000 }, async () => {
  const store = makeTestStore({
    nodes: [
      { id: 'local', kind: 'local', online: true },
      { id: 'remote-1', kind: 'byom', online: false },
    ],
    profiles: [
      { id: 'assistant', name: 'person assist' },
      { id: 'ops' },
    ],
  })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalSetConfig = pluginsApi.setConfig
  const savedPayloads: Array<Record<string, unknown>> = []
  pluginsApi.setConfig = async (_id: string, values: Record<string, unknown>) => {
    savedPayloads.push(values)
    return { ok: true }
  }

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(PluginConfigForm, {
            pluginId: 'community:relay',
            locale: 'zh-CN',
            inline: true,
            config: {
              values: { targetNode: 'gone-node', targetProfile: 'assistant' },
              sources: { targetNode: 'configured', targetProfile: 'configured' },
              schema: {
                targetNode: {
                  type: 'string',
                  format: 'node',
                  label: { en: 'Target node', 'zh-CN': '目标节点' },
                },
                targetProfile: {
                  type: 'string',
                  format: 'profile',
                  label: { en: 'Target profile', 'zh-CN': '目标 Profile' },
                },
              },
            },
            onSaved: () => {},
          }),
        ),
      )
    })

    // 1. 两个语义字段均渲染 Select 触发按钮而非普通文本输入
    assert.ok(container.querySelector('input[type="text"]') === null, 'format="node"/"profile" 不应渲染普通文本输入')
    const triggers = Array.from(container.querySelectorAll('button[aria-haspopup="listbox"]'))
    assert.equal(triggers.length, 2, '应渲染两个 Select 触发按钮')
    const nodeTrigger = triggers.find((b) => b.getAttribute('aria-label') === '目标节点') as HTMLButtonElement
    const profileTrigger = triggers.find((b) => b.getAttribute('aria-label') === '目标 Profile') as HTMLButtonElement
    assert.ok(nodeTrigger !== undefined && profileTrigger !== undefined)

    // 2. 节点下拉：未设置 / 在线节点原样列出 / 离线节点如实标注 / 已配置但缺失的引用不静默消失
    await act(async () => {
      nodeTrigger.click()
    })
    const nodeOptions = Array.from(container.querySelectorAll('[role="option"]')).map((el) => el.textContent ?? '')
    assert.ok(nodeOptions.some((t) => t.includes('未设置')), '首项应为未设置')
    assert.ok(nodeOptions.some((t) => t === 'local'), '应列出在线节点')
    assert.ok(nodeOptions.some((t) => t.includes('remote-1') && t.includes('离线')), '离线节点应如实标注')
    assert.ok(nodeOptions.some((t) => t.includes('gone-node') && t.includes('不存在')), '缺失引用应保留为不存在选项')
    const remoteOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      (el.textContent ?? '').includes('remote-1'),
    ) as HTMLElement
    await act(async () => {
      remoteOption.click()
    })

    // 3. Profile 下拉：未设置 / name (id) 标注 / 无 name 时裸 id
    await act(async () => {
      profileTrigger.click()
    })
    const profileOptions = Array.from(container.querySelectorAll('[role="option"]')).map((el) => el.textContent ?? '')
    assert.ok(profileOptions.some((t) => t.includes('未设置')), '首项应为未设置')
    assert.ok(profileOptions.some((t) => t.includes('person assist (assistant)')), 'Profile 应以 name (id) 标注')
    assert.ok(profileOptions.some((t) => t === 'ops'), '无 name 的 Profile 应裸 id 列出')
    const unsetOption = Array.from(container.querySelectorAll('[role="option"]')).find((el) =>
      (el.textContent ?? '').includes('未设置'),
    ) as HTMLElement
    await act(async () => {
      unsetOption.click()
    })

    // 4. 保存提交所选 ID：node=remote-1，profile 清空为 ''
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('保存配置'))
    assert.ok(saveBtn !== undefined)
    await act(async () => {
      saveBtn.click()
    })
    assert.equal(savedPayloads.length, 1)
    assert.deepEqual(savedPayloads[0], { targetNode: 'remote-1', targetProfile: '' })
  } finally {
    pluginsApi.setConfig = originalSetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginConfigForm：支持 string[]（自由多行与 enum MultiSelect）及 enum Select 渲染与提交', { timeout: 60_000 }, async () => {
  const savedPayloads: Array<Record<string, unknown>> = []
  const originalSetConfig = pluginsApi.setConfig
  pluginsApi.setConfig = async (_id, values) => {
    savedPayloads.push(values)
    return { ok: true }
  }

  const config: PluginConfigResponse = {
    schema: {
      paths: { type: 'string[]', label: '监听路径', default: ['/a'] },
      scopes: { type: 'string[]', label: '权限范围', enum: ['read', 'write', 'admin'], default: ['read'] },
      level: { type: 'number', label: '并发档位', enum: [1, 2, 4], default: 2 },
    },
    values: {
      paths: ['/a', '/b'],
      scopes: ['read'],
      level: 2,
    },
    sources: {
      paths: 'configured',
      scopes: 'default',
      level: 'default',
    },
  }

  const store = makeTestStore({})
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(PluginConfigForm, {
            pluginId: 'test:array-enum',
            locale: 'zh-CN',
            config,
            inline: true,
            onSaved: () => {},
          }),
        ),
      )
    })

    // 1. 自由 string[] 渲染为 textarea 且按行回显
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement | null
    assert.ok(textarea !== null, 'freeform string[] field must render a textarea')
    assert.equal(textarea.value, '/a\n/b')

    // 编辑多行文本（包含空行与前后空格，保存时应清理空行并提交 string[]）
    const taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    const taTracker = (textarea as unknown as { _valueTracker?: { getValue(): string; setValue(v: string): void } })._valueTracker
    await act(async () => {
      const prev = taTracker?.getValue() ?? ''
      taSetter?.call(textarea, '/a\n  /c  \n\n')
      taTracker?.setValue(prev)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
      textarea.dispatchEvent(new Event('change', { bubbles: true }))
    })

    // 2. enum number 渲染为 Select（切换为 4）
    const levelTrigger = container.querySelector('button[aria-label="并发档位"]') as HTMLButtonElement | null
    assert.ok(levelTrigger !== null, 'enum number field must render Select trigger')
    await act(async () => {
      levelTrigger.click()
    })
    const opt4 = Array.from(container.querySelectorAll('[role="option"]')).find((el) => el.textContent?.trim() === '4') as HTMLElement | undefined
    assert.ok(opt4 !== undefined)
    await act(async () => {
      opt4.click()
    })

    // 3. enum string[] 渲染为 MultiSelect 触发按钮
    const scopesTrigger = container.querySelector('button[aria-label="权限范围"]') as HTMLButtonElement | null
    assert.ok(scopesTrigger !== null, 'enum string[] field must render MultiSelect trigger')

    // 4. 保存：paths 为清理后的 string[]，scopes 为 ['read']，level 为 number 4
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('保存配置'))
    assert.ok(saveBtn !== undefined)
    await act(async () => {
      saveBtn.click()
    })
    assert.equal(savedPayloads.length, 1)
    assert.deepEqual(savedPayloads[0], {
      paths: ['/a', '/c'],
      scopes: ['read'],
      level: 4,
    })
  } finally {
    pluginsApi.setConfig = originalSetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginDetailDrawer：切换插件清空占用确认与错误、丢弃迟到 409，并固定原目标 pluginId 执行强制停用', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalGetConfig = pluginsApi.getConfig
  pluginsApi.getConfig = async () => ({ values: {}, schema: {} })

  const pluginA = makePlugin({ id: 'ext:alpha', name: 'Alpha Plugin', enabled: true })
  const pluginB = makePlugin({ id: 'ext:beta', name: 'Beta Plugin', enabled: true })

  try {
    // 1. Trigger 409 plugin_in_use on Alpha, then switch directly to Beta (open stays true):
    //    Alpha's inUseConfirm must disappear immediately and never carry over to Beta.
    const toggleCalls: Array<{ id: string; targetEnabled?: boolean; options?: { force?: boolean } }> = []
    let rejectLateA: ((err: Error) => void) | undefined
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
        await new Promise<void>((_, reject) => {
          rejectLateA = reject
        })
      }
    }

    const renderDrawer = (plugin: PluginSummary) =>
      e(PluginDetailDrawer, {
        plugin,
        open: true,
        inline: true,
        onClose: () => {},
        onToggleEnabled,
        toggling: false,
      })

    await act(async () => {
      root.render(renderDrawer(pluginA))
    })

    const getDisableBtn = () =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Disable plugin'),
      ) as HTMLButtonElement | undefined

    await act(async () => {
      getDisableBtn()!.click()
    })
    assert.ok(container.querySelector('.callout-warn') !== null, 'Alpha should display inUseConfirm')
    assert.match(container.querySelector('.callout-warn')?.textContent ?? '', /Usage for ext:alpha/)

    // Switch directly to Beta while drawer remains open
    await act(async () => {
      root.render(renderDrawer(pluginB))
    })
    assert.ok(container.querySelector('.callout-warn') === null, 'switching to Beta must clear Alpha inUseConfirm')
    assert.ok(container.querySelector('.callout-error') === null, 'switching to Beta must clear action errors')

    // 2. Late 409 from Alpha arriving after switching to Beta must be discarded
    await act(async () => {
      root.render(renderDrawer(pluginA))
    })
    mode = 'deferred-in-use'
    await act(async () => {
      getDisableBtn()!.click()
    })
    assert.ok(rejectLateA !== undefined)

    await act(async () => {
      root.render(renderDrawer(pluginB))
    })
    await act(async () => {
      rejectLateA!(
        new ApiClientError('plugin_in_use', 'late alpha in use', 409, {
          pluginId: pluginA.id,
          usages: [{ kind: 'cron_job', id: 'late-a', label: 'Late usage from Alpha' }],
        }),
      )
    })
    assert.ok(container.querySelector('.callout-warn') === null, 'late 409 from Alpha must not leak into Beta')

    // 3. Force disable operates on the captured target plugin (even if prop snapshot updates for same id)
    mode = 'sync-in-use'
    await act(async () => {
      root.render(renderDrawer(pluginA))
    })
    await act(async () => {
      getDisableBtn()!.click()
    })
    assert.ok(container.querySelector('.callout-warn') !== null)

    // Rerender with updated Alpha object reference, then click Force disable
    await act(async () => {
      root.render(renderDrawer({ ...pluginA, version: '2.0.0' }))
    })
    mode = 'allow'
    const forceBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Force disable'),
    ) as HTMLButtonElement | undefined
    assert.ok(forceBtn !== undefined)
    await act(async () => {
      forceBtn.click()
    })
    const lastCall = toggleCalls[toggleCalls.length - 1]
    assert.deepEqual(lastCall, { id: 'ext:alpha', targetEnabled: false, options: { force: true } })
  } finally {
    pluginsApi.getConfig = originalGetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginConfigForm：保存、重置与清除密钥均推送统一悬浮通知且不改写按钮为 Saved', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalSetConfig = pluginsApi.setConfig
  pluginsApi.setConfig = async () => ({ ok: true })
  const store = makeTestStore()

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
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
        ),
      )
    })

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save configuration'),
    )
    assert.ok(saveBtn !== undefined)
    await act(async () => {
      saveBtn.click()
    })
    assert.match(saveBtn.textContent ?? '', /Save configuration/, 'save button keeps Save configuration label instead of inline Saved')
    assert.equal(store.getNotices().length, 1)
    assert.equal(store.getNotices()[0]?.level, 'info')
    assert.equal(store.getNotices()[0]?.title, 'Plugin configuration saved')
    assert.equal(store.getNotices()[0]?.body, 'My Plugin configuration updated')

    const resetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Reset'),
    )
    assert.ok(resetBtn !== undefined)
    await act(async () => {
      resetBtn.click()
    })
    assert.equal(store.getNotices().length, 2)
    assert.equal(store.getNotices()[1]?.level, 'info')
    assert.equal(store.getNotices()[1]?.title, 'Configuration field reset')
    assert.equal(store.getNotices()[1]?.body, 'Endpoint restored to default')

    const clearBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Clear'),
    )
    assert.ok(clearBtn !== undefined)
    await act(async () => {
      clearBtn.click()
    })
    assert.equal(store.getNotices().length, 3)
    assert.equal(store.getNotices()[2]?.level, 'info')
    assert.equal(store.getNotices()[2]?.title, 'Secret cleared')
    assert.equal(store.getNotices()[2]?.body, 'Access token cleared')
  } finally {
    pluginsApi.setConfig = originalSetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})

test('PluginConfigForm：format: directory / file 渲染选择框、透传 placeholder 与 local browse，并提交纯字符串路径', { timeout: 60_000 }, async () => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)

  const originalSetConfig = pluginsApi.setConfig
  const originalListDirs = nodesApi.listDirs
  const listCalls: Array<{ nodeId: string; path?: string; includeFiles?: boolean }> = []
  const savedBodies: Array<{ id: string; values: Record<string, unknown> }> = []

  pluginsApi.setConfig = async (id, values) => {
    savedBodies.push({ id, values })
    return { ok: true }
  }
  nodesApi.listDirs = async (nodeId, opts) => {
    listCalls.push({ nodeId, path: opts?.path, includeFiles: opts?.includeFiles })
    if (opts?.path === '/srv/app.json') {
      throw new ApiClientError('not_directory', 'Not a directory', 400)
    }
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
  }

  const store = makeTestStore({
    nodes: [{ id: 'local', kind: 'local', online: true }],
  })

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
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
        ),
      )
    })

    const inputs = [...container.querySelectorAll('input.cwd-picker-input')] as HTMLInputElement[]
    const browseBtns = [...container.querySelectorAll('button.cwd-picker-trigger')] as HTMLButtonElement[]
    assert.equal(inputs.length, 2)
    assert.equal(browseBtns.length, 2)
    assert.equal(inputs[0]?.placeholder, '/srv/workspace')
    assert.equal(inputs[1]?.placeholder, '/srv/app.json')

    // 1. Directory field browse: local node, includeFiles omitted/false, select subdir
    await act(async () => {
      browseBtns[0]!.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-modal') !== null)
    await waitForCondition(() => container.querySelector('.dir-picker-body')?.textContent?.includes('subdir') === true)
    assert.deepEqual(listCalls[0], { nodeId: 'local', path: '/srv', includeFiles: undefined })
    const useSubdirBtn = [...container.querySelectorAll('.helmx-list-row-actions button')]
      .find((b) => b.textContent?.includes('Use')) as HTMLButtonElement | undefined
    assert.ok(useSubdirBtn !== undefined)
    await act(async () => {
      useSubdirBtn.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-modal') === null)
    assert.equal(inputs[0]?.value, '/srv/subdir')

    // 2. File field browse: local node, includeFiles=true, existing file triggers silent parent fallback + selection
    await act(async () => {
      browseBtns[1]!.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-modal') !== null)
    await waitForCondition(() => container.querySelector('.dir-picker-body')?.textContent?.includes('other.json') === true)
    assert.equal(listCalls[1]?.nodeId, 'local')
    assert.equal(listCalls[1]?.includeFiles, true)
    assert.equal(listCalls[2]?.nodeId, 'local')
    assert.equal(listCalls[2]?.path, '/srv')
    assert.equal(listCalls[2]?.includeFiles, true)
    assert.ok(container.querySelector('.callout-warn') === null, 'valid initial file path must not show fallback warning')

    const otherFileRow = [...container.querySelectorAll('.helmx-list-row')].find((r) =>
      r.textContent?.includes('other.json'),
    )
    assert.ok(otherFileRow !== undefined)
    const useOtherBtn = otherFileRow.querySelector('.helmx-list-row-actions button') as HTMLButtonElement | null
    assert.ok(useOtherBtn !== null)
    await act(async () => {
      useOtherBtn.click()
    })
    await waitForCondition(() => container.querySelector('.dir-picker-modal') === null)
    assert.equal(inputs[1]?.value, '/srv/other.json')

    // 3. Save configuration submits plain string paths
    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Save configuration'),
    )
    assert.ok(saveBtn !== undefined)
    await act(async () => {
      saveBtn.click()
    })
    assert.equal(savedBodies.length, 1)
    assert.equal(savedBodies[0]?.id, 'ext:paths')
    assert.deepEqual(savedBodies[0]?.values, {
      workDir: '/srv/subdir',
      configFile: '/srv/other.json',
    })
  } finally {
    nodesApi.listDirs = originalListDirs
    pluginsApi.setConfig = originalSetConfig
    await act(async () => {
      root.unmount()
    })
    container.remove()
  }
})
