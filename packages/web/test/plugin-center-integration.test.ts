/**
 * 全屏插件中心端到端集成测试 (PluginCenter Integration Test)
 * 覆盖：SSR/DOM 结构与搜索/分类筛选、详情抽屉联动、Omnibox 导航、中英文文案、Core 页签与分屏双向导航。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import type { ActionManifest, PluginSummary, SkillSummary } from '@helmx/protocol'
import { formatLocationHash, parseLocationHash } from '../src/lib/url-hash-model.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import type { HelmxStoreValue, ResolvedTarget } from '../src/lib/types.js'
import { ApiClientError, coreRpc, pluginsApi } from '../src/lib/api.js'
import { applyEventFrame } from '../src/lib/live-state.js'
import { actClick, actType, buttonByText, ensureHappyDom, flushMacrotask, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { withApiStubs } from './helpers/fetch-stub.js'
import { deferred, makePlugin } from './helpers/fixtures.js'

ensureHappyDom()
const React = (await import('react')).default
const { act } = await import('react')
const { renderToString } = await import('react-dom/server')
const { makeTestStore, stubStoreActions } = await import('./helpers/store.js')
const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { PluginCenter } = await import('../src/plugins/PluginCenter.js')

afterEach(resetHappyDom)
const e = React.createElement
const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const mockPlugins: PluginSummary[] = [
  makePlugin({ id: 'builtin:mentions', name: '角色点名', enabled: true, actions: ['list_mentionable'] }),
  makePlugin({ id: 'builtin:workflow', name: '工作流引擎', enabled: true, tools: ['subagent', 'cleanup_worktree'], actions: ['run', 'inspect'] }),
  makePlugin({ id: 'builtin:herdr', name: 'Herdr 控制台', enabled: false, actions: ['bridge_status', 'resume'] }),
  makePlugin({ id: 'builtin:triggers', name: '触发器连接器', enabled: true, actions: ['webhook_deliver'] }),
  makePlugin({ id: 'tools:calculator', name: '计算器工具', enabled: true, tools: ['calculate'] }),
]

const mockCoreActions: ActionManifest[] = [
  { pluginId: 'core:conversations', id: 'search', description: 'Full-text FTS5 search across conversations', idempotent: true, exposeToPrompt: false, cli: { command: ['search'] }, inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, outputSchema: { type: 'array' } },
  { pluginId: 'core:plugins', id: 'list', description: 'List registered plugins and statuses', idempotent: true, exposeToPrompt: false, cli: { command: ['plugins', 'list'] }, inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'array' } },
  { pluginId: 'builtin:workflow', id: 'run', description: 'Non-core plugin action must not leak into core tab', inputSchema: {}, outputSchema: {} },
]

const mockCoreSkills: SkillSummary[] = [
  { id: 'helmx-cli', name: 'Helmx CLI Manual', description: 'Host CLI guidance', references: ['references/cli.md'], managedByPlugin: 'core:host' },
  { id: 'plugin-dev', name: 'Plugin Dev', description: 'Build reusable full-stack micro-apps and external Helmx plugins', references: ['references/backend-api.md', 'references/code-splitting.md', 'references/frontend-sdk.md', 'references/ui-hig.md', 'references/ui-patterns.md'], managedByPlugin: 'core:plugins' },
  { id: 'workflow-guide', name: 'Workflow Guide', description: 'Builtin workflow plugin skill', references: [], managedByPlugin: 'builtin:workflow' },
]

function spyOpenTarget(store: HelmxExternalStore, opened: unknown[]): void {
  stubStoreActions(store, {
    openTarget: (target) => {
      opened.push(target)
      store.navActions.applyPrimaryTarget(typeof target === 'string' ? { kind: 'plugins' } : (target as ResolvedTarget))
    },
  })
}

const renderCenterHtml = (opts: Parameters<typeof makeTestStore>[0]) =>
  renderToString(e(HostStoreProviders, { value: makeTestStore(opts) }, e(PluginCenter)))

const assertMatches = (text: string, patterns: ReadonlyArray<RegExp>): void => { for (const re of patterns) assert.match(text, re) }

test('PluginCenter SSR：搜索框、卡片网格、failed 故障态与 zh-CN/空态文案', () => {
  const html = renderCenterHtml({ plugins: mockPlugins, primaryTarget: { kind: 'plugins' } })
  // Core capabilities is a demoted secondary toolbar action, no longer a peer segmented tab next to the roster.
  assertMatches(html, [
    /class="[^"]*screen-pane[^"]*"/, /class="[^"]*screen-toolbar-bar[^"]*"/,
    /class="[^"]*btn-secondary[^"]*"[^>]*aria-label="Core capabilities"[^>]*>[\s\S]*?Core capabilities[\s\S]*?class="[^"]*btn-primary[^"]*"[^>]*aria-label="Install plugin"/, /helmx-tab-count/,
    /class="[^"]*search-box-toolbar[^"]*search-box-sm[^"]*"/, /placeholder="[^"]*Search/, /class="[^"]*helmx-card-grid[^"]*"/,
    /data-plugin-id="builtin:mentions"/, /data-plugin-id="builtin:workflow"/, /data-plugin-id="builtin:herdr"/,
    /data-plugin-id="builtin:triggers"/, /data-plugin-id="tools:calculator"/,
  ])
  assert.doesNotMatch(html, /model-center-tabs|个异常|segmented-control/)

  const failHtml = renderCenterHtml({
    plugins: [...mockPlugins, makePlugin({ id: 'external:broken', name: '损坏插件', enabled: false, status: 'failed', error: { code: 'plugin_load_failed', message: '入口文件缺失', stage: 'scan' } })],
    primaryTarget: { kind: 'plugins' },
  })
  assertMatches(failHtml, [/data-plugin-id="external:broken"/, /is-failed/, /helmx-status-light-failed[\s\S]*?status-dot-error[\s\S]*?Error/])

  const zhHtml = renderCenterHtml({ locale: 'zh-CN', plugins: mockPlugins, primaryTarget: { kind: 'plugins' } })
  assertMatches(zhHtml, [/扩展插件中心/, /内核能力/, /安装插件/, /搜索插件名称、ID、Tool 或 Action…/, /全部/, /应用视图/, /已启用/, /已停用/])
  assert.doesNotMatch(zhHtml, /Plugin Center/)

  const emptyHtml = renderCenterHtml({ locale: 'zh-CN', plugins: [], primaryTarget: { kind: 'plugins' } })
  assertMatches(emptyHtml, [/未找到匹配的插件/, /请尝试调整搜索关键字或切换启用状态筛选。/])
})

test('PluginCenter DOM 交互：搜索过滤、四态筛选药丸、详情抽屉联动/受管技能跳转与 Omnibox 入口', async () => {
  const opened: unknown[] = []
  const store = makeTestStore({
    plugins: mockPlugins,
    skills: mockCoreSkills,
    uiContributions: [
      { pluginId: 'builtin:triggers', surface: 'screen', spec: { id: 'main', label: 'Triggers', client: { module: 'index.tsx', export: 'Triggers' } } },
      { pluginId: 'tools:calculator', surface: 'screen', spec: { id: 'calc', label: 'Calculator', client: { module: 'index.tsx', export: 'Calc' } } },
    ] as HelmxStoreValue['uiContributions'],
    primaryTarget: { kind: 'plugins' },
  })
  spyOpenTarget(store, opened)

  await withStoreRoot(store, e(PluginCenter, { inlineDialog: true }), async ({ host }) => {
    assert.equal(host.querySelectorAll('.plugin-card').length, 5)
    const tabs = [...host.querySelectorAll<HTMLButtonElement>('.tabs-pills [role="tab"]')]
    assert.equal(tabs.length, 4)
    const viewsTab = tabs.find((t) => t.textContent?.includes('With views'))!
    assert.match(viewsTab.textContent ?? '', /2/)
    await actClick(viewsTab)
    assert.deepEqual([...host.querySelectorAll('.plugin-card')].map((el) => el.getAttribute('data-plugin-id')), ['builtin:triggers', 'tools:calculator'])

    await actClick(tabs.find((t) => t.textContent?.includes('Disabled'))!)
    assert.equal(host.querySelectorAll('.plugin-card').length, mockPlugins.filter((p) => !p.enabled).length)
    await actClick(tabs.find((t) => t.textContent?.includes('Enabled'))!)
    assert.equal(host.querySelectorAll('.plugin-card').length, mockPlugins.filter((p) => p.enabled).length)
    await actClick(tabs[0]!)

    await actType(host.querySelector<HTMLInputElement>('.search-box-toolbar input')!, 'workflow')
    const cards = host.querySelectorAll('.plugin-card')
    assert.equal(cards.length, 1)
    assert.equal(cards[0]?.getAttribute('data-plugin-id'), 'builtin:workflow')
    await actClick(cards[0]!, {})
    assert.deepEqual(opened.at(-1), { kind: 'plugins', pluginId: 'builtin:workflow' })

    const drawer = host.querySelector('.helmx-modal')!
    assert.match(drawer.querySelector('.helmx-modal-title')?.textContent ?? '', /工作流引擎/)
    await actClick(drawer.querySelector<HTMLButtonElement>('[data-plugin-managed-skill="workflow-guide"]')!)
    assert.deepEqual(opened.at(-1), { kind: 'skills', skillId: 'workflow-guide' })

    await act(async () => { store.navActions.applyPrimaryTarget({ kind: 'plugins', pluginId: 'builtin:workflow' }) })
    await actClick(host.querySelector('.helmx-modal button[aria-label="Close"]')!, {})
    assert.deepEqual(opened.at(-1), { kind: 'plugins' })
  })

  // Omnibox 打开插件中心
  const omniOpened: unknown[] = []
  let omniClosed = false
  const omniStore = makeTestStore({ activeModal: { kind: 'command-palette' } })
  spyOpenTarget(omniStore, omniOpened)
  await withStoreRoot(omniStore, e(OmniboxModal, { onClose: () => { omniClosed = true } }), async () => {
    await flushMacrotask(0)
    const row = [...document.querySelectorAll<HTMLButtonElement>('[data-idx].nav-item')].find((el) => el.textContent?.includes('Open plugins center'))!
    await actClick(row)
    assert.equal(omniClosed, true)
    assert.deepEqual(omniOpened, [{ kind: 'plugins' }])
  })
})

test('PluginCenter 启停按错误码反馈，列表通知和详情确认各自只出现一次', async () => {
  const active = makePlugin({ id: 'ext-active', name: 'Active', enabled: true })
  const disabled = makePlugin({ id: 'ext-disabled', name: 'Disabled', enabled: false })
  const plugins = [active, disabled]
  const store = makeTestStore({ plugins, primaryTarget: { kind: 'plugins' } })
  const inUse = new ApiClientError('plugin_in_use', 'Plugin has an active resource usage', 409, {
    usages: [{ kind: 'cron_job', id: 'nightly', label: 'Nightly job' }],
  })
  const liveTasks = new ApiClientError('plugin_has_live_tasks', 'Plugin is busy', 409)
  const dependency = new ApiClientError('plugin_dependency_not_enabled', 'Enable the required dependency first', 409)
  let disableError: ApiClientError | undefined = inUse
  const forceFlags: Array<boolean | undefined> = []

  await withApiStubs(pluginsApi, {
    getConfig: async () => ({ values: {}, schema: {} }),
    disable: async (_id, options) => {
      forceFlags.push(options?.force)
      if (disableError) throw disableError
      return plugins
    },
    enable: async () => { throw dependency },
  }, () => withStoreRoot(store, e(PluginCenter, { inlineDialog: true }), async ({ host }) => {
    await actClick(host.querySelector('[data-plugin-id="ext-active"] [role="switch"]')!)
    assert.equal(store.getNotices().length, 1)
    assert.equal(store.getNotices()[0]?.level, 'error')
    assertMatches(store.getNotices()[0]?.body ?? '', [/plugin_in_use/, /Retry from plugin details/])

    disableError = liveTasks
    await actClick(host.querySelector('[data-plugin-id="ext-active"] [role="switch"]')!)
    assert.equal(store.getNotices().length, 2)
    assertMatches(store.getNotices()[1]?.body ?? '', [/plugin_has_live_tasks/, /Wait for them to finish/])

    await actClick(host.querySelector('[data-plugin-id="ext-disabled"] [role="switch"]')!)
    assert.equal(store.getNotices().length, 3)
    assert.equal(store.getNotices()[2]?.body, 'plugin_dependency_not_enabled: Enable the required dependency first')
    await actClick(host.querySelector('[data-plugin-id="ext-disabled"]')!)
    await actClick(buttonByText(host, 'Enable plugin')!)
    assert.equal(store.getNotices().length, 3)
    assert.equal(host.querySelectorAll('.callout-error').length, 1)
    assert.match(host.querySelector('.callout-error')?.textContent ?? '', /Enable the required dependency first/)

    disableError = inUse
    await actClick(host.querySelector('.helmx-modal button[aria-label="Close"]')!)
    await actClick(host.querySelector('[data-plugin-id="ext-active"]')!)
    await actClick(buttonByText(host, 'Disable plugin')!)
    assert.equal(store.getNotices().length, 3)
    assert.ok(host.querySelector('.callout-error') === null)
    assert.match(host.querySelector('.callout-warn')?.textContent ?? '', /Nightly job/)

    disableError = liveTasks
    await actClick(buttonByText(host, 'Force disable')!)
    assert.equal(forceFlags.at(-1), true)
    assert.equal(store.getNotices().length, 3)
    assert.ok(host.querySelector('.callout-warn') === null)
    assert.equal(host.querySelectorAll('.callout-error').length, 1)
    assertMatches(host.querySelector('.callout-error')?.textContent ?? '', [/plugin_has_live_tasks/, /Wait for them to finish/])

    disableError = undefined
    await actClick(buttonByText(host, 'Disable plugin')!)
    assert.ok(host.querySelector('.callout-error') === null)
    const success = store.getNotices().at(-1)
    assert.deepEqual([success?.level, success?.title, success?.body], ['success', 'Disabled Active', undefined])
  }))
})

test.each(['summary first', 'response first'] as const)('PluginCenter 启用失败仅显示一次并保留持久诊断（%s）', async (order) => {
  const plugin = makePlugin({ id: 'ext-broken', enabled: false, status: 'disabled' })
  const message = 'Service startup timed out'
  const summaryFirst = order === 'summary first'
  const code = summaryFirst ? 'plugin_execution_failed' : 'service_start_failed'
  const failure = summaryFirst
    ? new ApiClientError('plugin_enable_failed', `Failed to enable plugin ${plugin.id}: ${message}`, 500)
    : new ApiClientError(code, message, 500)
  const failed = makePlugin({ ...plugin, status: 'failed', error: { code, message, stage: 'enable' } })
  const store = makeTestStore({ plugins: [plugin], primaryTarget: { kind: 'plugins', pluginId: plugin.id } })
  store.updateLive((state) => ({ ...state, seq: 0 }))
  const gate = deferred<PluginSummary[]>()
  const publish = (summary: PluginSummary) => act(async () => {
    store.updateLive((state) => applyEventFrame(state, {
      seq: state.seq + 1, event: { type: 'plugin.changed', plugin: summary, ui: [] },
    }))
  })

  await withApiStubs(pluginsApi, {
    getConfig: async () => ({ values: {}, schema: {} }),
    enable: async () => gate.promise,
  }, () => withStoreRoot(store, e(PluginCenter, { inlineDialog: true }), async ({ host }) => {
    const dialog = () => host.querySelector('.helmx-modal')!
    const assertSingleError = () => {
      assert.equal(dialog().textContent?.split(message).length, 2)
      assert.equal(dialog().querySelectorAll('.callout-error').length, 1)
    }

    await actClick(buttonByText(dialog(), 'Enable plugin'))
    if (summaryFirst) await publish(failed)
    await act(async () => gate.reject(failure))
    assertSingleError()
    if (!summaryFirst) await publish(failed)
    assertSingleError()
    assertMatches(dialog().querySelector('.callout-error')?.textContent ?? '', [/Failure stage:.*enable/, new RegExp(code)])
    assert.equal(store.getNotices().length, 0)

    await publish(plugin)
    assert.equal(dialog().querySelectorAll('.callout-error').length, 0)
    await publish(failed)
    await actClick(dialog().querySelector('button[aria-label="Close"]'))
    await actClick(host.querySelector('[data-plugin-id="ext-broken"]'))
    assertSingleError()
    assert.equal(dialog().querySelector('.plugin-diagnostic-message')?.textContent, message)
  }))
})

test('PluginCenter 降权的内核能力子页与只读抽屉：次级入口/返回、聚合过滤搜索、动作选中/收起/缺失诊断与 zh-CN 零 Emoji', async () => {
  const opened: unknown[] = []
  const store = makeTestStore({ plugins: mockPlugins, actions: mockCoreActions, skills: mockCoreSkills, primaryTarget: { kind: 'plugins' } })
  spyOpenTarget(store, opened)

  await withStoreRoot(store, e(PluginCenter, { inlineDialog: true }), async ({ host }) => {
    // Demotion: the roster has no peer "Core" tab; a secondary toolbar action opens the read-only core sub-page.
    assert.ok(host.querySelector('.segmented-control') === null)
    const coreAction = host.querySelector<HTMLButtonElement>('button[aria-label="Core capabilities"]')!
    assert.ok(coreAction !== null && coreAction.classList.contains('btn-secondary') && !coreAction.classList.contains('btn-primary'))
    await actClick(coreAction)
    assert.deepEqual(opened.at(-1), { kind: 'plugins', tab: 'core' })
    const backAction = host.querySelector<HTMLButtonElement>('button[aria-label="Back to plugins"]')!
    assert.ok(backAction !== null && backAction.classList.contains('btn-ghost'))
    await actClick(backAction)
    assert.deepEqual(opened.at(-1), { kind: 'plugins' })
    assert.ok(host.querySelector('button[aria-label="Back to plugins"]') === null)
    await act(async () => { store.navActions.applyPrimaryTarget({ kind: 'plugins', tab: 'core' }) })

    const owners = () => [...host.querySelectorAll('.core-capability-card')].map((el) => el.getAttribute('data-core-owner'))
    assert.deepEqual(owners(), ['core:conversations', 'core:plugins', 'core:host'])
    assert.doesNotMatch(host.innerHTML, emojiRegex)

    const pills = [...host.querySelectorAll<HTMLButtonElement>('.tabs-pills [role="tab"]')]
    assert.equal(pills.length, 3)
    await actClick(pills.find((p) => p.textContent?.includes('Managed skills'))!)
    assert.deepEqual(owners(), ['core:plugins', 'core:host'])
    await actClick(pills.find((p) => p.textContent?.includes('Actions'))!)
    assert.deepEqual(owners(), ['core:conversations', 'core:plugins'])
    await actClick(pills.find((p) => p.textContent?.includes('All'))!)
    await actType(host.querySelector<HTMLInputElement>('.search-box-toolbar input')!, 'helmx-cli')
    const filtered = [...host.querySelectorAll('.core-capability-card')]
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0]?.getAttribute('data-core-owner'), 'core:host')
    await actClick(filtered[0]!, {})
    assert.deepEqual(opened.at(-1), { kind: 'plugins', tab: 'core', coreOwner: 'core:host' })

    // Action 选中/收起与缺失动作诊断
    await act(async () => { store.navActions.applyPrimaryTarget({ kind: 'plugins', tab: 'core', coreOwner: 'core:conversations' }) })
    const actionBtn = host.querySelector<HTMLButtonElement>('[data-core-action-item="search"] button')!
    await actClick(actionBtn)
    assert.deepEqual(opened.at(-1), { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'search' })
    await actClick(actionBtn)
    assert.deepEqual(opened.at(-1), { kind: 'plugins', tab: 'core', coreOwner: 'core:conversations' })
    await act(async () => { store.navActions.applyPrimaryTarget({ kind: 'plugins', tab: 'core', coreOwner: 'core:conversations', coreAction: 'nonexistent' }) })
    assert.match(host.textContent ?? '', /core:conversations\.nonexistent/)
  })

  // Core 只读抽屉 zh-CN + 技能跳转
  const zhOpened: unknown[] = []
  const zhStore = makeTestStore({
    locale: 'zh-CN', plugins: mockPlugins, actions: mockCoreActions, skills: mockCoreSkills,
    primaryTarget: { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins', coreAction: 'list' },
  })
  spyOpenTarget(zhStore, zhOpened)
  await withStoreRoot(zhStore, e(PluginCenter, { inlineDialog: true }), async ({ host }) => {
    const drawer = host.querySelector('.helmx-modal')!
    assertMatches(drawer.textContent ?? '', [/内核/, /只读/, /core:plugins\.list/, /helmx plugins list/])
    assert.ok(drawer.querySelector('[data-core-action-detail="list"]') && drawer.querySelector('[data-core-managed-skill="plugin-dev"]'))
    assert.doesNotMatch(drawer.innerHTML, emojiRegex)
    await actClick(drawer.querySelector<HTMLButtonElement>('[data-core-open-skill="plugin-dev"]')!)
    assert.deepEqual(zhOpened.at(-1), { kind: 'skills', skillId: 'plugin-dev' })
  })
})

test('PluginCenter(isSplit=true) -> SkillCenter 双向右舞台导航：仅替换 rightTarget 且 Hash 往返一致', async () => {
  const primary = { kind: 'conversation' as const, conversationId: 42 }
  const calls: Array<{ target: unknown; opts: unknown }> = []
  const wrapOpen = (s: HelmxExternalStore, out: Array<{ target: unknown; opts: unknown }>) => {
    const real = s.actions.openTarget
    stubStoreActions(s, { openTarget: (target, opts) => { out.push({ target, opts }); real(target, opts) } })
    return real
  }

  const store = makeTestStore({
    plugins: mockPlugins, actions: mockCoreActions, skills: mockCoreSkills,
    primaryTarget: primary, rightTarget: { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins' },
  })
  const realOpenTarget = wrapOpen(store, calls)
  const assertSplitJump = (skillId: string) => {
    const expectedRight = { kind: 'skills', skillId }
    assert.deepEqual(calls.at(-1), { target: expectedRight, opts: { split: true } })
    const locs = store.zustand.getState().locationTargets
    assert.deepEqual(locs.primaryTarget, primary)
    assert.deepEqual(locs.rightTarget, expectedRight)
    const parsed = parseLocationHash(formatLocationHash({ primaryTarget: locs.primaryTarget, rightFrame: locs.rightTarget, activeModal: null }))
    assert.deepEqual(parsed.primaryTarget, primary)
    assert.deepEqual(parsed.rightFrame, expectedRight)
  }

  await withStoreRoot(store, e(PluginCenter, { isSplit: true, inlineDialog: true }), async ({ host }) => {
    await actClick(host.querySelector<HTMLButtonElement>('[data-core-open-skill="plugin-dev"]')!)
    assertSplitJump('plugin-dev')
    await act(async () => { realOpenTarget({ kind: 'plugins', pluginId: 'builtin:workflow' }, { split: true }) })
    await actClick(host.querySelector<HTMLButtonElement>('[data-plugin-managed-skill="workflow-guide"]')!)
    assertSplitJump('workflow-guide')
  })

  const primaryStore = makeTestStore({
    plugins: mockPlugins, actions: mockCoreActions, skills: mockCoreSkills,
    primaryTarget: { kind: 'plugins', tab: 'core', coreOwner: 'core:plugins' }, rightTarget: null,
  })
  const primaryCalls: Array<{ target: unknown; opts: unknown }> = []
  wrapOpen(primaryStore, primaryCalls)
  await withStoreRoot(primaryStore, e(PluginCenter, { inlineDialog: true }), async ({ host }) => {
    await actClick(host.querySelector<HTMLButtonElement>('[data-core-open-skill="plugin-dev"]')!)
    assert.deepEqual(primaryCalls.at(-1), { target: { kind: 'skills', skillId: 'plugin-dev' }, opts: undefined })
    assert.deepEqual(primaryStore.zustand.getState().locationTargets.primaryTarget, { kind: 'skills', skillId: 'plugin-dev' })
    assert.equal(primaryStore.zustand.getState().locationTargets.rightTarget, null)
  })
})

test('PluginCenter(isSplit=true) 供应商链接经 pluginNav.navigate 留在右侧分屏：只替换 rightTarget，主屏不变', async () => {
  const origRpc = coreRpc.call
  coreRpc.call = (async (action: string, params?: unknown) => {
    if (action === 'plugins.manifest') {
      return { pluginId: (params as { id?: string })?.id, tools: [], actions: [], hooks: [], services: [], providers: [{ id: 'magpie', name: 'Magpie' }], routes: [] }
    }
    throw new Error(`Unexpected rpc: ${action}`)
  }) as typeof coreRpc.call
  try {
    const primary = { kind: 'conversation' as const, conversationId: 42 }
    const store = makeTestStore({ plugins: mockPlugins, primaryTarget: primary, rightTarget: { kind: 'plugins', pluginId: 'builtin:workflow' } })
    await withStoreRoot(store, e(PluginCenter, { isSplit: true, inlineDialog: true }), async ({ host }) => {
      await waitForCondition(() => host.querySelector('.plugin-dialog-provider-link') !== null)
      await actClick(host.querySelector<HTMLButtonElement>('.plugin-dialog-provider-link')!)
      const locs = store.zustand.getState().locationTargets
      assert.deepEqual(locs.primaryTarget, primary)
      assert.deepEqual(locs.rightTarget, { kind: 'models', providerId: 'magpie' })
    })
  } finally { coreRpc.call = origRpc }
})
