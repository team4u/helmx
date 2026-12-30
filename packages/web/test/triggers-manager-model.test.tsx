/**
 * `builtin:triggers` manager split modules (真实编译产物 + 共享宿主 SDK + DOM 事件).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { deferred } from '@helmx/test-kit'
import { ConversationPreviewContext } from '@helmx/plugin-client'
import type { TriggersManagerModel, TriggersManagerScreenProps } from '../../plugins/src/triggers/client/useTriggersManagerModel.ts'
import type { TriggerDetailSelection } from '../../plugins/src/triggers/client/models.ts'
import {
  clickBuiltinControl as click, createBuiltinModelHarness, loadBuiltinExports,
  createBuiltinHostHarness, runBuiltinAction as runAndFlush, withBuiltinContext as withElement,
} from './helpers/builtin-clients.js'
import { buttonByText, ensureHappyDom, mustQuery, queryByText } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost } from './helpers/fixtures.js'
import { jsonOk, withFetchJson } from './helpers/fetch-stub.js'

import { CRONS_DOC, WEBHOOKS_DOC } from './helpers/triggers-fixture.js'

const e = React.createElement
ensureHappyDom()

const loaded = await loadBuiltinExports<{
  useTriggersManagerModel: (props: TriggersManagerScreenProps) => TriggersManagerModel
  TriggerRoster: (p: Record<string, unknown>) => React.ReactElement
  TriggerDetailDialog: (p: Record<string, unknown>) => React.ReactElement
}>('builtin:triggers', {
  useTriggersManagerModel: 'useTriggersManagerModel.ts',
  TriggerRoster: 'list.tsx',
  TriggerDetailDialog: 'detail-dialog.tsx',
}, true)

const makeRun = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Run ${id}`, ownedBy: 'helmx', tags: ['trigger', 'cron:daily-report'], cwd: '/tmp', model: 'faux/faux-1', stateChangeSeq: 1, completionSeq: 1, createdAt: 1_800_000_000_000 + id, updatedAt: 1_800_000_010_000 + id, ...overrides })
const SAMPLE_RUNS: ConversationSummary[] = [
  makeRun(901, { title: 'Cron · daily-report · 09:00', status: 'error', lastError: 'upstream 502' }),
  makeRun(902, { title: 'Webhook · ci · 09:05', tags: ['trigger', 'webhook:ci'], status: 'working' }),
]

const makeSpyCtx = (failAction?: string) =>
  makeSpyHost({ pluginId: 'builtin:triggers', theme: 'dark', callAction: async (id, input, options) => {
    if (failAction === id) throw new Error('hub unreachable')
    if (id === 'cron_list') return CRONS_DOC
    if (id === 'webhook_list') return WEBHOOKS_DOC
    if (id === 'run_summaries') return { summaries: SAMPLE_RUNS.map(run => ({ tag: run.tags[1], latest: run, alerting: run.status })) }
    if (options?.pluginId === 'core:conversations' && id === 'list') {
      return { conversations: SAMPLE_RUNS.filter(run => run.tags.includes((input as { tag: string }).tag)) }
    }
    return {}
  } })

const withModel = createBuiltinModelHarness('manager', (props) => loaded.useTriggersManagerModel(props))
const sample = { docs: { crons_revision: 0, webhooks_revision: 0 }, conversations: [] }

describe('triggers-manager-model', () => {
  test('model: per-doc loading, bidirectional tab routing, search filtering & selection push/replace', async () => {
    const ctx = makeSpyCtx()
    await withModel({ docs: {}, conversations: [] }, ctx, ({ model }) => assert.deepEqual([model.crons.status, model.webhooks.status, model.activeTab], ['loading', 'loading', 'cron']))

    await withModel({ docs: { crons_revision: 0 }, conversations: SAMPLE_RUNS }, ctx, ({ model }) => assert.deepEqual([model.crons.status, model.webhooks.status, model.activeTab], ['ready', 'loading', 'webhook']), { tab: 'webhook' })

    await withModel(sample, ctx, async (h) => {
      assert.deepEqual([h.model.jobs.map((j) => j.id), h.model.hooks.map((k) => k.id), h.model.summaries.size, h.model.dialogVisible, h.model.selectedCron, h.model.selectedWebhook], [['daily-report', 'broken'], ['ci'], 2, false, undefined, undefined])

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
      assert.equal(h.model.filteredJobs.length, 2)
      assert.deepEqual(ctx.actionCalls.map(call => call.actionId), ['cron_list', 'run_summaries', 'cron_list', 'webhook_list', 'run_summaries'])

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

    await withModel(sample, ctx, (h) => {
      assert.equal(h.model.dialogVisible, false)
      act(() => h.model.openTrigger({ kind: 'cron', id: 'broken' }))
      assert.deepEqual(h.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })
    }, { trigger: 'cron:missing' })

    await withModel({ docs: {}, conversations: [] }, ctx, (h) => {
      act(() => h.model.openTrigger({ kind: 'cron', id: 'broken' }))
      assert.deepEqual(h.patches.at(-1), { patch: { trigger: 'cron:broken' }, options: undefined })
    }, { trigger: 'cron:missing' })
  })

  test('model: trigger now / delete actions, failure error, closing selected drawer & vanished drawer drops staged delete', async () => {
    const ctx = makeSpyCtx()
    await withModel(sample, ctx, async (h) => {
      assert.equal(h.model.dialogVisible, true)
      await runAndFlush(() => h.model.triggerNow('daily-report'))
      assert.deepEqual(ctx.actionCalls.filter(call => !['run_summaries', 'cron_list', 'webhook_list'].includes(call.actionId)), [{ actionId: 'cron_trigger', input: { id: 'daily-report' } }])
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
    await withModel(sample, failing, async (h) => {
      await runAndFlush(() => h.model.triggerNow('daily-report'))
      assert.deepEqual([h.model.actions.error, failing.notifyCalls], ['cron_trigger failed: hub unreachable', []])
    })

    await withModel(sample, makeSpyCtx(), async (h) => {
      act(() => h.model.requestDelete({ kind: 'cron', id: 'daily-report' }))
      assert.deepEqual(h.model.pendingDelete, { kind: 'cron', id: 'daily-report' })
      h.setParams({})
      assert.deepEqual([h.model.dialogVisible, h.model.pendingDelete], [false, null])
    }, { trigger: 'cron:daily-report' })
  })

  test('TriggerRoster / TriggerDetailDialog: states, lights, callbacks, busy gating & run projection', async () => {
    const ctx = makeSpyCtx()
    let source!: TriggersManagerModel
    await withModel(sample, ctx, ({ model }) => { source = model })
    const { jobs, hooks, summaries } = source
    const rosterProps = (kind: TriggerDetailSelection['kind'], overrides: Record<string, unknown> = {}) => ({
      kind, loading: false, hasItems: true, summaries, summariesReady: true, selectedId: undefined, busy: false, pendingKey: undefined,
      rows: kind === 'cron' ? jobs : hooks,
      onTrigger: () => assert.fail('unexpected trigger'), onRequestDelete: () => assert.fail('unexpected delete'),
      onOpen: () => assert.fail('unexpected open'), onResetQuery: () => assert.fail('unexpected reset'), ...overrides,
    })

    for (const [kind, props, messages] of [
      ['cron', { loading: true }, [/Loading cron jobs/]],
      ['webhook', { hasItems: false, rows: [] }, [/No webhook endpoints yet/]],
    ] as const) {
      await withElement(sample, ctx, e(loaded.TriggerRoster, rosterProps(kind, props)), (host) => {
        for (const message of messages) assert.match(host.textContent ?? '', message)
      })
    }

    let resets = 0
    await withElement(sample, ctx, e(loaded.TriggerRoster, rosterProps('cron', { rows: [], onResetQuery: () => { resets += 1 } })), async (host) => {
      assert.match(host.textContent ?? '', /No matching triggers/)
      await click(buttonByText(host, /^Reset filters$/))
      assert.equal(resets, 1)
    })

    for (const [kind, selectedId, actionId, count, content, lights] of [
      ['cron', 'daily-report', 'broken', 2, /投递失败：目标会话不存在/, ['failed', 'pending']],
      ['webhook', 'ci', 'ci', 1, /CI 构建/, ['working']],
    ] as const) {
      const triggers: string[] = [], deletes: TriggerDetailSelection[] = [], opens: TriggerDetailSelection[] = []
      const props = rosterProps(kind, {
        selectedId, onTrigger: (id: string) => triggers.push(id),
        onRequestDelete: (target: TriggerDetailSelection) => deletes.push(target),
        onOpen: (target: TriggerDetailSelection) => opens.push(target),
      })
      await withElement(sample, ctx, e(loaded.TriggerRoster, props), async host => {
        assert.equal(host.querySelectorAll(`[data-trigger-kind="${kind}"]`).length, count)
        assert.ok(host.querySelector(`[data-trigger-id="${selectedId}"].is-selected`))
        assert.match(host.textContent ?? '', content)
        assert.deepEqual([...host.querySelectorAll('.helmx-status-light')].map(el => el.getAttribute('data-tone')), lights)
        if (kind === 'cron') await click(buttonByText(host, /^Trigger now$/))
        else assert.ok(!queryByText(host, /^Trigger now$/, 'button'))
        await click(host.querySelectorAll('button.tg-row-delete-btn')[count - 1])
        await click(host.querySelectorAll('.helmx-list-row-trigger')[count - 1])
        assert.deepEqual(triggers, kind === 'cron' ? [selectedId] : [])
        for (const calls of [deletes, opens]) assert.deepEqual(calls, [{ kind, id: actionId }])
      })
    }

    await withElement(sample, ctx, e(loaded.TriggerRoster, rosterProps('cron', { busy: true, pendingKey: 'trigger:daily-report' })), (host) => {
      const actions = [...host.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.classList.contains('tg-row-delete-btn') || (b.textContent ?? '').trim() === 'Trigger now')
      assert.equal(actions.length, 4)
      for (const c of actions) assert.equal(c.disabled, true)
    })

    const [requests, dTriggers]: [TriggerDetailSelection[], string[]] = [[], []]
    let closes = 0
    const previews: number[] = []
    const dialog = e(loaded.TriggerDetailDialog, {
      cronJob: jobs[0]!, inline: true, busy: false, pendingKey: undefined, error: 'cron_trigger failed: hub unreachable',
      onTrigger: (id: string) => dTriggers.push(id), onClose: () => { closes += 1 }, onRequestDelete: (t: TriggerDetailSelection) => requests.push(t),
    })
    await withElement(sample, ctx, <ConversationPreviewContext.Provider value={{ open: id => previews.push(id) }}>{dialog}</ConversationPreviewContext.Provider>, async (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.ok(drawer.querySelector('.helmx-modal-title')?.textContent === 'daily-report' && drawer.querySelector('pre')?.textContent === '生成日报')
      for (const re of [/Enabled/, /0 9 \* \* \*/, /cron_trigger failed: hub unreachable/, /Recent runs/, /upstream 502/]) assert.match(drawer.textContent ?? '', re)
      await click(drawer.querySelector('.tg-run-open-btn'))
      assert.deepEqual(ctx.openScreenCalls.map((c) => c.target), ['conversation:901'])
      await click(mustQuery(drawer, '[data-run-id="901"] .helmx-list-row-trigger'))
      assert.deepEqual([previews, ctx.openConversationInSplitCalls], [[901], []])
      await click(buttonByText(drawer, /^Trigger now$/))
      await click(buttonByText(drawer, /^Delete$/))
      await click(drawer.querySelector('button[aria-label="Close"]'))
      assert.deepEqual([dTriggers, requests, closes], [['daily-report'], [{ kind: 'cron', id: 'daily-report' }], 1])
    })

    await withElement(sample, ctx, e(loaded.TriggerDetailDialog, {
      webhook: hooks[0]!, inline: true, busy: true, pendingKey: 'webhook-delete:ci', error: undefined,
      onTrigger: () => assert.fail('no trigger'), onClose: () => assert.fail('no close'), onRequestDelete: () => assert.fail('busy'),
    }), (host) => {
      const drawer = mustQuery(host, '[role="dialog"]')
      assert.equal(drawer.querySelector('.helmx-modal-title')?.textContent, 'ci')
      for (const re of [/Webhook/, /Configured \(plaintext protected/, /Recent runs/, /Webhook · ci · 09:05/]) assert.match(drawer.textContent ?? '', re)
      assert.ok(queryByText(drawer, /^Trigger now$/, 'button') === null && buttonByText(drawer, /^Delete$/).disabled)
    })
  })

  test('explicit target hydrates a cold summary and keeps navigation available while it loads', async () => {
    const h = createBuiltinHostHarness({ pluginId: 'builtin:triggers', conversations: [SAMPLE_RUNS[0]!] })
    const cold = makeRun(903, { title: 'Delivery target outside the live catalog', status: 'working', tags: [] })
    const reply = deferred<Response>()
    const element = e(loaded.TriggerDetailDialog, {
      cronJob: { ...CRONS_DOC.jobs[0]!, targetConversationId: cold.id }, inline: true, busy: false,
      onTrigger: () => assert.fail('no trigger'), onClose: () => assert.fail('no close'), onRequestDelete: () => assert.fail('no delete'),
    })
    await withFetchJson([{ match: 'GET /api/conversations', respond: () => reply.promise }], async ({ calls }) => {
      await h.withMount(element, async ({ container }) => {
        const drawer = mustQuery(container, '[role="dialog"]')
        assert.match(drawer.textContent ?? '', /Target conversation/)
        assert.doesNotMatch(drawer.textContent ?? '', /Recent runs/)
        assert.deepEqual(calls.map(call => Object.fromEntries(new URLSearchParams(call.search))), [
          { conversationIds: '[903]', limit: '1', withWatermark: 'true' },
        ])
        await click(buttonByText(drawer, /^Open conversation$/))
        await act(async () => reply.resolve(jsonOk({ conversations: [cold], watermark: { bootId: 'boot', seq: 0 } })))
        const row = mustQuery(drawer, '[data-run-id="903"]')
        assert.match(row.textContent ?? '', /Delivery target outside the live catalog/)
        assert.equal(mustQuery(row, '.helmx-status-light').getAttribute('data-tone'), 'working')
        await click(mustQuery(row, '.helmx-list-row-trigger'))
        assert.deepEqual(h.logs.previews, [[903]])
        assert.deepEqual(h.logs.splitScreens, [])
        assert.deepEqual(h.logs.screens, ['conversation:903'])
        assert.deepEqual(h.store.getConversationWorkingSet().map(c => c.id), [901])
      })
    })
  })
})
