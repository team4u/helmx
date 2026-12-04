/**
 * `builtin:triggers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件):
 * - `useTriggersManagerModel`（Probe 挂载）：crons / webhooks doc 解析与加载态、`params.tab` 双向
 *   标签路由、搜索过滤、`trigger=<kind>:<id>` 抽屉路由（closed→open push、open→切换 replace、
 *   stale 深链视为关闭）、立即触发 / 删除动作与通知（删除当前选中项时同步关闭抽屉）、
 *   抽屉消失时丢弃待删确认；
 * - `TriggerCronList` / `TriggerWebhookList`（隔离挂载）：加载 / 空 / 筛选空态、运行健康灯位、
 *   行动作与选中回调、busy 统一禁用；
 * - `TriggerDetailDrawer`（隔离挂载）：cron / webhook 详情、命令与运行记录投影、抽屉速览 / 主屏打开、
 *   页脚动作与错误显式展示；
 * - 模块导出契约：list / drawer 仅导出 PascalCase 组件，model 仅导出 hook（Fast Refresh）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { before, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { ConversationSummary, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import { resolveLocalizedText } from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import type { TriggersManagerModel } from '../../plugins/src/triggers/client/useTriggersManagerModel.ts'
import type { CronJobRow, TriggerDetailSelection, WebhookRow } from '../../plugins/src/triggers/client/models.ts'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import { flushMacrotask } from './helpers/dom-harness.js'

const e = React.createElement
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const TIMEOUT = { timeout: 60_000 } as const

interface ScreenPropsLike {
  pluginId: string
  screenId: string
  isSplit: boolean
  params: Record<string, string>
  setParams: (patch: Record<string, string | undefined>, options?: { push?: boolean }) => void
}

interface Scope {
  readonly params: Record<string, string>
  readonly patches: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }>
  readonly setParams: ScreenPropsLike['setParams']
}

interface SpyCtx extends PluginClientContextType {
  actionCalls: Array<{ actionId: string; input: unknown }>
  notifications: Array<{ message: string; tone: string }>
  drawers: number[]
  screens: string[]
}

interface LoadedModules {
  useTriggersManagerModel: (props: ScreenPropsLike) => TriggersManagerModel
  TriggerCronList: (p: Record<string, unknown>) => React.ReactElement
  TriggerWebhookList: (p: Record<string, unknown>) => React.ReactElement
  TriggerDetailDrawer: (p: Record<string, unknown>) => React.ReactElement
}

let loaded: LoadedModules

const CRONS_DOC = {
  version: 1,
  jobs: [
    { id: 'daily-report', schedule: '0 9 * * *', text: '生成日报', mode: 'isolated', profileId: 'assistant', keepLast: 10, enabled: true, timezone: 'UTC', catchUp: false, lastRunAt: 1_800_000_000_000, nextRunAt: 1_800_086_400_000 },
    { id: 'broken', schedule: '0 * * * *', text: '失败任务', mode: 'isolated', profileId: 'assistant', keepLast: 5, enabled: false, timezone: 'UTC', catchUp: false, lastError: '投递失败：目标会话不存在' },
  ],
}

const WEBHOOKS_DOC = {
  webhooks: [
    { id: 'ci', hasSecret: true, description: 'CI 构建', mode: 'isolated', profileId: 'assistant', keepLast: 10, createdAt: 1_800_000_000_000 },
  ],
}

function makeRun(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Run ${id}`,
    profileId: 'assistant',
    ownedBy: 'helmx',
    tags: ['trigger', 'cron:daily-report'],
    cwd: '/tmp',
    model: 'faux/faux-1',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_800_000_000_000 + id,
    updatedAt: 1_800_000_010_000 + id,
    ...overrides,
  }
}

const SAMPLE_RUNS: ConversationSummary[] = [
  makeRun(901, { title: 'Cron · daily-report · 09:00', status: 'error', lastError: 'upstream 502' }),
  makeRun(902, { title: 'Webhook · ci · 09:05', tags: ['trigger', 'webhook:ci'], status: 'working' }),
]

function makeSpyCtx(options: { failAction?: string } = {}): SpyCtx {
  const actionCalls: Array<{ actionId: string; input: unknown }> = []
  const notifications: Array<{ message: string; tone: string }> = []
  const drawers: number[] = []
  const screens: string[] = []
  const base: PluginClientContextType = {
    pluginId: 'builtin:triggers',
    callAction: async (actionId, input) => {
      actionCalls.push({ actionId, input })
      if (options.failAction === actionId) throw new Error('hub unreachable')
      return {}
    },
    fetchRoute: async () => {
      throw new Error('fetchRoute not used')
    },
    submitInput: async () => {},
    openScreen: (target) => {
      screens.push(target)
    },
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: (id) => {
      drawers.push(id)
    },
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone = 'info') => {
      notifications.push({ message, tone })
    },
    getPluginDoc: async () => undefined,
    getPluginSessionDoc: async () => undefined,
    theme: 'dark',
    locale: 'en',
    translate: (text) => resolveLocalizedText(text, 'en'),
  }
  return Object.assign(base, { actionCalls, notifications, drawers, screens })
}

function makeScope(initial: Record<string, string> = {}): Scope {
  let params = { ...initial }
  const patches: Scope['patches'] = []
  return {
    get params() {
      return { ...params }
    },
    patches,
    setParams: (patch, options) => {
      patches.push({ patch, options })
      const next = { ...params }
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined) delete next[k]
        else next[k] = v
      }
      params = next
    },
  }
}

async function mountModel(
  ctx: PluginClientContextType,
  initialParams: Record<string, string> = {},
): Promise<{
  readonly model: TriggersManagerModel
  readonly scope: Scope
  rerender: () => Promise<void>
  unmount: () => void
}> {
  const scope = makeScope(initialParams)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  let latest!: TriggersManagerModel
  function Probe({ scope }: { scope: Scope }): null {
    latest = loaded.useTriggersManagerModel({
      pluginId: 'builtin:triggers',
      screenId: 'manager',
      isSplit: false,
      params: scope.params,
      setParams: scope.setParams,
    })
    return null
  }
  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope })))
    })
    await act(async () => {
      await flushMacrotask(0)
    })
  }
  await render()
  return {
    get model(): TriggersManagerModel {
      return latest
    },
    scope,
    rerender: render,
    unmount: () => {
      act(() => root.unmount())
      container.remove()
    },
  }
}

async function mountElement(
  ctx: PluginClientContextType,
  element: React.ReactElement,
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(e(PluginClientContext.Provider, { value: ctx }, element))
  })
  await act(async () => {
    await flushMacrotask(0)
  })
  return {
    host,
    unmount: () => {
      act(() => root.unmount())
      host.remove()
    },
  }
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
    await flushMacrotask(0)
  })
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === text)
  assert.ok(found !== undefined, `应存在文案为「${text}」的按钮`)
  return found
}

describe('triggers-manager-model', () => {
  before(async () => {
    mountSharedPluginNamespaces()
    const [modelMod, listMod, drawerMod] = await Promise.all([
      importBuiltinClientModule('builtin:triggers', 'useTriggersManagerModel.ts'),
      importBuiltinClientModule('builtin:triggers', 'list.tsx'),
      importBuiltinClientModule('builtin:triggers', 'drawer.tsx'),
    ])
    assert.deepEqual(Object.keys(modelMod).filter((k) => k !== '__helmxClientCss').sort(), ['useTriggersManagerModel'])
    assert.deepEqual(Object.keys(listMod).filter((k) => k !== '__helmxClientCss').sort(), ['TriggerCronList', 'TriggerWebhookList'])
    assert.deepEqual(Object.keys(drawerMod).filter((k) => k !== '__helmxClientCss').sort(), ['TriggerDetailDrawer'])
    loaded = {
      useTriggersManagerModel: modelMod['useTriggersManagerModel'] as LoadedModules['useTriggersManagerModel'],
      TriggerCronList: listMod['TriggerCronList'] as LoadedModules['TriggerCronList'],
      TriggerWebhookList: listMod['TriggerWebhookList'] as LoadedModules['TriggerWebhookList'],
      TriggerDetailDrawer: drawerMod['TriggerDetailDrawer'] as LoadedModules['TriggerDetailDrawer'],
    }
  }, TIMEOUT)

  test('model: per-doc loading flags, URL-backed tab routing (host params both ways) and search filtering', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, conversations: [] })
    const loading = await mountModel(ctx)
    try {
      assert.equal(loading.model.cronsLoading, true)
      assert.equal(loading.model.webhooksLoading, true)
      assert.equal(loading.model.activeTab, 'cron', 'default tab is cron')
    } finally {
      loading.unmount()
    }

    setBuiltinClientStub({ docs: { crons: CRONS_DOC }, conversations: SAMPLE_RUNS })
    const partial = await mountModel(ctx, { tab: 'webhook' })
    try {
      assert.equal(partial.model.cronsLoading, false)
      assert.equal(partial.model.webhooksLoading, true)
      assert.equal(partial.model.activeTab, 'webhook', 'deep-linked tab is honored on mount')
    } finally {
      partial.unmount()
    }

    setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })
    const mounted = await mountModel(ctx)
    try {
      const m = mounted.model
      assert.deepEqual(m.jobs.map((j) => j.id), ['daily-report', 'broken'])
      assert.deepEqual(m.hooks.map((h) => h.id), ['ci'])
      assert.equal(m.conversations.length, 2)
      assert.equal(m.drawerVisible, false)
      assert.equal(m.selectedCron, undefined)
      assert.equal(m.selectedWebhook, undefined)

      // Tab switch mirrors into params.tab (cron clears the param); URL changes drive the tab back.
      act(() => m.setActiveTab('webhook'))
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { tab: 'webhook' }, options: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.activeTab, 'webhook')
      act(() => mounted.model.setActiveTab('cron'))
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { tab: undefined }, options: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.activeTab, 'cron')
      act(() => mounted.scope.setParams({ tab: 'webhook' }))
      await mounted.rerender()
      assert.equal(mounted.model.activeTab, 'webhook', 'external URL tab change is reconciled')

      act(() => m.setQuery('broken'))
      assert.deepEqual(mounted.model.filteredJobs.map((j) => j.id), ['broken'])
      assert.equal(mounted.model.filteredHooks.length, 0)
      act(() => m.setQuery('CI'))
      assert.equal(mounted.model.filteredJobs.length, 0)
      assert.deepEqual(mounted.model.filteredHooks.map((h) => h.id), ['ci'], 'webhook filter is case-insensitive')
      act(() => m.setQuery('  '))
      assert.equal(mounted.model.filteredJobs.length, 2)
      assert.equal(ctx.actionCalls.length, 0)
    } finally {
      mounted.unmount()
    }
  })

  test('model: selection routing pushes closed→open and replaces open→switch; stale deep links resolve to closed', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })
    const mounted = await mountModel(ctx)
    try {
      act(() => mounted.model.openCron('daily-report'))
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { trigger: 'cron:daily-report' }, options: { push: true } })
      await mounted.rerender()
      assert.equal(mounted.model.drawerVisible, true)
      assert.equal(mounted.model.selectedCron?.id, 'daily-report')
      assert.equal(mounted.model.selectedWebhook, undefined)

      act(() => mounted.model.openWebhook('ci'))
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { trigger: 'webhook:ci' }, options: undefined })
      await mounted.rerender()
      const switched = mounted.model
      assert.equal(switched.selectedWebhook?.id, 'ci')
      assert.equal(switched.selectedCron, undefined)

      act(() => mounted.model.closeDrawer())
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { trigger: undefined }, options: undefined })
      await mounted.rerender()
      assert.equal(mounted.model.drawerVisible, false)
    } finally {
      mounted.unmount()
    }

    const stale = await mountModel(ctx, { trigger: 'cron:missing' })
    try {
      assert.equal(stale.model.drawerVisible, false, 'unknown id with docs loaded renders no drawer')
      // Selecting a real item from a stale deep link still pushes (stale params are treated as closed).
      act(() => stale.model.openCron('broken'))
      assert.deepEqual(stale.scope.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })
    } finally {
      stale.unmount()
    }

    setBuiltinClientStub({ docs: {}, conversations: [] })
    const loading = await mountModel(ctx, { trigger: 'cron:missing' })
    try {
      // Docs still loading: the deep link is preserved (treated as open), so switching is a replace.
      act(() => loading.model.openCron('broken'))
      assert.deepEqual(loading.scope.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: undefined })
    } finally {
      loading.unmount()
    }
  })

  test('model: trigger now / delete run real actions with notices; deleting the selected item closes its drawer; vanished drawer drops staged delete', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })
    const mounted = await mountModel(ctx, { trigger: 'cron:daily-report' })
    const settle = async (run: () => void): Promise<void> => {
      await act(async () => {
        run()
        await flushMacrotask(0)
      })
    }
    try {
      assert.equal(mounted.model.drawerVisible, true)
      await settle(() => mounted.model.triggerNow('daily-report'))
      assert.deepEqual([...ctx.actionCalls], [{ actionId: 'cron_trigger', input: { id: 'daily-report' } }])
      assert.deepEqual([...ctx.notifications], [{ message: 'Triggered cron job "daily-report".', tone: 'info' }])

      // Deleting a non-selected webhook keeps the cron drawer open.
      act(() => mounted.model.requestDelete({ kind: 'webhook', id: 'ci' }))
      assert.deepEqual(mounted.model.pendingDelete, { kind: 'webhook', id: 'ci' })
      const patchesBefore = mounted.scope.patches.length
      await settle(() => mounted.model.confirmDelete())
      assert.equal(mounted.model.pendingDelete, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'webhook_delete', input: { id: 'ci' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Deleted webhook endpoint "ci".')
      assert.equal(mounted.scope.patches.length, patchesBefore, 'drawer untouched when another item is deleted')

      // Deleting the selected cron closes its drawer.
      act(() => mounted.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      await settle(() => mounted.model.confirmDelete())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'cron_delete', input: { id: 'daily-report' } })
      assert.equal(ctx.notifications.at(-1)?.message, 'Deleted cron job "daily-report".')
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { trigger: undefined }, options: undefined })
    } finally {
      mounted.unmount()
    }

    const failing = makeSpyCtx({ failAction: 'cron_trigger' })
    const failingMount = await mountModel(failing)
    try {
      await act(async () => {
        failingMount.model.triggerNow('daily-report')
        await flushMacrotask(0)
      })
      assert.equal(failingMount.model.actions.error, 'cron_trigger failed: hub unreachable')
      assert.deepEqual(failing.notifications, [])
    } finally {
      failingMount.unmount()
    }

    // Staged delete is dropped once the drawer disappears (selection cleared from outside).
    const stale = await mountModel(makeSpyCtx(), { trigger: 'cron:daily-report' })
    try {
      act(() => stale.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      assert.deepEqual(stale.model.pendingDelete, { kind: 'cron', id: 'daily-report' })
      act(() => stale.scope.setParams({ trigger: undefined }))
      await stale.rerender()
      assert.equal(stale.model.drawerVisible, false)
      assert.equal(stale.model.pendingDelete, null)
    } finally {
      stale.unmount()
    }
  })

  test('TriggerCronList / TriggerWebhookList: loading / empty / filter-empty states, run-health lights, row actions and busy gating', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })
    const source = await mountModel(ctx)
    const { jobs, hooks, conversations } = source.model
    source.unmount()

    const loading = await mountElement(ctx, e(loaded.TriggerCronList, {
      loading: true,
      jobs,
      filteredJobs: jobs,
      conversations,
      selectedId: undefined,
      busy: false,
      pendingKey: undefined,
      onTrigger: () => assert.fail('loading'),
      onRequestDelete: () => assert.fail('loading'),
      onOpen: () => assert.fail('loading'),
      onResetQuery: () => assert.fail('loading'),
    }))
    try {
      assert.match(loading.host.textContent ?? '', /Loading cron jobs/)
    } finally {
      loading.unmount()
    }

    const empty = await mountElement(ctx, e(loaded.TriggerWebhookList, {
      loading: false,
      hooks: [],
      filteredHooks: [],
      conversations,
      selectedId: undefined,
      busy: false,
      pendingKey: undefined,
      onRequestDelete: () => assert.fail('empty'),
      onOpen: () => assert.fail('empty'),
      onResetQuery: () => assert.fail('empty state has no reset'),
    }))
    try {
      assert.match(empty.host.textContent ?? '', /No webhook endpoints yet/)
      assert.match(empty.host.textContent ?? '', /Secrets are never shown in docs/)
    } finally {
      empty.unmount()
    }

    let resets = 0
    const filtered = await mountElement(ctx, e(loaded.TriggerCronList, {
      loading: false,
      jobs,
      filteredJobs: [],
      conversations,
      selectedId: undefined,
      busy: false,
      pendingKey: undefined,
      onTrigger: () => assert.fail('no rows'),
      onRequestDelete: () => assert.fail('no rows'),
      onOpen: () => assert.fail('no rows'),
      onResetQuery: () => {
        resets += 1
      },
    }))
    try {
      assert.match(filtered.host.textContent ?? '', /No matching triggers/)
      await click(buttonByText(filtered.host, 'Reset filters'))
      assert.equal(resets, 1)
    } finally {
      filtered.unmount()
    }

    const triggers: string[] = []
    const deletes: string[] = []
    const opens: string[] = []
    const cron = await mountElement(ctx, e(loaded.TriggerCronList, {
      loading: false,
      jobs,
      filteredJobs: jobs,
      conversations,
      selectedId: 'daily-report',
      busy: false,
      pendingKey: undefined,
      onTrigger: (id: string) => triggers.push(id),
      onRequestDelete: (job: CronJobRow) => deletes.push(job.id),
      onOpen: (id: string) => opens.push(id),
      onResetQuery: () => assert.fail('rows present'),
    }))
    try {
      const rows = cron.host.querySelectorAll('[data-trigger-kind="cron"]')
      assert.equal(rows.length, 2)
      assert.ok(cron.host.querySelector('[data-trigger-id="daily-report"].is-selected') !== null)
      const lights = [...cron.host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone'))
      assert.deepEqual(lights, ['failed', 'pending'], 'error run → failed light; disabled job without runs → pending light')
      assert.match(cron.host.textContent ?? '', /投递失败：目标会话不存在/)

      const triggerButtons = [...cron.host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => (b.textContent ?? '').trim() === 'Trigger now')
      assert.equal(triggerButtons.length, 2)
      await click(triggerButtons[0]!)
      assert.deepEqual(triggers, ['daily-report'])

      const deleteButtons = [...cron.host.querySelectorAll<HTMLButtonElement>('button.tg-row-delete-btn')]
      assert.equal(deleteButtons.length, 2)
      await click(deleteButtons[1]!)
      assert.deepEqual(deletes, ['broken'])

      const rowTriggers = cron.host.querySelectorAll<HTMLElement>('.helmx-list-row-trigger')
      assert.equal(rowTriggers.length, 2)
      await click(rowTriggers[1]!)
      assert.deepEqual(opens, ['broken'])
    } finally {
      cron.unmount()
    }

    const busy = await mountElement(ctx, e(loaded.TriggerCronList, {
      loading: false,
      jobs,
      filteredJobs: jobs,
      conversations,
      selectedId: undefined,
      busy: true,
      pendingKey: 'trigger:daily-report',
      onTrigger: () => assert.fail('busy must block trigger'),
      onRequestDelete: () => assert.fail('busy must block delete'),
      onOpen: () => assert.fail('busy must block open'),
      onResetQuery: () => assert.fail('rows present'),
    }))
    try {
      const actions = [...busy.host.querySelectorAll<HTMLButtonElement>('button')].filter(
        (b) => b.classList.contains('tg-row-delete-btn') || (b.textContent ?? '').trim() === 'Trigger now',
      )
      assert.equal(actions.length, 4, 'two trigger-now + two delete buttons')
      for (const control of actions) {
        assert.equal(control.disabled, true)
      }
    } finally {
      busy.unmount()
    }

    const hookDeletes: string[] = []
    const hookOpens: string[] = []
    const hooksMounted = await mountElement(ctx, e(loaded.TriggerWebhookList, {
      loading: false,
      hooks,
      filteredHooks: hooks,
      conversations,
      selectedId: 'ci',
      busy: false,
      pendingKey: undefined,
      onRequestDelete: (hook: WebhookRow) => hookDeletes.push(hook.id),
      onOpen: (id: string) => hookOpens.push(id),
      onResetQuery: () => assert.fail('rows present'),
    }))
    try {
      const rows = hooksMounted.host.querySelectorAll('[data-trigger-kind="webhook"]')
      assert.equal(rows.length, 1)
      assert.ok(hooksMounted.host.querySelector('[data-trigger-id="ci"].is-selected') !== null)
      assert.match(hooksMounted.host.textContent ?? '', /CI 构建/)
      const lights = [...hooksMounted.host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone'))
      assert.deepEqual(lights, ['working'], 'working run → live status light instead of the static webhook icon')
      await click(hooksMounted.host.querySelector('button.tg-row-delete-btn')!)
      assert.deepEqual(hookDeletes, ['ci'])
      await click(hooksMounted.host.querySelector('.helmx-list-row-trigger')!)
      assert.deepEqual(hookOpens, ['ci'])
    } finally {
      hooksMounted.unmount()
    }
  })

  test('TriggerDetailDrawer: cron / webhook details, command + run projection (peek / open), footer actions and explicit error', TIMEOUT, async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })
    const source = await mountModel(ctx)
    const { conversations } = source.model
    const cronJob = source.model.jobs[0]!
    const webhook = source.model.hooks[0]!
    source.unmount()

    const requests: TriggerDetailSelection[] = []
    const triggers: string[] = []
    let closes = 0
    const cronDrawer = await mountElement(ctx, e(loaded.TriggerDetailDrawer, {
      cronJob,
      conversations,
      inline: true,
      busy: false,
      pendingKey: undefined,
      error: 'cron_trigger failed: hub unreachable',
      onTrigger: (id: string) => triggers.push(id),
      onClose: () => {
        closes += 1
      },
      onRequestDelete: (target: TriggerDetailSelection) => requests.push(target),
    }))
    try {
      const drawer = cronDrawer.host.querySelector('[role="dialog"]')
      assert.ok(drawer !== null)
      assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'daily-report')
      assert.match(drawer.textContent ?? '', /Enabled/)
      assert.match(drawer.textContent ?? '', /0 9 \* \* \*/)
      assert.equal(drawer.querySelector('pre')?.textContent, '生成日报')
      assert.match(drawer.textContent ?? '', /cron_trigger failed: hub unreachable/, 'action error is rendered, never swallowed')
      assert.match(drawer.textContent ?? '', /Recent runs \(1\)/)
      assert.match(drawer.textContent ?? '', /upstream 502/)

      const runRow = drawer.querySelector('[data-run-id="901"]')
      assert.ok(runRow !== null)
      await click(drawer.querySelector('.tg-run-open-btn')!)
      assert.deepEqual(ctx.screens, ['conversation:901'])
      await click(runRow.querySelector('.helmx-list-row-trigger')!)
      assert.deepEqual(ctx.drawers, [901])

      await click(buttonByText(drawer, 'Trigger now'))
      assert.deepEqual(triggers, ['daily-report'])
      await click(buttonByText(drawer, 'Delete'))
      assert.deepEqual(requests, [{ kind: 'cron', id: 'daily-report' }])
      await click(drawer.querySelector('button[aria-label="Close"]')!)
      assert.equal(closes, 1)
    } finally {
      cronDrawer.unmount()
    }

    const webhookRequests: TriggerDetailSelection[] = []
    const webhookDrawer = await mountElement(ctx, e(loaded.TriggerDetailDrawer, {
      webhook,
      conversations,
      inline: true,
      busy: true,
      pendingKey: 'webhook-delete:ci',
      error: undefined,
      onTrigger: () => assert.fail('webhook drawer has no trigger action'),
      onClose: () => assert.fail('not closed here'),
      onRequestDelete: (target: TriggerDetailSelection) => webhookRequests.push(target),
    }))
    try {
      const drawer = webhookDrawer.host.querySelector('[role="dialog"]')
      assert.ok(drawer !== null)
      assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'ci')
      assert.match(drawer.textContent ?? '', /Webhook/)
      assert.match(drawer.textContent ?? '', /Configured \(plaintext protected/, 'hasSecret → configured secret state')
      assert.match(drawer.textContent ?? '', /Recent runs \(1\)/)
      assert.match(drawer.textContent ?? '', /Webhook · ci · 09:05/)
      assert.equal(
        [...drawer.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === 'Trigger now'),
        false,
        'webhook drawer has no trigger action',
      )
      assert.equal(buttonByText(drawer, 'Delete').disabled, true, 'busy disables footer actions')
    } finally {
      webhookDrawer.unmount()
    }

    // Dedicated target conversation: shown as its own section instead of the run history.
    const targeted = await mountElement(ctx, e(loaded.TriggerDetailDrawer, {
      cronJob: { ...cronJob, targetConversationId: 901 },
      conversations,
      inline: true,
      busy: false,
      pendingKey: undefined,
      error: undefined,
      onTrigger: () => assert.fail('not triggered'),
      onClose: () => assert.fail('not closed'),
      onRequestDelete: () => assert.fail('not deleted'),
    }))
    try {
      const drawer = targeted.host.querySelector('[role="dialog"]')
      assert.ok(drawer !== null)
      assert.match(drawer.textContent ?? '', /Target conversation/)
      assert.doesNotMatch(drawer.textContent ?? '', /Recent runs/)
    } finally {
      targeted.unmount()
    }
  })
})
