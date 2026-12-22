/**
 * `builtin:triggers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { TriggersManagerModel, TriggersManagerScreenProps } from '../../plugins/src/triggers/client/useTriggersManagerModel.ts'
import type { TriggerDetailSelection } from '../../plugins/src/triggers/client/models.ts'
import {
  clickBuiltinControl as click, createBuiltinModelHarness, importBuiltinClientModule, mountSharedPluginNamespaces,
  runBuiltinAction as runAndFlush, setBuiltinClientStub, withBuiltinContext as withElement,
} from './helpers/builtin-clients.js'
import { buttonByText, ensureHappyDom, mustQuery, queryByText } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

interface LoadedModules {
  useTriggersManagerModel: (props: TriggersManagerScreenProps) => TriggersManagerModel
  TriggerRoster: (p: Record<string, unknown>) => React.ReactElement
  TriggerDetailDialog: (p: Record<string, unknown>) => React.ReactElement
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

const withModel = createBuiltinModelHarness('manager', (props) => loaded.useTriggersManagerModel(props))
const stubFull = () => setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })

describe('triggers-manager-model', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [modelMod, listMod, drawerMod] = await Promise.all([
      importBuiltinClientModule('builtin:triggers', 'useTriggersManagerModel.ts'),
      importBuiltinClientModule('builtin:triggers', 'list.tsx'),
      importBuiltinClientModule('builtin:triggers', 'detail-dialog.tsx'),
    ])
    const keys = (m: Record<string, unknown>) => Object.keys(m).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual([keys(modelMod), keys(listMod), keys(drawerMod)], [['useTriggersManagerModel'], ['TriggerRoster'], ['TriggerDetailDialog']])
    loaded = {
      useTriggersManagerModel: modelMod['useTriggersManagerModel'] as LoadedModules['useTriggersManagerModel'],
      TriggerRoster: listMod['TriggerRoster'] as LoadedModules['TriggerRoster'],
      TriggerDetailDialog: drawerMod['TriggerDetailDialog'] as LoadedModules['TriggerDetailDialog'],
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
      assert.deepEqual([h.model.jobs.map((j) => j.id), h.model.hooks.map((k) => k.id), h.model.conversations.length, h.model.dialogVisible, h.model.selectedCron, h.model.selectedWebhook], [['daily-report', 'broken'], ['ci'], 2, false, undefined, undefined])

      act(() => h.model.setActiveTab('webhook'))
      assert.deepEqual(h.patches.at(-1), { patch: { tab: 'webhook' }, options: undefined })
      assert.equal(h.model.activeTab, 'webhook')
      act(() => h.model.setActiveTab('cron'))
      assert.deepEqual(h.patches.at(-1), { patch: { tab: undefined }, options: undefined })
      assert.equal(h.model.activeTab, 'cron')
      h.setParams({ tab: 'webhook' })
      assert.equal(h.model.activeTab, 'webhook')
      h.setParams({})
      assert.equal(h.model.activeTab, 'cron')

      act(() => h.model.setQuery('broken'))
      assert.deepEqual([h.model.filteredJobs.map((j) => j.id), h.model.filteredHooks.length], [['broken'], 0])
      act(() => h.model.setQuery('CI'))
      assert.deepEqual([h.model.filteredJobs.length, h.model.filteredHooks.map((k) => k.id)], [0, ['ci']])
      act(() => h.model.setQuery('  '))
      assert.deepEqual([h.model.filteredJobs.length, ctx.actionCalls.length], [2, 0])

      act(() => h.model.openTrigger({ kind: 'cron', id: 'daily-report' }))
      assert.deepEqual(h.patches.at(-1), { patch: { trigger: 'cron:daily-report' }, options: { push: true } })
      assert.deepEqual([h.model.dialogVisible, h.model.selectedCron?.id, h.model.selectedWebhook], [true, 'daily-report', undefined])

      act(() => h.model.openTrigger({ kind: 'webhook', id: 'ci' }))
      assert.deepEqual(h.patches.at(-1), { patch: { trigger: 'webhook:ci' }, options: undefined })
      assert.deepEqual([h.model.selectedWebhook?.id, h.model.selectedCron], ['ci', undefined])

      act(() => h.model.closeDialog())
      assert.deepEqual(h.patches.at(-1), { patch: { trigger: undefined }, options: undefined })
      assert.equal(h.model.dialogVisible, false)
    })

    await withModel(ctx, (h) => {
      assert.equal(h.model.dialogVisible, false)
      act(() => h.model.openTrigger({ kind: 'cron', id: 'broken' }))
      assert.deepEqual(h.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })
    }, { trigger: 'cron:missing' })

    setBuiltinClientStub({ docs: {}, conversations: [] })
    await withModel(ctx, (h) => {
      act(() => h.model.openTrigger({ kind: 'cron', id: 'broken' }))
      assert.deepEqual(h.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: undefined })
    }, { trigger: 'cron:missing' })
  })

  test('model: trigger now / delete actions, failure error, closing selected drawer & vanished drawer drops staged delete', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    await withModel(ctx, async (h) => {
      assert.equal(h.model.dialogVisible, true)
      await runAndFlush(() => h.model.triggerNow('daily-report'))
      assert.deepEqual(ctx.actionCalls, [{ actionId: 'cron_trigger', input: { id: 'daily-report' } }])
      assert.deepEqual(ctx.notifyCalls.map((n) => [n.message, n.tone ?? 'info']), [['Trigger submitted for cron job "daily-report".', 'info']])

      act(() => h.model.requestDelete({ kind: 'webhook', id: 'ci' }))
      assert.deepEqual(h.model.pendingDelete, { kind: 'webhook', id: 'ci' })
      const patchesBefore = h.patches.length
      await runAndFlush(() => h.model.confirmDelete())
      assert.deepEqual([h.model.pendingDelete, ctx.actionCalls.at(-1), ctx.notifyCalls.at(-1)?.message, h.patches.length], [null, { actionId: 'webhook_delete', input: { id: 'ci' } }, 'Deleted webhook endpoint "ci".', patchesBefore])

      act(() => h.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      await runAndFlush(() => h.model.confirmDelete())
      assert.deepEqual([ctx.actionCalls.at(-1), ctx.notifyCalls.at(-1)?.message, h.patches.at(-1)], [{ actionId: 'cron_delete', input: { id: 'daily-report' } }, 'Deleted cron job "daily-report".', { patch: { trigger: undefined }, options: undefined }])
    }, { trigger: 'cron:daily-report' })

    const failing = makeSpyCtx('cron_trigger')
    await withModel(failing, async (h) => {
      await runAndFlush(() => h.model.triggerNow('daily-report'))
      assert.deepEqual([h.model.actions.error, failing.notifyCalls], ['cron_trigger failed: hub unreachable', []])
    })

    await withModel(makeSpyCtx(), async (h) => {
      act(() => h.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      assert.deepEqual(h.model.pendingDelete, { kind: 'cron', id: 'daily-report' })
      h.setParams({})
      assert.deepEqual([h.model.dialogVisible, h.model.pendingDelete], [false, null])
    }, { trigger: 'cron:daily-report' })
  })

  test('TriggerRoster / TriggerDetailDialog: states, lights, callbacks, busy gating & run projection', async () => {
    const ctx = makeSpyCtx()
    stubFull()
    let source!: TriggersManagerModel
    await withModel(ctx, ({ model }) => { source = model })
    const { jobs, hooks, conversations, runs } = source
    const rosterProps = (kind: TriggerDetailSelection['kind'], overrides: Record<string, unknown> = {}) => ({
      kind, loading: false, hasItems: true, runs, selectedId: undefined, busy: false, pendingKey: undefined,
      rows: kind === 'cron' ? jobs.map((job) => ({ kind, job })) : hooks.map((hook) => ({ kind, hook })),
      onTrigger: () => assert.fail('unexpected trigger'), onRequestDelete: () => assert.fail('unexpected delete'),
      onOpen: () => assert.fail('unexpected open'), onResetQuery: () => assert.fail('unexpected reset'), ...overrides,
    })

    for (const [kind, props, messages] of [
      ['cron', { loading: true }, [/Loading cron jobs/]],
      ['webhook', { hasItems: false, rows: [] }, [/No webhook endpoints yet/, /Secrets are never shown in docs/]],
    ] as const) {
      await withElement(ctx, e(loaded.TriggerRoster, rosterProps(kind, props)), (host) => {
        for (const message of messages) assert.match(host.textContent ?? '', message)
      })
    }

    let resets = 0
    await withElement(ctx, e(loaded.TriggerRoster, rosterProps('cron', { rows: [], onResetQuery: () => { resets += 1 } })), async (host) => {
      assert.match(host.textContent ?? '', /No matching triggers/)
      await click(buttonByText(host, /^Reset filters$/))
      assert.equal(resets, 1)
    })

    const [triggers, deletes, opens]: [string[], string[], string[]] = [[], [], []]
    await withElement(ctx, e(loaded.TriggerRoster, rosterProps('cron', {
      selectedId: 'daily-report', onTrigger: (id: string) => triggers.push(id), onRequestDelete: (target: TriggerDetailSelection) => deletes.push(target.id), onOpen: (target: TriggerDetailSelection) => opens.push(target.id),
    })), async (host) => {
      assert.ok(host.querySelectorAll('[data-trigger-kind="cron"]').length === 2 && host.querySelector('[data-trigger-id="daily-report"].is-selected') && /投递失败：目标会话不存在/.test(host.textContent ?? ''))
      assert.deepEqual([...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')), ['failed', 'pending'])
      const triggerBtns = [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => (b.textContent ?? '').trim() === 'Trigger now')
      await click(triggerBtns[0])
      await click(host.querySelectorAll('button.tg-row-delete-btn')[1])
      await click(host.querySelectorAll('.helmx-list-row-trigger')[1])
      assert.deepEqual([triggers, deletes, opens], [['daily-report'], ['broken'], ['broken']])
    })

    await withElement(ctx, e(loaded.TriggerRoster, rosterProps('cron', { busy: true, pendingKey: 'trigger:daily-report' })), (host) => {
      const actions = [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.classList.contains('tg-row-delete-btn') || (b.textContent ?? '').trim() === 'Trigger now')
      assert.equal(actions.length, 4)
      for (const c of actions) assert.equal(c.disabled, true)
    })

    const [hookDeletes, hookOpens]: [string[], string[]] = [[], []]
    await withElement(ctx, e(loaded.TriggerRoster, rosterProps('webhook', { selectedId: 'ci', onRequestDelete: (target: TriggerDetailSelection) => hookDeletes.push(target.id), onOpen: (target: TriggerDetailSelection) => hookOpens.push(target.id) })), async (host) => {
      assert.ok(host.querySelectorAll('[data-trigger-kind="webhook"]').length === 1 && host.querySelector('[data-trigger-id="ci"].is-selected') && /CI 构建/.test(host.textContent ?? ''))
      assert.deepEqual([...host.querySelectorAll('.helmx-status-light')].map((el) => el.getAttribute('data-tone')), ['working'])
      await click(host.querySelector('button.tg-row-delete-btn'))
      await click(host.querySelector('.helmx-list-row-trigger'))
      assert.deepEqual([hookDeletes, hookOpens], [['ci'], ['ci']])
    })

    const [requests, dTriggers]: [TriggerDetailSelection[], string[]] = [[], []]
    let closes = 0
    await withElement(ctx, e(loaded.TriggerDetailDialog, {
      cronJob: jobs[0]!, conversations, runs: runs.get('cron:daily-report'), inline: true, busy: false, pendingKey: undefined, error: 'cron_trigger failed: hub unreachable',
      onTrigger: (id: string) => dTriggers.push(id), onClose: () => { closes += 1 }, onRequestDelete: (t: TriggerDetailSelection) => requests.push(t),
    }), async (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.ok(drawer.querySelector('.helmx-modal-title')?.textContent === 'daily-report' && drawer.querySelector('pre')?.textContent === '生成日报')
      for (const re of [/Enabled/, /0 9 \* \* \*/, /cron_trigger failed: hub unreachable/, /Recent runs \(1\)/, /upstream 502/]) assert.match(drawer.textContent ?? '', re)
      await click(drawer.querySelector('.tg-run-open-btn'))
      assert.deepEqual(ctx.openScreenCalls.map((c) => c.target), ['conversation:901'])
      await click(mustQuery(drawer, '[data-run-id="901"] .helmx-list-row-trigger'))
      assert.deepEqual(ctx.openConversationInSplitCalls, [901])
      await click(buttonByText(drawer, /^Trigger now$/))
      await click(buttonByText(drawer, /^Delete$/))
      await click(drawer.querySelector('button[aria-label="Close"]'))
      assert.deepEqual([dTriggers, requests, closes], [['daily-report'], [{ kind: 'cron', id: 'daily-report' }], 1])
    })

    await withElement(ctx, e(loaded.TriggerDetailDialog, {
      webhook: hooks[0]!, conversations, runs: runs.get('webhook:ci'), inline: true, busy: true, pendingKey: 'webhook-delete:ci', error: undefined,
      onTrigger: () => assert.fail('no trigger'), onClose: () => assert.fail('no close'), onRequestDelete: () => assert.fail('busy'),
    }), (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.equal(drawer.querySelector('.helmx-modal-title')?.textContent, 'ci')
      for (const re of [/Webhook/, /Configured \(plaintext protected/, /Recent runs \(1\)/, /Webhook · ci · 09:05/]) assert.match(drawer.textContent ?? '', re)
      assert.ok(queryByText(drawer, /^Trigger now$/, 'button') === null && buttonByText(drawer, /^Delete$/).disabled)
    })

    await withElement(ctx, e(loaded.TriggerDetailDialog, {
      cronJob: { ...jobs[0]!, targetConversationId: 901 }, conversations, inline: true, busy: false, pendingKey: undefined, error: undefined,
      onTrigger: () => assert.fail('no trigger'), onClose: () => assert.fail('no close'), onRequestDelete: () => assert.fail('no delete'),
    }), (host) => {
      const t = mustQuery(host, '[role="dialog"]').textContent ?? ''
      assert.ok(/Target conversation/.test(t) && !/Recent runs/.test(t))
    })
  })
})
