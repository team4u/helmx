/**
 * builtin:magpie 插件 client 组件测试（真实编译产物 + 共享宿主 SDK + DOM 事件）。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerStatusSlotProps, ConversationSummary, PluginClientContext as PluginClientContextType } from '@helmx/protocol'
import { actClick, buttonByText, ensureHappyDom, mountDomRoot, mustQuery } from './helpers/dom-harness.js'
import { deferred, makeConversation as makeBaseConv, makeSpyHost } from './helpers/fixtures.js'

ensureHappyDom()
import type { BuiltinData } from './helpers/builtin-clients.js'
const { loadBuiltinExports, withBuiltinContext, createBuiltinHostHarness, pluginTree } = await import('./helpers/builtin-clients.js')
const {
  inlineSummaryWindows, isAccountExhausted, selectModelQuotas, resolveEffectiveMagpieModel,
  resolveRefreshIntervalSec, resolveShowQuotaStatus, shouldShowInlineWindowLabel,
} = await import('../../plugins/src/magpie/client/quota-model.js')
const { parseStatus } = await import('../../plugins/src/magpie/client/models.js')
const { createMagpieAutoRefreshCoordinator } = await import('../../plugins/src/magpie/client/auto-refresh.js')

const e = React.createElement
const { MagpieSettingsPanel, MagpieComposerQuotaStatus } = await loadBuiltinExports<{
  MagpieSettingsPanel: () => React.ReactElement
  MagpieComposerQuotaStatus: (props: ComposerStatusSlotProps) => React.ReactElement | null
}>('builtin:magpie', { MagpieSettingsPanel: 'settings.tsx', MagpieComposerQuotaStatus: 'composer-quota.tsx' })

const makeSpyCtx = (locale: 'en' | 'zh-CN' = 'en', callAction?: PluginClientContextType['callAction']) =>
  makeSpyHost({ pluginId: 'builtin:magpie', theme: 'dark', locale, ...(callAction ? { callAction } : {}) })

const makeConv = (model: string): ConversationSummary =>
  makeBaseConv(1, { title: 'Conv 1', cwd: '/tmp', model, thinkingLevel: '', completionSeq: 0, createdAt: 0, updatedAt: 0 })

const withStatus = (ctx: PluginClientContextType, status: unknown): PluginClientContextType => ({
  ...ctx, callAction: async (id, input, options) => id === 'status' ? status : ctx.callAction(id, input, options),
})

const withSettings = <T,>(data: BuiltinData, ctx: PluginClientContextType, fn: (host: HTMLElement) => Promise<T> | T) =>
  withBuiltinContext({ ...data, docs: {} }, withStatus(ctx, data.docs?.['status']), e(MagpieSettingsPanel), fn)

const withComposerQuota = <T,>(data: BuiltinData, ctx: PluginClientContextType, props: ComposerStatusSlotProps, fn: (host: HTMLElement) => Promise<T> | T) =>
  withBuiltinContext({ ...data, docs: {} }, withStatus(ctx, data.docs?.['status']), e(MagpieComposerQuotaStatus, props), fn)

/** Ordinary quota: the trigger always shows its window readings as text and carries no attention tone. */
const assertTextQuotaTrigger = (host: HTMLElement): HTMLButtonElement => {
  const trigger = mustQuery<HTMLButtonElement>(host, 'button.magpie-quota-trigger')
  assert.notEqual(trigger.textContent, '')
  assert.equal(trigger.getAttribute('title'), trigger.getAttribute('aria-label'))
  assert.ok(!trigger.classList.contains('magpie-quota-trigger--warn') && !trigger.classList.contains('magpie-quota-trigger--err'))
  return trigger
}
const assertAttentionQuotaTrigger = (host: HTMLElement, tone: 'warn' | 'err'): HTMLButtonElement => {
  const trigger = mustQuery<HTMLButtonElement>(host, `button.magpie-quota-trigger.magpie-quota-trigger--${tone}`)
  assert.notEqual(trigger.textContent, '')
  return trigger
}

const STATUS_DOC = {
  gatewayUrl: 'http://127.0.0.1:3425', configuredRoot: false, local: true, reachable: true, modelCount: 12,
  lastRefreshedAt: 1_800_000_000_000, summaryText: 'Magpie · 12 模型', modelOwners: {},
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
    'auto/gemini-4-carbon': 'antigravity-bridge', 'auto/claude-sonnet-4.6': 'antigravity-bridge', 'auto/glm-5.3': 'zhipu',
    'auto/gpt-6.2-sol': 'newapi', 'codex/gpt-5.2': 'codex', 'ai-studio/gemini-flash': 'ai-studio', 'workbuddy/wb-1': 'workbuddy',
  },
  quotas: [
    { provider: 'antigravity-bridge', account: 'ites', windowLabel: 'Gemini · 7 days', pool: 'Gemini', remainingPercent: 100, resetText: '2026-11-28' },
    { provider: 'antigravity-bridge', account: 'ites', windowLabel: 'Gemini · 5 hours', pool: 'Gemini', remainingPercent: 100, resetText: '5h' },
    { provider: 'antigravity-bridge', account: 'ites', windowLabel: 'Claude & GPT · 7 days', pool: 'Claude & GPT', remainingPercent: 100, resetText: '2026-11-28' },
    { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Gemini · 7 days', pool: 'Gemini', remainingPercent: 99, resetText: '2026-11-28' },
    { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Gemini · 5 hours', pool: 'Gemini', remainingPercent: 96, resetText: '2h' },
    { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Claude & GPT · 7 days', pool: 'Claude & GPT', remainingPercent: 80, resetText: '2026-11-28' },
    { provider: 'antigravity-bridge', account: 'halt', last: true, windowLabel: 'Claude & GPT · 5 hours', pool: 'Claude & GPT', remainingPercent: 75, resetText: '4h' },
    { provider: 'antigravity-bridge', account: 'claude-only', windowLabel: 'Claude & GPT · 5 hours', pool: 'Claude & GPT', remainingPercent: 50, resetText: '3h' },
    { provider: 'zhipu', account: 'max', windowLabel: 'MCP · Month', remainingPercent: 100, resetText: '2026-11-28' },
    { provider: 'zhipu', account: 'max', windowLabel: '5 hours', remainingPercent: 99, resetText: '4h' },
    { provider: 'codex', account: 'dev@example.com', windowLabel: '5 hours', remainingPercent: 88, resetText: '1h' },
    { provider: 'codex', account: 'dev@example.com', windowLabel: 'Image generation', remainingPercent: 100 },
    { provider: 'workbuddy', account: 'Jay', windowLabel: 'Credits', remainingPercent: -1, displayText: '0 / 6900' },
    { provider: 'workbuddy', account: 'Jay', windowLabel: 'Extra', remainingPercent: -1, unlimited: true, displayText: '∞' },
    { provider: 'ai-studio', account: 'key-a03f', remainingPercent: -1, error: 'no admin API available', windowLabel: 'error: no admin API available' },
  ],
}

describe('magpie-client-interactions', () => {

  const settings = { docs: { status: STATUS_DOC } }

  test('前台自动刷新：默认 5s 生效、分屏双实例单飞去重不重复发请求', async () => {
    const { store, port } = createBuiltinHostHarness({ pluginId: 'builtin:magpie', config: { refreshIntervalSec: 5 } })
    const firstGate = deferred<void>()
    const spy = makeSpyCtx('en', async () => { await firstGate.promise; return { refreshed: true, modelCount: 6, reachable: true } })
    const pane1 = await mountDomRoot(pluginTree(store, port, withStatus(spy, MULTI_ACCOUNT_DOC), e(MagpieComposerQuotaStatus, { conversation: makeConv('magpie/auto/gemini-4-carbon') })))
    const pane2 = await mountDomRoot(pluginTree(store, port, withStatus(spy, MULTI_ACCOUNT_DOC), e(MagpieComposerQuotaStatus, { conversation: makeConv('magpie/auto/glm-5.3') })))
    try {
      await act(async () => {})
      assert.deepEqual(spy.actionCalls, [{ actionId: 'refresh', input: { onlyIfChanged: true } }])
      firstGate.resolve()
      await act(async () => {})
    } finally { pane1.unmount(); pane2.unmount() }
  })

  test('SettingsPanel：KV 状态概览、紧凑诊断/配额列表、离线缓存标注、刷新与失败报错、加载/空态及 zh-CN', async () => {
    await withSettings(settings, makeSpyCtx(), (host) => {
      assert.ok(!host.querySelector('.screen-container') && !host.querySelector('.screen-header') && !host.querySelector('table') && host.querySelector('.screen-section .kv-grid'))
      assert.equal(mustQuery(host, '.helmx-list.helmx-list-compact[aria-label="Quotas"]').querySelectorAll('[role="listitem"]').length, 2)
      const text = host.textContent ?? ''
      for (const pat of [/Magpie Gateway/, /Magpie · 12 模型/, /http:\/\/127\.0\.0\.1:3425/, /Local loopback/, /Models/, /Auto-refresh interval/, /5s/, /Diagnostics/, /No diagnostics/, /Quotas/, /opencode-go/, /5h/, /3h/, /moonshot/]) assert.match(text, pat)
      for (const pat of [/Route groups/, /Models \(cached\)/, /Last error/, /Route history/]) assert.doesNotMatch(text, pat)
    })

    await withSettings(settings, makeSpyCtx('zh-CN'), (host) => {
      const text = host.textContent ?? ''
      for (const pat of [/Magpie 网关/, /刷新模型目录/, /本机 loopback/, /自动刷新间隔/, /5s/, /无诊断信息/, /配额/]) assert.match(text, pat)
      assert.doesNotMatch(text, /路由轨迹|路由组数/)
    })

    await withSettings({ docs: { status: { ...STATUS_DOC, reachable: false, modelCount: 5, summaryText: 'Magpie · 未连接', lastError: 'connect ECONNREFUSED', diagnostics: ['配额不可用：timeout'] } } }, makeSpyCtx(), (host) => {
      assert.ok(!host.querySelector('table') && mustQuery(host, '.helmx-list.helmx-list-compact[aria-label="Diagnostics"]').querySelectorAll('[role="listitem"]').length === 1)
      for (const pat of [/Models \(cached\)/, /connect ECONNREFUSED/, /配额不可用：timeout/, /Magpie · 未连接/]) assert.match(host.textContent ?? '', pat)
    })

    const spy = makeSpyCtx()
    await withSettings(settings, spy, async (host) => {
      await actClick(buttonByText(host, /Refresh model catalog/))
      assert.deepEqual(spy.actionCalls, [{ actionId: 'refresh', input: {} }])
      assert.equal(host.querySelector('.callout-ok [role="status"]')?.textContent, 'Magpie model catalog refreshed.')
      assert.deepEqual(spy.notifyCalls, [])
    })
    const failing = makeSpyCtx('en', async () => { throw new Error('网关不可达') })
    await withSettings(settings, failing, async (host) => {
      await actClick(buttonByText(host, /Refresh model catalog/))
      await act(async () => {})
      assert.ok(/网关不可达/.test(host.textContent ?? '') && failing.notifyCalls.length === 0)
    })

    await withSettings({ docs: { status: undefined } }, makeSpyCtx(), (host) => assert.match(host.textContent ?? '', /Loading gateway status…/))
    await withSettings({ docs: { status: { ...STATUS_DOC, quotas: [], diagnostics: [], summaryText: '' } } }, makeSpyCtx(), (host) => {
      const t = host.textContent ?? ''
      assert.ok(/No quota data/.test(t) && /No diagnostics/.test(t) && !/Route history|Loading gateway status/.test(t))
    })
  })

  test('输入框显示串联网关当前模型的上游额度', async () => {
    const model = 'office/home/codex/gpt-6'
    const status = {
      ...STATUS_DOC,
      gatewayUrl: 'https://remote.example.com', local: false,
      modelOwners: { [model]: 'office' },
      quotas: [
        { provider: 'office/home/codex', windowLabel: '7 days', remainingPercent: 64 },
        { provider: 'office/home/claude', windowLabel: '7 days', remainingPercent: 8 },
      ],
    }
    const data = { docs: { status }, config: { refreshIntervalSec: 0 } }
    await withComposerQuota(data, makeSpyCtx(), { conversation: makeConv(`magpie/${model}`) }, (host) => {
      const trigger = assertTextQuotaTrigger(host)
      assert.match(trigger.textContent ?? '', /64%/)
      assert.ok(trigger.querySelector('.magpie-quota-trigger-more') === null)
    })
  })

  test('串联路由组缺少成员信息时显示网关额度，已声明成员时显示对应读数', async () => {
    const model = 'm/auto/gpt-6.2-sol'
    const status = {
      ...STATUS_DOC,
      modelOwners: { [model]: 'm' },
      quotas: [
        { provider: 'm/codex', account: 'Codex A', windowLabel: '7 days', remainingPercent: 99, last: true },
        { provider: 'm/codex', account: 'Codex B', windowLabel: '7 days', remainingPercent: 88 },
        { provider: 'm/claude', account: 'Claude', windowLabel: '7 days', remainingPercent: 61 },
        { provider: 'm/~keys', account: 'Gateway key', windowLabel: 'Limit', remainingPercent: -1, unlimited: true },
        { provider: 'workbuddy', account: 'WorkBuddy', windowLabel: 'Credits', remainingPercent: 30 },
      ],
    }
    const config = { refreshIntervalSec: 0 }
    const props = { conversation: makeConv(`magpie/${model}`) }
    await withComposerQuota({ docs: { status }, config }, makeSpyCtx(), props, async (host) => {
      const trigger = assertTextQuotaTrigger(host)
      assert.equal(trigger.textContent, 'Gateway quotas')
      await actClick(trigger)
      const popover = mustQuery(document.body, '.magpie-quota-popover')
      assert.match(popover.textContent ?? '', /Routing group members unknown/)
      assert.match(popover.textContent ?? '', /Codex A.*99%.*Codex B.*88%.*Claude.*61%/)
      assert.doesNotMatch(popover.textContent ?? '', /WorkBuddy|Gateway key|\bactive\b/)
    })

    const declared = { ...status, modelQuotaProviders: { [model]: ['m/codex'] } }
    await withComposerQuota({ docs: { status: declared }, config }, makeSpyCtx(), props, async (host) => {
      const trigger = assertTextQuotaTrigger(host)
      assert.match(trigger.textContent ?? '', /99%.*\+1/)
      await actClick(trigger)
      const popover = mustQuery(document.body, '.magpie-quota-popover')
      assert.match(popover.textContent ?? '', /m\/codex/)
      assert.doesNotMatch(popover.textContent ?? '', /Claude|WorkBuddy|Gateway key/)
    })
  })

  test('showQuotaStatus 开关、非 Magpie 模型隐藏、单/多账号状态栏与 Popover、待命 tier 解引用与报错', async () => {
    assert.deepEqual([resolveShowQuotaStatus(undefined), resolveShowQuotaStatus({}), resolveShowQuotaStatus({ showQuotaStatus: true }), resolveShowQuotaStatus({ showQuotaStatus: false })], [true, true, true, false])

    const hidden = { docs: { status: MULTI_ACCOUNT_DOC }, config: { showQuotaStatus: false, refreshIntervalSec: 5 } }
    const offSpy = makeSpyCtx('zh-CN')
    await withComposerQuota(hidden, offSpy, { conversation: makeConv('magpie/auto/gemini-4-carbon') }, (host) => assert.ok(host.textContent === '' && offSpy.actionCalls.length === 0))
    await withSettings(hidden, offSpy, (host) => assert.ok(/Magpie 网关/.test(host.textContent ?? '') && /已关闭/.test(host.textContent ?? '') && !/配额/.test(host.textContent ?? '')))

    const multi = { docs: { status: MULTI_ACCOUNT_DOC }, config: { refreshIntervalSec: 0 } }
    const spy = makeSpyCtx('zh-CN')
    await withComposerQuota(multi, spy, { conversation: makeConv('anthropic/claude-sonnet-4-6') }, (host) => assert.ok(host.textContent === '' && spy.actionCalls.length === 0))

    // Ordinary quotas always show their window readings as text; MCP/image side windows stay filtered out.
    await withComposerQuota(multi, spy, { conversation: makeConv('magpie/auto/glm-5.3') }, (host) => {
      const trigger = assertTextQuotaTrigger(host)
      const t = trigger.textContent ?? ''
      assert.ok(/5h/.test(t) && /99%/.test(t) && /\(4h\)/.test(t) && !/MCP|zhipu/.test(t) && !trigger.querySelector('.magpie-quota-trigger-more'))
      assert.equal(spy.actionCalls.length, 0)
    })
    await withComposerQuota(multi, spy, { conversation: makeConv('magpie/codex/gpt-5.2') }, (host) => {
      const t = assertTextQuotaTrigger(host).textContent ?? ''
      assert.ok(/5h/.test(t) && /88%/.test(t) && !/Image/.test(t))
    })

    await withComposerQuota(multi, spy, { conversation: makeConv('magpie/auto/gemini-4-carbon') }, async (host) => {
      const trigger = assertTextQuotaTrigger(host)
      const tt = trigger.textContent ?? ''
      assert.ok(/5h.*96%.*\(2h\)/.test(tt) && /7d.*99%/.test(tt) && /\+1/.test(tt) && !/Claude|ites|zhipu|codex/.test(tt))

      await actClick(trigger)
      const popover = mustQuery(document.body, '.magpie-quota-popover')
      const refreshBtn = mustQuery<HTMLButtonElement>(popover, 'button[aria-label="立即刷新"]')
      const closeBtn = mustQuery<HTMLButtonElement>(popover, 'button[aria-label="关闭"]')
      assert.ok(document.activeElement === popover && document.activeElement !== refreshBtn && document.activeElement !== closeBtn)
      for (const pat of [/gemini-4-carbon/, /halt/, /当前/, /ites/]) assert.match(popover.textContent ?? '', pat)
      assert.doesNotMatch(popover.textContent ?? '', /claude-only|Claude & GPT|zhipu|codex|workbuddy/)

      await actClick(refreshBtn)
      assert.deepEqual(spy.actionCalls, [{ actionId: 'refresh', input: {} }])
      await actClick(closeBtn)
      assert.ok(document.body.querySelector('.magpie-quota-popover') === null)
    })

    const tier = {
      docs: { status: MULTI_ACCOUNT_DOC }, config: { refreshIntervalSec: 0 },
      models: [], modelDefaults: { modelTiers: [{ id: 'architect', model: 'magpie/auto/gemini-4-carbon', available: true, thinkingLevels: ['high'] }] },
    }
    const enSpy = makeSpyCtx('en')
    await withComposerQuota(tier, enSpy, { effectiveModel: 'tier/architect', profileId: 'assistant' }, (host) => {
      const t = assertTextQuotaTrigger(host).textContent ?? ''
      assert.ok(/5h.*96%/.test(t) && /\+1/.test(t))
    })
    // Unbounded credit balances without a percentage show their balance reading as text.
    await withComposerQuota(tier, enSpy, { conversation: makeConv('magpie/workbuddy/wb-1') }, (host) => {
      const t = assertTextQuotaTrigger(host).textContent ?? ''
      assert.ok(/0 \/ 6900/.test(t) && /∞/.test(t))
    })
    await withComposerQuota(tier, enSpy, { conversation: makeConv('magpie/ai-studio/gemini-flash') }, async (host) => {
      const trigger = assertAttentionQuotaTrigger(host, 'warn')
      assert.match(trigger.textContent ?? '', /Quota n\/a/)
      // An account-level error without readings is already explicit text, not a stale-reading flag.
      assert.ok(trigger.getAttribute('data-magpie-quota-stale') === null && trigger.querySelector('[data-magpie-quota-stale-dot="true"]') === null)
      await actClick(trigger)
      assert.match(document.body.querySelector('.magpie-quota-popover')?.textContent ?? '', /no admin API available/)
    })

    // Cached readings for the same gateway + a known gateway error must not pass for a live quota:
    // the trigger keeps the windows but takes the warn tone, an issue dot and the error in its accessible name.
    const offline = {
      docs: { status: { ...MULTI_ACCOUNT_DOC, reachable: false, lastError: 'connect ECONNREFUSED 127.0.0.1:3425', summaryText: 'Magpie · 未连接' } },
      config: { refreshIntervalSec: 0 },
    }
    await withComposerQuota(offline, enSpy, { conversation: makeConv('magpie/auto/gemini-4-carbon') }, async (host) => {
      const trigger = assertAttentionQuotaTrigger(host, 'warn')
      assert.ok(trigger.getAttribute('data-magpie-quota-stale') === 'true')
      assert.match(trigger.textContent ?? '', /5h\s*96%/)
      assert.ok(trigger.querySelector('[data-magpie-quota-stale-dot="true"] .helmx-status-light-blocked') !== null)
      assert.equal(trigger.getAttribute('aria-label'), 'Quota readings may be stale: 5h 96% · 7d 99% · +1 (last error: connect ECONNREFUSED 127.0.0.1:3425) — click for details')
      assert.equal(trigger.getAttribute('title'), trigger.getAttribute('aria-label'))
      await actClick(trigger)
      assert.match(mustQuery(document.body, '.magpie-quota-popover [role="alert"]').textContent ?? '', /ECONNREFUSED/)
    })
  })

  test('quota-model 与 auto-refresh 纯逻辑：版本专属池优先、间隔钳位、单飞抑制、耗尽账号让位与紧凑双窗摘要', async () => {
    assert.deepEqual([resolveRefreshIntervalSec(undefined), resolveRefreshIntervalSec({ refreshIntervalSec: 0 }), resolveRefreshIntervalSec({ refreshIntervalSec: 12 }), resolveRefreshIntervalSec({ refreshIntervalSec: 99999 })], [5, 0, 12, 3600])

    const argonSummary = selectModelQuotas(resolveEffectiveMagpieModel('magpie/auto/gemini-4-argon')!, parseStatus({
      ...MULTI_ACCOUNT_DOC, modelOwners: { 'auto/gemini-4-argon': 'antigravity-bridge' },
      quotas: [
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini · 5 hours', pool: 'Gemini', remainingPercent: 90 },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini 4 Argon · 5 hours', pool: 'Gemini 4 Argon', remainingPercent: 42 },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Claude & GPT · 5 hours', pool: 'Claude & GPT', remainingPercent: 100 },
      ],
    }), 1_800_000_000_000)
    assert.deepEqual([argonSummary.accounts.length, argonSummary.primary?.windows.length, argonSummary.primary?.windows[0]?.remainingPercent], [1, 1, 42])

    const coord = createMagpieAutoRefreshCoordinator()
    try {
      let calls = 0
      coord.subscribe({ intervalMs: 0, run: async () => { calls += 1 } })()
      coord.noteManualRefresh(Date.now())
      coord.subscribe({ intervalMs: 5000, run: async () => { calls += 1 } })()
      assert.equal(calls, 0)
    } finally { coord.dispose() }

    const exhaustedFirstDoc = {
      ...MULTI_ACCOUNT_DOC, modelOwners: { 'auto/gpt-6.2-sol': 'newapi', 'auto/gemini-4-neon': 'antigravity-bridge' },
      quotas: [
        { provider: 'newapi', account: 'blue', windowLabel: 'Subscription', remainingPercent: 0, displayText: '$199.54 / $200.00', resetText: '2h', last: true, lastServedAt: '2026-11-21T14:10:00Z' },
        { provider: 'newapi', account: 'fjay', windowLabel: 'Subscription', remainingPercent: 78, displayText: '$44.96 / $200.00', resetText: '2h' },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini · 5 hours', pool: 'Gemini', remainingPercent: 0, resetText: '3h', last: true },
        { provider: 'antigravity-bridge', account: 'halt', windowLabel: 'Gemini · 7 days', pool: 'Gemini', remainingPercent: 90, resetText: '2026-11-28', last: true },
        { provider: 'antigravity-bridge', account: 'randal', windowLabel: 'Gemini · 5 hours', pool: 'Gemini', remainingPercent: 100, resetText: '5h' },
        { provider: 'antigravity-bridge', account: 'randal', windowLabel: 'Gemini · 7 days', pool: 'Gemini', remainingPercent: 100, resetText: '2026-11-28' },
      ],
    }
    const exhausted = { docs: { status: exhaustedFirstDoc }, config: { refreshIntervalSec: 0 } }
    const spy = makeSpyCtx('zh-CN')
    await withComposerQuota(exhausted, spy, { conversation: makeConv('magpie/auto/gpt-6.2-sol') }, async (host) => {
      assert.deepEqual([shouldShowInlineWindowLabel('Subscription'), shouldShowInlineWindowLabel('Quota'), shouldShowInlineWindowLabel('5h'), shouldShowInlineWindowLabel('Credits')], [false, false, true, true])
      const trigger = assertTextQuotaTrigger(host)
      assert.ok(!/Subscription/.test(trigger.textContent ?? '') && /78%.*\(2h\)/.test(trigger.textContent ?? '') && /\+1/.test(trigger.textContent ?? ''))
      await actClick(trigger)
      const pop = mustQuery(document.body, '.magpie-quota-popover')
      assert.match(pop.textContent ?? '', /Subscription/)
      assert.deepEqual([...pop.querySelectorAll('.magpie-quota-account-name')].map((el) => el.textContent), ['fjay', 'blue'])
    })
    await withComposerQuota(exhausted, spy, { conversation: makeConv('magpie/auto/gemini-4-neon') }, (host) => {
      // The exhausted account yields to the healthy one but stays counted (+1); its zeros remain visible in the popover.
      const t = assertTextQuotaTrigger(host).textContent ?? ''
      assert.ok(/5h.*100%/.test(t) && /7d.*100%/.test(t) && /\+1/.test(t))
    })

    const wbSummary = selectModelQuotas(resolveEffectiveMagpieModel('magpie/workbuddy/wb-1')!, parseStatus({
      ...MULTI_ACCOUNT_DOC,
      quotas: [
        { provider: 'workbuddy', account: 'primary-with-extra', windowLabel: 'Credits', remainingPercent: 0, last: true },
        { provider: 'workbuddy', account: 'primary-with-extra', windowLabel: 'Extra credits', remainingPercent: 100, displayText: '0 / 7966' },
        { provider: 'workbuddy', account: 'primary-with-extra', windowLabel: 'Total credits', remainingPercent: 94 },
        { provider: 'workbuddy', account: 'backup', windowLabel: 'Credits', remainingPercent: 50 },
      ],
    }))
    assert.deepEqual([wbSummary.primary?.account, wbSummary.primary?.exhausted], ['primary-with-extra', false])

    const balSummary = selectModelQuotas(resolveEffectiveMagpieModel('magpie/sub2api/test')!, parseStatus({
      ...MULTI_ACCOUNT_DOC,
      quotas: [
        { provider: 'sub2api', account: 'empty', windowLabel: 'Balance', remainingPercent: -1, displayText: '$0.00', last: true },
        { provider: 'sub2api', account: 'funded', windowLabel: 'Balance', remainingPercent: -1, displayText: '$32.12' },
      ],
    }))
    assert.deepEqual([balSummary.primary?.account, balSummary.accounts[1]?.exhausted], ['funded', true])

    const allOut = selectModelQuotas(resolveEffectiveMagpieModel('magpie/newapi/gpt-6')!, parseStatus({
      ...MULTI_ACCOUNT_DOC,
      quotas: [
        { provider: 'newapi', account: 'broken', remainingPercent: -1, error: 'timeout' },
        { provider: 'newapi', account: 'first-zero', windowLabel: 'Subscription', remainingPercent: 0 },
        { provider: 'newapi', account: 'last-zero', windowLabel: 'Subscription', remainingPercent: 0, last: true },
      ],
    }))
    assert.deepEqual([allOut.primary?.account, allOut.primary?.exhausted, allOut.triggerTone, allOut.accounts.map((a) => a.account).join(',')], ['last-zero', true, 'err', 'last-zero,first-zero,broken'])

    for (const wins of [
      [{ label: '5h', valueText: '80%', tone: 'ok' as const, remainingPercent: 80, unlimited: false, sortRank: 300 }, { label: 'Extra usage', valueText: '0%', tone: 'err' as const, remainingPercent: 0, unlimited: false, sortRank: 60_000 }],
      [{ label: 'Extra credits', valueText: '0 / 6900', tone: 'neutral' as const, remainingPercent: -1, unlimited: false, sortRank: 60_000 }],
      [{ label: '5h', valueText: '∞', tone: 'ok' as const, remainingPercent: -1, unlimited: true, sortRank: 300 }],
    ]) assert.equal(isAccountExhausted(wins), false)

    const twoWin = inlineSummaryWindows({ key: 'codex\0dev', provider: 'codex', account: 'dev', last: true, exhausted: false, tone: 'ok', windows: [{ label: '5h', valueText: '88%', tone: 'ok', remainingPercent: 88, unlimited: false, sortRank: 300 }, { label: '7d', valueText: '92%', tone: 'ok', remainingPercent: 92, unlimited: false, sortRank: 10_080 }] })
    assert.deepEqual([twoWin.visible.map((w) => w.label), twoWin.hiddenCount], [['5h', '7d'], 0])

    const threeWinDoc = {
      ...MULTI_ACCOUNT_DOC, modelOwners: { 'codex/gpt-5.2': 'codex' },
      quotas: [
        { provider: 'codex', account: 'dev', windowLabel: '5 hours', remainingPercent: 88, resetText: '1h' },
        { provider: 'codex', account: 'dev', windowLabel: '7 days', remainingPercent: 92, resetText: '4d' },
        { provider: 'codex', account: 'dev', windowLabel: '30 days', remainingPercent: 96, resetText: '12d' },
      ],
    }
    const threeWin = inlineSummaryWindows(selectModelQuotas(resolveEffectiveMagpieModel('magpie/codex/gpt-5.2')!, parseStatus(threeWinDoc)).primary!)
    assert.deepEqual([threeWin.visible.map((w) => w.label), threeWin.hiddenCount], [['5h', '7d'], 1])

    const wbDoc = {
      ...MULTI_ACCOUNT_DOC, modelOwners: { 'workbuddy/wb-1': 'workbuddy' },
      quotas: [
        { provider: 'workbuddy', account: 'jay', windowLabel: 'Credits', remainingPercent: 0 },
        { provider: 'workbuddy', account: 'jay', windowLabel: 'Extra credits', remainingPercent: 100, displayText: '0 / 7966' },
        { provider: 'workbuddy', account: 'jay', windowLabel: 'Total credits', remainingPercent: 94 },
      ],
    }
    const wbAcc = selectModelQuotas(resolveEffectiveMagpieModel('magpie/workbuddy/wb-1')!, parseStatus(wbDoc)).primary!
    assert.equal(wbAcc.exhausted, false)
    assert.deepEqual([inlineSummaryWindows(wbAcc).visible.map((w) => w.label), inlineSummaryWindows(wbAcc).hiddenCount], [['Total credits', 'Extra credits'], 1])

    // Three windows: the trigger summarizes the two inline windows plus the account count; the third stays in the popover.
    const nearLimit = { ...threeWinDoc, quotas: threeWinDoc.quotas.map((q, i) => i === 0 ? { ...q, remainingPercent: 16 } : q) }
    // Near-limit windows (<20% warn / <5% err) add the attention tone. Reset countdown and account count stay visible.
    for (const [status, model, tone, visible, hidden] of [
      [threeWinDoc, 'magpie/codex/gpt-5.2', null, [/5h\s*88%/, /7d\s*92%/], /30d/],
      [nearLimit, 'magpie/codex/gpt-5.2', 'warn', [/5h\s*16%/, /\(1h\)/, /7d\s*92%/], /30d/],
      [wbDoc, 'magpie/workbuddy/wb-1', 'err', [/Total credits\s*94%/, /Extra credits\s*100%/], /(?:^|[^a-z])Credits\s*0%/i],
    ] as const) {
      const data = { docs: { status }, config: { refreshIntervalSec: 0 } }
      await withComposerQuota(data, spy, { conversation: makeConv(model) }, async host => {
        const trigger = tone ? assertAttentionQuotaTrigger(host, tone) : assertTextQuotaTrigger(host)
        for (const pattern of [...visible, /\+1/]) assert.match(trigger.textContent ?? '', pattern)
        assert.doesNotMatch(trigger.textContent ?? '', hidden)
        if (tone === null) {
          await actClick(trigger)
          assert.match(mustQuery(document.body, '.magpie-quota-popover').textContent ?? '', /30d/)
        }
      })
    }
  })
})
