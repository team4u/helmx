/**
 * builtin:triggers 插件 client 组件测试（真实编译产物 + 共享宿主 SDK + DOM 事件）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginClientContext as PluginClientContextType, ProfileDetailSlotProps, ScreenProps } from '@helmx/protocol'
import type { HelmxLocale } from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import { importBuiltinClientModule, mountSharedPluginNamespaces, setBuiltinClientStub } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, flushAct, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makeConversation, makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

let C: {
  TriggersManagerScreen: (p: Partial<ScreenProps> & { inlineDrawer?: boolean }) => React.ReactElement
  TriggersSettingsPanel: () => React.ReactElement
  ProfileTriggersSection: (p: ProfileDetailSlotProps) => React.ReactElement | null
}

const findTab = (container: HTMLElement, text: string) => {
  const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(tab, `expected tab containing "${text}"`)
  return tab
}
const makeSpyCtx = (locale: HelmxLocale = 'en', callAction?: PluginClientContextType['callAction']) =>
  makeSpyHost({ pluginId: 'builtin:triggers', theme: 'dark', locale, ...(callAction ? { callAction } : {}) })
const withCtx = <T,>(ctx: PluginClientContextType, element: React.ReactElement, fn: (host: HTMLElement) => T | Promise<T>) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => { await flushAct(1); return fn(host) })

const CRONS_DOC = {
  version: 1,
  jobs: [
    { id: 'daily-report', schedule: '0 9 * * *', text: '生成日报', mode: 'isolated', profileId: 'assistant', keepLast: 10, enabled: true, timezone: 'UTC', catchUp: false, lastRunAt: 1_800_000_000_000, nextRunAt: 1_800_086_400_000 },
    { id: 'broken', schedule: '0 * * * *', text: '失败任务', mode: 'isolated', profileId: 'assistant', keepLast: 5, enabled: false, timezone: 'UTC', catchUp: false, lastError: '投递失败：目标会话不存在' },
  ],
}
const WEBHOOKS_DOC = { webhooks: [{ id: 'ci', hasSecret: true, description: 'CI 构建', mode: 'isolated', profileId: 'assistant', keepLast: 10, createdAt: 1_800_000_000_000 }] }
const SAMPLE_RUNS = [
  makeConversation({ id: 901, title: 'Cron · daily-report · 09:00', ownedBy: 'helmx', tags: ['trigger', 'cron:daily-report'], cwd: '/tmp', model: 'faux/faux-1', status: 'error', lastError: 'upstream 502', stateChangeSeq: 3, completionSeq: 1, unread: true, createdAt: 1_800_000_000_000, updatedAt: 1_800_000_010_000 }),
  makeConversation({ id: 902, title: 'Webhook · ci · 09:05', ownedBy: 'helmx', tags: ['trigger', 'webhook:ci'], cwd: '/tmp', model: 'faux/faux-1', status: 'done', stateChangeSeq: 2, completionSeq: 1, createdAt: 1_800_000_300_000, updatedAt: 1_800_000_305_000 }),
]
const restoreDefaultStub = () => setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })
const managerEl = (extra: Partial<ScreenProps> & { inlineDrawer?: boolean } = {}) =>
  e(C.TriggersManagerScreen, { pluginId: 'builtin:triggers', screenId: 'manager', isSplit: false, params: {}, setParams: () => {}, ...extra })

async function withHostedScreen<T>(
  ctx: PluginClientContextType,
  fn: (m: { host: HTMLElement; getParams: () => Record<string, string>; paramCalls: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> }) => Promise<T> | T,
  initialParams: Record<string, string> = {},
): Promise<T> {
  let latestParams = { ...initialParams }
  const paramCalls: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
  function Harness() {
    const [params, setParamsState] = React.useState<Record<string, string>>(initialParams)
    latestParams = params
    return e(PluginClientContext.Provider, { value: ctx }, managerEl({
      params, inlineDrawer: true,
      setParams: (patch, options) => {
        paramCalls.push({ patch, options })
        setParamsState((prev) => {
          const next = { ...prev }
          for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
          latestParams = next
          return next
        })
      },
    }))
  }
  return withMountedRoot(e(Harness), async ({ host }) => { await flushAct(1); return fn({ host, getParams: () => latestParams, paramCalls }) })
}

describe('triggers-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [managerMod, settingsMod, profileSectionMod] = await Promise.all([
      importBuiltinClientModule('builtin:triggers', 'manager.tsx'),
      importBuiltinClientModule('builtin:triggers', 'settings.tsx'),
      importBuiltinClientModule('builtin:triggers', 'profile-section.tsx'),
    ])
    assert.deepEqual(Object.keys(profileSectionMod).filter((k) => k !== '__helmxClientCss').sort(), ['ProfileTriggersSection'])
    C = {
      TriggersManagerScreen: managerMod['TriggersManagerScreen'] as typeof C.TriggersManagerScreen,
      TriggersSettingsPanel: settingsMod['TriggersSettingsPanel'] as typeof C.TriggersSettingsPanel,
      ProfileTriggersSection: profileSectionMod['ProfileTriggersSection'] as typeof C.ProfileTriggersSection,
    }
    restoreDefaultStub()
  })

  test('manager screen：工具栏、筛选、Webhook secret 边界、加载/空态与失败报错', async () => {
    await withCtx(makeSpyCtx(), managerEl(), async (host) => {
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
      assert.ok(/ci/.test(host.textContent ?? '') && /CI 构建/.test(host.textContent ?? '') && /Secrets are never shown in docs/.test(host.textContent ?? '') && !/hasSecret/.test(host.textContent ?? ''))
    })

    setBuiltinClientStub({ docs: { crons: undefined, webhooks: undefined } })
    try {
      await withCtx(makeSpyCtx(), managerEl(), async (host) => {
        assert.match(host.textContent ?? '', /Loading cron jobs…/)
        await actClick(findTab(host, 'Webhook'))
        assert.match(host.textContent ?? '', /Loading webhooks…/)
      })
      setBuiltinClientStub({ docs: { crons: { version: 1, jobs: [] }, webhooks: { webhooks: [] } } })
      await withCtx(makeSpyCtx(), managerEl(), (host) => assert.ok(/No cron jobs yet/.test(host.textContent ?? '') && !/Loading/.test(host.textContent ?? '')))
    } finally { restoreDefaultStub() }

    await withCtx(makeSpyCtx('en', async () => { throw new Error('目标会话不存在') }), managerEl(), async (host) => {
      await actClick(host.querySelector('[data-trigger-id="daily-report"] .helmx-list-row-trailing button'))
      await flushAct(1)
      assert.ok(/cron_trigger failed: 目标会话不存在/.test(host.textContent ?? '') && host.querySelector('.callout.callout-error'))
    })
  })

  test('manager screen：行动作立即触发/删除、在途互斥禁用、详情抽屉与实时运行记录', async () => {
    let gate = deferred<void>()
    const spy = makeSpyCtx('en', async () => { await gate.promise; return {} })
    const release = async () => { await act(async () => { gate.resolve() }); gate = deferred<void>() }

    await withCtx(spy, managerEl(), async (host) => {
      const trigger = mustQuery<HTMLButtonElement>(host, '[data-trigger-id="daily-report"] .helmx-list-row-trailing button')
      assert.ok(trigger.textContent?.includes('Trigger now'))
      await actClick(trigger)
      assert.deepEqual(spy.actionCalls[0], { actionId: 'cron_trigger', input: { id: 'daily-report' } })

      const btns = [...host.querySelectorAll<HTMLButtonElement>('.helmx-list-row .helmx-list-row-trailing button, .helmx-list-row .helmx-list-row-actions button')]
      assert.ok(btns.length === 4 && trigger.getAttribute('aria-busy') === 'true')
      for (const b of btns) assert.ok(b.disabled && (b === trigger || b.getAttribute('aria-busy') === null))
      await release()
      assert.deepEqual([spy.notifyCalls[0]?.message, spy.notifyCalls[0]?.tone ?? 'info'], ['Triggered cron job "daily-report".', 'info'])
      assert.ok(trigger.getAttribute('aria-busy') === null && btns.every((b) => !b.disabled))

      const dailyDel = mustQuery<HTMLButtonElement>(host, '[data-trigger-id="daily-report"] .tg-row-delete-btn')
      await actClick(dailyDel)
      await actClick(buttonByText(mustQuery(document.body, '[role="alertdialog"]'), 'Cancel'))
      assert.equal(spy.actionCalls.length, 1)

      await actClick(dailyDel)
      await actClick(mustQuery(document.body, '[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(spy.actionCalls[1], { actionId: 'cron_delete', input: { id: 'daily-report' } })
      assert.equal(dailyDel.getAttribute('aria-busy'), 'true')
      await release()
      assert.deepEqual([spy.notifyCalls[1]?.message, spy.notifyCalls[1]?.tone ?? 'info'], ['Deleted cron job "daily-report".', 'info'])

      await actClick(findTab(host, 'Webhook'))
      const whDel = mustQuery<HTMLButtonElement>(host, '[data-trigger-id="ci"] .tg-row-delete-btn')
      await actClick(whDel)
      await actClick(mustQuery(document.body, '[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(spy.actionCalls[2], { actionId: 'webhook_delete', input: { id: 'ci' } })
      assert.equal(whDel.getAttribute('aria-busy'), 'true')
      await release()
      assert.deepEqual([spy.notifyCalls[2]?.message, spy.notifyCalls[2]?.tone ?? 'info'], ['Deleted webhook endpoint "ci".', 'info'])
    })

    const drawerSpy = makeSpyCtx()
    await withHostedScreen(drawerSpy, async ({ host, getParams, paramCalls }) => {
      assert.ok(host.querySelector('.screen-header .screen-heading'))
      await actClick(host.querySelector('[data-trigger-id="broken"] .helmx-list-row-trigger'))
      await flushAct(1)
      assert.deepEqual(paramCalls.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })
      const dialog = mustQuery(host, '[role="dialog"].primary-drawer-content')
      assert.ok(/broken/.test(dialog.textContent ?? '') && /0 \* \* \* \*/.test(dialog.textContent ?? '') && /失败任务/.test(dialog.textContent ?? '') && dialog.querySelector('.callout.callout-error'))

      await actClick(dialog.querySelector('button[aria-label="Close"]'))
      await flushAct(1)
      assert.ok(paramCalls.at(-1)?.patch.trigger === undefined && !host.querySelector('[role="dialog"].primary-drawer-content'))

      const dailyRow = mustQuery(host, '[data-trigger-id="daily-report"]')
      assert.ok(dailyRow.querySelector('.helmx-status-light[data-tone="failed"]'))
      await actClick(dailyRow.querySelector('.helmx-list-row-trigger'))
      await flushAct(1)
      const runDialog = mustQuery(host, '[role="dialog"].primary-drawer-content')
      assert.ok(/Recent runs/.test(runDialog.textContent ?? '') && /#901/.test(runDialog.textContent ?? '') && /upstream 502/.test(runDialog.textContent ?? ''))
      await actClick(runDialog.querySelector('[data-run-id="901"] .helmx-list-row-trigger'))
      assert.deepEqual(drawerSpy.openConversationDrawerCalls, [901])
      await actClick(runDialog.querySelector('.tg-run-open-btn'))
      assert.deepEqual(drawerSpy.openScreenCalls.map((c) => c.target), ['conversation:901'])
      await actClick(runDialog.querySelector('button[aria-label="Close"]'))
      await flushAct(1)

      await actClick(findTab(host, 'Webhook'))
      await actClick(host.querySelector('[data-trigger-id="ci"] .helmx-list-row-trigger'))
      await flushAct(1)
      assert.deepEqual(paramCalls.at(-1), { patch: { trigger: 'webhook:ci' }, options: { push: true } })
      const whDialog = mustQuery(host, '[role="dialog"].primary-drawer-content')
      assert.ok(/CI 构建/.test(whDialog.textContent ?? '') && !/hasSecret/.test(whDialog.textContent ?? ''))
      await actClick(buttonByText(whDialog, 'Delete'))
      await actClick(host.querySelector('[role="alertdialog"] button.btn-danger'))
      await flushAct(1)
      assert.equal(getParams()['trigger'], undefined)
    })
  })

  test('settingsPanel、zh-CN locale 与 ProfileTriggersSection（过滤、触发导航、空态与中文）', async () => {
    const spy = makeSpyCtx()
    await withCtx(spy, e(C.TriggersSettingsPanel), async (host) => {
      for (const re of [/Triggers/, /Cron jobs/, /Webhook endpoints/, /helmx CLI/]) assert.match(host.textContent ?? '', re)
      await actClick(buttonByText(host, 'Open trigger manager'))
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['screen:builtin:triggers/manager'])
    })

    const zhSpy = makeSpyCtx('zh-CN')
    await withCtx(zhSpy, managerEl(), (host) => { for (const re of [/触发器管理/, /Cron 定时任务/, /Webhook 端点/, /立即触发/]) assert.match(host.textContent ?? '', re) })
    await withCtx(zhSpy, e(C.TriggersSettingsPanel), (host) => { for (const re of [/Cron 任务数/, /Webhook 端点数/, /打开触发器管理/]) assert.match(host.textContent ?? '', re) })

    setBuiltinClientStub({
      docs: {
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
      conversations: [makeConversation({ id: 951, title: 'Webhook · coder-ci', profileId: 'coder', ownedBy: 'helmx', tags: ['trigger', 'webhook:coder-ci'], cwd: '/tmp', model: 'faux/faux-1', status: 'error', lastError: 'hook failed', stateChangeSeq: 1, completionSeq: 1, createdAt: 1_800_000_100_000, updatedAt: 1_800_000_105_000 })],
    })
    try {
      await withCtx(makeSpyCtx(), e(C.ProfileTriggersSection, { profileId: 'assistant', isNew: true, disabled: false }), (host) => {
        assert.ok(host.textContent === '' && !host.querySelector('[data-profile-triggers-section]'))
      })

      const spyA = makeSpyCtx()
      await withCtx(spyA, e(C.ProfileTriggersSection, { profileId: 'assistant', isNew: false, disabled: false }), async (host) => {
        assert.ok(host.querySelectorAll('[data-profile-trigger-kind="cron"]').length === 1 && host.querySelectorAll('[data-profile-trigger-kind="webhook"]').length === 1)
        assert.ok(host.querySelector('[data-profile-trigger-id="implicit-default"]') && host.querySelector('[data-profile-trigger-id="default-hook"]'))
        for (const h of ['explicit-conv-cron', 'explicit-conv-hook', 'coder-broken']) assert.ok(!host.querySelector(`[data-profile-trigger-id="${h}"]`))
        assert.ok(/0 9 \* \* \*/.test(host.textContent ?? '') && /\/webhook\/default-hook/.test(host.textContent ?? '') && !/\p{Extended_Pictographic}/u.test(host.textContent ?? ''))

        await actClick(host.querySelector('[data-profile-trigger-id="implicit-default"] .helmx-list-row-trailing button'))
        await flushAct(1)
        assert.deepEqual(spyA.actionCalls, [{ actionId: 'cron_trigger', input: { id: 'implicit-default' } }])
        assert.equal(spyA.notifyCalls.length, 1)

        await actClick(host.querySelector('[data-profile-trigger-id="implicit-default"] .helmx-list-row-trigger'))
        assert.equal(spyA.openScreenCalls.at(-1)?.target, 'screen:builtin:triggers/manager?tab=cron&trigger=cron%3Aimplicit-default')
        await actClick(buttonByText(host, 'Open in Triggers'))
        assert.equal(spyA.openScreenCalls.at(-1)?.target, 'screen:builtin:triggers/manager')
      })

      await withCtx(makeSpyCtx('zh-CN'), e(C.ProfileTriggersSection, { profileId: 'coder', isNew: false, disabled: false }), (host) => {
        for (const re of [/触发器/, /停用/, /node offline/, /\/webhook\/coder-ci/, /hook failed/, /打开管理/]) assert.match(host.textContent ?? '', re)
        assert.ok(host.querySelector('[data-profile-trigger-id="coder-ci"] .helmx-status-light[data-tone="failed"]') && !/\p{Extended_Pictographic}/u.test(host.textContent ?? ''))
      })

      const spyEmpty = makeSpyCtx()
      await withCtx(spyEmpty, e(C.ProfileTriggersSection, { profileId: 'unused-profile', isNew: false, disabled: false }), async (host) => {
        assert.match(host.textContent ?? '', /No cron jobs or webhooks bound to this profile yet/)
        const btns = host.querySelectorAll('button')
        assert.equal(btns.length, 1)
        await actClick(btns[0])
        assert.deepEqual(spyEmpty.openScreenCalls.map((c) => c.target), ['screen:builtin:triggers/manager'])
      })
    } finally { restoreDefaultStub() }
  })
})
