import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginSummary } from '@helmx/protocol'
import { actClick, ensureHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makePlugin as baseMakePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const e = React.createElement

const { PluginCard } = await import('../src/plugins/PluginCard.js')
const { getPluginDescription, pluginErrorStageLabel } = await import('../src/plugins/plugin-card-model.js')
const { createWebTranslator } = await import('../src/i18n/catalog.js')
const { HelmxExternalStoreContext, makeTestStore } = await import('./helpers/store.js')
const enT = createWebTranslator('en')

const makePlugin = (partial: Partial<PluginSummary> = {}): PluginSummary =>
  baseMakePlugin({
    id: 'builtin:workflow',
    name: '工作流引擎',
    version: '1.2.0',
    enabled: true,
    hooks: ['before_turn', 'turn_settled'],
    actions: ['run', 'inspect'],
    tools: ['subagent', 'cleanup_worktree'],
    ...partial,
  })

const noop = () => {}

const cardEl = (
  plugin: PluginSummary,
  extra: Partial<{ selected: boolean; toggling: boolean; onSelect: () => void; onToggle: (v: boolean) => void }> = {},
) => e(PluginCard, { plugin, selected: false, onSelect: noop, onToggle: noop, ...extra })

const renderCard = (
  plugin: PluginSummary,
  extra?: Parameters<typeof cardEl>[1],
) => renderToString(cardEl(plugin, extra))

test('PluginCard：优先展示插件定义自带的 description，不做 ID 特判', () => {
  const html = renderCard(
    makePlugin({
      id: 'builtin:json-render',
      name: 'JSON 卡片渲染',
      description: '聊天 ```ui 代码块渲染：把模型输出的安全 JSON Spec 渲染为交互卡片。',
      tools: [],
      actions: [],
      hooks: [],
    }),
  )
  assert.match(html, /JSON Spec 渲染为交互卡片/)
  assert.doesNotMatch(html, /系统扩展Plugin component/)
})

test('PluginCard：未声明 description 时回退能力透视而非 ID 特判', () => {
  const html = renderCard(
    makePlugin({
      id: 'builtin:mentions',
      name: '角色点名',
      description: undefined,
      tools: [],
      actions: ['list_mentionable'],
      hooks: ['before_turn'],
    }),
  )
  assert.match(html, /1 Actions/)
  assert.doesNotMatch(html, /常驻角色与技能底座/)
})

test('PluginCard：SSR 渲染包含图标、名称、版本与能力胶囊徽章', () => {
  const html = renderCard(makePlugin({ hooks: ['before_turn'] }))
  for (const re of [
    /class="[^"]*helmx-select-card[^"]*plugin-card[^"]*"/,
    /data-plugin-id="builtin:workflow"/,
    /工作流引擎/,
    /builtin:workflow/,
    /v1\.2\.0/,
    /2 Tools/,
    /2 Actions/,
    /1 Hooks/,
    /class="[^"]*badge badge-neutral mono[^"]*"/,
    /aria-checked="true"/,
  ]) {
    assert.match(html, re)
  }
  const bodyIdx = html.indexOf('helmx-card-body')
  const footerIdx = html.indexOf('helmx-card-footer')
  assert.ok(bodyIdx > 0 && footerIdx > bodyIdx)
  assert.match(html.slice(bodyIdx, footerIdx), /2 Tools[\s\S]*2 Actions[\s\S]*1 Hooks/)
  const footerSlice = html.slice(footerIdx)
  assert.doesNotMatch(footerSlice, /2 Tools|2 Actions|1 Hooks/)
  assert.match(footerSlice, /plugin-card-actions/)
  assert.match(footerSlice, /role="switch"/)
  assert.equal(footerSlice.includes(' disabled'), false)
})

test('PluginCard：点击卡片主体及按键触发 onSelect 回调', async () => {
  let selectCount = 0
  await withMountedRoot(
    cardEl(makePlugin({ id: 'builtin:herdr', name: 'Herdr 节点协同' }), { onSelect: () => { selectCount += 1 } }),
    async ({ host }) => {
      const card = host.querySelector<HTMLElement>('.plugin-card')
      assert.ok(card)
      assert.equal(card.tagName, 'ARTICLE')
      const openBtn = card.querySelector<HTMLButtonElement>('.helmx-select-card-trigger')
      assert.ok(openBtn !== null && openBtn.tagName === 'BUTTON')

      await actClick(card)
      assert.equal(selectCount, 1)
      await actClick(openBtn)
      assert.equal(selectCount, 2)
    },
  )
})

test('PluginCard：切换 Switch 开关触发 onToggle 且阻止冒泡到 onSelect', async () => {
  let selectCount = 0
  let toggledValue: boolean | null = null
  await withMountedRoot(
    cardEl(makePlugin(), {
      onSelect: () => { selectCount += 1 },
      onToggle: (enabled) => { toggledValue = enabled },
    }),
    async ({ host }) => {
      const switchBtn = host.querySelector<HTMLElement>('[role="switch"]')
      assert.ok(switchBtn)
      await actClick(switchBtn)
      assert.equal(toggledValue, false)
      assert.equal(selectCount, 0)
    },
  )
})

test('PluginCard：toggling 态禁用 Switch', async () => {
  let toggleTriggered = false
  await withMountedRoot(
    cardEl(makePlugin({ enabled: false }), { toggling: true, onToggle: () => { toggleTriggered = true } }),
    async ({ host }) => {
      const switchBtn = host.querySelector<HTMLButtonElement>('[role="switch"]')!
      assert.equal(switchBtn.disabled, true)
      await actClick(switchBtn)
      assert.equal(toggleTriggered, false)
    },
  )
})

test('PluginCard：selected 与 enabled 状态正交映射到样式类', () => {
  const selectedHtml = renderCard(makePlugin({ enabled: true }), { selected: true })
  assert.match(selectedHtml, /class="[^"]*is-selected[^"]*"/)
  assert.match(selectedHtml, /aria-pressed="true"/)

  const disabledHtml = renderCard(makePlugin({ enabled: false }), { selected: false })
  assert.match(disabledHtml, /class="[^"]*is-disabled[^"]*"/)
  assert.match(disabledHtml, /aria-pressed="false"/)
})

test('PluginCard：渲染输出全程 0 Emoji', () => {
  const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u
  assert.doesNotMatch(renderCard(makePlugin(), { selected: true }), emojiRegex)
})

test('PluginCard：status === failed 时渲染异常徽章与错误摘要并标记 is-failed', () => {
  const html = renderCard(
    makePlugin({
      id: 'external:broken',
      name: '损坏插件',
      enabled: false,
      status: 'failed',
      error: { code: 'plugin_load_failed', message: '入口文件 index.ts 缺失', stage: 'load' },
    }),
  )
  assert.match(html, /class="[^"]*plugin-card[^"]*is-failed[^"]*"/)
  assert.match(html, /helmx-select-card-status[\s\S]*?helmx-status-light-failed[\s\S]*?status-dot-error[\s\S]*?Error/)
  assert.ok(!html.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  assert.match(html, /plugin-card-error-summary/)
  assert.match(html, /入口文件 index\.ts 缺失/)
})

test('PluginCard：scan/load 阶段失败禁用快捷开关并提示查看错误详情', async () => {
  await withMountedRoot(
    cardEl(
      makePlugin({
        id: 'external:bad-json',
        enabled: false,
        status: 'failed',
        error: { code: 'plugin_scan_failed', message: 'plugin.json 语法损坏', stage: 'scan' },
      }),
    ),
    ({ host }) => {
      const switchBtn = host.querySelector<HTMLButtonElement>('[role="switch"]')
      assert.ok(switchBtn)
      assert.equal(switchBtn.disabled, true)
      assert.match(switchBtn.title || '', /Plugin failed to load/)
    },
  )
})

test('PluginCard：enable/define 阶段失败不禁用快捷开关（模块已加载可重试）', async () => {
  let toggled: boolean | null = null
  await withMountedRoot(
    cardEl(
      makePlugin({
        id: 'external:enable-fail',
        enabled: false,
        status: 'failed',
        error: { code: 'plugin_enable_failed', message: '服务启动超时', stage: 'enable' },
      }),
      { onToggle: (enabled) => { toggled = enabled } },
    ),
    async ({ host }) => {
      const switchBtn = host.querySelector<HTMLButtonElement>('[role="switch"]')!
      assert.equal(switchBtn.disabled, false)
      await actClick(switchBtn)
      assert.equal(toggled, true)
    },
  )
})

test('PluginCard：enabled === true 且 status === failed（强停依赖故障）仍展示异常灯并允许停用', async () => {
  let toggled: boolean | null = null
  await withMountedRoot(
    cardEl(
      makePlugin({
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
      { onToggle: (enabled) => { toggled = enabled } },
    ),
    async ({ host }) => {
      assert.ok(host.querySelector('.plugin-card.is-failed'))
      assert.ok(host.querySelector('.helmx-status-light-failed'))
      assert.match(host.textContent ?? '', /Dependency base was force-disabled/)
      const switchBtn = host.querySelector<HTMLButtonElement>('[role="switch"]')!
      assert.equal(switchBtn.getAttribute('aria-checked'), 'true')
      assert.equal(switchBtn.disabled, false)
      await actClick(switchBtn)
      assert.equal(toggled, false)
    },
  )
})

test('PluginCard：完全不渲染卡片图标容器，名称与 ID 靠左对齐', () => {
  const html = renderCard(makePlugin({ id: 'test:no-icon', name: '无图标插件' }))
  assert.doesNotMatch(html, /plugin-card-icon-wrap/)
  assert.match(html, /无图标插件/)
  assert.match(html, /test:no-icon/)
})

test('getPluginDescription：LocalizedText 地图按 locale 解析，纯字符串透传，未声明回退能力透视', () => {
  const localized = makePlugin({
    name: { en: 'Workflow Engine', 'zh-CN': '工作流引擎' },
    description: { en: 'Orchestrates sub-agents.', 'zh-CN': '编排子代理执行任务。' },
    tools: ['subagent'],
    actions: [],
    hooks: [],
  })
  assert.equal(getPluginDescription(localized, 'zh-CN', enT), '编排子代理执行任务。')
  assert.equal(getPluginDescription(localized, 'en', enT), 'Orchestrates sub-agents.')
  assert.equal(
    getPluginDescription(makePlugin({ description: { en: 'English only.' } }), 'zh-CN', enT),
    'English only.',
  )
  assert.equal(getPluginDescription(makePlugin({ description: '纯字符串描述' }), 'zh-CN', enT), '纯字符串描述')
  assert.match(
    getPluginDescription(
      makePlugin({ description: undefined, tools: ['subagent'], actions: [], hooks: [] }),
      'en',
      enT,
    ),
    /Provides 1 tools capabilities\./,
  )
})

test('PluginCard：插件名与描述按 store locale 解析，切换 en -> zh-CN 即时重渲染', async () => {
  const plugin = makePlugin({
    id: 'community:glossary',
    name: { en: 'Glossary', 'zh-CN': '术语表' },
    description: { en: 'Bilingual glossary cards.', 'zh-CN': '双语术语卡片。' },
  })
  const store = makeTestStore({ locale: 'en' })
  try {
    await withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: store }, cardEl(plugin)), ({ host }) => {
      assert.match(host.textContent ?? '', /Glossary/)
      assert.match(host.textContent ?? '', /Bilingual glossary cards\./)
      assert.ok(!host.textContent!.includes('术语表'))

      act(() => {
        store.setLocale('zh-CN')
      })
      assert.equal(store.getPrefsSlice().locale, 'zh-CN')
      assert.match(host.textContent ?? '', /术语表/)
      assert.match(host.textContent ?? '', /双语术语卡片。/)
      assert.ok(!host.textContent!.includes('Glossary'))

      act(() => {
        store.setLocale('en')
      })
      assert.equal(store.getPrefsSlice().locale, 'en')
      assert.match(host.textContent ?? '', /Glossary/)
    })
  } finally {
    localStorage.removeItem('helmx:locale')
  }
})

test('plugin-card-model & PluginCard：en / zh-CN 双语描述、故障阶段标签与卡片 UI 切换', () => {
  const en = createWebTranslator('en')
  const zh = createWebTranslator('zh-CN')

  const capabilityOnly = makePlugin({ description: undefined, tools: ['t1', 't2'], actions: ['a1'], hooks: [] })
  assert.equal(getPluginDescription(capabilityOnly, 'en', en), 'Provides 2 tools, 1 actions capabilities.')
  assert.equal(getPluginDescription(capabilityOnly, 'zh-CN', zh), '提供 2 个工具、1 个动作能力支持。')

  const emptyPlugin = makePlugin({ description: undefined, tools: [], actions: [], hooks: [] })
  assert.equal(getPluginDescription(emptyPlugin, 'en', en), 'System extension plugin component.')
  assert.equal(getPluginDescription(emptyPlugin, 'zh-CN', zh), '系统扩展插件组件。')

  assert.equal(pluginErrorStageLabel('load', en), 'Module loading (load)')
  assert.equal(pluginErrorStageLabel('load', zh), '模块加载（load）')
  assert.equal(pluginErrorStageLabel('other', zh), '未知阶段')

  const plugin = makePlugin({
    id: 'community:glossary',
    name: { en: 'Glossary', 'zh-CN': '术语表' },
    description: undefined,
    enabled: false,
    status: 'failed',
    error: { code: 'plugin_enable_failed', message: 'boom', stage: 'enable' },
    tools: ['lookup'],
    actions: [],
    hooks: [],
  })
  const zhHtml = renderToString(
    e(HelmxExternalStoreContext.Provider, { value: makeTestStore({ locale: 'zh-CN' }) }, cardEl(plugin)),
  )
  assert.match(zhHtml, /术语表/)
  assert.match(zhHtml, /异常/)
  assert.match(zhHtml, /提供 1 个工具能力支持。/)
  assert.doesNotMatch(zhHtml, /<span>Error<\/span>/)
})
