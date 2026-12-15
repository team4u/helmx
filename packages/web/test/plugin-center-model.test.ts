/**
 * 插件中心纯函数模型与检索过滤测试：
 * filterPlugins / summarizePlugins / isPluginFailed / pluginStatusTabLabel / pluginsCenterTab。
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { PluginSummary } from '@helmx/protocol'
import {
  filterPlugins,
  isPluginFailed,
  pluginStatusTabLabel,
  pluginsCenterTab,
  summarizePlugins,
} from '../src/plugins/plugin-center-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { makePlugin } from './helpers/fixtures.js'

const p = (overrides: Partial<PluginSummary> & { id: string }): PluginSummary =>
  makePlugin({ name: overrides.id, version: '0.1.0', enabled: true, hooks: [], actions: [], tools: [], ...overrides })

const ids = (list: ReadonlyArray<PluginSummary>) => list.map((x) => x.id)

test('filterPlugins：空查询克隆、名称/ID/tools/actions 匹配、状态组合与 LocalizedText', () => {
  const plugins = [
    p({ id: 'builtin:mentions', name: '角色点名', enabled: true }),
    p({ id: 'builtin:workflow', name: '工作流引擎', enabled: false, tools: ['subagent', 'cleanup_worktree'], actions: ['run', 'runs', 'inspect', 'abort'] }),
    p({ id: 'builtin:memory', name: '长期记忆', enabled: true, tools: ['update_memory'] }),
    p({ id: 'builtin:superagent', name: 'SuperAgent', enabled: true, tools: ['subagent'] }),
    p({ id: 'builtin:herdr', name: 'Herdr 控制台', enabled: false, actions: ['bridge_status', 'resume'] }),
    p({ id: 'community:slack', name: 'Slack Bot', enabled: true }),
  ]
  const all = filterPlugins(plugins, { query: '', status: 'all' }, 'en')
  assert.equal(all.length, plugins.length)
  assert.notEqual(all, plugins)

  const cases: Array<[Parameters<typeof filterPlugins>[1], string[]]> = [
    [{ query: '工作流' }, ['builtin:workflow']],
    [{ query: 'SLACK' }, ['community:slack']],
    [{ query: 'workflow' }, ['builtin:workflow']],
    [{ query: 'subagent' }, ['builtin:workflow', 'builtin:superagent']],
    [{ query: 'MEMORY' }, ['builtin:memory']],
    [{ query: 'inspect' }, ['builtin:workflow']],
    [{ status: 'enabled' }, ['builtin:mentions', 'builtin:memory', 'builtin:superagent', 'community:slack']],
    [{ status: 'disabled' }, ['builtin:workflow', 'builtin:herdr']],
    [{ query: 'subagent', status: 'enabled' }, ['builtin:superagent']],
    [{ query: 'not-found', status: 'enabled' }, []],
  ]
  for (const [filter, expected] of cases) assert.deepEqual(ids(filterPlugins(plugins, filter, 'en')), expected)

  // LocalizedText 按当前 locale 解析；机器 ID 与纯字符串跨 locale 匹配
  const localized = [p({ id: 'community:glossary', name: { en: 'Glossary', 'zh-CN': '术语表' } }), p({ id: 'community:logger', name: 'Logger' })]
  assert.deepEqual(ids(filterPlugins(localized, { query: '术语' }, 'zh-CN')), ['community:glossary'])
  assert.deepEqual(ids(filterPlugins(localized, { query: 'glossary' }, 'en')), ['community:glossary'])
  assert.deepEqual(ids(filterPlugins(localized, { query: '术语' }, 'en')), [])
  assert.deepEqual(ids(filterPlugins(localized, { query: 'glossary' }, 'zh-CN')), ['community:glossary'])
  assert.deepEqual(ids(filterPlugins(localized, { query: 'logger' }, 'zh-CN')), ['community:logger'])
})

test('summarizePlugins / filterPlugins(views) / isPluginFailed：全零、视图计数与故障态统计一致', () => {
  assert.deepEqual(summarizePlugins([]), { total: 0, withViews: 0, enabled: 0, disabled: 0, failed: 0, totalTools: 0, totalActions: 0 })

  assert.deepEqual(summarizePlugins([
    p({ id: 'builtin:mentions', enabled: true, tools: ['update_memory'], actions: ['list_mentionable'] }),
    p({ id: 'builtin:workflow', enabled: false, tools: ['subagent', 'cleanup_worktree'], actions: ['run', 'runs', 'inspect'] }),
    p({ id: 'builtin:herdr', enabled: true, actions: ['resume'] }),
  ]), { total: 3, withViews: 0, enabled: 2, disabled: 1, failed: 0, totalTools: 3, totalActions: 5 })

  const viewPlugins = [
    p({ id: 'desk-app', name: 'Desk App', enabled: true }),
    p({ id: 'builtin:triggers', name: 'Triggers', enabled: true }),
    p({ id: 'disabled-app', name: 'Disabled App', enabled: false }),
    p({ id: 'failed-app', name: 'Failed App', enabled: true, status: 'failed', error: { code: 'plugin_enable_failed', message: 'boom', stage: 'enable' } }),
    p({ id: 'backend-only', name: 'Backend Only', enabled: true }),
  ]
  const groupedUi = {
    screens: ['desk-app', 'builtin:triggers', 'disabled-app', 'failed-app'].map((pluginId) => ({
      pluginId, spec: { id: 'main', label: pluginId, client: { module: 'index.tsx', export: 'Main' } },
    })),
  }
  assert.equal(summarizePlugins(viewPlugins, groupedUi).withViews, 2)
  assert.deepEqual(ids(filterPlugins(viewPlugins, { status: 'views' }, 'en', groupedUi)), ['desk-app', 'builtin:triggers'])
  assert.deepEqual(ids(filterPlugins(viewPlugins, { status: 'views', query: 'desk' }, 'en', groupedUi)), ['desk-app'])
  assert.deepEqual(filterPlugins(viewPlugins, { status: 'views' }, 'en'), [])

  // isPluginFailed & enabled=true + status=failed 口径
  assert.equal(isPluginFailed(p({ id: 'a', status: 'active' })), false)
  assert.equal(isPluginFailed(p({ id: 'b', status: 'disabled' })), false)
  assert.equal(isPluginFailed(p({ id: 'c', status: 'failed' })), true)

  const failPlugins = [
    p({ id: 'ok-1', enabled: true }),
    p({ id: 'ok-2', enabled: false }),
    p({ id: 'bad-1', enabled: false, status: 'failed', error: { code: 'plugin_load_failed', message: '模块导入失败', stage: 'load' } }),
    p({ id: 'bad-2', enabled: false, status: 'failed', error: { code: 'plugin_enable_failed', message: '服务启动失败', stage: 'enable' } }),
    p({ id: 'bad-dep', enabled: true, status: 'failed', error: { code: 'plugin_dependency_not_enabled', message: '依赖被强停', stage: 'enable' } }),
  ]
  const stats = summarizePlugins(failPlugins)
  assert.deepEqual([stats.total, stats.enabled, stats.disabled, stats.failed], [5, 1, 4, 3])
  assert.deepEqual(ids(filterPlugins(failPlugins, { status: 'enabled' }, 'en')), ['ok-1'])
  assert.deepEqual(ids(filterPlugins(failPlugins, { status: 'disabled' }, 'en')), ['ok-2', 'bad-1', 'bad-2', 'bad-dep'])
  assert.equal(isPluginFailed(failPlugins[4]!), true)
})

test('pluginStatusTabLabel & pluginsCenterTab：中英标签与页签判定', () => {
  const en = createWebTranslator('en')
  const zh = createWebTranslator('zh-CN')
  for (const [k, enLabel, zhLabel] of [
    ['all', 'All', '全部'], ['views', 'With views', '应用视图'],
    ['enabled', 'Enabled', '已启用'], ['disabled', 'Disabled', '已停用'],
  ] as const) {
    assert.equal(pluginStatusTabLabel(k, en), enLabel)
    assert.equal(pluginStatusTabLabel(k, zh), zhLabel)
  }

  assert.equal(pluginsCenterTab({ kind: 'plugins' }), 'plugins')
  assert.equal(pluginsCenterTab({ kind: 'plugins', pluginId: 'builtin:workflow' }), 'plugins')
  assert.equal(pluginsCenterTab({ kind: 'plugins', tab: 'core' }), 'core')
  assert.equal(pluginsCenterTab({ kind: 'plugins', tab: 'core', coreOwner: 'core:host', coreAction: 'list' }), 'core')
  assert.equal(pluginsCenterTab({ kind: 'plugins', coreOwner: 'core:host' }), 'core')
})
