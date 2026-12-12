/**
 * 全屏插件中心端到端集成测试 (PluginCenter Integration Test)
 * 覆盖：SSR/DOM 结构与搜索/分类筛选、详情抽屉联动、Omnibox 导航、中英文文案、Core 页签与分屏双向导航。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  actClick,
  actType,
  ensureHappyDom,
  flushMacrotask,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { makePlugin } from './helpers/fixtures.js'

ensureHappyDom()

const React = (await import('react')).default
const { act } = await import('react')
const { renderToString } = await import('react-dom/server')

import type { ActionManifest, PluginSummary, SkillSummary } from '@helmx/protocol'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { HelmxStoreValue, ResolvedTarget } from '../src/lib/types.js'
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { PluginCenter } = await import('../src/plugins/PluginCenter.js')

const e = React.createElement
const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const mockPlugins: PluginSummary[] = [
  makePlugin({ id: 'builtin:mentions', name: '角色点名', enabled: true, actions: ['list_mentionable'] }),
  makePlugin({
    id: 'builtin:workflow',
    name: '工作流引擎',
    enabled: true,
    tools: ['subagent', 'cleanup_worktree'],
    actions: ['run', 'inspect'],
  }),
  makePlugin({ id: 'builtin:herdr', name: 'Herdr 控制台', enabled: false, actions: ['bridge_status', 'resume'] }),
  makePlugin({ id: 'builtin:triggers', name: '触发器连接器', enabled: true, actions: ['webhook_deliver'] }),
  makePlugin({ id: 'tools:calculator', name: '计算器工具', enabled: true, tools: ['calculate'] }),
]

const mockPluginsWithFailure: PluginSummary[] = [
  ...mockPlugins,
  makePlugin({
    id: 'external:broken',
    name: '损坏插件',
    enabled: false,
    status: 'failed',
    error: { code: 'plugin_load_failed', message: '入口文件缺失', stage: 'scan' },
  }),
]

const mockCoreActions: ActionManifest[] = [
  {
    pluginId: 'core:conversations',
    id: 'search',
    description: 'Full-text FTS5 search across conversations',
    idempotent: true,
    exposeToPrompt: false,
    cli: { command: ['search'] },
    inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    outputSchema: { type: 'array' },
  },
  {
    pluginId: 'core:plugins',
    id: 'list',
    description: 'List registered plugins and statuses',
    idempotent: true,
    exposeToPrompt: false,
    cli: { command: ['plugins', 'list'] },
    inputSchema: { type: 'object', properties: {} },
    outputSchema: { type: 'array' },
  },
  {
    pluginId: 'builtin:workflow',
    id: 'run',
    description: 'Non-core plugin action must not leak into core tab',
    inputSchema: {},
    outputSchema: {},
  },
]

const mockCoreSkills: SkillSummary[] = [
  {
    id: 'helmx-cli',
    name: 'Helmx CLI Manual',
    description: 'Host CLI guidance',
    references: ['references/cli.md'],
    managedByPlugin: 'core:host',
  },
  {
    id: 'plugin-dev',
    name: 'Plugin Dev',
    description: 'Build reusable full-stack micro-apps and external Helmx plugins',
    references: [
      'references/backend-api.md',
      'references/code-splitting.md',
      'references/frontend-sdk.md',
      'references/ui-hig.md',
      'references/ui-patterns.md',
    ],
    managedByPlugin: 'core:plugins',
  },
  {
    id: 'workflow-guide',
    name: 'Workflow Guide',
    description: 'Builtin workflow plugin skill',
    references: [],
    managedByPlugin: 'builtin:workflow',
  },
]

function spyOpenTarget(store: HelmxExternalStore, opened: unknown[]): void {
  ;(store.actions as unknown as { openTarget: (target: unknown) => void }).openTarget = (target) => {
    opened.push(target)
    store.navActions.applyPrimaryTarget(typeof target === 'string' ? { kind: 'plugins' } : (target as ResolvedTarget))
  }
}

const renderCenterHtml = (opts: Parameters<typeof makeTestStore>[0]) =>
  renderToString(e(HostStoreProviders, { value: makeTestStore(opts) }, e(PluginCenter)))

const withCenter = <T,>(
  store: HelmxExternalStore,
  props: Record<string, unknown>,
  fn: (ctx: { host: HTMLDivElement; rerender: (el: React.ReactElement) => Promise<void> }) => T | Promise<T>,
) => withMountedRoot(e(HostStoreProviders, { value: store }, e(PluginCenter, props)), fn)

test('PluginCenter SSR：渲染搜索框、统计徽章与卡片网格', () => {
  const html = renderCenterHtml({ plugins: mockPlugins, primaryTarget: { kind: 'plugins' } })
  for (const re of [
    /class="[^"]*screen-pane[^"]*"/,
    /class="[^"]*screen-toolbar-bar[^"]*"/,
    /class="[^"]*segmented-control[^"]*"/,
    /class="[^"]*btn-primary[^"]*"[^>]*aria-label="Install plugin"/,
    /helmx-tab-count/,
    /class="[^"]*search-box-toolbar[^"]*search-box-sm[^"]*"/,
    /placeholder="[^"]*Search/,
    /class="[^"]*helmx-card-grid[^"]*"/,
    /data-plugin-id="builtin:mentions"/,
    /data-plugin-id="builtin:workflow"/,
    /data-plugin-id="builtin:herdr"/,
    /data-plugin-id="builtin:triggers"/,
    /data-plugin-id="tools:calculator"/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /model-center-tabs/)
  assert.doesNotMatch(html, /个异常/)
})

test('PluginCenter SSR：存在 failed 故障态插件时顶栏统计追加异常计数且卡片标记 is-failed', () => {
  const html = renderCenterHtml({ plugins: mockPluginsWithFailure, primaryTarget: { kind: 'plugins' } })
  assert.match(html, /data-plugin-id="external:broken"/)
  assert.match(html, /is-failed/)
  assert.match(html, /helmx-status-light-failed[\s\S]*?status-dot-error[\s\S]*?Error/)
})

test('PluginCenter DOM 交互：搜索过滤实时联动', async () => {
  const opened: unknown[] = []
  const store = makeTestStore({ plugins: mockPlugins, primaryTarget: { kind: 'plugins' } })
  spyOpenTarget(store, opened)

  await withCenter(store, { inlineDrawer: true }, async ({ host }) => {
    assert.equal(host.querySelectorAll('.plugin-card').length, 5)
    const searchInput = host.querySelector<HTMLInputElement>('.search-box-toolbar input')
    assert.ok(searchInput, '应存在搜索输入框')

    await actType(searchInput, 'workflow')
    const cards = host.querySelectorAll('.plugin-card')
    assert.equal(cards.length, 1)
    assert.equal(cards[0]?.getAttribute('data-plugin-id'), 'builtin:workflow')

    await actClick(cards[0], {})
    assert.deepEqual(opened.at(-1), { kind: 'plugins', pluginId: 'builtin:workflow' })
  })
})

test('PluginCenter DOM 交互：渲染「全部 / 应用视图 / 已启用 / 已停用」筛选药丸并支持切换过滤', async () => {
  const store = makeTestStore({
    plugins: mockPlugins,
    uiContributions: [
      {
        pluginId: 'builtin:triggers',
        surface: 'screen',
        spec: { id: 'main', label: 'Triggers', client: { module: 'index.tsx', export: 'Triggers' } },
      },
      {
        pluginId: 'tools:calculator',
        surface: 'screen',
        spec: { id: 'calc', label: 'Calculator', client: { module: 'index.tsx', export: 'Calc' } },
      },
    ] as HelmxStoreValue['uiContributions'],
    primaryTarget: { kind: 'plugins' },
  })

  await withCenter(store, { inlineDrawer: true }, async ({ host }) => {
    const enabledCount = mockPlugins.filter((p) => p.enabled).length
    const disabledCount = mockPlugins.filter((p) => !p.enabled).length
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('.tabs-pills [role="tab"]')]
    assert.equal(tabs.length, 4, '应渲染 全部 / 应用视图 / 已启用 / 已停用 四个筛选药丸')

    const viewsTab = tabs.find((t) => t.textContent?.includes('With views'))
    assert.ok(viewsTab)
    assert.match(viewsTab.textContent ?? '', /2/)
    await actClick(viewsTab)
    assert.deepEqual(
      [...host.querySelectorAll('.plugin-card')].map((el) => el.getAttribute('data-plugin-id')),
      ['builtin:triggers', 'tools:calculator'],
    )

    const disabledTab = tabs.find((t) => t.textContent?.includes('Disabled'))
    assert.ok(disabledTab)
    assert.match(disabledTab.textContent ?? '', new RegExp(String(disabledCount)))
    await actClick(disabledTab)
    assert.equal(host.querySelectorAll('.plugin-card').length, disabledCount)

    await actClick(tabs.find((t) => t.textContent?.includes('Enabled')))
    assert.equal(host.querySelectorAll('.plugin-card').length, enabledCount)
  })
})

test('PluginCenter DOM 交互：抽屉根据 primaryTarget.pluginId 展开，关闭时调用 openTarget({ kind: "plugins" })', async () => {
  const closedTarget: unknown[] = []
  const store = makeTestStore({
    plugins: mockPlugins,
    primaryTarget: { kind: 'plugins', pluginId: 'builtin:workflow' },
  })
  spyOpenTarget(store, closedTarget)

  await withCenter(store, { inlineDrawer: true }, async ({ host }) => {
    const drawer = host.querySelector('.primary-drawer-content')
    assert.ok(drawer, 'PluginDetailDrawer 应展开')
    assert.match(drawer.querySelector('.primary-drawer-title')?.textContent ?? '', /工作流引擎/)
    const closeBtn = drawer.querySelector('button[aria-label="Close"]')
    assert.ok(closeBtn, '应存在抽屉关闭按钮')

    await actClick(closeBtn, {})
    assert.deepEqual(closedTarget.at(-1), { kind: 'plugins' }, '关闭抽屉应导航回基础插件中心')
  })
})

test('全局入口收敛：CommandPaletteModal 点击「打开插件中心」导航至 plugins 并关闭面板', async () => {
  const opened: unknown[] = []
  let closed = false
  const store = makeTestStore({ activeModal: { kind: 'command-palette' } })
  spyOpenTarget(store, opened)

  await withMountedRoot(
    e(HostStoreProviders, { value: store }, e(OmniboxModal, { onClose: () => { closed = true } })),
    async () => {
      await flushMacrotask(0)
      const row = [...document.querySelectorAll<HTMLButtonElement>('[data-idx].nav-item')].find((el) =>
        el.textContent?.includes('Open plugins center'),
      )
      assert.ok(row, '命令面板应提供「打开插件中心」入口')
      await actClick(row)
      assert.equal(closed, true)
      assert.deepEqual(opened, [{ kind: 'plugins' }])
    },
  )
})

test('PluginCenter SSR：zh-CN locale 渲染中文标题、筛选标签与空状态文案', () => {
  const html = renderCenterHtml({ locale: 'zh-CN', plugins: mockPlugins, primaryTarget: { kind: 'plugins' } })
  for (const re of [/扩展插件中心/, /安装插件/, /搜索插件名称、ID、Tool 或 Action…/, /全部/, /应用视图/, /已启用/, /已停用/]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /Plugin Center/)

  const emptyHtml = renderCenterHtml({ locale: 'zh-CN', plugins: [], primaryTarget: { kind: 'plugins' } })
  assert.match(emptyHtml, /未找到匹配的插件/)
  assert.match(emptyHtml, /请尝试调整搜索关键字或切换启用状态筛选。/)
})

test('PluginCenter Core 页签：消费 useCatalogActions/useSkills 分组聚合 core:* 能力与受管技能并支持筛选搜索', async () => {
  const opened: unknown[] = []
  const store = makeTestStore({
    plugins: mockPlugins,
    actions: mockCoreActions,
    skills: mockCoreSkills,
    primaryTarget: { kind: 'plugins', tab: 'core' },
  })
  spyOpenTarget(store, opened)

  await withCenter(store, { inlineDrawer: true }, async ({ host }) => {
    const owners = () => [...host.querySelectorAll('.core-capability-card')].map((el) => el.getAttribute('data-core-owner'))
    assert.deepEqual(owners(), ['core:conversations', 'core:plugins', 'core:host'])
    assert.doesNotMatch(host.innerHTML, emojiRegex)

    const pills = [...host.querySelectorAll<HTMLButtonElement>('.tabs-pills [role="tab"]')]
    assert.equal(pills.length, 3)

    await actClick(pills.find((p) => p.textContent?.includes('Managed skills')))
    assert.deepEqual(owners(), ['core:plugins', 'core:host'])

    await actClick(pills.find((p) => p.textContent?.includes('Actions')))
    assert.deepEqual(owners(), ['core:conversations', 'core:plugins'])

    await actClick(pills.find((p) => p.textContent?.includes('All')))
    await actType(host.querySelector<HTMLInputElement>('.search-box-toolbar input'), 'helmx-cli')
    const filtered = [...host.querySelectorAll('.core-capability-card')]
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0]?.getAttribute('data-core-owner'), 'core:host')

    await actClick(filtered[0], {})
    assert.deepEqual(opened.at(-1), { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })
  })
})

test('PluginCenter Core 只读抽屉：Action 详情双向选中、受管技能跳转到技能中心、zh-CN 零 Emoji', async () => {
  const opened: unknown[] = []
  const store = makeTestStore({
    locale: 'zh-CN',
    plugins: mockPlugins,
    actions: mockCoreActions,
    skills: mockCoreSkills,
    primaryTarget: { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins', coreAction: 'list' },
  })
  spyOpenTarget(store, opened)

  await withCenter(store, { inlineDrawer: true }, async ({ host }) => {
    const drawer = host.querySelector('.primary-drawer-content')
    assert.ok(drawer, 'CoreCapabilityDetailDrawer 应展开')
    for (const re of [/内核/, /只读/, /core:plugins\.list/, /helmx plugins list/]) {
      assert.match(drawer.textContent ?? '', re)
    }
    assert.ok(drawer.querySelector('[data-core-action-detail="list"]'))
    assert.ok(drawer.querySelector('[data-core-managed-skill="plugin-dev"]'))
    assert.doesNotMatch(drawer.innerHTML, emojiRegex)

    await actClick(drawer.querySelector<HTMLButtonElement>('[data-core-open-skill="plugin-dev"]'))
    assert.deepEqual(opened.at(-1), { kind: 'skills', skillId: 'plugin-dev' })
  })
})

test('PluginDetailDrawer：展示插件受管技能并支持一键跳转到技能中心', async () => {
  const opened: unknown[] = []
  const store = makeTestStore({
    plugins: mockPlugins,
    skills: mockCoreSkills,
    primaryTarget: { kind: 'plugins', pluginId: 'builtin:workflow' },
  })
  spyOpenTarget(store, opened)

  await withCenter(store, { inlineDrawer: true }, async ({ host }) => {
    const skillBtn = host.querySelector<HTMLButtonElement>('[data-plugin-managed-skill="workflow-guide"]')
    assert.ok(skillBtn, 'PluginDetailDrawer 应展示属于 builtin:workflow 的受管技能')
    await actClick(skillBtn)
    assert.deepEqual(opened.at(-1), { kind: 'skills', skillId: 'workflow-guide' })
  })
})

test('PluginCenter: 顶栏页签切换（Plugins <-> Core）、动作点击选中/收起与缺失动作诊断', async () => {
  const opened: unknown[] = []
  const store = makeTestStore({
    plugins: mockPlugins,
    actions: mockCoreActions,
    skills: mockCoreSkills,
    primaryTarget: { kind: 'plugins' },
  })
  spyOpenTarget(store, opened)

  await withCenter(store, { inlineDrawer: true }, async ({ host }) => {
    const coreTab = [...host.querySelectorAll<HTMLButtonElement>('.segmented-control [role="tab"]')].find((b) =>
      b.textContent?.includes('Core'),
    )
    assert.ok(coreTab, '应渲染 Core 顶栏页签')
    await act(async () => {
      coreTab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      coreTab.click()
    })
    await act(async () => {
      store.navActions.applyPrimaryTarget({ kind: 'plugins', tab: 'core', coreOwner: 'core:conversations' })
    })

    const actionBtn = host.querySelector<HTMLButtonElement>('[data-core-action-item="search"] button')
    assert.ok(actionBtn)
    await actClick(actionBtn)
    assert.deepEqual(opened.at(-1), {
      kind: 'plugins',
      tab: 'core',
      coreOwner: 'core:conversations',
      coreAction: 'search',
    })

    await actClick(actionBtn)
    assert.deepEqual(opened.at(-1), { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations' })

    await act(async () => {
      store.navActions.applyPrimaryTarget({
        kind: 'plugins',
        tab: 'core',
        coreOwner: 'core:conversations',
        coreAction: 'nonexistent',
      })
    })
    assert.match(host.textContent ?? '', /core:conversations\.nonexistent/)
  })
})

test('PluginCenter(isSplit=true) -> SkillCenter 双向右舞台导航：仅替换 rightTarget 且 Hash 往返一致', async () => {
  const primary = { kind: 'conversation' as const, conversationId: 42 }
  const calls: Array<{ target: unknown; opts: unknown }> = []
  const store = makeTestStore({
    plugins: mockPlugins,
    actions: mockCoreActions,
    skills: mockCoreSkills,
    primaryTarget: primary,
    rightTarget: { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins' },
  })
  const wrapOpen = (s: HelmxExternalStore, out: Array<{ target: unknown; opts: unknown }>) => {
    const real = s.actions.openTarget
    ;(s.actions as unknown as { openTarget: typeof real }).openTarget = (target, opts) => {
      out.push({ target, opts })
      real(target, opts)
    }
    return real
  }
  const realOpenTarget = wrapOpen(store, calls)

  const assertSplitSkillJump = (skillId: string) => {
    const expectedRight = { kind: 'skills', skillId }
    assert.deepEqual(calls.at(-1), { target: expectedRight, opts: { split: true } })
    const locs = store.zustand.getState().locationTargets
    assert.deepEqual(locs.primaryTarget, primary)
    assert.deepEqual(locs.rightTarget, expectedRight)
    const parsed = parseLocationHash(
      formatLocationHash({ primaryTarget: locs.primaryTarget, rightFrame: locs.rightTarget, activeModal: null }),
    )
    assert.deepEqual(parsed.primaryTarget, primary)
    assert.deepEqual(parsed.rightFrame, expectedRight)
  }

  await withCenter(store, { isSplit: true, inlineDrawer: true }, async ({ host, rerender }) => {
    await actClick(host.querySelector<HTMLButtonElement>('[data-core-open-skill="plugin-dev"]'))
    assertSplitSkillJump('plugin-dev')

    await act(async () => {
      realOpenTarget({ kind: 'plugins', pluginId: 'builtin:workflow' }, { split: true })
    })
    await actClick(host.querySelector<HTMLButtonElement>('[data-plugin-managed-skill="workflow-guide"]'))
    assertSplitSkillJump('workflow-guide')

    const primaryStore = makeTestStore({
      plugins: mockPlugins,
      actions: mockCoreActions,
      skills: mockCoreSkills,
      primaryTarget: { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins' },
      rightTarget: null,
    })
    const primaryCalls: Array<{ target: unknown; opts: unknown }> = []
    wrapOpen(primaryStore, primaryCalls)

    await rerender(e(HostStoreProviders, { value: primaryStore }, e(PluginCenter, { inlineDrawer: true })))
    await actClick(host.querySelector<HTMLButtonElement>('[data-core-open-skill="plugin-dev"]'))
    assert.deepEqual(primaryCalls.at(-1), { target: { kind: 'skills', skillId: 'plugin-dev' }, opts: undefined })
    assert.deepEqual(primaryStore.zustand.getState().locationTargets.primaryTarget, {
      kind: 'skills',
      skillId: 'plugin-dev',
    })
    assert.equal(primaryStore.zustand.getState().locationTargets.rightTarget, null)
  })
})
