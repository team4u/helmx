/**
 * builtin:triggers 插件 client 组件测试（真实编译产物 + 共享宿主 SDK + DOM 事件）。
 * 覆盖：manager screen（单栏 segmented 工具栏、搜索筛选、cron/webhook 名册、行动作与互斥、加载/空态、
 * secret 边界、详情抽屉与实时运行记录）、settingsPanel 与 ProfileTriggersSection。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  PluginClientContext as PluginClientContextType,
  ProfileDetailSlotProps,
  ScreenProps,
} from '@helmx/protocol'
import type { HelmxLocale } from '@helmx/ui'
import { PluginClientContext } from '@helmx/plugin-client'
import {
  importBuiltinClientModule,
  mountSharedPluginNamespaces,
  setBuiltinClientStub,
} from './helpers/builtin-clients.js'
import {
  actClick,
  actType,
  buttonByText,
  ensureHappyDom,
  flushAct,
  mountDomRoot,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { deferred, makeConversation, makeSpyHost } from './helpers/fixtures.js'

const e = React.createElement
ensureHappyDom()

interface Components {
  TriggersManagerScreen: (p: Partial<ScreenProps> & { inlineDrawer?: boolean }) => React.ReactElement
  TriggersSettingsPanel: () => React.ReactElement
  ProfileTriggersSection: (p: ProfileDetailSlotProps) => React.ReactElement | null
}

function findTab(container: HTMLElement, text: string): HTMLButtonElement {
  const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) =>
    (el.textContent ?? '').includes(text),
  )
  assert.ok(tab !== undefined, `expected tab containing "${text}"`)
  return tab
}

const makeSpyCtx = (
  locale: HelmxLocale = 'en',
  callAction?: PluginClientContextType['callAction'],
) =>
  makeSpyHost({
    pluginId: 'builtin:triggers',
    theme: 'dark',
    locale,
    ...(callAction !== undefined ? { callAction } : {}),
  })

const withCtx = <T,>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (host: HTMLElement) => T | Promise<T>,
) =>
  withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, element), async ({ host }) => {
    await flushAct(1)
    return fn(host)
  })

let components: Components

describe('triggers-client-interactions', () => {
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

  const SAMPLE_RUNS = [
    makeConversation({
      id: 901,
      title: 'Cron · daily-report · 09:00',
      ownedBy: 'helmx',
      tags: ['trigger', 'cron:daily-report'],
      cwd: '/tmp',
      model: 'faux/faux-1',
      status: 'error',
      lastError: 'upstream 502',
      stateChangeSeq: 3,
      completionSeq: 1,
      unread: true,
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_010_000,
    }),
    makeConversation({
      id: 902,
      title: 'Webhook · ci · 09:05',
      ownedBy: 'helmx',
      tags: ['trigger', 'webhook:ci'],
      cwd: '/tmp',
      model: 'faux/faux-1',
      status: 'done',
      stateChangeSeq: 2,
      completionSeq: 1,
      createdAt: 1_800_000_300_000,
      updatedAt: 1_800_000_305_000,
    }),
  ]

  const restoreDefaultStub = () =>
    setBuiltinClientStub({ docs: { crons: CRONS_DOC, webhooks: WEBHOOKS_DOC }, conversations: SAMPLE_RUNS })

  const managerEl = (extra: Partial<ScreenProps> & { inlineDrawer?: boolean } = {}) =>
    e(components.TriggersManagerScreen, {
      pluginId: 'builtin:triggers',
      screenId: 'manager',
      isSplit: false,
      params: {},
      setParams: () => {},
      ...extra,
    })

  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [managerMod, settingsMod, profileSectionMod] = await Promise.all([
      importBuiltinClientModule('builtin:triggers', 'manager.tsx'),
      importBuiltinClientModule('builtin:triggers', 'settings.tsx'),
      importBuiltinClientModule('builtin:triggers', 'profile-section.tsx'),
    ])
    assert.deepEqual(
      Object.keys(profileSectionMod).filter((k) => k !== '__helmxClientCss').sort(),
      ['ProfileTriggersSection'],
      'profile-section.tsx must remain Fast Refresh compliant (component export only)',
    )
    components = {
      TriggersManagerScreen: managerMod['TriggersManagerScreen'] as Components['TriggersManagerScreen'],
      TriggersSettingsPanel: settingsMod['TriggersSettingsPanel'] as Components['TriggersSettingsPanel'],
      ProfileTriggersSection: profileSectionMod['ProfileTriggersSection'] as Components['ProfileTriggersSection'],
    }
    restoreDefaultStub()
  })

  async function mountHostedScreen(ctx: PluginClientContextType, initialParams: Record<string, string> = {}) {
    let latestParams = { ...initialParams }
    const paramCalls: Array<{ patch: Record<string, string | undefined>; options?: { push?: boolean } }> = []
    function Harness() {
      const [params, setParamsState] = React.useState<Record<string, string>>(initialParams)
      latestParams = params
      return e(
        PluginClientContext.Provider,
        { value: ctx },
        managerEl({
          params,
          inlineDrawer: true,
          setParams: (patch, options) => {
            paramCalls.push({ patch, options })
            setParamsState((prev) => {
              const next = { ...prev }
              for (const [k, v] of Object.entries(patch)) {
                if (v === undefined) delete next[k]
                else next[k] = v
              }
              latestParams = next
              return next
            })
          },
        }),
      )
    }
    const mounted = await mountDomRoot(e(Harness))
    await flushAct(1)
    return { host: mounted.host, getParams: () => latestParams, paramCalls, unmount: mounted.unmount }
  }

  test('manager screen：单栏工具栏（SegmentedControl + TabCount + SearchBox）与 Cron 名册行渲染', async () => {
    await withCtx(makeSpyCtx(), managerEl(), async (host) => {
      assert.ok(host.querySelector('.screen-toolbar-bar .screen-toolbar') !== null)
      assert.ok(host.querySelector('.helmx-table') === null)
      for (const re of [
        /Triggers/,
        /Cron jobs/,
        /Webhook endpoints/,
        /daily-report/,
        /生成日报/,
        /Enabled/,
        /Disabled/,
        /投递失败：目标会话不存在/,
      ]) {
        assert.match(host.textContent ?? '', re)
      }
      assert.deepEqual([...host.querySelectorAll('.helmx-tab-count')].map((el) => el.textContent?.trim()), ['2', '1'])
      assert.equal(host.querySelectorAll('.helmx-list-row[data-trigger-kind="cron"]').length, 2)

      const searchInput = host.querySelector<HTMLInputElement>('.search-box-toolbar input')
      assert.ok(searchInput !== null)
      await actType(searchInput, 'broken', { dispatchChange: true })
      assert.equal(host.querySelectorAll('.helmx-list-row[data-trigger-kind="cron"]').length, 1)
      assert.ok(host.querySelector('[data-trigger-id="broken"]') !== null)
      await actType(searchInput, '', { dispatchChange: true })
      assert.equal(host.querySelectorAll('.helmx-list-row[data-trigger-kind="cron"]').length, 2)
    })
  })

  test('manager screen：cron / webhook 行动作立即触发与删除；在途时统一禁用全部行按钮', async () => {
    let gate = deferred<void>()
    const spy = makeSpyCtx('en', async () => {
      await gate.promise
      return {}
    })
    const release = async () => {
      await act(async () => {
        gate.resolve()
      })
      gate = deferred<void>()
    }

    await withCtx(spy, managerEl(), async (host) => {
      const trigger = host.querySelector<HTMLButtonElement>('[data-trigger-id="daily-report"] .helmx-list-row-trailing button')
      assert.ok(trigger !== null && trigger.textContent?.includes('Trigger now'))
      await actClick(trigger)
      assert.deepEqual(spy.actionCalls[0], { actionId: 'cron_trigger', input: { id: 'daily-report' } })

      const cronRowButtons = [
        ...host.querySelectorAll<HTMLButtonElement>(
          '.helmx-list-row .helmx-list-row-trailing button, .helmx-list-row .helmx-list-row-actions button',
        ),
      ]
      assert.equal(cronRowButtons.length, 4)
      assert.equal(trigger.getAttribute('aria-busy'), 'true')
      for (const b of cronRowButtons) {
        assert.equal(b.disabled, true)
        if (b !== trigger) assert.equal(b.getAttribute('aria-busy'), null)
      }
      await release()
      assert.deepEqual([spy.notifyCalls[0]?.message, spy.notifyCalls[0]?.tone ?? 'info'], [
        'Triggered cron job "daily-report".',
        'info',
      ])
      assert.equal(trigger.getAttribute('aria-busy'), null)
      for (const b of cronRowButtons) assert.equal(b.disabled, false)

      const dailyDeleteBtn = host.querySelector<HTMLButtonElement>('[data-trigger-id="daily-report"] .tg-row-delete-btn')
      assert.ok(dailyDeleteBtn !== null)
      await actClick(dailyDeleteBtn)
      assert.equal(spy.actionCalls.length, 1)
      const cancelDialog = document.body.querySelector('[role="alertdialog"]')
      assert.ok(cancelDialog !== null)
      await actClick(buttonByText(cancelDialog, 'Cancel'))
      assert.equal(spy.actionCalls.length, 1)

      await actClick(dailyDeleteBtn)
      await actClick(document.body.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(spy.actionCalls[1], { actionId: 'cron_delete', input: { id: 'daily-report' } })
      assert.equal(dailyDeleteBtn.getAttribute('aria-busy'), 'true')
      await release()
      assert.deepEqual([spy.notifyCalls[1]?.message, spy.notifyCalls[1]?.tone ?? 'info'], [
        'Deleted cron job "daily-report".',
        'info',
      ])

      await actClick(findTab(host, 'Webhook'))
      const whDeleteBtn = host.querySelector<HTMLButtonElement>('[data-trigger-id="ci"] .tg-row-delete-btn')
      assert.ok(whDeleteBtn !== null)
      await actClick(whDeleteBtn)
      await actClick(document.body.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger'))
      assert.deepEqual(spy.actionCalls[2], { actionId: 'webhook_delete', input: { id: 'ci' } })
      assert.equal(whDeleteBtn.getAttribute('aria-busy'), 'true')
      await release()
      assert.deepEqual([spy.notifyCalls[2]?.message, spy.notifyCalls[2]?.tone ?? 'info'], [
        'Deleted webhook endpoint "ci".',
        'info',
      ])
    })
  })

  test('manager screen：切换 Webhook 标签渲染名册与 secret 边界提示', async () => {
    await withCtx(makeSpyCtx(), managerEl(), async (host) => {
      await actClick(findTab(host, 'Webhook'))
      assert.equal(host.querySelectorAll('.helmx-list-row[data-trigger-kind="webhook"]').length, 1)
      assert.match(host.textContent ?? '', /ci/)
      assert.match(host.textContent ?? '', /CI 构建/)
      assert.match(host.textContent ?? '', /Secrets are never shown in docs/)
      assert.doesNotMatch(host.textContent ?? '', /hasSecret/)
    })
  })

  test('manager screen：doc 未到达展示加载态、空 doc 展示空状态', async () => {
    const spy = makeSpyCtx()
    setBuiltinClientStub({ docs: { crons: undefined, webhooks: undefined } })
    try {
      await withCtx(spy, managerEl(), async (host) => {
        assert.match(host.textContent ?? '', /Loading cron jobs…/)
        await actClick(findTab(host, 'Webhook'))
        assert.match(host.textContent ?? '', /Loading webhooks…/)
      })
      setBuiltinClientStub({ docs: { crons: { version: 1, jobs: [] }, webhooks: { webhooks: [] } } })
      await withCtx(spy, managerEl(), (host) => {
        assert.match(host.textContent ?? '', /No cron jobs yet/)
        assert.doesNotMatch(host.textContent ?? '', /Loading/)
      })
    } finally {
      restoreDefaultStub()
    }
  })

  test('manager screen：动作失败显式展示错误不静默', async () => {
    const failing = makeSpyCtx('en', async () => {
      throw new Error('目标会话不存在')
    })
    await withCtx(failing, managerEl(), async (host) => {
      await actClick(host.querySelector<HTMLButtonElement>('[data-trigger-id="daily-report"] .helmx-list-row-trailing button'))
      await flushAct(1)
      assert.match(host.textContent ?? '', /cron_trigger failed: 目标会话不存在/)
      assert.ok(host.querySelector('.callout.callout-error'))
    })
  })

  test('manager screen：Screen .screen-heading 排版，点击 Cron / Webhook 名册行打开右侧详情抽屉', async () => {
    const mounted = await mountHostedScreen(makeSpyCtx())
    const { host } = mounted
    try {
      assert.ok(host.querySelector('.screen-header .screen-heading'))

      await actClick(host.querySelector<HTMLButtonElement>('[data-trigger-id="broken"] .helmx-list-row-trigger'))
      await flushAct(1)
      assert.deepEqual(mounted.paramCalls.at(-1), { patch: { trigger: 'cron:broken' }, options: { push: true } })

      const dialog = host.querySelector('[role="dialog"].primary-drawer-content')
      assert.ok(dialog)
      assert.match(dialog.textContent ?? '', /broken/)
      assert.match(dialog.textContent ?? '', /0 \* \* \* \*/)
      assert.match(dialog.textContent ?? '', /失败任务/)
      assert.ok(dialog.querySelector('.callout.callout-error'))

      await actClick(dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]'))
      await flushAct(1)
      assert.deepEqual(mounted.paramCalls.at(-1), { patch: { trigger: undefined }, options: undefined })
      assert.ok(host.querySelector('[role="dialog"].primary-drawer-content') === null)

      await actClick(findTab(host, 'Webhook'))
      await actClick(host.querySelector<HTMLButtonElement>('[data-trigger-id="ci"] .helmx-list-row-trigger'))
      await flushAct(1)
      assert.deepEqual(mounted.paramCalls.at(-1), { patch: { trigger: 'webhook:ci' }, options: { push: true } })
      const whDialog = host.querySelector('[role="dialog"].primary-drawer-content')
      assert.ok(whDialog)
      assert.match(whDialog.textContent ?? '', /CI 构建/)
      assert.doesNotMatch(whDialog.textContent ?? '', /hasSecret/)

      await actClick(buttonByText(whDialog, 'Delete'))
      await actClick(host.querySelector<HTMLButtonElement>('[role="alertdialog"] button.btn-danger'))
      await flushAct(1)
      assert.equal(mounted.getParams()['trigger'], undefined)
    } finally {
      mounted.unmount()
    }
  })

  test('manager screen：实时运行记录从 conversations 投影至 SDK List，支持抽屉速览与整页打开', async () => {
    const spy = makeSpyCtx()
    const mounted = await mountHostedScreen(spy)
    const { host } = mounted
    try {
      const dailyRow = host.querySelector<HTMLElement>('[data-trigger-id="daily-report"]')
      assert.ok(dailyRow !== null)
      assert.ok(dailyRow.querySelector('.helmx-status-light[data-tone="failed"]') !== null)

      await actClick(dailyRow.querySelector<HTMLButtonElement>('.helmx-list-row-trigger'))
      await flushAct(1)

      const dialog = host.querySelector('[role="dialog"].primary-drawer-content')
      assert.ok(dialog)
      assert.match(dialog.textContent ?? '', /Recent runs/)
      assert.match(dialog.textContent ?? '', /#901/)
      assert.match(dialog.textContent ?? '', /upstream 502/)

      await actClick(dialog.querySelector<HTMLButtonElement>('[data-run-id="901"] .helmx-list-row-trigger'))
      assert.deepEqual(spy.openConversationDrawerCalls, [901])

      await actClick(dialog.querySelector<HTMLButtonElement>('.tg-run-open-btn'))
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:901'])
    } finally {
      mounted.unmount()
    }
  })

  test('settingsPanel：计数、CLI 引导与打开管理入口', async () => {
    const spy = makeSpyCtx()
    await withCtx(spy, e(components.TriggersSettingsPanel), async (host) => {
      for (const re of [/Triggers/, /Cron jobs/, /Webhook endpoints/, /helmx CLI/]) {
        assert.match(host.textContent ?? '', re)
      }
      await actClick(buttonByText(host, 'Open trigger manager'))
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['screen:builtin:triggers/manager'])
    })
  })

  test('zh-CN locale：Triggers 管理页与设置面板切为中文文案', async () => {
    const spy = makeSpyCtx('zh-CN')
    await withCtx(spy, managerEl(), (host) => {
      for (const re of [/触发器管理/, /Cron 定时任务/, /Webhook 端点/, /立即触发/]) {
        assert.match(host.textContent ?? '', re)
      }
    })
    await withCtx(spy, e(components.TriggersSettingsPanel), (host) => {
      for (const re of [/Cron 任务数/, /Webhook 端点数/, /打开触发器管理/]) {
        assert.match(host.textContent ?? '', re)
      }
    })
  })

  test('ProfileTriggersSection：新建态隐藏、按 profileId 过滤、触发与导航、空态与中文', async () => {
    setBuiltinClientStub({
      docs: {
        crons: {
          version: 1,
          jobs: [
            {
              id: 'implicit-default',
              schedule: '0 9 * * *',
              text: '巡检',
              mode: 'isolated',
              keepLast: 10,
              enabled: true,
              timezone: 'UTC',
              catchUp: false,
              lastRunAt: 1_800_000_000_000,
            },
            {
              id: 'coder-broken',
              schedule: '*/15 * * * *',
              text: '检查',
              mode: 'dedicated',
              profileId: 'coder',
              enabled: false,
              timezone: 'UTC',
              catchUp: false,
              lastError: 'node offline',
            },
            {
              id: 'explicit-conv-cron',
              schedule: '0 8 * * *',
              text: '注入会话',
              targetConversationId: 42,
              enabled: true,
              timezone: 'UTC',
              catchUp: false,
            },
          ],
        },
        webhooks: {
          webhooks: [
            {
              id: 'default-hook',
              hasSecret: true,
              description: '默认入站',
              mode: 'isolated',
              keepLast: 5,
              createdAt: 1_800_000_000_000,
            },
            {
              id: 'coder-ci',
              hasSecret: true,
              description: 'CI 告警',
              mode: 'isolated',
              profileId: 'coder',
              keepLast: 10,
              createdAt: 1_800_000_000_000,
            },
            { id: 'explicit-conv-hook', hasSecret: true, targetConversationId: 42, createdAt: 1_800_000_000_000 },
          ],
        },
      },
      conversations: [
        makeConversation({
          id: 951,
          title: 'Webhook · coder-ci',
          profileId: 'coder',
          ownedBy: 'helmx',
          tags: ['trigger', 'webhook:coder-ci'],
          cwd: '/tmp',
          model: 'faux/faux-1',
          status: 'error',
          lastError: 'hook failed',
          stateChangeSeq: 1,
          completionSeq: 1,
          createdAt: 1_800_000_100_000,
          updatedAt: 1_800_000_105_000,
        }),
      ],
    })

    try {
      await withCtx(makeSpyCtx(), e(
        components.ProfileTriggersSection,
        { profileId: 'assistant', isNew: true, disabled: false },
      ), (host) => {
        assert.equal(host.textContent, '')
        assert.ok(host.querySelector('[data-profile-triggers-section]') === null)
      })

      const spyAssistant = makeSpyCtx()
      await withCtx(spyAssistant, e(
        components.ProfileTriggersSection,
        { profileId: 'assistant', isNew: false, disabled: false },
      ), async (host) => {
        assert.equal(host.querySelectorAll('[data-profile-trigger-kind="cron"]').length, 1)
        assert.equal(host.querySelectorAll('[data-profile-trigger-kind="webhook"]').length, 1)
        assert.ok(host.querySelector('[data-profile-trigger-id="implicit-default"]') !== null)
        assert.ok(host.querySelector('[data-profile-trigger-id="default-hook"]') !== null)
        for (const hidden of ['explicit-conv-cron', 'explicit-conv-hook', 'coder-broken']) {
          assert.ok(host.querySelector(`[data-profile-trigger-id="${hidden}"]`) === null)
        }
        assert.match(host.textContent ?? '', /0 9 \* \* \*/)
        assert.match(host.textContent ?? '', /\/webhook\/default-hook/)
        assert.equal(/\p{Extended_Pictographic}/u.test(host.textContent ?? ''), false)

        await actClick(host.querySelector<HTMLButtonElement>('[data-profile-trigger-id="implicit-default"] .helmx-list-row-trailing button'))
        await flushAct(1)
        assert.deepEqual(spyAssistant.actionCalls, [{ actionId: 'cron_trigger', input: { id: 'implicit-default' } }])
        assert.equal(spyAssistant.notifyCalls.length, 1)

        await actClick(host.querySelector<HTMLButtonElement>('[data-profile-trigger-id="implicit-default"] .helmx-list-row-trigger'))
        assert.equal(
          spyAssistant.openScreenCalls.at(-1)?.target,
          'screen:builtin:triggers/manager?tab=cron&trigger=cron%3Aimplicit-default',
        )

        await actClick(buttonByText(host, 'Open in Triggers'))
        assert.equal(spyAssistant.openScreenCalls.at(-1)?.target, 'screen:builtin:triggers/manager')
      })

      await withCtx(makeSpyCtx('zh-CN'), e(
        components.ProfileTriggersSection,
        { profileId: 'coder', isNew: false, disabled: false },
      ), (host) => {
        for (const re of [/触发器/, /停用/, /node offline/, /\/webhook\/coder-ci/, /hook failed/, /打开管理/]) {
          assert.match(host.textContent ?? '', re)
        }
        assert.ok(host.querySelector('[data-profile-trigger-id="coder-ci"] .helmx-status-light[data-tone="failed"]') !== null)
        assert.equal(/\p{Extended_Pictographic}/u.test(host.textContent ?? ''), false)
      })

      const spyEmpty = makeSpyCtx()
      await withCtx(spyEmpty, e(
        components.ProfileTriggersSection,
        { profileId: 'unused-profile', isNew: false, disabled: false },
      ), async (host) => {
        assert.match(host.textContent ?? '', /No cron jobs or webhooks bound to this profile yet/)
        const buttons = host.querySelectorAll<HTMLButtonElement>('button')
        assert.equal(buttons.length, 1)
        await actClick(buttons[0])
        assert.deepEqual(spyEmpty.openScreenCalls.map((c) => c.target), ['screen:builtin:triggers/manager'])
      })
    } finally {
      restoreDefaultStub()
    }
  })
})
