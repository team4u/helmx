/**
 * builtin:magpie 插件 client 组件测试（真实编译产物 + 共享宿主 SDK + DOM 事件）。
 *
 * 覆盖：
 * - settingsPanel（状态概览 KV、自动刷新间隔、诊断 / 配额双表与开关隐藏、缓存计数标注、
 *   刷新动作与失败显式错误、加载态与空态、无路由追踪区）；
 * - MagpieComposerQuotaStatus（单账号直出、省略泛化 Subscription/Quota 标签、多账号单主账号外层 +
 *   点击 Radix Popover 列表与右上角 X 关闭按钮、showQuotaStatus 开关默认开启与关闭停轮询、
 *   当前模型池严格过滤、待命页 tier/<id> 解引用、原始单位与报错诚实展示、前台自动刷新单飞去重）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerStatusSlotProps, ConversationSummary,
  PluginClientContext as PluginClientContextType } from '@helmx/protocol'
import { actClick, buttonByText, ensureHappyDom, mountDomRoot, withMountedRoot } from './helpers/dom-harness.js'
import { deferred, makeConversation as makeBaseConv } from './helpers/fixtures.js'

ensureHappyDom()
const { resolveLocalizedText } = await import('@helmx/ui')
const { PluginClientContext } = await import('@helmx/plugin-client')
const { importBuiltinClientModule, mountSharedPluginNamespaces,
  setBuiltinClientStub } = await import('./helpers/builtin-clients.js')
const {
  inlineSummaryWindows,
  isAccountExhausted,
  selectModelQuotas,
  resolveEffectiveMagpieModel,
  resolveRefreshIntervalSec,
  resolveShowQuotaStatus,
  shouldShowInlineWindowLabel,
} = await import('../../plugins/src/magpie/client/quota-model.js')
const { parseStatus } = await import('../../plugins/src/magpie/client/models.js')
const { createMagpieAutoRefreshCoordinator } = await import('../../plugins/src/magpie/client/auto-refresh.js')
type HelmxLocale = 'en' | 'zh-CN'

const e = React.createElement

let MagpieSettingsPanel: () => React.ReactElement
let MagpieComposerQuotaStatus: (props: ComposerStatusSlotProps) => React.ReactElement | null

describe('magpie-client-interactions', () => {
  beforeAll(async () => {
    mountSharedPluginNamespaces()
    const [settingsMod, quotaMod] = await Promise.all([
      importBuiltinClientModule('builtin:magpie', 'settings.tsx'),
      importBuiltinClientModule('builtin:magpie', 'composer-quota.tsx'),
    ])
    MagpieSettingsPanel = settingsMod['MagpieSettingsPanel'] as () => React.ReactElement
    MagpieComposerQuotaStatus = quotaMod['MagpieComposerQuotaStatus'] as (props: ComposerStatusSlotProps) =>
      React.ReactElement | null
    setBuiltinClientStub({ docs: { status: STATUS_DOC } })
  })

  afterEach(() => {
    setBuiltinClientStub({ docs: { status: STATUS_DOC }, config: {} })
  })

  interface SpyCtx extends PluginClientContextType {
    actionCalls: Array<{ actionId: string; input: unknown }>
    notifications: Array<{ message: string; tone: string }>
  }

  function makeSpyCtx(locale: HelmxLocale = 'en'): SpyCtx {
    const actionCalls: Array<{ actionId: string; input: unknown }> = []
    const notifications: Array<{ message: string; tone: string }> = []
    const base: PluginClientContextType = {
      pluginId: 'builtin:magpie',
      callAction: async (actionId, input) => {
        actionCalls.push({ actionId, input })
        return {}
      },
      fetchRoute: async () => {
        throw new Error('fetchRoute not implemented in test stub')
      },
      submitInput: async () => {},
      openScreen: () => {},
      openSplitScreen: () => {},
      openAgentStandby: () => {},
      openConversationDrawer: () => {},
      openArtifact: () => {},
      openWorkbench: () => {},
      closeWorkbench: () => {},
      notify: (message, tone = 'info') => {
        notifications.push({ message, tone })
      },
      getPluginDoc: async () => undefined,
      getPluginSessionDoc: async () => undefined,
      theme: 'dark',
      locale,
      translate: (text) => resolveLocalizedText(text, locale),
    }
    return Object.assign(base, { actionCalls, notifications })
  }

  const makeConversation = (model: string): ConversationSummary =>
    makeBaseConv(1,
      { title: 'Conv 1', cwd: '/tmp', model, thinkingLevel: '', completionSeq: 0, createdAt: 0, updatedAt: 0 })

  const withSettings = <T,>(ctx: PluginClientContextType, fn: (host: HTMLElement) => Promise<T> | T) =>
    withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, e(MagpieSettingsPanel, {})), async ({ host }) => {
      await act(async () => {})
      return fn(host)
    })

  const withComposerQuota = <T,>(
    ctx: PluginClientContextType,
    props: ComposerStatusSlotProps,
    fn: (host: HTMLElement) => Promise<T> | T,
  ) =>
    withMountedRoot(e(PluginClientContext.Provider, { value: ctx }, e(MagpieComposerQuotaStatus, props)),
      async ({ host }) => {
      await act(async () => {})
      return fn(host)
    })

  const STATUS_DOC = {
    gatewayUrl: 'http://127.0.0.1:3425',
    configuredRoot: false,
    local: true,
    reachable: true,
    modelCount: 12,
    lastRefreshedAt: 1_800_000_000_000,
    summaryText: 'Magpie · 12 模型',
    modelOwners: {},
    quotas: [
      { provider: 'opencode-go', account: 'team', windowLabel: '5h', remainingPercent: 16, resetText: '3h' },
      { provider: 'moonshot', windowLabel: 'daily', remainingPercent: 60 },
    ],
    diagnostics: [],
  }

  const MULTI_ACCOUNT_DOC = {
    ...STATUS_DOC,
    quotasRefreshedAt: 1_800_000_000_000,
    modelOwners: {
      'auto/gemini-4-carbon': 'antigravity-bridge',
      'auto/claude-sonnet-4.6': 'antigravity-bridge',
      'auto/glm-5.3': 'zhipu',
      'auto/gpt-6.2-sol': 'newapi',
      'codex/gpt-5.2': 'codex',
      'ai-studio/gemini-flash': 'ai-studio',
      'workbuddy/wb-1': 'workbuddy',
    },
    quotas: [
      { provider: 'antigravity-bridge', account: 'ites', windowLabel: 'Gemini · 7 days', pool: 'Gemini',
        remainingPercent: 100, resetText: '2026-11-28' },
      { provider: 'antigravity-bridge', account: 'ites', windowLabel: 'Gemini · 5 hours', pool: 'Gemini',
        remainingPercent: 100, resetText: '5h' },
      { provider: 'antigravity-bridge', account: 'ites', windowLabel: 'Claude & GPT · 7 days', pool: 'Claude & GPT',
        remainingPercent: 100, resetText: '2026-11-28' },
      { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Gemini · 7 days', pool: 'Gemini',
        remainingPercent: 99, resetText: '2026-11-28' },
      { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Gemini · 5 hours', pool: 'Gemini',
        remainingPercent: 96, resetText: '2h' },
      { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Claude & GPT · 7 days',
        pool: 'Claude & GPT', remainingPercent: 80, resetText: '2026-11-28' },
      { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Claude & GPT · 5 hours',
        pool: 'Claude & GPT', remainingPercent: 75, resetText: '4h' },
      { provider: 'antigravity-bridge', account: 'claude-only', windowLabel: 'Claude & GPT · 5 hours',
        pool: 'Claude & GPT', remainingPercent: 50, resetText: '3h' },
      { provider: 'zhipu', account: 'max', windowLabel: 'MCP · Month', remainingPercent: 100, resetText: '2026-11-28' },
      { provider: 'zhipu', account: 'max', windowLabel: '5 hours', remainingPercent: 99, resetText: '4h' },
      { provider: 'codex', account: 'dev@example.com', windowLabel: '5 hours', remainingPercent: 88, resetText: '1h' },
      { provider: 'codex', account: 'dev@example.com', windowLabel: 'Image generation', remainingPercent: 100 },
      { provider: 'workbuddy', account: 'Jay', windowLabel: 'Credits', remainingPercent: -1, displayText: '0 / 6900' },
      { provider: 'workbuddy', account: 'Jay', windowLabel: 'Extra', remainingPercent: -1, unlimited: true,
        displayText: '∞' },
      { provider: 'ai-studio', account: 'key-a03f', remainingPercent: -1, error: 'no admin API available',
        windowLabel: 'error: no admin API available' },
    ],
  }

  test('前台自动刷新：默认 5s 生效、分屏双实例单飞去重不重复发请求', async () => {
    setBuiltinClientStub({ docs: { status: MULTI_ACCOUNT_DOC }, config: { refreshIntervalSec: 5 } })
    const firstGate = deferred<void>()
    const spy = makeSpyCtx('en')
    spy.callAction = async (actionId, input) => {
      spy.actionCalls.push({ actionId, input })
      await firstGate.promise
      return { refreshed: true, modelCount: 6, reachable: true }
    }
    const pane1 = await mountDomRoot(
      e(PluginClientContext.Provider, { value: spy },
        e(MagpieComposerQuotaStatus, { conversation: makeConversation('magpie/auto/gemini-4-carbon') })),
    )
    const pane2 = await mountDomRoot(
      e(PluginClientContext.Provider, { value: spy },
        e(MagpieComposerQuotaStatus, { conversation: makeConversation('magpie/auto/glm-5.3') })),
    )
    try {
      await act(async () => {})
      assert.equal(spy.actionCalls.length, 1)
      assert.deepEqual(spy.actionCalls[0], { actionId: 'refresh', input: { onlyIfChanged: true } })
      firstGate.resolve()
      await act(async () => {})
    } finally {
      pane1.unmount()
      pane2.unmount()
    }
  })

  test('状态概览：KV 网关地址 / 可达 / 模型数 / 自动刷新间隔 / 最近刷新（无路由组项、无多余 screen-header）', async () => {
    await withSettings(makeSpyCtx(), (host) => {
      assert.ok(host.querySelector('.screen-container') === null)
      assert.ok(host.querySelector('.screen-header') === null)
      assert.ok(host.querySelector('.screen-section .kv-grid') !== null)
      const text = host.textContent ?? ''
      for (const pat of [/Magpie Gateway/, /Magpie · 12 模型/, /http:\/\/127\.0\.0\.1:3425/, /Local loopback/, /Models/,
        /Auto-refresh interval/, /5s/]) {
        assert.match(text, pat)
      }
      for (const pat of [/Route groups/, /Models \(cached\)/, /Last error/]) {
        assert.doesNotMatch(text, pat)
      }
    })
  })

  test('诊断与配额紧凑列表渲染（窗口 / 剩余 / 重置，无窄屏宽表与路由轨迹区）', async () => {
    await withSettings(makeSpyCtx(), (host) => {
      assert.ok(host.querySelector('table') === null)
      const quotaList = host.querySelector('.helmx-list.helmx-list-compact[aria-label="Quotas"]')!
      assert.ok(quotaList !== null && quotaList.querySelectorAll('[role="listitem"]').length === 2)
      const text = host.textContent ?? ''
      for (const pat of [/Diagnostics/, /No diagnostics/, /Quotas/, /opencode-go/, /5h/, /3h/, /moonshot/]) {
        assert.match(text, pat)
      }
      assert.doesNotMatch(text, /Route history/)
    })
  })

  test('reachable=false 时模型数标注缓存、lastError 与诊断如实展示', async () => {
    setBuiltinClientStub({
      docs: {
        status: {
          ...STATUS_DOC,
          reachable: false,
          modelCount: 5,
          summaryText: 'Magpie · 未连接',
          lastError: 'connect ECONNREFUSED',
          diagnostics: ['配额不可用：timeout'],
        },
      },
    })
    await withSettings(makeSpyCtx(), (host) => {
      assert.ok(host.querySelector('table') === null)
      const diagList = host.querySelector('.helmx-list.helmx-list-compact[aria-label="Diagnostics"]')
      assert.ok(diagList !== null && diagList.querySelectorAll('[role="listitem"]').length === 1)
      const text = host.textContent ?? ''
      for (const pat of [/Models \(cached\)/, /connect ECONNREFUSED/, /配额不可用：timeout/, /Magpie · 未连接/]) {
        assert.match(text, pat)
      }
    })
  })

  test('刷新按钮触发 refresh 动作；失败显式展示错误', async () => {
    const spy = makeSpyCtx()
    await withSettings(spy, async (host) => {
      await actClick(buttonByText(host, /Refresh model catalog/)!)
      assert.deepEqual(spy.actionCalls, [{ actionId: 'refresh', input: {} }])
      assert.deepEqual(spy.notifications, [{ message: 'Magpie model catalog refreshed.', tone: 'info' }])
    })

    const failing = makeSpyCtx()
    failing.callAction = async () => {
      throw new Error('网关不可达')
    }
    await withSettings(failing, async (host) => {
      await actClick(buttonByText(host, /Refresh model catalog/)!)
      await act(async () => {})
      assert.match(host.textContent ?? '', /网关不可达/)
      assert.deepEqual(failing.notifications, [])
    })
  })

  test('doc 未到达展示加载态、空 doc 展示空表', async () => {
    const spy = makeSpyCtx()
    setBuiltinClientStub({ docs: { status: undefined } })
    await withSettings(spy, (host) => {
      assert.match(host.textContent ?? '', /Loading gateway status…/)
    })

    setBuiltinClientStub({ docs: { status: { ...STATUS_DOC, quotas: [], diagnostics: [], summaryText: '' } } })
    await withSettings(spy, (host) => {
      const text = host.textContent ?? ''
      assert.match(text, /No quota data/)
      assert.match(text, /No diagnostics/)
      assert.doesNotMatch(text, /Route history|Loading gateway status/)
    })
  })

  test('zh-CN locale：Magpie 设置面板切为中文表头与 KV 文案', async () => {
    await withSettings(makeSpyCtx('zh-CN'), (host) => {
      const text = host.textContent ?? ''
      for (const pat of [/Magpie 网关/, /刷新模型目录/, /本机 loopback/, /自动刷新间隔/, /5s/, /无诊断信息/, /配额/]) {
        assert.match(text, pat)
      }
      assert.doesNotMatch(text, /路由轨迹|路由组数/)
    })
  })

  test('showQuotaStatus 配置开关：默认开启；关闭后隐藏状态栏与设置面板配额并停止前台轮询', async () => {
    assert.equal(resolveShowQuotaStatus(undefined), true)
    assert.equal(resolveShowQuotaStatus({}), true)
    assert.equal(resolveShowQuotaStatus({ showQuotaStatus: true }), true)
    assert.equal(resolveShowQuotaStatus({ showQuotaStatus: false }), false)

    setBuiltinClientStub({ docs: { status: MULTI_ACCOUNT_DOC },
      config: { showQuotaStatus: false, refreshIntervalSec: 5 } })
    const spy = makeSpyCtx('zh-CN')
    await withComposerQuota(spy, { conversation: makeConversation('magpie/auto/gemini-4-carbon') }, (host) => {
      assert.equal(host.textContent, '')
      assert.equal(spy.actionCalls.length, 0)
    })
    await withSettings(spy, (host) => {
      const text = host.textContent ?? ''
      assert.match(text, /Magpie 网关/)
      assert.match(text, /已关闭/)
      assert.doesNotMatch(text, /配额/)
    })
  })

  test('Composer 状态栏：非 Magpie 模型返回 null 且不触发刷新', async () => {
    setBuiltinClientStub({ docs: { status: MULTI_ACCOUNT_DOC }, config: { refreshIntervalSec: 0 } })
    const spy = makeSpyCtx()
    await withComposerQuota(spy, { conversation: makeConversation('anthropic/claude-sonnet-4-6') }, (host) => {
      assert.equal(host.textContent, '')
      assert.equal(spy.actionCalls.length, 0)
    })
  })

  test('Composer 状态栏单账号模型：直接平铺当前模型窗口，剔除 MCP 辅窗口与生图窗口，不显示多账号角标', async () => {
    setBuiltinClientStub({ docs: { status: MULTI_ACCOUNT_DOC }, config: { refreshIntervalSec: 0 } })
    const spy = makeSpyCtx('zh-CN')
    await withComposerQuota(spy, { conversation: makeConversation('magpie/auto/glm-5.3') }, (host) => {
      const text = host.textContent ?? ''
      assert.match(text, /5h/)
      assert.match(text, /99%/)
      assert.match(text, /\(4h\)/)
      assert.doesNotMatch(text, /MCP|zhipu/)
      assert.ok(host.querySelector('.magpie-quota-trigger-more') === null)
    })
    await withComposerQuota(spy, { conversation: makeConversation('magpie/codex/gpt-5.2') }, (host) => {
      const text = host.textContent ?? ''
      assert.match(text, /5h/)
      assert.match(text, /88%/)
      assert.doesNotMatch(text, /Image/)
    })
  })

  test('Composer 状态栏多账号模型：外层仅展示主账号单账号额度 + (+1) 角标；点开列表仅展示当前模型相关账号与池子窗口', async () => {
    setBuiltinClientStub({ docs: { status: MULTI_ACCOUNT_DOC }, config: { refreshIntervalSec: 0 } })
    const spy = makeSpyCtx('zh-CN')
    await withComposerQuota(spy, { conversation: makeConversation('magpie/auto/gemini-4-carbon') }, async (host) => {
      const trigger = host.querySelector<HTMLButtonElement>('button.magpie-quota-trigger')!
      assert.ok(trigger !== null)
      const triggerText = trigger.textContent ?? ''
      assert.match(triggerText, /5h.*96%.*\(2h\)/)
      assert.match(triggerText, /7d.*99%/)
      assert.match(triggerText, /\+1/)
      assert.doesNotMatch(triggerText, /Claude|ites|zhipu|codex/)

      await actClick(trigger)
      const popover = document.body.querySelector<HTMLElement>('.magpie-quota-popover')!
      assert.ok(popover !== null)
      const refreshBtn = popover.querySelector<HTMLButtonElement>('button[aria-label="立即刷新"]')!
      const closeBtn = popover.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!
      assert.ok(refreshBtn !== null && closeBtn !== null)
      assert.ok(document.activeElement === popover)
      assert.ok(document.activeElement !== refreshBtn && document.activeElement !== closeBtn)

      const popText = popover.textContent ?? ''
      for (const pat of [/gemini-4-carbon/, /halt/, /当前/, /ites/]) assert.match(popText, pat)
      assert.doesNotMatch(popText, /claude-only|Claude & GPT|zhipu|codex|workbuddy/)

      await actClick(refreshBtn)
      assert.deepEqual(spy.actionCalls, [{ actionId: 'refresh', input: {} }])

      await actClick(closeBtn)
      assert.ok(document.body.querySelector('.magpie-quota-popover') === null)
    })
  })

  test('Composer 状态栏：支持待命页 effectiveModel 的 tier/<id> 解引用、原始单位与报错诚实展示', async () => {
    setBuiltinClientStub({
      docs: { status: MULTI_ACCOUNT_DOC },
      config: { refreshIntervalSec: 0 },
      hostModels: {
        models: [],
        modelTiers: [{ id: 'architect', model: 'magpie/auto/gemini-4-carbon', available: true,
          thinkingLevels: ['high'] }],
      },
    })
    const spy = makeSpyCtx('en')

    await withComposerQuota(spy, { effectiveModel: 'tier/architect', profileId: 'assistant' }, (host) => {
      assert.match(host.textContent ?? '', /5h.*96%/)
      assert.match(host.textContent ?? '', /\+1/)
    })

    await withComposerQuota(spy, { conversation: makeConversation('magpie/workbuddy/wb-1') }, (host) => {
      assert.match(host.textContent ?? '', /0 \/ 6900/)
      assert.match(host.textContent ?? '', /∞/)
    })

    await withComposerQuota(spy, { conversation: makeConversation('magpie/ai-studio/gemini-flash') }, async (host) => {
      assert.match(host.textContent ?? '', /Quota n\/a/)
      await actClick(host.querySelector<HTMLButtonElement>('button.magpie-quota-trigger')!)
      assert.match(document.body.querySelector('.magpie-quota-popover')?.textContent ?? '', /no admin API available/)
    })
  })

  test('quota-model 与 auto-refresh 纯逻辑：版本专属池优先、刷新间隔钳位、定时触发与单飞抑制', async () => {
    assert.equal(resolveRefreshIntervalSec(undefined), 5)
    assert.equal(resolveRefreshIntervalSec({ refreshIntervalSec: 0 }), 0)
    assert.equal(resolveRefreshIntervalSec({ refreshIntervalSec: 12 }), 12)
    assert.equal(resolveRefreshIntervalSec({ refreshIntervalSec: 99999 }), 3600)

    const model = resolveEffectiveMagpieModel('magpie/auto/gemini-4-argon')!
    const status = parseStatus({
      ...MULTI_ACCOUNT_DOC,
      modelOwners: { 'auto/gemini-4-argon': 'antigravity-bridge' },
      quotas: [
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini · 5 hours', pool: 'Gemini',
          remainingPercent: 90 },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini 4 Argon · 5 hours',
          pool: 'Gemini 4 Argon', remainingPercent: 42 },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Claude & GPT · 5 hours', pool: 'Claude & GPT',
          remainingPercent: 100 },
      ],
    })
    const summary = selectModelQuotas(model, status, 1_800_000_000_000)
    assert.equal(summary.accounts.length, 1)
    assert.equal(summary.primary?.windows.length, 1)
    assert.equal(summary.primary?.windows[0]?.remainingPercent, 42)

    const coordinator = createMagpieAutoRefreshCoordinator()
    try {
      let calls = 0
      const unsubOff = coordinator.subscribe({ intervalMs: 0, run: async () => { calls += 1 } })
      assert.equal(calls, 0)
      unsubOff()

      coordinator.noteManualRefresh(Date.now())
      const unsubRecent = coordinator.subscribe({ intervalMs: 5000, run: async () => { calls += 1 } })
      assert.equal(calls, 0)
      unsubRecent()
    } finally {
      coordinator.dispose()
    }
  })

  test('Composer 状态栏多账号优先策略：已耗尽账号（含 order 靠前或 last: true）让位给仍有余量的账号', async () => {
    const exhaustedFirstDoc = {
      ...MULTI_ACCOUNT_DOC,
      modelOwners: { 'auto/gpt-6.2-sol': 'newapi', 'auto/gemini-4-neon': 'antigravity-bridge' },
      quotas: [
        { provider: 'newapi', account: 'blue', windowLabel: 'Subscription', remainingPercent: 0,
          displayText: '$199.54 / $200.00', resetText: '2h', last: true, lastServedAt: '2026-11-21T14:10:00Z' },
        { provider: 'newapi', account: 'fjay', windowLabel: 'Subscription', remainingPercent: 78,
          displayText: '$44.96 / $200.00', resetText: '2h' },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini · 5 hours', pool: 'Gemini',
          remainingPercent: 0, resetText: '3h', last: true },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini · 7 days', pool: 'Gemini',
          remainingPercent: 90, resetText: '2026-11-28', last: true },
        { provider: 'antigravity-bridge', account: 'randal', windowLabel: 'Gemini · 5 hours', pool: 'Gemini',
          remainingPercent: 100, resetText: '5h' },
        { provider: 'antigravity-bridge', account: 'randal', windowLabel: 'Gemini · 7 days', pool: 'Gemini',
          remainingPercent: 100, resetText: '2026-11-28' },
      ],
    }

    setBuiltinClientStub({ docs: { status: exhaustedFirstDoc }, config: { refreshIntervalSec: 0 } })
    const spy = makeSpyCtx('zh-CN')
    await withComposerQuota(spy, { conversation: makeConversation('magpie/auto/gpt-6.2-sol') }, async (host) => {
      assert.equal(shouldShowInlineWindowLabel('Subscription'), false)
      assert.equal(shouldShowInlineWindowLabel('Quota'), false)
      assert.equal(shouldShowInlineWindowLabel('5h'), true)
      assert.equal(shouldShowInlineWindowLabel('Credits'), true)

      const trigger = host.querySelector<HTMLButtonElement>('button.magpie-quota-trigger')!
      const triggerText = trigger.textContent ?? ''
      assert.doesNotMatch(triggerText, /Subscription/)
      assert.match(triggerText, /78%.*\(2h\)/)
      assert.match(triggerText, /\+1/)
      assert.equal(trigger.classList.contains('magpie-quota-trigger--err'), false)

      await actClick(trigger)
      const popover = document.body.querySelector<HTMLElement>('.magpie-quota-popover')!
      assert.match(popover.textContent ?? '', /Subscription/)
      assert.deepEqual([...popover.querySelectorAll('.magpie-quota-account-name')].map((el) => el.textContent),
        ['fjay', 'blue'])
    })

    await withComposerQuota(spy, { conversation: makeConversation('magpie/auto/gemini-4-neon') }, (host) => {
      assert.match(host.textContent ?? '', /5h.*100%/)
      assert.match(host.textContent ?? '', /7d.*100%/)
    })

    const wbSummary = selectModelQuotas(
      resolveEffectiveMagpieModel('magpie/workbuddy/wb-1')!,
      parseStatus({
        ...MULTI_ACCOUNT_DOC,
        quotas: [
          { provider: 'workbuddy', account: 'primary-with-extra', windowLabel: 'Credits', remainingPercent: 0,
            last: true },
          { provider: 'workbuddy', account: 'primary-with-extra', windowLabel: 'Extra credits', remainingPercent: 100,
            displayText: '0 / 7966' },
          { provider: 'workbuddy', account: 'primary-with-extra', windowLabel: 'Total credits', remainingPercent: 94 },
          { provider: 'workbuddy', account: 'backup', windowLabel: 'Credits', remainingPercent: 50 },
        ],
      }),
    )
    assert.equal(wbSummary.primary?.account, 'primary-with-extra')
    assert.equal(wbSummary.primary?.exhausted, false)

    const balanceSummary = selectModelQuotas(
      resolveEffectiveMagpieModel('magpie/sub2api/test')!,
      parseStatus({
        ...MULTI_ACCOUNT_DOC,
        quotas: [
          { provider: 'sub2api', account: 'empty', windowLabel: 'Balance', remainingPercent: -1, displayText: '$0.00',
            last: true },
          { provider: 'sub2api', account: 'funded', windowLabel: 'Balance', remainingPercent: -1,
            displayText: '$32.12' },
        ],
      }),
    )
    assert.equal(balanceSummary.primary?.account, 'funded')
    assert.equal(balanceSummary.accounts[1]?.exhausted, true)

    const allOutSummary = selectModelQuotas(
      resolveEffectiveMagpieModel('magpie/newapi/gpt-6')!,
      parseStatus({
        ...MULTI_ACCOUNT_DOC,
        quotas: [
          { provider: 'newapi', account: 'broken', remainingPercent: -1, error: 'timeout' },
          { provider: 'newapi', account: 'first-zero', windowLabel: 'Subscription', remainingPercent: 0 },
          { provider: 'newapi', account: 'last-zero', windowLabel: 'Subscription', remainingPercent: 0, last: true },
        ],
      }),
    )
    assert.equal(allOutSummary.primary?.account, 'last-zero')
    assert.equal(allOutSummary.primary?.exhausted, true)
    assert.equal(allOutSummary.triggerTone, 'err')
    assert.equal(allOutSummary.accounts.map((a) => a.account).join(','), 'last-zero,first-zero,broken')

    assert.equal(
      isAccountExhausted([
        { label: '5h', valueText: '80%', tone: 'ok', remainingPercent: 80, unlimited: false, sortRank: 300 },
        { label: 'Extra usage', valueText: '0%', tone: 'err', remainingPercent: 0, unlimited: false, sortRank: 60_000 },
      ]),
      false,
    )
    assert.equal(
      isAccountExhausted([{ label: 'Extra credits', valueText: '0 / 6900', tone: 'neutral', remainingPercent: -1,
        unlimited: false, sortRank: 60_000 }]),
      false,
    )
    assert.equal(
      isAccountExhausted([{ label: '5h', valueText: '∞', tone: 'ok', remainingPercent: -1, unlimited: true,
        sortRank: 300 }]),
      false,
    )
  })

  test('inlineSummaryWindows 与状态栏紧凑摘要：上限 2 窗、加法积分池优先总额度、Popover 仍保留完整窗口', async () => {
    const twoWinSummary = inlineSummaryWindows({
      key: 'codex\0dev',
      provider: 'codex',
      account: 'dev',
      last: true,
      exhausted: false,
      tone: 'ok',
      windows: [
        { label: '5h', valueText: '88%', tone: 'ok', remainingPercent: 88, unlimited: false, sortRank: 300 },
        { label: '7d', valueText: '92%', tone: 'ok', remainingPercent: 92, unlimited: false, sortRank: 10_080 },
      ],
    })
    assert.deepEqual(twoWinSummary.visible.map((w) => w.label), ['5h', '7d'])
    assert.equal(twoWinSummary.hiddenCount, 0)

    const threeWinDoc = {
      ...MULTI_ACCOUNT_DOC,
      modelOwners: { 'codex/gpt-5.2': 'codex' },
      quotas: [
        { provider: 'codex', account: 'dev', windowLabel: '5 hours', remainingPercent: 88, resetText: '1h' },
        { provider: 'codex', account: 'dev', windowLabel: '7 days', remainingPercent: 92, resetText: '4d' },
        { provider: 'codex', account: 'dev', windowLabel: '30 days', remainingPercent: 96, resetText: '12d' },
      ],
    }
    const threeWinSummary = inlineSummaryWindows(
      selectModelQuotas(resolveEffectiveMagpieModel('magpie/codex/gpt-5.2')!, parseStatus(threeWinDoc)).primary!,
    )
    assert.deepEqual(threeWinSummary.visible.map((w) => w.label), ['5h', '7d'])
    assert.equal(threeWinSummary.hiddenCount, 1)

    const wbDoc = {
      ...MULTI_ACCOUNT_DOC,
      modelOwners: { 'workbuddy/wb-1': 'workbuddy' },
      quotas: [
        { provider: 'workbuddy', account: 'jay', windowLabel: 'Credits', remainingPercent: 0 },
        { provider: 'workbuddy', account: 'jay', windowLabel: 'Extra credits', remainingPercent: 100,
          displayText: '0 / 7966' },
        { provider: 'workbuddy', account: 'jay', windowLabel: 'Total credits', remainingPercent: 94 },
      ],
    }
    const wbAccount = selectModelQuotas(resolveEffectiveMagpieModel('magpie/workbuddy/wb-1')!,
      parseStatus(wbDoc)).primary!
    assert.equal(wbAccount.exhausted, false)
    const wbInline = inlineSummaryWindows(wbAccount)
    assert.deepEqual(wbInline.visible.map((w) => w.label), ['Total credits', 'Extra credits'])
    assert.equal(wbInline.hiddenCount, 1)

    const spy = makeSpyCtx('zh-CN')
    setBuiltinClientStub({ docs: { status: threeWinDoc }, config: { refreshIntervalSec: 0 } })
    await withComposerQuota(spy, { conversation: makeConversation('magpie/codex/gpt-5.2') }, async (host) => {
      const trigger = host.querySelector<HTMLButtonElement>('button.magpie-quota-trigger')!
      const text = trigger.textContent ?? ''
      assert.match(text, /5h\s*88%/)
      assert.match(text, /7d\s*92%/)
      assert.doesNotMatch(text, /30d/)
      assert.match(text, /\+1/)
      await actClick(trigger)
      assert.match(document.body.querySelector('.magpie-quota-popover')?.textContent ?? '', /30d/)
    })

    setBuiltinClientStub({ docs: { status: wbDoc }, config: { refreshIntervalSec: 0 } })
    await withComposerQuota(spy, { conversation: makeConversation('magpie/workbuddy/wb-1') }, (host) => {
      const text = host.querySelector<HTMLButtonElement>('button.magpie-quota-trigger')!.textContent ?? ''
      assert.match(text, /Total credits\s*94%/)
      assert.match(text, /Extra credits\s*100%/)
      assert.doesNotMatch(text, /(?:^|[^a-z])Credits\s*0%/i)
      assert.match(text, /\+1/)
    })
  })
})
