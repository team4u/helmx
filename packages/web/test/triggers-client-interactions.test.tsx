/**
 * builtin:triggers 插件 client 组件测试（真实编译产物 + 共享宿主 SDK + DOM 事件）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, onTestFinished, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationListPage, ConversationListQuery, PluginClientContext as PluginClientContextType, ProfileDetailSlotProps, ScreenProps } from '@helmx/protocol'
import type { HelmxLocale } from '@helmx/ui'
import { ConversationPreviewContext } from '@helmx/plugin-client'
import { applyEventFrame } from '../src/lib/live-state.js'
import { useHelmxExternalStore } from '../src/lib/store-context.js'
import { loadBuiltinExports, withBuiltinContext as withCtx, withBuiltinScreen } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, flushAct, mockMatchMedia, mustQuery } from './helpers/dom-harness.js'
import { deferred, makeConversation, makePlugin, makeSpyHost } from './helpers/fixtures.js'

import { CRONS_DOC, WEBHOOKS_DOC } from './helpers/triggers-fixture.js'

const e = React.createElement
ensureHappyDom()

const C = await loadBuiltinExports<{
  TriggersManagerScreen: (p: Partial<ScreenProps> & { inlineDialog?: boolean }) => React.ReactElement
  ProfileTriggersSection: (p: ProfileDetailSlotProps) => React.ReactElement | null
}>('builtin:triggers', {
  TriggersManagerScreen: 'manager.tsx', ProfileTriggersSection: 'profile-section.tsx',
}, ['profile-section.tsx'])

const findTab = (container: HTMLElement, text: string) => {
  const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(tab, `expected tab containing "${text}"`)
  return tab
}
const makeSpyCtx = (locale: HelmxLocale = 'en', callAction: PluginClientContextType['callAction'] = sampleRead,
  lists: { crons: unknown; webhooks: unknown } = { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }) =>
  makeSpyHost({ pluginId: 'builtin:triggers', theme: 'dark', locale, callAction: async (action, input, options) => {
    if (action === 'cron_list') return lists.crons
    if (action === 'webhook_list') return lists.webhooks
    return callAction(action, input, options)
  } })
const listCalls = [{ actionId: 'cron_list', input: {} }, { actionId: 'webhook_list', input: {} }]
const SAMPLE_RUNS = [
  makeConversation({ id: 901, title: 'Cron · daily-report · 09:00', ownedBy: 'helmx', tags: ['trigger', 'cron:daily-report'], cwd: '/tmp', model: 'faux/faux-1', status: 'error', lastError: 'upstream 502', stateChangeSeq: 3, completionSeq: 1, unread: true, createdAt: 1_800_000_000_000, updatedAt: 1_800_000_010_000 }),
  makeConversation({ id: 902, title: 'Webhook · ci · 09:05', ownedBy: 'helmx', tags: ['trigger', 'webhook:ci'], cwd: '/tmp', model: 'faux/faux-1', status: 'done', stateChangeSeq: 2, completionSeq: 1, createdAt: 1_800_000_300_000, updatedAt: 1_800_000_305_000 }),
]
const sample = { docs: { crons_revision: 0, webhooks_revision: 0 }, conversations: [] }

async function sampleRead(action: string, input: unknown, options?: Parameters<PluginClientContextType['callAction']>[2]) {
  if (action === 'run_summaries') return { summaries: [{ tag: 'cron:daily-report', latest: SAMPLE_RUNS[0], alerting: 'error' }] }
  if (action === 'list' && options?.pluginId === 'core:conversations') {
    return { conversations: SAMPLE_RUNS.filter(run => run.tags.includes((input as { tag: string }).tag)) }
  }
  return {}
}
const managerEl = (extra: Partial<ScreenProps> & { inlineDialog?: boolean } = {}) =>
  e(C.TriggersManagerScreen, { pluginId: 'builtin:triggers', screenId: 'manager', isSplit: false, ...extra })

describe('triggers-client-interactions', () => {
  test('manager screen：工具栏、筛选、Webhook secret 边界、加载/空态与失败报错', async () => {
    await withCtx(sample, makeSpyCtx(), managerEl(), async (host) => {
      assert.ok(host.querySelector('.screen-toolbar-bar .screen-toolbar') && !host.querySelector('.helmx-table'))
      for (const re of [/Triggers/, /Cron jobs/, /Webhook endpoints/, /daily-report/, /生成日报/, /Enabled/, /Disabled/, /投递失败：目标会话不存在/]) assert.match(host.textContent ?? '', re)
      assert.deepEqual([...host.querySelectorAll('.helmx-tab-count')].map((el) => el.textContent?.trim()), ['2', '1'])
      assert.equal(host.querySelectorAll('.helmx-list-row[data-trigger-kind="cron"]').length, 2)

      const search = mustQuery<HTMLInputElement>(host, '.search-box-toolbar input')
      await actType(search, 'broken', { dispatchChange: true })
      assert.ok(host.querySelectorAll('.helmx-list-row[data-trigger-kind="cron"]').length === 1 && host.querySelector('[data-trigger-id="broken"]'))
      await actType(search, '', { dispatchChange: true })
      assert.equal(host.querySelectorAll('.helmx-list-row[data-trigger-kind="cron"]').length, 2)

      await actClick(findTab(host, 'Webhook'))
      assert.equal(host.querySelectorAll('.helmx-list-row[data-trigger-kind="webhook"]').length, 1)
      assert.ok(/ci/.test(host.textContent ?? '') && /CI 构建/.test(host.textContent ?? '') && /New workflow webhook/.test(host.textContent ?? '') && !/hasSecret/.test(host.textContent ?? ''))
    })

    await withCtx({ docs: {} }, makeSpyCtx(), managerEl(), async (host) => {
      assert.match(host.textContent ?? '', /Loading cron jobs…/)
      await actClick(findTab(host, 'Webhook'))
      assert.match(host.textContent ?? '', /Loading webhooks…/)
    })
    await withCtx(sample, makeSpyCtx('en', sampleRead, { crons: { jobs: [] }, webhooks: { webhooks: [] } }), managerEl(), (host) => assert.ok(/No cron jobs yet/.test(host.textContent ?? '') && !/Loading/.test(host.textContent ?? '')))


    await withCtx(sample, makeSpyCtx('en', async (action, input) => {
      if (action === 'cron_trigger') throw new Error('目标会话不存在')
      return sampleRead(action, input)
    }), managerEl(), async (host) => {
      await actClick(host.querySelector('[data-trigger-id="daily-report"] .helmx-list-row-trailing button'))
      await flushAct(1)
      assert.ok(/cron_trigger failed: 目标会话不存在/.test(host.textContent ?? '') && host.querySelector('.callout.callout-error'))
    })
  })

  test('manager screen：行动作立即触发/删除、在途互斥禁用、详情抽屉与实时运行记录', async () => {
    let gate = deferred<void>()
    const spy = makeSpyCtx('en', async (action, input) => {
      if (action === 'run_summaries') return sampleRead(action, input)
      await gate.promise
      return {}
    })
    const mutations = () => spy.actionCalls.filter(call => !['run_summaries', 'cron_list', 'webhook_list'].includes(call.actionId))
    const release = async () => { await act(async () => { gate.resolve() }); gate = deferred<void>() }

    await withCtx(sample, spy, managerEl(), async (host) => {
      const trigger = mustQuery<HTMLButtonElement>(host, '[data-trigger-id="daily-report"] .helmx-list-row-trailing button')
      assert.ok(trigger.textContent?.includes('Trigger now'))
      await actClick(trigger)
      assert.deepEqual(mutations()[0], { actionId: 'cron_trigger', input: { id: 'daily-report' } })

      const btns = [...host.querySelectorAll<HTMLButtonElement>('.helmx-list-row .helmx-list-row-trailing button, .helmx-list-row .helmx-list-row-actions button')]
      assert.ok(btns.length === 4 && trigger.getAttribute('aria-busy') === 'true')
      for (const b of btns) assert.ok(b.disabled && (b === trigger || b.getAttribute('aria-busy') === null))
      await release()
      assert.deepEqual([spy.notifyCalls[0]?.message, spy.notifyCalls[0]?.tone ?? 'info'], ['Trigger submitted for cron job "daily-report".', 'info'])
      assert.ok(trigger.getAttribute('aria-busy') === null && btns.every((b) => !b.disabled))

      const dailyDel = mustQuery<HTMLButtonElement>(host, '[data-trigger-id="daily-report"] .tg-row-delete-btn')
      await actClick(dailyDel)
      await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Cancel'))
      assert.equal(mutations().length, 1)

      await actClick(dailyDel)
      await actClick(mustQuery(document.body, '[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(mutations()[1], { actionId: 'cron_delete', input: { id: 'daily-report' } })
      assert.equal(dailyDel.getAttribute('aria-busy'), 'true')
      await release()
      assert.deepEqual([spy.notifyCalls[1]?.message, spy.notifyCalls[1]?.tone ?? 'info'], ['Deleted cron job "daily-report".', 'success'])

      await actClick(findTab(host, 'Webhook'))
      const whDel = mustQuery<HTMLButtonElement>(host, '[data-trigger-id="ci"] .tg-row-delete-btn')
      await actClick(whDel)
      await actClick(mustQuery(document.body, '[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(mutations()[2], { actionId: 'webhook_delete', input: { id: 'ci' } })
      assert.equal(whDel.getAttribute('aria-busy'), 'true')
      await release()
      assert.deepEqual([spy.notifyCalls[2]?.message, spy.notifyCalls[2]?.tone ?? 'info'], ['Deleted webhook endpoint "ci".', 'success'])
    })

    const drawerSpy = makeSpyCtx()
    const previews: number[] = []
    await withBuiltinScreen(sample, drawerSpy, scope => <ConversationPreviewContext.Provider value={{ open: id => previews.push(id) }}>
      {managerEl({ ...scope, inlineDialog: true })}
    </ConversationPreviewContext.Provider>, async (handle) => {
      const { host, patches: paramCalls } = handle
      assert.ok(host.querySelector('.screen-header .screen-heading'))
      await actClick(host.querySelector('[data-trigger-id="broken"] .helmx-list-row-trigger'))
      await flushAct(1)
      assert.deepEqual(paramCalls.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })
      const dialog = mustQuery(host, '[role="dialog"].helmx-modal')
      assert.ok(/broken/.test(dialog.textContent ?? '') && /0 \* \* \* \*/.test(dialog.textContent ?? '') && /失败任务/.test(dialog.textContent ?? '') && dialog.querySelector('.callout.callout-error'))

      await actClick(dialog.querySelector('button[aria-label="Close"]'))
      await flushAct(1)
      assert.ok(paramCalls.at(-1)?.patch.trigger === undefined && !host.querySelector('[role="dialog"].helmx-modal'))

      const dailyRow = mustQuery(host, '[data-trigger-id="daily-report"]')
      assert.ok(dailyRow.querySelector('.helmx-status-light[data-tone="failed"]'))
      await actClick(dailyRow.querySelector('.helmx-list-row-trigger'))
      await flushAct(1)
      const runDialog = mustQuery(host, '[role="dialog"].helmx-modal')
      assert.ok(/Recent runs/.test(runDialog.textContent ?? '') && /#901/.test(runDialog.textContent ?? '') && /upstream 502/.test(runDialog.textContent ?? ''))
      await actClick(buttonByText(runDialog, 'Trigger now'))
      assert.equal(runDialog.querySelector('.callout [role="status"]')?.textContent, 'Trigger submitted for cron job "daily-report".')
      assert.deepEqual(drawerSpy.notifyCalls, [])
      await actClick(runDialog.querySelector('[data-run-id="901"] .helmx-list-row-trigger'))
      assert.deepEqual([previews, drawerSpy.openConversationInSplitCalls], [[901], []])
      await actClick(runDialog.querySelector('.tg-run-open-btn'))
      assert.deepEqual(drawerSpy.openScreenCalls.map((c) => c.target), ['conversation:901'])
      await actClick(runDialog.querySelector('button[aria-label="Close"]'))
      await flushAct(1)

      await actClick(findTab(host, 'Webhook'))
      await actClick(host.querySelector('[data-trigger-id="ci"] .helmx-list-row-trigger'))
      await flushAct(1)
      assert.deepEqual(paramCalls.at(-1), { patch: { trigger: 'webhook:ci' }, options: { push: true } })
      const whDialog = mustQuery(host, '[role="dialog"].helmx-modal')
      assert.ok(/CI 构建/.test(whDialog.textContent ?? '') && !/hasSecret/.test(whDialog.textContent ?? ''))
      await actClick(buttonByText(whDialog, 'Delete'))
      await actClick(host.querySelector('[role="alertdialog"] button.btn-danger'))
      await flushAct(1)
      assert.equal(handle.params['trigger'], undefined)
    })
  })

  test('会话运行只在详情内分页读取，活动刷新摘要和当前页，切换详情丢弃迟到结果', async () => {
    let store: ReturnType<typeof useHelmxExternalStore>
    function ManagerWithStore({ scope }: { scope: Pick<ScreenProps, 'params' | 'setParams' | 'isSplit'> }) {
      store = useHelmxExternalStore()
      return managerEl({ ...scope, inlineDialog: true })
    }
    const tag = 'cron:daily-report'
    const archived = { ...SAMPLE_RUNS[0]!, tags: [tag, 'helmx:archived'] }
    const active = makeConversation({ id: 903, tags: [tag], status: 'working' })
    const late = deferred<ConversationListPage>()
    let alerting = 'working'
    let nextPageReads = 0
    const spy = makeSpyCtx('en', async (action, raw, options) => {
      if (action === 'run_summaries') return { summaries: [{ tag, latest: active, alerting }] }
      assert.equal(action, 'list')
      assert.equal(options?.pluginId, 'core:conversations')
      assert.equal(options.intent, 'query')
      const input = raw as ConversationListQuery
      if (input.tag === 'webhook:ci') return { conversations: [] }
      if (!input.cursor) return { conversations: [active], nextCursor: 'older' }
      nextPageReads++
      if (nextPageReads === 1) throw new Error('connection lost')
      if (nextPageReads === 2) return { conversations: [archived] }
      return late.promise
    })
    const reads = () => spy.actionCalls.filter(call => call.actionId === 'list')
    await withBuiltinScreen(sample, spy, scope => e(ManagerWithStore, { scope }), async ({ host, setParams }) => {
      assert.deepEqual(spy.actionCalls.map(call => call.actionId), ['cron_list', 'webhook_list', 'run_summaries'])
      const light = () => mustQuery(host, '[data-trigger-id="daily-report"] .helmx-status-light').getAttribute('data-tone')
      assert.equal(light(), 'working')
      assert.ok(store!.getConversationWorkingSet().length === 0)

      await actClick(mustQuery(host, '[data-trigger-id="daily-report"] .helmx-list-row-trigger'))
      const dialog = currentDialog(host)
      assert.deepEqual(reads()[0]?.input, { tag, level: 'top', sort: 'createdAt', limit: 20 })
      assert.ok(dialog.querySelector('[data-run-id="903"]'))
      await actClick(buttonByText(dialog, 'Next'))
      assert.deepEqual(reads()[1]?.input, { tag, level: 'top', sort: 'createdAt', limit: 20, cursor: 'older' })
      assert.match(dialog.textContent ?? '', /Could not load runs/)
      assert.doesNotMatch(dialog.textContent ?? '', /No runs recorded yet/)
      await actClick(buttonByText(dialog, 'Retry'))
      assert.deepEqual(reads()[2]?.input, reads()[1]?.input)
      assert.ok(dialog.querySelector('[data-run-id="901"]'))

      alerting = 'blocked'
      await act(async () => {
        store!.updateLive(prev => applyEventFrame({ ...prev, seq: 0 }, { seq: 1, event: {
          type: 'conversation.upsert', conversation: { ...active, status: 'blocked', pendingAskCount: 1 },
        } }))
      })
      assert.equal(light(), 'blocked')
      assert.deepEqual(reads()[3]?.input, reads()[1]?.input)
      assert.ok(dialog.querySelector('[data-run-id="901"]'))
      setParams({ trigger: 'webhook:ci', tab: 'webhook' })
      await act(async () => { late.resolve({ conversations: [archived] }) })
      assert.equal(reads()[3]?.options?.signal?.aborted, true)
      assert.deepEqual(reads()[4]?.input, { tag: 'webhook:ci', level: 'top', sort: 'createdAt', limit: 20 })
      assert.match(currentDialog(host).textContent ?? '', /No runs recorded yet/)
      assert.ok(!currentDialog(host).querySelector('[data-run-id="901"]'))
    })
  })

  test('摘要读取失败保留配置行并允许重试，成功空结果恢复常规状态灯', async () => {
    let fail = true
    const spy = makeSpyCtx('en', async action => {
      assert.equal(action, 'run_summaries')
      if (fail) throw new Error('Could not read trigger run summaries')
      return { summaries: [] }
    })
    await withCtx(sample, spy, managerEl(), async host => {
      const row = mustQuery(host, '[data-trigger-id="daily-report"]')
      assert.match(host.textContent ?? '', /Could not read trigger run summaries/)
      assert.ok(!row.querySelector('.helmx-status-light'))
      fail = false
      await actClick(buttonByText(host, 'Retry'))
      assert.doesNotMatch(host.textContent ?? '', /Could not read trigger run summaries/)
      assert.equal(mustQuery(row, '.helmx-status-light').getAttribute('data-tone'), 'done')
    })
  })

  test('zh-CN locale 与 ProfileTriggersSection（过滤、触发导航、空态与中文；管理页为唯一入口，无概览设置面板）', async () => {
    const zhSpy = makeSpyCtx('zh-CN')
    await withCtx(sample, zhSpy, managerEl(), (host) => { for (const re of [/触发器管理/, /Cron 定时任务/, /Webhook 端点/, /立即触发/]) assert.match(host.textContent ?? '', re) })

    const profileData = {
      docs: sample.docs,
      lists: {
        crons: {
          version: 1,
          jobs: [
            { id: 'implicit-default', schedule: '0 9 * * *', text: '巡检', mode: 'isolated', keepLast: 10, enabled: true, timezone: 'UTC', catchUp: false, lastRunAt: 1_800_000_000_000 },
            { id: 'coder-broken', schedule: '*/15 * * * *', text: '检查', mode: 'dedicated', profileId: 'coder', enabled: false, timezone: 'UTC', catchUp: false, lastError: 'node offline' },
            { id: 'explicit-conv-cron', schedule: '0 8 * * *', text: '注入会话', targetConversationId: 42, enabled: true, timezone: 'UTC', catchUp: false },
          ],
        },
        webhooks: {
          webhooks: [
            { id: 'default-hook', hasSecret: true, description: '默认入站', mode: 'isolated', keepLast: 5, createdAt: 1_800_000_000_000 },
            { id: 'coder-ci', hasSecret: true, description: 'CI 告警', mode: 'isolated', profileId: 'coder', keepLast: 10, createdAt: 1_800_000_000_000 },
            { id: 'explicit-conv-hook', hasSecret: true, targetConversationId: 42, createdAt: 1_800_000_000_000 },
          ],
        },
      },
      conversations: [],
    }
    await withCtx(profileData, makeSpyCtx(), e(C.ProfileTriggersSection, { profileId: 'assistant', isNew: true, disabled: false }), (host) => {
      assert.ok(host.textContent === '' && !host.querySelector('[data-profile-triggers-section]'))
    })

    const spyA = makeSpyCtx('en', async () => ({ summaries: [] }), profileData.lists)
    await withCtx(profileData, spyA, e(C.ProfileTriggersSection, { profileId: 'assistant', isNew: false, disabled: false }), async (host) => {
      assert.ok(host.querySelectorAll('[data-profile-trigger-kind="cron"]').length === 1 && host.querySelectorAll('[data-profile-trigger-kind="webhook"]').length === 1)
      assert.ok(host.querySelector('[data-profile-trigger-id="implicit-default"]') && host.querySelector('[data-profile-trigger-id="default-hook"]'))
      for (const h of ['explicit-conv-cron', 'explicit-conv-hook', 'coder-broken']) assert.ok(!host.querySelector(`[data-profile-trigger-id="${h}"]`))
      assert.ok(/0 9 \* \* \*/.test(host.textContent ?? '') && /\/webhook\/default-hook/.test(host.textContent ?? '') && !/\p{Extended_Pictographic}/u.test(host.textContent ?? ''))

      await actClick(host.querySelector('[data-profile-trigger-id="implicit-default"] .helmx-list-row-trailing button'))
      await flushAct(1)
      assert.deepEqual(spyA.actionCalls, [
        ...listCalls,
        { actionId: 'run_summaries', input: { profileId: 'assistant' } },
        { actionId: 'cron_trigger', input: { id: 'implicit-default' } },
      ])
      assert.equal(host.querySelector('.callout [role="status"]')?.textContent, 'Trigger submitted for cron job "implicit-default".')
      assert.deepEqual(spyA.notifyCalls, [])

      await actClick(host.querySelector('[data-profile-trigger-id="implicit-default"] .helmx-list-row-trigger'))
      assert.equal(spyA.openScreenCalls.at(-1)?.target, 'screen:builtin:triggers/manager?tab=cron&trigger=cron%3Aimplicit-default')
      await actClick(buttonByText(host, 'Open in Triggers'))
      assert.equal(spyA.openScreenCalls.at(-1)?.target, 'screen:builtin:triggers/manager')
    })

    const spyCoder = makeSpyCtx('zh-CN', async () => ({ summaries: [{ tag: 'webhook:coder-ci', alerting: 'error',
      latest: { id: 951, createdAt: 1_800_000_100_000, status: 'error', lastError: 'hook failed' },
    }] }), profileData.lists)
    await withCtx(profileData, spyCoder, e(C.ProfileTriggersSection, { profileId: 'coder', isNew: false, disabled: false }), (host) => {
      assert.deepEqual(spyCoder.actionCalls, [...listCalls, { actionId: 'run_summaries', input: { profileId: 'coder' } }])
      for (const re of [/触发器/, /停用/, /node offline/, /\/webhook\/coder-ci/, /hook failed/, /上次运行/, /打开管理/]) assert.match(host.textContent ?? '', re)
      assert.ok(host.querySelector('[data-profile-trigger-id="coder-ci"] .helmx-status-light[data-tone="failed"]') && !/\p{Extended_Pictographic}/u.test(host.textContent ?? ''))
    })

    const spyEmpty = makeSpyCtx('en', sampleRead, profileData.lists)
    await withCtx(profileData, spyEmpty, e(C.ProfileTriggersSection, { profileId: 'unused-profile', isNew: false, disabled: false }), async (host) => {
      assert.match(host.textContent ?? '', /No cron jobs or webhooks bound to this profile yet/)
      const btns = host.querySelectorAll('button')
      assert.equal(btns.length, 1)
      assert.deepEqual(spyEmpty.actionCalls, listCalls)
      await actClick(btns[0])
      assert.deepEqual(spyEmpty.openScreenCalls.map((c) => c.target), ['screen:builtin:triggers/manager'])
    })

  })
})

const workflowPluginId = 'builtin:workflow'
const workflowOptions = { pluginId: workflowPluginId }
const presets = [
  { id: 'daily-preset', name: 'Daily shortcuts', workflowName: 'daily', cwd: '/workspace', notify: 'never' },
  { id: 'webhook-preset', name: 'CI report', workflowName: 'ci-report', cwd: '/workspace' },
  { id: 'manual-preset', name: 'Manual approval', workflowName: 'daily', confirmBeforeRun: true },
]
const workflowTriggers = {
  docs: sample.docs,
  lists: {
    crons: { jobs: [{ id: 'report', rev: 'cron-a', schedule: '0 9 * * *', timezone: 'UTC', catchUp: false, enabled: true, workflowPresetId: 'daily-preset', workflowFingerprint: 'first' }] },
    webhooks: { webhooks: [{ id: 'report', rev: 'hook-a', hasSecret: true, createdAt: 1, workflowPresetId: 'daily-preset', lastError: 'Binding changed' }] },
  },
  conversations: [makeConversation({ id: 98, title: 'Unrelated conversation', tags: ['cron:report'] })],
  plugins: [makePlugin({ id: workflowPluginId }), makePlugin({ id: 'builtin:triggers' })],
  pluginDocs: { [`${workflowPluginId}/runs-signal`]: { rev: 1, activityItems: [] } },
}

const currentDialog = (host: HTMLElement) => mustQuery(host, '[role="dialog"].helmx-modal')
const changeField = async (dialog: HTMLElement, label: string, value: string) => {
  const field = [...dialog.querySelectorAll('label')].find(el => el.textContent === label)
  assert.ok(field?.htmlFor)
  const input = mustQuery<HTMLInputElement>(dialog, `input[id="${field.htmlFor}"]`)
  await actType(input, value, { dispatchChange: true })
}
const choosePreset = async (dialog: HTMLElement, option: string) => {
  await actClick(mustQuery(dialog, '[role="combobox"]'))
  const item = [...dialog.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(el => el.textContent?.includes(option))
  assert.ok(item)
  await actClick(item)
}

describe('workflow trigger bindings', () => {
  test('creates a Cron from a saved preset and excludes presets requiring launch confirmation', async () => {
    const spy = makeSpyCtx('en', async (action, input) => action === 'preset_list' ? { presets } : sampleRead(action, input))
    await withBuiltinScreen(sample, spy, scope => managerEl({ ...scope, inlineDialog: true }), async ({ host, patches }) => {
      await actClick(buttonByText(host, 'New workflow cron job'))
      assert.deepEqual(patches.at(-1), { patch: { trigger: 'new-cron' }, options: { push: true } })
      assert.deepEqual(spy.actionCalls.find(call => call.actionId === 'preset_list'), { actionId: 'preset_list', input: {}, options: workflowOptions })
      const dialog = currentDialog(host)
      await changeField(dialog, 'Trigger ID', 'morning')
      await changeField(dialog, 'Cron expression', '30 8 * * *')
      const create = buttonByText(dialog, 'Authorize and create')
      assert.ok(create.disabled)
      await choosePreset(dialog, 'Manual approval')
      assert.ok(create.disabled)
      const combobox = mustQuery(dialog, '[role="combobox"]')
      if (combobox.getAttribute('aria-expanded') === 'true') await actClick(combobox)
      await choosePreset(dialog, 'Daily shortcuts')
      assert.match(dialog.textContent ?? '', /current workflow definition and preset/)
      assert.equal(findTab(dialog, 'Use preset').getAttribute('aria-selected'), 'true')
      assert.match(dialog.textContent ?? '', /Skip result notifications/)
      await actClick(findTab(dialog, 'All results'))
      await actClick(create)
      assert.deepEqual(spy.actionCalls.at(-1), {
        actionId: 'cron_create', input: { id: 'morning', schedule: '30 8 * * *', timezone: 'UTC', description: '', catchUp: false, workflowPresetId: 'daily-preset', notify: 'always' },
      })
      assert.equal(patches.at(-1)?.patch.trigger, undefined)
      assert.equal(spy.notifyCalls.at(-1)?.message, 'Workflow trigger created.')
    })
  })

  test('creates signed webhooks only with a declared payload input and keeps secret-bearing errors private', async () => {
    const media = mockMatchMedia(query => query === '(max-width: 680px)', { innerWidth: 390 })
    onTestFinished(media.restore)
    const signingSecret = 'test-only-signing-secret'
    let failCreate = true
    const spy = makeSpyCtx('en', async (action) => {
      if (action === 'preset_list') return { presets }
      if (action === 'list') return { workflows: [
        { name: 'daily', inputSchema: { additionalProperties: true } },
        { name: 'ci-report', inputSchema: { properties: { webhook: { type: 'object' } } } },
      ] }
      if (failCreate) throw new Error(`server echoed ${signingSecret}`)
      return {}
    })

    await withBuiltinScreen(sample, spy, scope => managerEl({ ...scope, inlineDialog: true }), async ({ host, params, patches }) => {
      await actClick(buttonByText(host, 'New workflow webhook'))
      const dialog = currentDialog(host)
      assert.ok(dialog.classList.contains('helmx-mobile-sheet'))
      const field = mustQuery<HTMLInputElement>(dialog, 'input[type="password"]')
      assert.equal(field.value, '')
      await actType(field, signingSecret, { dispatchChange: true })
      await changeField(dialog, 'Trigger ID', 'new-hook')
      await choosePreset(dialog, 'Daily shortcuts')
      await actClick(mustQuery(dialog, '[role="checkbox"][aria-label="Pass signed JSON"]'))
      assert.match(dialog.textContent ?? '', /does not declare a webhook input/)
      assert.ok(buttonByText(dialog, 'Authorize and create').disabled)
      await choosePreset(dialog, 'CI report')
      await actClick(buttonByText(dialog, 'Authorize and create'))
      assert.match(dialog.textContent ?? '', /Could not create the webhook/)
      assert.ok(!dialog.outerHTML.includes(signingSecret) && !JSON.stringify(params).includes(signingSecret) && !JSON.stringify(patches).includes(signingSecret))
      assert.ok(!JSON.stringify(spy.notifyCalls).includes(signingSecret))
      failCreate = false
      await actClick(buttonByText(dialog, 'Authorize and create'))
      assert.deepEqual(spy.actionCalls.at(-1), {
        actionId: 'webhook_create', input: { id: 'new-hook', description: '', workflowPresetId: 'webhook-preset', notify: 'inherit', passPayload: true, secret: signingSecret },
      })
      assert.ok(!host.querySelector('input[type="password"]'))
    }, { tab: 'webhook' })
  })

  test('keeps settings changes and Cron pause separate from explicit reauthorization, including payload changes', async () => {
    const spy = makeSpyCtx('en', async (action) => {
      if (action === 'preset_list') return { presets }
      if (action === 'runs') return { runs: [], total: 0, hasMore: false }
      if (action === 'list') return { workflows: [{ name: 'ci-report', inputSchema: { properties: { webhook: {} } } }] }
      return {}
    }, { ...workflowTriggers.lists, webhooks: { webhooks: [
      { ...workflowTriggers.lists.webhooks.webhooks[0], workflowPresetId: 'webhook-preset', notify: 'always', passPayload: true },
    ] } })
    const writeCalls = () => spy.actionCalls.filter(call => call.actionId.endsWith('_update'))
    await withBuiltinScreen(workflowTriggers, spy, scope => managerEl({ ...scope, inlineDialog: true }), async ({ host, setParams, patches }) => {
      assert.match(host.textContent ?? '', /Daily shortcuts · daily/)
      await actClick(mustQuery(currentDialog(host), '[role="switch"][aria-label="Pause schedule"]'))
      assert.deepEqual(writeCalls().at(-1), { actionId: 'cron_update', input: { id: 'report', enabled: false } })
      await actClick(buttonByText(currentDialog(host), 'Edit binding'))
      assert.equal(patches.at(-1)?.patch.trigger, 'edit:cron:report')
      let dialog = currentDialog(host)
      assert.match(dialog.textContent ?? '', /keeps the existing authorization/)
      await actClick(findTab(dialog, 'Silent'))
      await actClick(buttonByText(dialog, /^Save$/))
      assert.deepEqual(writeCalls().at(-1), { actionId: 'cron_update', input: { id: 'report', expectedRev: 'cron-a', notify: 'never' } })
      assert.equal(patches.at(-1)?.patch.trigger, 'cron:report')

      await actClick(buttonByText(currentDialog(host), 'Edit binding'))
      dialog = currentDialog(host)
      await actClick(mustQuery(dialog, '[aria-label="Rebind to the current version"]'))
      await actClick(buttonByText(dialog, 'Authorize and save'))
      assert.deepEqual(writeCalls().at(-1), { actionId: 'cron_update', input: { id: 'report', expectedRev: 'cron-a', workflowPresetId: 'daily-preset' } })

      setParams({ tab: 'webhook', trigger: 'webhook:report' })
      assert.match(host.textContent ?? '', /Binding changed/)
      await actClick(buttonByText(currentDialog(host), 'Edit binding'))
      dialog = currentDialog(host)
      assert.ok(!dialog.querySelector('input[type="password"]'))
      await actClick(findTab(dialog, 'Use preset'))
      await actClick(buttonByText(dialog, /^Save$/))
      assert.deepEqual(writeCalls().at(-1), { actionId: 'webhook_update', input: { id: 'report', expectedRev: 'hook-a', notify: 'inherit' } })
      await actClick(buttonByText(currentDialog(host), 'Edit binding'))
      dialog = currentDialog(host)
      await actClick(mustQuery(dialog, '[aria-label="Pass signed JSON"]'))
      await actClick(buttonByText(dialog, 'Authorize and save'))
      assert.deepEqual(writeCalls().at(-1), { actionId: 'webhook_update', input: { id: 'report', expectedRev: 'hook-a', workflowPresetId: 'webhook-preset', passPayload: false } })

      await actClick(buttonByText(currentDialog(host), 'Edit binding'))
      dialog = currentDialog(host)
      await actClick(mustQuery(dialog, '[aria-label="Pass signed JSON"]'))
      await choosePreset(dialog, 'Daily shortcuts')
      await actClick(buttonByText(dialog, 'Authorize and save'))
      assert.deepEqual(writeCalls().at(-1), { actionId: 'webhook_update', input: { id: 'report', expectedRev: 'hook-a', workflowPresetId: 'daily-preset', notify: 'always', passPayload: false } })
    }, { trigger: 'cron:report' })
  })

  test('a concurrent rebind cannot turn a notification edit into an authorization', async () => {
    let store: ReturnType<typeof useHelmxExternalStore>
    function ManagerWithStore({ scope }: { scope: Pick<ScreenProps, 'params' | 'setParams' | 'isSplit'> }) {
      store = useHelmxExternalStore()
      return managerEl({ ...scope, inlineDialog: true })
    }
    const lists = structuredClone(workflowTriggers.lists)
    const spy = makeSpyCtx('en', async action => action === 'preset_list' ? { presets } : {}, lists)
    await withBuiltinScreen(workflowTriggers, spy, scope => e(ManagerWithStore, { scope }), async ({ host }) => {
      const dialog = currentDialog(host)
      await actClick(findTab(dialog, 'Silent'))
      const save = buttonByText(dialog, /^Save$/)
      assert.ok(!save.disabled)
      lists.crons = { jobs: [{ ...lists.crons.jobs[0]!, rev: 'cron-b', workflowPresetId: 'webhook-preset' }] }
      await act(async () => {
        assert.ok(store)
        store.updateLive(prev => applyEventFrame({ ...prev, seq: 0 }, { seq: 1, event: {
          type: 'plugin.doc.updated', doc: { pluginId: 'builtin:triggers', name: 'crons_revision', value: 1 },
        } }))
      })
      assert.match(dialog.textContent ?? '', /changed while you were editing/)
      assert.ok(save.disabled)
      await act(async () => { dialog.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'Enter' })) })
      assert.ok(!spy.actionCalls.some(call => call.actionId === 'cron_update'))
      await actClick(buttonByText(dialog, 'Cancel'))
      await actClick(buttonByText(mustQuery(host, '[role="alertdialog"]'), 'Cancel'))
      assert.equal(findTab(dialog, 'Silent').getAttribute('aria-selected'), 'true')
      await actClick(mustQuery(dialog, 'button[aria-label="Close"]'))
      await actClick(buttonByText(mustQuery(host, '[role="alertdialog"]'), 'Discard'))
      assert.ok(!dialog.isConnected)
    }, { trigger: 'edit:cron:report' })
  })

  test('triggering a workflow from the list leaves notifications to the run', async () => {
    const spy = makeSpyCtx('en', async action => action === 'preset_list' ? { presets } : { triggered: true, runId: 'wf_silent' }, workflowTriggers.lists)
    await withCtx(workflowTriggers, spy, managerEl(), async host => {
      await actClick(mustQuery(host, '[data-trigger-id="report"] .helmx-list-row-trailing button'))
      assert.deepEqual(spy.actionCalls.at(-1), { actionId: 'cron_trigger', input: { id: 'report' } })
      assert.deepEqual(spy.notifyCalls, [])
    })
  })

  test('queries runs by trigger kind and ID, refreshes from the signal, and opens exact workflow runs', async () => {
    let store: ReturnType<typeof useHelmxExternalStore>
    function ManagerWithStore({ scope }: { scope: Pick<ScreenProps, 'params' | 'setParams' | 'isSplit'> }) {
      store = useHelmxExternalStore()
      return managerEl({ ...scope, inlineDialog: true })
    }
    let status = 'running'
    const lateCron = deferred<unknown>()
    const spy = makeSpyCtx('en', async (action, raw) => {
      if (action === 'preset_list') return { presets }
      if (action === 'cron_trigger') return { triggered: true, runId: 'wf_manual' }
      assert.equal(action, 'runs')
      const input = raw as { triggerKind: string; offset: number }
      if (input.offset > 0) return lateCron.promise
      return {
        runs: [{ id: input.triggerKind === 'cron' ? 'wf_cron' : 'wf_webhook', name: 'Daily', status, createdAt: 1 }],
        total: input.triggerKind === 'cron' ? 21 : 1, hasMore: input.triggerKind === 'cron',
      }
    }, workflowTriggers.lists)
    await withBuiltinScreen(workflowTriggers, spy, scope => e(ManagerWithStore, { scope }), async ({ host, setParams }) => {
      let dialog = currentDialog(host)
      assert.ok(spy.actionCalls.every(call => call.actionId !== 'run_summaries' && call.options?.pluginId !== 'core:conversations'))
      assert.deepEqual(spy.actionCalls.find(call => call.actionId === 'runs'), {
        actionId: 'runs', input: { triggerKind: 'cron', triggerId: 'report', limit: 20, offset: 0 }, options: workflowOptions,
      })
      assert.match(dialog.textContent ?? '', /Running/)
      assert.doesNotMatch(dialog.textContent ?? '', /Unrelated conversation/)
      await actClick(buttonByText(dialog, 'Trigger now'))
      await actClick(buttonByText(dialog, 'Open workflow run'))
      assert.equal(spy.openScreenCalls.at(-1)?.target, 'screen:builtin:workflow/library?tab=runs&run=wf_manual')
      status = 'completed'
      await act(async () => {
        assert.ok(store)
        store.updateLive(prev => applyEventFrame({ ...prev, seq: 0 }, { seq: 1, event: {
          type: 'plugin.doc.updated', doc: { pluginId: workflowPluginId, name: 'runs-signal', value: { rev: 2, activityItems: [] } },
        } }))
      })
      assert.match(dialog.textContent ?? '', /Completed/)
      await actClick(buttonByText(dialog, 'Next'))
      assert.deepEqual(spy.actionCalls.findLast(call => call.actionId === 'runs')?.input, { triggerKind: 'cron', triggerId: 'report', limit: 20, offset: 20 })
      setParams({ tab: 'webhook', trigger: 'webhook:report' })
      await act(async () => { lateCron.resolve({ runs: [{ id: 'wf_old', name: 'Old cron run', status: 'failed', createdAt: 1 }], total: 21, hasMore: false }) })
      dialog = currentDialog(host)
      assert.deepEqual(spy.actionCalls.findLast(call => call.actionId === 'runs')?.input, { triggerKind: 'webhook', triggerId: 'report', limit: 20, offset: 0 })
      assert.doesNotMatch(dialog.textContent ?? '', /Old cron run/)
      await actClick(mustQuery(dialog, '[data-workflow-run-id="wf_webhook"] .helmx-list-row-trigger'))
      assert.equal(spy.openScreenCalls.at(-1)?.target, 'screen:builtin:workflow/library?tab=runs&run=wf_webhook')
    }, { trigger: 'cron:report' })
  })

  test('explains unavailable Workflows in the editor and run history', async () => {
    const spy = makeSpyCtx('en', async () => { throw Object.assign(new Error('disabled'), { code: 'plugin_disabled' }) }, workflowTriggers.lists)
    await withBuiltinScreen(workflowTriggers, spy, scope => managerEl({ ...scope, inlineDialog: true }), async ({ host }) => {
      assert.match(currentDialog(host).textContent ?? '', /Workflows plugin is unavailable/)
      await actClick(buttonByText(currentDialog(host), 'Edit binding'))
      assert.match(currentDialog(host).textContent ?? '', /Workflows plugin is unavailable/)
      assert.ok(buttonByText(currentDialog(host), /^Save$/).disabled)
    }, { trigger: 'cron:report' })
  })
})
