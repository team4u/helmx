/**
 * `builtin:triggers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件).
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
import { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } from './helpers/builtin-clients.js'
import { actClick, buttonByText, ensureHappyDom, flushMacrotask, mustQuery, queryByText, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

interface ScreenPropsLike {
  pluginId: string; screenId: string; isSplit: boolean; params: Record<string, string>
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
    { id: 'daily-report', schedule: '0 9 * * *', text: '生成日报', mode: 'isolated', profileId: 'assistant', keepLast: 10, enabled: true, timezone: 'UTC', catchUp: false, lastRunAt: 1_800_000_000_000, nextRunAt: 1_800_086_400_000 },
    { id: 'broken', schedule: '0 * * * *', text: '失败任务', mode: 'isolated', profileId: 'assistant', keepLast: 5, enabled: false, timezone: 'UTC', catchUp: false, lastError: '投递失败：目标会话不存在' },
  ],
}
const WEBHOOKS_DOC = { webhooks: [{ id: 'ci', hasSecret: true, description: 'CI 构建', mode: 'isolated', profileId: 'assistant', keepLast: 10, createdAt: 1_800_000_000_000 }] }
const makeRun = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Run ${id}`, ownedBy: 'helmx', tags: ['trigger', 'cron:daily-report'], cwd: '/tmp', model: 'faux/faux-1', stateChangeSeq: 1, completionSeq: 1, createdAt: 1_800_000_000_000 + id, updatedAt: 1_800_000_010_000 + id, ...overrides })
const SAMPLE_RUNS: ConversationSummary[] = [
  makeRun(901, { title: 'Cron · daily-report · 09:00', status: 'error', lastError: 'upstream 502' }),
  makeRun(902, { title: 'Webhook · ci · 09:05', tags: ['trigger', 'webhook:ci'], status: 'working' }),
]

const makeSpyCtx = (failAction?: string) =>
  makeSpyHost({ pluginId: 'builtin:triggers', theme: 'dark', callAction: async (id) => { if (failAction === id) throw new Error('hub unreachable'); return {} } })

function makeScope(initial: Record<string, string> = {}): Scope {
  let params = { ...initial }
  const patches: Scope['patches'] = []
  return {
    get params() { return { ...params } },
    patches,
    setParams: (patch, options) => {
      patches.push({ patch, options })
      const next = { ...params }
      for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
      params = next
    },
  }
}

async function withModel<T>(
  ctx: PluginClientContextType,
  fn: (h: { readonly model: TriggersManagerModel; scope: Scope; rerender: () => Promise<void> }) => Promise<T> | T,
  initialParams: Record<string, string> = {},
): Promise<T> {
  const scope = makeScope(initialParams)
  let latest!: TriggersManagerModel
  function Probe({ scope: s }: { scope: Scope }): null {
    latest = loaded.useTriggersManagerModel({ pluginId: 'builtin:triggers', screenId: 'manager', isSplit: false, params: s.params, setParams: s.setParams })
    return null
  }
  const tree = () => e(PluginClientContext.Provider, { value: ctx }, e(Probe, { scope }))
  return withMountedRoot(tree(), async ({ rerender }) => {
    await flushMacrotask(0)
    return fn({ get model() { return latest }, scope, rerender: async () => { await rerender(tree()); await flushMacrotask(0) } })
  })
}

const withElement = <T,>(ctx: PluginClientContextType, element: React.ReactElement, fn: (host: HTMLElement) => T | Promise<T>) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => { await flushMacrotask(0); return fn(host) })
const click = async (el: Element | null | undefined) => { await actClick(el); await flushMacrotask(0) }
const runAndFlush = async (fn: () => void) => { await act(async () => { fn() }); await flushMacrotask(0) }
const stubFull = () => setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })

describe('triggers-manager-model', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [modelMod, listMod, drawerMod] = await Promise.all([
      importBuiltinClientModule('builtin:triggers', 'useTriggersManagerModel.ts'),
      importBuiltinClientModule('builtin:triggers', 'list.tsx'),
      importBuiltinClientModule('builtin:triggers', 'drawer.tsx'),
    ])
    const keys = (m: Record<string, unknown>) => Object.keys(m).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual([keys(modelMod), keys(listMod), keys(drawerMod)], [['useTriggersManagerModel'], ['TriggerCronList', 'TriggerWebhookList'], ['TriggerDetailDrawer']])
    loaded = {
      useTriggersManagerModel: modelMod['useTriggersManagerModel'] as LoadedModules['useTriggersManagerModel'],
      TriggerCronList: listMod['TriggerCronList'] as LoadedModules['TriggerCronList'],
      TriggerWebhookList: listMod['TriggerWebhookList'] as LoadedModules['TriggerWebhookList'],
      TriggerDetailDrawer: drawerMod['TriggerDetailDrawer'] as LoadedModules['TriggerDetailDrawer'],
    }
  })

  test('model: per-doc loading, bidirectional tab routing, search filtering & selection push/replace', async () => {
    const ctx = makeSpyCtx()
    setBuiltinClientStub({ docs: {}, conversations: [] })
    await withModel(ctx, ({ model }) => assert.deepEqual([model.cronsLoading, model.webhooksLoading, model.activeTab], [true, true, 'cron']))

    setBuiltinClientStub({ docs: { crons: CRONS_DOC }, conversations: SAMPLE_RUNS })
    await withModel(ctx, ({ model }) => assert.deepEqual([model.cronsLoading, model.webhooksLoading, model.activeTab], [false, true, 'webhook']), { tab: 'webhook' })

    stubFull()
    await withModel(ctx, async (h) => {
      assert.deepEqual([h.model.jobs.map((j) => j.id), h.model.hooks.map((k) => k.id), h.model.conversations.length, h.model.drawerVisible, h.model.selectedCron, h.model.selectedWebhook], [['daily-report', 'broken'], ['ci'], 2, false, undefined, undefined])

      act(() => h.model.setActiveTab('webhook'))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { tab: 'webhook' }, options: undefined })
      await h.rerender(); assert.equal(h.model.activeTab, 'webhook')
      act(() => h.model.setActiveTab('cron'))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { tab: undefined }, options: undefined })
      await h.rerender(); assert.equal(h.model.activeTab, 'cron')
      act(() => h.scope.setParams({ tab: 'webhook' }))
      await h.rerender(); assert.equal(h.model.activeTab, 'webhook')

      act(() => h.model.setQuery('broken'))
      assert.deepEqual([h.model.filteredJobs.map((j) => j.id), h.model.filteredHooks.length], [['broken'], 0])
      act(() => h.model.setQuery('CI'))
      assert.deepEqual([h.model.filteredJobs.length, h.model.filteredHooks.map((k) => k.id)], [0, ['ci']])
      act(() => h.model.setQuery('  '))
      assert.deepEqual([h.model.filteredJobs.length, ctx.actionCalls.length], [2, 0])

      act(() => h.model.openCron('daily-report'))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { trigger: 'cron:daily-report' }, options: { push: true } })
      await h.rerender()
      assert.deepEqual([h.model.drawerVisible, h.model.selectedCron?.id, h.model.selectedWebhook], [true, 'daily-report', undefined])

      act(() => h.model.openWebhook('ci'))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { trigger: 'webhook:ci' }, options: undefined })
      await h.rerender()
      assert.deepEqual([h.model.selectedWebhook?.id, h.model.selectedCron], ['ci', undefined])

      act(() => h.model.closeDrawer())
      assert.deepEqual(h.scope.patches.at(-1), { patch: { trigger: undefined }, options: undefined })
      await h.rerender(); assert.equal(h.model.drawerVisible, false)
    })

    await withModel(ctx, (h) => {
      assert.equal(h.model.drawerVisible, false)
      act(() => h.model.openCron('broken'))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })
    }, { trigger: 'cron:missing' })

    setBuiltinClientStub({ docs: {}, conversations: [] })
    await withModel(ctx, (h) => {
      act(() => h.model.openCron('broken'))
      assert.deepEqual(h.scope.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: undefined })
    }, { trigger: 'cron:missing' })
  })

  test('model: trigger now / delete actions, failure error, closing selected drawer & vanished drawer drops staged delete', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    await withModel(ctx, async (h) => {
      assert.equal(h.model.drawerVisible, true)
      await runAndFlush(() => h.model.triggerNow('daily-report'))
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'cron_trigger', input: { id: 'daily-report' } }])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [['Triggered cron job "daily-report".', 'info']])

      act(() => h.model.requestDelete({ kind: 'webhook', id: 'ci' }))
      assert.deepEqual(h.model.pendingDelete, { kind: 'webhook', id: 'ci' })
      const patchesBefore = h.scope.patches.length
      await runAndFlush(() => h.model.confirmDelete())
      assert.deepEqual([h.model.pendingDelete, ctx.actionCalls.at(-1), ctx.notifyCalls.at(-1)?.message, h.scope.patches.length], [null, { actionId: 'webhook_delete', input: { id: 'ci' } }, 'Deleted webhook endpoint "ci".', patchesBefore])

      act(() => h.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      await runAndFlush(() => h.model.confirmDelete())
      assert.deepEqual([ctx.actionCalls.at(-1), ctx.notifyCalls.at(-1)?.message, h.scope.patches.at(-1)], [{ actionId: 'cron_delete', input: { id: 'daily-report' } }, 'Deleted cron job "daily-report".', { patch: { trigger: undefined }, options: undefined }])
    }, { trigger: 'cron:daily-report' })

    const failing = makeSpyCtx('cron_trigger')
    await withModel(failing, async (h) => {
      await runAndFlush(() => h.model.triggerNow('daily-report'))
      assert.deepEqual([h.model.actions.error, failing.notifyCalls], ['cron_trigger failed: hub unreachable', []])
    })

    await withModel(makeSpyCtx(), async (h) => {
      act(() => h.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      assert.deepEqual(h.model.pendingDelete, { kind: 'cron', id: 'daily-report' })
      act(() => h.scope.setParams({ trigger: undefined }))
      await h.rerender()
      assert.deepEqual([h.model.drawerVisible, h.model.pendingDelete], [false, null])
    }, { trigger: 'cron:daily-report' })
  })

  test('TriggerCronList / TriggerWebhookList / TriggerDetailDrawer: states, lights, callbacks, busy gating & run projection', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    let source!: TriggersManagerModel
    await withModel(ctx, ({ model }) => { source = model })
    const { jobs, hooks, conversations } = source

    const cronProps = (ov: Record<string, unknown> = {}) => ({
      loading: false, jobs, filteredJobs: jobs, conversations, selectedId: undefined, busy: false, pendingKey: undefined,
      onTrigger: () => assert.fail('unexpected trigger'), onRequestDelete: () => assert.fail('unexpected delete'),
      onOpen: () => assert.fail('unexpected open'), onResetQuery: () => assert.fail('unexpected reset'), ...ov,
    })
    const hookProps = (ov: Record<string, unknown> = {}) => ({
      loading: false, hooks, filteredHooks: hooks, conversations, selectedId: undefined, busy: false, pendingKey: undefined,
      onRequestDelete: () => assert.fail('unexpected delete'), onOpen: () => assert.fail('unexpected open'), onResetQuery: () => assert.fail('unexpected reset'), ...ov,
    })

    await withElement(ctx, e(loaded.TriggerCronList, cronProps({ loading: true })), (host) => assert.match(host.textContent ?? '', /Loading cron jobs/))
    await withElement(ctx, e(loaded.TriggerWebhookList, hookProps({ hooks: [], filteredHooks: [] })), (host) => assert.ok(/No webhook endpoints yet/.test(host.textContent ?? '') && /Secrets are never shown in docs/.test(host.textContent ?? '')))

    let resets = 0
    await withElement(ctx, e(loaded.TriggerCronList, cronProps({ filteredJobs: [], onResetQuery: () => { resets += 1 } })), async (host) => {
      assert.match(host.textContent ?? '', /No matching triggers/)
      await click(buttonByText(host, /^Reset filters$/))
      assert.equal(resets, 1)
    })

    const [triggers, deletes, opens]: [string[], string[], string[]] = [[], [], []]
    await withElement(ctx, e(loaded.TriggerCronList, cronProps({
      selectedId: 'daily-report', onTrigger: (id: string) => triggers.push(id), onRequestDelete: (j: CronJobRow) => deletes.push(j.id), onOpen: (id: string) => opens.push(id),
    })), async (host) => {
      assert.ok(host.querySelectorAll('[data-trigger-kind="cron"]').length === 2 && host.querySelector('[data-trigger-id="daily-report"].is-selected') && /投递失败：目标会话不存在/.test(host.textContent ?? ''))
      assert.deepEqual([...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')), ['failed', 'pending'])
      const triggerBtns = [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => (b.textContent ?? '').trim() === 'Trigger now')
      await click(triggerBtns[0])
      await click(host.querySelectorAll('button.tg-row-delete-btn')[1])
      await click(host.querySelectorAll('.helmx-list-row-trigger')[1])
      assert.deepEqual([triggers, deletes, opens], [['daily-report'], ['broken'], ['broken']])
    })

    await withElement(ctx, e(loaded.TriggerCronList, cronProps({ busy: true, pendingKey: 'trigger:daily-report' })), (host) => {
      const actions = [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.classList.contains('tg-row-delete-btn') || (b.textContent ?? '').trim() === 'Trigger now')
      assert.equal(actions.length, 4)
      for (const c of actions) assert.equal(c.disabled, true)
    })

    const [hookDeletes, hookOpens]: [string[], string[]] = [[], []]
    await withElement(ctx, e(loaded.TriggerWebhookList, hookProps({ selectedId: 'ci', onRequestDelete: (k: WebhookRow) => hookDeletes.push(k.id), onOpen: (id: string) => hookOpens.push(id) })), async (host) => {
      assert.ok(host.querySelectorAll('[data-trigger-kind="webhook"]').length === 1 && host.querySelector('[data-trigger-id="ci"].is-selected') && /CI 构建/.test(host.textContent ?? ''))
      assert.deepEqual([...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')), ['working'])
      await click(host.querySelector('button.tg-row-delete-btn'))
      await click(host.querySelector('.helmx-list-row-trigger'))
      assert.deepEqual([hookDeletes, hookOpens], [['ci'], ['ci']])
    })

    const [requests, dTriggers]: [TriggerDetailSelection[], string[]] = [[], []]
    let closes = 0
    await withElement(ctx, e(loaded.TriggerDetailDrawer, {
      cronJob: jobs[0]!, conversations, inline: true, busy: false, pendingKey: undefined, error: 'cron_trigger failed: hub unreachable',
      onTrigger: (id: string) => dTriggers.push(id), onClose: () => { closes += 1 }, onRequestDelete: (t: TriggerDetailSelection) => requests.push(t),
    }), async (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.ok(drawer.querySelector('.primary-drawer-title')?.textContent === 'daily-report' && drawer.querySelector('pre')?.textContent === '生成日报')
      for (const re of [/Enabled/, /0 9 \* \* \*/, /cron_trigger failed: hub unreachable/, /Recent runs \(1\)/, /upstream 502/]) assert.match(drawer.textContent ?? '', re)
      await click(drawer.querySelector('.tg-run-open-btn'))
      assert.deepEqual(ctx.openScreenCalls.map((c) => c.target), ['conversation:901'])
      await click(mustQuery(drawer, '[data-run-id="901"] .helmx-list-row-trigger'))
      assert.deepEqual(ctx.openConversationDrawerCalls, [901])
      await click(buttonByText(drawer, /^Trigger now$/))
      await click(buttonByText(drawer, /^Delete$/))
      await click(drawer.querySelector('button[aria-label="Close"]'))
      assert.deepEqual([dTriggers, requests, closes], [['daily-report'], [{ kind: 'cron', id: 'daily-report' }], 1])
    })

    await withElement(ctx, e(loaded.TriggerDetailDrawer, {
      webhook: hooks[0]!, conversations, inline: true, busy: true, pendingKey: 'webhook-delete:ci', error: undefined,
      onTrigger: () => assert.fail('no trigger'), onClose: () => assert.fail('no close'), onRequestDelete: () => assert.fail('busy'),
    }), (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.equal(drawer.querySelector('.primary-drawer-title')?.textContent, 'ci')
      for (const re of [/Webhook/, /Configured \(plaintext protected/, /Recent runs \(1\)/, /Webhook · ci · 09:05/]) assert.match(drawer.textContent ?? '', re)
      assert.ok(queryByText(drawer, /^Trigger now$/, 'button') === null && buttonByText(drawer, /^Delete$/).disabled)
    })

    await withElement(ctx, e(loaded.TriggerDetailDrawer, {
      cronJob: { ...jobs[0]!, targetConversationId: 901 }, conversations, inline: true, busy: false, pendingKey: undefined, error: undefined,
      onTrigger: () => assert.fail('no trigger'), onClose: () => assert.fail('no close'), onRequestDelete: () => assert.fail('no delete'),
    }), (host) => {
      const t = mustQuery(host, '[role="dialog"]').textContent ?? ''
      assert.ok(/Target conversation/.test(t) && !/Recent runs/.test(t))
    })
  })
})
