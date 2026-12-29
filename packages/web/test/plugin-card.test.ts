import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React, { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { PluginSummary } from '@helmx/protocol'
import { actClick, ensureHappyDom, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'
import { makePlugin as baseMakePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const e = React.createElement
const { PluginCard } = await import('../src/plugins/PluginCard.js')
const { getPluginDescription, pluginErrorStageLabel } = await import('../src/plugins/plugin-card-model.js')
const { createWebTranslator } = await import('../src/i18n/catalog.js')
const { HelmxExternalStoreContext, makeTestStore } = await import('./helpers/store.js')
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')

afterEach(resetHappyDom)

const makePlugin = (partial: Partial<PluginSummary> = {}): PluginSummary =>
  baseMakePlugin({
    id: 'builtin:workflow', name: '工作流引擎', version: '1.2.0', enabled: true,
    hooks: ['before_turn', 'turn_settled'], actions: ['run', 'inspect'], tools: ['subagent', 'cleanup_worktree'],
    ...partial,
  })

const noop = () => {}
const cardEl = (plugin: PluginSummary, extra: Partial<{ selected: boolean; toggling: boolean; onSelect: () => void; onToggle: (v: boolean) => void }> = {}) =>
  e(PluginCard, { plugin, selected: false, onSelect: noop, onToggle: noop, ...extra })
const renderCard = (plugin: PluginSummary, extra?: Parameters<typeof cardEl>[1]) => renderToString(cardEl(plugin, extra))

test('PluginCard SSR：描述回退、能力徽章布局、选中/停用正交类、无图标容器与 0 Emoji', () => {
  const customHtml = renderCard(makePlugin({ id: 'builtin:openui', name: '交互卡片', description: '聊天 ```ui 代码块渲染：把模型输出的 OpenUI Lang 渲染为交互卡片。', tools: [], actions: [], hooks: [] }))
  assert.match(customHtml, /OpenUI Lang 渲染为交互卡片/)
  assert.doesNotMatch(customHtml, /系统扩展Plugin component/)

  const fallbackHtml = renderCard(makePlugin({ id: 'builtin:mentions', name: '角色点名', description: undefined, tools: [], actions: ['list_mentionable'], hooks: ['before_turn'] }))
  assert.match(fallbackHtml, /1 Actions/)
  assert.doesNotMatch(fallbackHtml, /常驻角色与技能底座/)

  const fullHtml = renderCard(makePlugin({ hooks: ['before_turn'] }))
  for (const re of [/class="[^"]*helmx-select-card[^"]*plugin-card[^"]*"/, /data-plugin-id="builtin:workflow"/, /工作流引擎/, /builtin:workflow/, /v1\.2\.0/, /2 Tools/, /2 Actions/, /1 Hooks/, /class="[^"]*badge badge-neutral mono[^"]*"/, /aria-checked="true"/]) {
    assert.match(fullHtml, re)
  }
  const [bodyIdx, footerIdx] = [fullHtml.indexOf('helmx-card-body'), fullHtml.indexOf('helmx-card-footer')]
  assert.ok(bodyIdx > 0 && footerIdx > bodyIdx)
  assert.match(fullHtml.slice(bodyIdx, footerIdx), /2 Tools[\s\S]*2 Actions[\s\S]*1 Hooks/)
  const footer = fullHtml.slice(footerIdx)
  assert.doesNotMatch(footer, /2 Tools|2 Actions|1 Hooks/)
  assert.ok(footer.includes('plugin-card-actions') && footer.includes('role="switch"') && !footer.includes(' disabled'))

  const requiredHtml = renderCard(makePlugin({ required: true }))
  assert.match(requiredHtml, /System required/)
  assert.doesNotMatch(requiredHtml, /role="switch"/)
  assert.equal(zhT('plugins.status.required'), '系统必需')

  const selHtml = renderCard(makePlugin({ enabled: true }), { selected: true })
  assert.match(selHtml, /class="[^"]*is-selected[^"]*"/)
  assert.match(selHtml, /aria-pressed="true"/)
  assert.doesNotMatch(selHtml, /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u)

  const disHtml = renderCard(makePlugin({ enabled: false }), { selected: false })
  assert.match(disHtml, /class="[^"]*is-disabled[^"]*"/)
  assert.match(disHtml, /aria-pressed="false"/)

  const noIconHtml = renderCard(makePlugin({ id: 'test:no-icon', name: '无图标插件' }))
  assert.doesNotMatch(noIconHtml, /plugin-card-icon-wrap/)
  assert.match(noIconHtml, /无图标插件[\s\S]*test:no-icon/)
})

test('PluginCard DOM 交互：点击选中、Switch 阻止冒泡、toggling 禁用与各故障阶段开关策略', async () => {
  // 点击卡片与触发按钮 + Switch 不冒泡
  let selectCount = 0
  let toggledValue: boolean | null = null
  await withMountedRoot(cardEl(makePlugin({ id: 'builtin:herdr', name: 'Herdr 节点协同' }), { onSelect: () => { selectCount += 1 }, onToggle: (v) => { toggledValue = v } }), async ({ host }) => {
    const card = host.querySelector<HTMLElement>('.plugin-card')!
    const openBtn = card.querySelector<HTMLButtonElement>('.helmx-select-card-trigger')!
    assert.equal(card.tagName, 'ARTICLE')
    assert.equal(openBtn.tagName, 'BUTTON')
    await actClick(card)
    await actClick(openBtn)
    assert.equal(selectCount, 2)
    await actClick(host.querySelector<HTMLElement>('[role="switch"]')!)
    assert.equal(toggledValue, false)
    assert.equal(selectCount, 2)
  })

  // toggling 禁用
  let toggleHit = false
  await withMountedRoot(cardEl(makePlugin({ enabled: false }), { toggling: true, onToggle: () => { toggleHit = true } }), async ({ host }) => {
    const sw = host.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.equal(sw.disabled, true)
    await actClick(sw)
    assert.equal(toggleHit, false)
  })

  // failed SSR 异常灯与摘要
  const brokenHtml = renderCard(makePlugin({ id: 'external:broken', name: '损坏插件', enabled: false, status: 'failed', error: { code: 'plugin_load_failed', message: '入口文件 index.ts 缺失', stage: 'load' } }))
  assert.match(brokenHtml, /class="[^"]*plugin-card[^"]*is-failed[^"]*"/)
  assert.match(brokenHtml, /helmx-select-card-status[\s\S]*?helmx-status-light-failed[\s\S]*?status-dot-error[\s\S]*?Error/)
  assert.ok(!brokenHtml.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  assert.match(brokenHtml, /plugin-card-error-summary[\s\S]*入口文件 index\.ts 缺失/)

  // scan 失败禁用开关；enable 失败允许重试；enabled=true+failed 允许停用
  await withMountedRoot(cardEl(makePlugin({ id: 'external:bad-json', enabled: false, status: 'failed', error: { code: 'plugin_scan_failed', message: 'plugin.json 语法损坏', stage: 'scan' } })), ({ host }) => {
    const sw = host.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.equal(sw.disabled, true)
    assert.match(sw.title || '', /Plugin failed to load/)
  })

  let retryVal: boolean | null = null
  await withMountedRoot(cardEl(makePlugin({ id: 'external:enable-fail', enabled: false, status: 'failed', error: { code: 'plugin_enable_failed', message: '服务启动超时', stage: 'enable' } }), { onToggle: (v) => { retryVal = v } }), async ({ host }) => {
    const sw = host.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.equal(sw.disabled, false)
    await actClick(sw)
    assert.equal(retryVal, true)
  })

  let disableVal: boolean | null = null
  await withMountedRoot(cardEl(makePlugin({ id: 'ext:dep-broken', enabled: true, status: 'failed', hooks: [], actions: [], tools: [], error: { code: 'plugin_dependency_not_enabled', message: 'Dependency base was force-disabled', stage: 'enable' } }), { onToggle: (v) => { disableVal = v } }), async ({ host }) => {
    assert.ok(host.querySelector('.plugin-card.is-failed') && host.querySelector('.helmx-status-light-failed'))
    assert.match(host.textContent ?? '', /Dependency base was force-disabled/)
    const sw = host.querySelector<HTMLButtonElement>('[role="switch"]')!
    assert.ok(sw.getAttribute('aria-checked') === 'true' && !sw.disabled)
    await actClick(sw)
    assert.equal(disableVal, false)
  })
})

test('plugin-card-model & PluginCard：LocalizedText、双语描述/故障阶段与 store locale 即时切换', async () => {
  const localized = makePlugin({ name: { en: 'Workflow Engine', 'zh-CN': '工作流引擎' }, description: { en: 'Orchestrates sub-agents.', 'zh-CN': '编排子代理执行任务。' }, tools: ['subagent'], actions: [], hooks: [] })
  assert.equal(getPluginDescription(localized, 'zh-CN', enT), '编排子代理执行任务。')
  assert.equal(getPluginDescription(localized, 'en', enT), 'Orchestrates sub-agents.')
  assert.equal(getPluginDescription(makePlugin({ description: { en: 'English only.' } }), 'zh-CN', enT), 'English only.')
  assert.equal(getPluginDescription(makePlugin({ description: '纯字符串描述' }), 'zh-CN', enT), '纯字符串描述')

  const capOnly = makePlugin({ description: undefined, tools: ['t1', 't2'], actions: ['a1'], hooks: [] })
  assert.equal(getPluginDescription(capOnly, 'en', enT), 'Provides 2 tools, 1 actions capabilities.')
  assert.equal(getPluginDescription(capOnly, 'zh-CN', zhT), '提供 2 个工具、1 个动作能力支持。')
  assert.equal(getPluginDescription(makePlugin({ description: undefined, tools: [], actions: [], hooks: [] }), 'en', enT), 'System extension plugin component.')
  assert.equal(getPluginDescription(makePlugin({ description: undefined, tools: [], actions: [], hooks: [] }), 'zh-CN', zhT), '系统扩展插件组件。')
  assert.equal(pluginErrorStageLabel('load', enT), 'Module loading (load)')
  assert.equal(pluginErrorStageLabel('load', zhT), '模块加载（load）')
  assert.equal(pluginErrorStageLabel('other', zhT), '未知阶段')

  const zhHtml = renderToString(e(HelmxExternalStoreContext.Provider, { value: makeTestStore({ locale: 'zh-CN' }) }, cardEl(makePlugin({
    id: 'community:glossary', name: { en: 'Glossary', 'zh-CN': '术语表' }, description: undefined, enabled: false, status: 'failed',
    error: { code: 'plugin_enable_failed', message: 'boom', stage: 'enable' }, tools: ['lookup'], actions: [], hooks: [],
  }))))
  assert.match(zhHtml, /术语表/)
  assert.match(zhHtml, /异常/)
  assert.match(zhHtml, /提供 1 个工具能力支持。/)
  assert.doesNotMatch(zhHtml, /<span>Error<\/span>/)

  const plugin = makePlugin({ id: 'community:glossary', name: { en: 'Glossary', 'zh-CN': '术语表' }, description: { en: 'Bilingual glossary cards.', 'zh-CN': '双语术语卡片。' } })
  const store = makeTestStore({ locale: 'en' })
  try {
    await withMountedRoot(e(HelmxExternalStoreContext.Provider, { value: store }, cardEl(plugin)), ({ host }) => {
      assert.ok(host.textContent?.includes('Glossary') && host.textContent?.includes('Bilingual glossary cards.') && !host.textContent.includes('术语表'))
      act(() => { store.setLocale('zh-CN') })
      assert.ok(host.textContent?.includes('术语表') && host.textContent?.includes('双语术语卡片。') && !host.textContent.includes('Glossary'))
      act(() => { store.setLocale('en') })
      assert.match(host.textContent ?? '', /Glossary/)
    })
  } finally { localStorage.removeItem('helmx:locale') }
})
