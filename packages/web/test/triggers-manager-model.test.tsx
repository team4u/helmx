/**
 * `builtin:triggers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件):
 * - `useTriggersManagerModel`: doc 加载态、双向 tab 路由、搜索、抽屉路由、立即触发/删除、待删清理；
 * - `TriggerCronList` / `TriggerWebhookList` / `TriggerDetailDrawer`: 状态灯位、回调、busy、错误展示；
 * - 模块导出契约（Fast Refresh）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import { PluginClientContext } from '@helmx/plugin-client'
import type { TriggersManagerModel } from '../../plugins/src/triggers/client/useTriggersManagerModel.ts'
import type { CronJobRow, TriggerDetailSelection, WebhookRow } from '../../plugins/src/triggers/client/models.ts'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import {
  actClick,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  queryByText,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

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
    {
      id: 'daily-report',
      schedule: '0 9 * * *',
      text: '生成日报',
      mode: 'isolated',
      profileId: 'assistant',
      keepLast: 10,
      enabled: true,
      timezone: 'UTC',
      catchUp: false,
      lastRunAt: 1_800_000_000_000,
      nextRunAt: 1_800_086_400_000,
    },
    {
      id: 'broken',
      schedule: '0 * * * *',
      text: '失败任务',
      mode: 'isolated',
      profileId: 'assistant',
      keepLast: 5,
      enabled: false,
      timezone: 'UTC',
      catchUp: false,
      lastError: '投递失败：目标会话不存在',
    },
  ],
}

const WEBHOOKS_DOC = {
  webhooks: [
    {
      id: 'ci',
      hasSecret: true,
      description: 'CI 构建',
      mode: 'isolated',
      profileId: 'assistant',
      keepLast: 10,
      createdAt: 1_800_000_000_000,
    },
  ],
}

const makeRun = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({
    id,
    title: `Run ${id}`,
    ownedBy: 'helmx',
    tags: ['trigger', 'cron:daily-report'],
    cwd: '/tmp',
    model: 'faux/faux-1',
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1_800_000_000_000 + id,
    updatedAt: 1_800_000_010_000 + id,
    ...overrides,
  })

const SAMPLE_RUNS: ConversationSummary[] = [
  makeRun(901, { title: 'Cron · daily-report · 09:00', status: 'error', lastError: 'upstream 502' }),
  makeRun(902, { title: 'Webhook · ci · 09:05', tags: ['trigger', 'webhook:ci'], status: 'working' }),
]

const makeSpyCtx = (failAction?: string) =>
  makeSpyHost({
    pluginId: 'builtin:triggers',
    theme: 'dark',
    callAction: async (actionId) => {
      if (failAction === actionId) throw new Error('hub unreachable')
      return {}
    },
  })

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

async function mountModel(ctx: PluginClientContextType, initialParams: Record<string, string> = {}) {
  const scope = makeScope(initialParams)
  let latest!: TriggersManagerModel
  function Probe({ scope: s }: { scope: Scope }): null {
    latest = loaded.useTriggersManagerModel({
      pluginId: 'builtin:triggers',
      screenId: 'manager',
      isSplit: false,
      params: s.params,
      setParams: s.setParams,
    })
    return null
  }
  const tree = () => e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope }))
  const mounted = await mountDomRoot(tree())
  await flushMacrotask(0)
  return {
    get model() {
      return latest
    },
    scope,
    rerender: async () => {
      await mounted.rerender(tree())
      await flushMacrotask(0)
    },
    unmount: mounted.unmount,
  }
}

const withElement = <T,>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (host: HTMLElement) => T | Promise<T>,
) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => {
    await flushMacrotask(0)
    return fn(host)
  })

const click = async (el: Element | null | undefined) => {
  await actClick(el)
  await flushMacrotask(0)
}

const runAndFlush = async (fn: () => void) => {
  await act(async () => {
    fn()
  })
  await flushMacrotask(0)
}

const stubFull = () =>
  setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })

describe('triggers-manager-model', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [modelMod, listMod, drawerMod] = await Promise.all([
      importBuiltinClientModule('builtin:triggers', 'useTriggersManagerModel.ts'),
      importBuiltinClientModule('builtin:triggers', 'list.tsx'),
      importBuiltinClientModule('builtin:triggers', 'drawer.tsx'),
    ])
    const keys = (m: Record<string, unknown>) => Object.keys(m).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(keys(modelMod), ['useTriggersManagerModel'])
    assert.deepEqual(keys(listMod), ['TriggerCronList', 'TriggerWebhookList'])
    assert.deepEqual(keys(drawerMod), ['TriggerDetailDrawer'])
    loaded = {
      useTriggersManagerModel: modelMod['useTriggersManagerModel'] as LoadedModules['useTriggersManagerModel'],
      TriggerCronList: listMod['TriggerCronList'] as LoadedModules['TriggerCronList'],
      TriggerWebhookList: listMod['TriggerWebhookList'] as LoadedModules['TriggerWebhookList'],
      TriggerDetailDrawer: drawerMod['TriggerDetailDrawer'] as LoadedModules['TriggerDetailDrawer'],
    }
  })

  test('model: per-doc loading flags, URL-backed tab routing (both ways) and search filtering', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, conversations: [] })
    const loading = await mountModel(ctx)
    try {
      assert.equal(loading.model.cronsLoading, true)
      assert.equal(loading.model.webhooksLoading, true)
      assert.equal(loading.model.activeTab, 'cron')
    } finally {
      loading.unmount()
    }

    setBuiltinClientStub({ docs: { crons: CRONS_DOC }, conversations: SAMPLE_RUNS })
    const partial = await mountModel(ctx, { tab: 'webhook' })
    try {
      assert.equal(partial.model.cronsLoading, false)
      assert.equal(partial.model.webhooksLoading, true)
      assert.equal(partial.model.activeTab, 'webhook')
    } finally {
      partial.unmount()
    }

    stubFull()
    const mounted = await mountModel(ctx)
    try {
      const m = mounted.model
      assert.deepEqual(m.jobs.map((j) => j.id), ['daily-report', 'broken'])
      assert.deepEqual(m.hooks.map((h) => h.id), ['ci'])
      assert.equal(m.conversations.length, 2)
      assert.equal(m.drawerVisible, false)
      assert.equal(m.selectedCron, undefined)
      assert.equal(m.selectedWebhook, undefined)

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
      assert.equal(mounted.model.activeTab, 'webhook')

      act(() => m.setQuery('broken'))
      assert.deepEqual(mounted.model.filteredJobs.map((j) => j.id), ['broken'])
      assert.equal(mounted.model.filteredHooks.length, 0)
      act(() => m.setQuery('CI'))
      assert.equal(mounted.model.filteredJobs.length, 0)
      assert.deepEqual(mounted.model.filteredHooks.map((h) => h.id), ['ci'])
      act(() => m.setQuery('  '))
      assert.equal(mounted.model.filteredJobs.length, 2)
      assert.equal(ctx.actionCalls.length, 0)
    } finally {
      mounted.unmount()
    }
  })

  test('model: selection routing push/replace and stale deep link handling', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    const mounted = await mountModel(ctx)
    try {
      act(() => mounted.model.openCron('daily-report'))
      assert.deepEqual(
        mounted.scope.patches.at(-1),
        { patch: { trigger: 'cron:daily-report' }, options: { push: true } },
      )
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
      assert.equal(stale.model.drawerVisible, false)
      act(() => stale.model.openCron('broken'))
      assert.deepEqual(stale.scope.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })
    } finally {
      stale.unmount()
    }

    setBuiltinClientStub({ docs: {}, conversations: [] })
    const loading = await mountModel(ctx, { trigger: 'cron:missing' })
    try {
      act(() => loading.model.openCron('broken'))
      assert.deepEqual(loading.scope.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: undefined })
    } finally {
      loading.unmount()
    }
  })

  test('model: trigger now / delete actions, closing selected drawer & vanished drawer drops staged delete', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    const mounted = await mountModel(ctx, { trigger: 'cron:daily-report' })
    try {
      assert.equal(mounted.model.drawerVisible, true)
      await runAndFlush(() => mounted.model.triggerNow('daily-report'))
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'cron_trigger', input: { id: 'daily-report' } }])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [
        ['Triggered cron job "daily-report".', 'info'],
      ])

      act(() => mounted.model.requestDelete({ kind: 'webhook', id: 'ci' }))
      assert.deepEqual(mounted.model.pendingDelete, { kind: 'webhook', id: 'ci' })
      const patchesBefore = mounted.scope.patches.length
      await runAndFlush(() => mounted.model.confirmDelete())
      assert.equal(mounted.model.pendingDelete, null)
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'webhook_delete', input: { id: 'ci' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Deleted webhook endpoint "ci".')
      assert.equal(mounted.scope.patches.length, patchesBefore)

      act(() => mounted.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      await runAndFlush(() => mounted.model.confirmDelete())
      assert.deepEqual(ctx.actionCalls.at(-1), { actionId: 'cron_delete', input: { id: 'daily-report' } })
      assert.equal(ctx.notifyCalls.at(-1)?.message, 'Deleted cron job "daily-report".')
      assert.deepEqual(mounted.scope.patches.at(-1), { patch: { trigger: undefined }, options: undefined })
    } finally {
      mounted.unmount()
    }

    const failing = makeSpyCtx('cron_trigger')
    const failingMount = await mountModel(failing)
    try {
      await runAndFlush(() => failingMount.model.triggerNow('daily-report'))
      assert.equal(failingMount.model.actions.error, 'cron_trigger failed: hub unreachable')
      assert.deepEqual(failing.notifyCalls, [])
    } finally {
      failingMount.unmount()
    }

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

  test('TriggerCronList / TriggerWebhookList: states, run-health lights, row actions and busy gating', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    const source = await mountModel(ctx)
    const { jobs, hooks, conversations } = source.model
    source.unmount()

    const cronProps = (overrides: Record<string, unknown> = {}) => ({
      loading: false,
      jobs,
      filteredJobs: jobs,
      conversations,
      selectedId: undefined,
      busy: false,
      pendingKey: undefined,
      onTrigger: () => assert.fail('unexpected trigger'),
      onRequestDelete: () => assert.fail('unexpected delete'),
      onOpen: () => assert.fail('unexpected open'),
      onResetQuery: () => assert.fail('unexpected reset'),
      ...overrides,
    })
    const hookProps = (overrides: Record<string, unknown> = {}) => ({
      loading: false,
      hooks,
      filteredHooks: hooks,
      conversations,
      selectedId: undefined,
      busy: false,
      pendingKey: undefined,
      onRequestDelete: () => assert.fail('unexpected delete'),
      onOpen: () => assert.fail('unexpected open'),
      onResetQuery: () => assert.fail('unexpected reset'),
      ...overrides,
    })

    await withElement(ctx, e(loaded.TriggerCronList, cronProps({ loading: true })), (host) => {
      assert.match(host.textContent ?? '', /Loading cron jobs/)
    })

    await withElement(ctx, e(loaded.TriggerWebhookList, hookProps({ hooks: [], filteredHooks: [] })), (host) => {
      assert.match(host.textContent ?? '', /No webhook endpoints yet/)
      assert.match(host.textContent ?? '', /Secrets are never shown in docs/)
    })

    let resets = 0
    await withElement(
      ctx,
      e(loaded.TriggerCronList, cronProps({ filteredJobs: [], onResetQuery: () => { resets += 1 } })),
      async (host) => {
        assert.match(host.textContent ?? '', /No matching triggers/)
        await click(buttonByText(host, /^Reset filters$/))
        assert.equal(resets, 1)
      },
    )

    const triggers: string[] = []
    const deletes: string[] = []
    const opens: string[] = []
    await withElement(
      ctx,
      e(
        loaded.TriggerCronList,
        cronProps({
          selectedId: 'daily-report',
          onTrigger: (id: string) => triggers.push(id),
          onRequestDelete: (job: CronJobRow) => deletes.push(job.id),
          onOpen: (id: string) => opens.push(id),
        }),
      ),
      async (host) => {
        assert.equal(host.querySelectorAll('[data-trigger-kind="cron"]').length, 2)
        assert.ok(host.querySelector('[data-trigger-id="daily-report"].is-selected') !== null)
        assert.deepEqual(
          [...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')),
          ['failed', 'pending'],
        )
        assert.match(host.textContent ?? '', /投递失败：目标会话不存在/)

        const triggerBtns = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(
          (b) => (b.textContent ?? '').trim() === 'Trigger now',
        )
        assert.equal(triggerBtns.length, 2)
        await click(triggerBtns[0])
        assert.deepEqual(triggers, ['daily-report'])

        const deleteBtns = host.querySelectorAll<HTMLButtonElement>('button.tg-row-delete-btn')
        assert.equal(deleteBtns.length, 2)
        await click(deleteBtns[1])
        assert.deepEqual(deletes, ['broken'])

        const rowTriggers = host.querySelectorAll<HTMLElement>('.helmx-list-row-trigger')
        assert.equal(rowTriggers.length, 2)
        await click(rowTriggers[1])
        assert.deepEqual(opens, ['broken'])
      },
    )

    await withElement(
      ctx,
      e(loaded.TriggerCronList, cronProps({ busy: true, pendingKey: 'trigger:daily-report' })),
      (host) => {
        const actions = [...host.querySelectorAll<HTMLButtonElement>('button')].filter(
          (b) => b.classList.contains('tg-row-delete-btn') || (b.textContent ?? '').trim() === 'Trigger now',
        )
        assert.equal(actions.length, 4)
        for (const control of actions) assert.equal(control.disabled, true)
      },
    )

    const hookDeletes: string[] = []
    const hookOpens: string[] = []
    await withElement(
      ctx,
      e(
        loaded.TriggerWebhookList,
        hookProps({
          selectedId: 'ci',
          onRequestDelete: (hook: WebhookRow) => hookDeletes.push(hook.id),
          onOpen: (id: string) => hookOpens.push(id),
        }),
      ),
      async (host) => {
        assert.equal(host.querySelectorAll('[data-trigger-kind="webhook"]').length, 1)
        assert.ok(host.querySelector('[data-trigger-id="ci"].is-selected') !== null)
        assert.match(host.textContent ?? '', /CI 构建/)
        assert.deepEqual(
          [...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')),
          ['working'],
        )
        await click(host.querySelector('button.tg-row-delete-btn'))
        assert.deepEqual(hookDeletes, ['ci'])
        await click(host.querySelector('.helmx-list-row-trigger'))
        assert.deepEqual(hookOpens, ['ci'])
      },
    )
  })

  test('TriggerDetailDrawer: cron / webhook details, run projection, footer actions and error', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    const source = await mountModel(ctx)
    const { conversations } = source.model
    const cronJob = source.model.jobs[0]!
    const webhook = source.model.hooks[0]!
    source.unmount()

    const requests: TriggerDetailSelection[] = []
    const triggers: string[] = []
    let closes = 0
    await withElement(
      ctx,
      e(loaded.TriggerDetailDrawer, {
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
      }),
      async (host) => {
        const drawer = host.querySelector('[role="dialog"]')!
        assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'daily-report')
        for (const re of [
          /Enabled/,
          /0 9 \* \* \*/,
          /cron_trigger failed: hub unreachable/,
          /Recent runs \(1\)/,
          /upstream 502/,
        ]) {
          assert.match(drawer.textContent ?? '', re)
        }
        assert.equal(drawer.querySelector('pre')?.textContent, '生成日报')

        const runRow = drawer.querySelector('[data-run-id="901"]')!
        await click(drawer.querySelector('.tg-run-open-btn'))
        assert.deepEqual(ctx.openScreenCalls.map((c) => c.target), ['conversation:901'])
        await click(runRow.querySelector('.helmx-list-row-trigger'))
        assert.deepEqual(ctx.openConversationDrawerCalls, [901])

        await click(buttonByText(drawer, /^Trigger now$/))
        assert.deepEqual(triggers, ['daily-report'])
        await click(buttonByText(drawer, /^Delete$/))
        assert.deepEqual(requests, [{ kind: 'cron', id: 'daily-report' }])
        await click(drawer.querySelector('button[aria-label="Close"]'))
        assert.equal(closes, 1)
      },
    )

    await withElement(
      ctx,
      e(loaded.TriggerDetailDrawer, {
        webhook,
        conversations,
        inline: true,
        busy: true,
        pendingKey: 'webhook-delete:ci',
        error: undefined,
        onTrigger: () => assert.fail('webhook drawer has no trigger action'),
        onClose: () => assert.fail('not closed here'),
        onRequestDelete: () => assert.fail('busy'),
      }),
      (host) => {
        const drawer = host.querySelector('[role="dialog"]')!
        assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'ci')
        for (const re of [/Webhook/, /Configured \(plaintext protected/, /Recent runs \(1\)/, /Webhook · ci · 09:05/]) {
          assert.match(drawer.textContent ?? '', re)
        }
        assert.equal(queryByText(drawer, /^Trigger now$/, 'button'), null)
        assert.equal(buttonByText(drawer, /^Delete$/).disabled, true)
      },
    )

    await withElement(
      ctx,
      e(loaded.TriggerDetailDrawer, {
        cronJob: { ...cronJob, targetConversationId: 901 },
        conversations,
        inline: true,
        busy: false,
        pendingKey: undefined,
        error: undefined,
        onTrigger: () => assert.fail('not triggered'),
        onClose: () => assert.fail('not closed'),
        onRequestDelete: () => assert.fail('not deleted'),
      }),
      (host) => {
        const drawer = host.querySelector('[role="dialog"]')!
        assert.match(drawer.textContent ?? '', /Target conversation/)
        assert.doesNotMatch(drawer.textContent ?? '', /Recent runs/)
      },
    )
  })
})
