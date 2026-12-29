/**
 * builtin:steps compiled client TSX interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerScopeProps, ConversationSummary, OverviewCardProgressSlotProps, PluginClientContext as PluginClientContextType, ToolDetailProps } from '@helmx/protocol'
import { STEPS_COPY, stepSnapshotStatusLabel, stepsDetailStatsLabel } from '../../plugins/src/steps/client/copy.ts'
import { deriveStepsTraySummary, isStepsEligibleConversation, parseStepsSessionView, parseStepsToolPresentationMeta, resolveStepSnapshotTone, resolveStepsProgressBadgeTone } from '../../plugins/src/steps/client/models.ts'
import { STEPS_PLUGIN_ID, STEPS_SESSION_DOC, STEPS_TOOL_UPDATE, type StepsSessionView } from '../../plugins/src/steps/client/types.ts'
import { createSessionDocHost } from './helpers/plugin-session-doc.js'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, ensureHappyDom, mustQuery } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides } from './helpers/fixtures.js'

ensureHappyDom()
const HelmxPluginClient = await import('@helmx/plugin-client')
const { mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawModule: Record<string, unknown>
let StepsActiveTray: (p: Partial<ComposerScopeProps>) => React.ReactElement | null
let StepsOverviewProgress: (p: OverviewCardProgressSlotProps) => React.ReactElement | null
let StepsToolDetail: (p: ToolDetailProps) => React.ReactElement

const makeSpyCtx = (overrides: SpyHostOverrides = {}) =>
  makeSpyHost({
    pluginId: STEPS_PLUGIN_ID,
    conversationId: 10,
    theme: 'dark',
    callAction: async () => ({ steps: [{ title: 'Step 1', status: 'in_progress' }], version: 1, updatedAt: 1000, dismissed: true, allTerminal: false }) satisfies StepsSessionView,
    ...overrides,
  })

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Conv #${id}`, status: 'working', stateChangeSeq: 1, completionSeq: 0, ...overrides })

const makeStepsView = (steps: StepsSessionView['steps'], version = 1, extra: Partial<StepsSessionView> = {}): StepsSessionView =>
  ({ steps, version, updatedAt: version * 1000, dismissed: false, allTerminal: false, ...extra })

const createStepsHarness = () => createSessionDocHost(STEPS_PLUGIN_ID, STEPS_SESSION_DOC)

async function withStepsHost<T>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (m: { host: HTMLElement; harness: ReturnType<typeof createStepsHarness>; rerender: (next: React.ReactElement) => Promise<void> }) => T | Promise<T>,
  harness = createStepsHarness(),
): Promise<T> {
  return harness.withRoot(ctx, element, ({ host, rerender }) => fn({ host, harness, rerender }))
}

function withWindowWidth<T>(width: number, fn: () => Promise<T>): Promise<T> {
  const prev = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
  return fn().finally(() => { Object.defineProperty(window, 'innerWidth', { value: prev, configurable: true }) })
}

describe('steps-client-interactions', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    rawModule = await importBuiltinClientModule(STEPS_PLUGIN_ID)
    StepsActiveTray = rawModule['StepsActiveTray'] as typeof StepsActiveTray
    StepsOverviewProgress = rawModule['StepsOverviewProgress'] as typeof StepsOverviewProgress
    StepsToolDetail = rawModule['StepsToolDetail'] as typeof StepsToolDetail
  })

  test('locked shared contracts, Fast Refresh exports, CSS, parsers, and zero-Emoji copy', () => {
    assert.deepEqual([STEPS_PLUGIN_ID, STEPS_SESSION_DOC, STEPS_TOOL_UPDATE], ['builtin:steps', 'steps', 'update_steps'])
    const exportNames = Object.keys(rawModule).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(exportNames, ['StepsActiveTray', 'StepsOverviewProgress', 'StepsToolDetail'])
    for (const name of exportNames) assert.ok(/^[A-Z]/.test(name) && typeof rawModule[name] === 'function')
    assert.match(rawModule['__helmxClientCss'] as string, /\.steps-tray-row/)

    for (const [conv, ok] of [
      [undefined, false], [makeConv(1), true], [makeConv(2, { ownedBy: 'helmx' }), true],
      [makeConv(3, { parentConversationId: 1 }), false], [makeConv(4, { ownedBy: 'helmx', parentConversationId: 1 }), false],
    ] as const) assert.equal(isStepsEligibleConversation(conv), ok)

    assert.equal(parseStepsSessionView(null), undefined)
    assert.equal(parseStepsToolPresentationMeta({ version: 1, steps: [{ title: 'X', status: 'bad' }] }), undefined)

    const summary = deriveStepsTraySummary(makeStepsView([{ title: 'Step 1', status: 'done' }, { title: 'Step 2', status: 'in_progress' }]), 'idle')
    assert.deepEqual([summary.phase, summary.warn, summary.activeTitle], ['paused', true, 'Step 2'])

    for (const [key, entry] of Object.entries(STEPS_COPY)) {
      assert.ok(entry.en.trim() && entry['zh-CN'].trim() && !EMOJI_RE.test(entry.en) && !EMOJI_RE.test(entry['zh-CN']), key)
    }
  })

  test('overview progress follows the live checklist and hides dismissed or settled revisions', async () => {
    const harness = createStepsHarness()
    const steps: StepsSessionView['steps'] = [
      { title: '读取实现', status: 'done' }, { title: '修改卡片', status: 'in_progress' },
      { title: '验证界面', status: 'in_progress' }, { title: '旧检查', status: 'skipped' },
    ]
    const initial = makeStepsView(steps)
    harness.setDocValue(10, initial)
    const card = (id: number) => e(StepsOverviewProgress, { conversation: makeConv(id) })
    await withStepsHost(makeSpyCtx({ locale: 'zh-CN' }), card(10), async ({ host, rerender }) => {
      assert.equal(host.querySelector('.steps-overview-current')?.textContent, '修改卡片')
      assert.equal(host.querySelector('.steps-overview-count')?.textContent, '已完成 1/4 步 · 1 跳过')
      assert.equal(host.querySelector('.steps-overview-parallel')?.textContent, '另 1 步并行')
      const progress = mustQuery(host, '.steps-overview-progress')
      for (const error of [undefined, 'Subscription interrupted']) {
        await act(async () => harness.setSessionState(`${STEPS_PLUGIN_ID}/${STEPS_SESSION_DOC}/10`, {
          value: initial, hasValue: true, deleted: false, connected: false, error,
        }))
        assert.ok(host.contains(progress))
        assert.match(progress.textContent!, /修改卡片/)
      }
      await act(async () => harness.setDocValue(10, initial))
      assert.ok(host.contains(progress))
      await rerender(card(11))
      assert.equal(host.textContent, '')
      await rerender(card(10))
      assert.match(host.textContent!, /修改卡片/)
      await act(async () => harness.setDocError(10, 'Access denied'))
      assert.equal(host.textContent, '')
      await act(async () => harness.setDocValue(10, makeStepsView(steps, 2, { settledOutcome: 'aborted' })))
      assert.equal(host.textContent, '')
      await act(async () => harness.setDocValue(10, makeStepsView(steps, 3, { dismissed: true })))
      assert.equal(host.textContent, '')
    }, harness)
  })

  test('StepsActiveTray: hidden on standby/ineligible/empty, desktop auto-expand & auto-collapse, mobile collapsed', async () => {
    await withStepsHost(makeSpyCtx({ conversationId: undefined }), e(StepsActiveTray, {}), ({ host }) => assert.equal(host.textContent, ''))

    const harness = createStepsHarness()
    const convCtx = makeSpyCtx({ conversationId: 10, locale: 'zh-CN' })
    const initial = makeStepsView([
      { title: '阅读现有代码', status: 'done' },
      { title: '实现核心逻辑', status: 'in_progress' },
      { title: '执行全量验收', status: 'pending' },
    ])
    harness.setDocValue(10, initial)

    await withStepsHost(convCtx, e(StepsActiveTray, { conversation: makeConv(10, { ownedBy: 'helmx', parentConversationId: 1 }) }), ({ host }) => {
      assert.equal(host.textContent, '')
    }, harness)

    await withWindowWidth(1280, async () => {
      await withStepsHost(convCtx, e(StepsActiveTray, { conversation: makeConv(10, { ownedBy: 'helmx', status: 'working' }) }), ({ host }) => {
        assert.ok(host.querySelector('.dock-tray-list') && host.textContent?.includes('实现核心逻辑'))
      }, harness)

      await withStepsHost(convCtx, e(StepsActiveTray, { conversation: makeConv(10, { status: 'working' }) }), async ({ host }) => {
        assert.ok(host.querySelector('.dock-tray-list') && host.textContent?.includes('阅读现有代码') && host.textContent?.includes('实现核心逻辑'))
        assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)

        const toggleBtn = mustQuery<HTMLButtonElement>(host, '.dock-tray-bar-toggle')
        await actClick(toggleBtn)
        assert.ok(host.querySelector('.dock-tray-list') === null)

        await act(async () => harness.setSessionState(`${STEPS_PLUGIN_ID}/${STEPS_SESSION_DOC}/10`, {
          value: initial, hasValue: true, deleted: false, connected: false, error: 'Subscription interrupted',
        }))
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
        assert.ok(host.contains(toggleBtn) && host.textContent?.includes('1/3'))
        assert.equal(mustQuery<HTMLButtonElement>(host, '.steps-tray-dismiss-btn').disabled, true)

        await act(async () => harness.setDocValue(10, initial))
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
        assert.equal(mustQuery<HTMLButtonElement>(host, '.steps-tray-dismiss-btn').disabled, false)

        await act(async () => harness.setDocValue(10, makeStepsView([
          { title: '阅读现有代码', status: 'done' }, { title: '实现核心逻辑', status: 'done' }, { title: '执行全量验收', status: 'in_progress' },
        ], 2)))
        assert.ok(host.querySelector('.dock-tray-list') === null, 'Must respect manual collapse mid-task')

        await actClick(toggleBtn)
        assert.ok(host.querySelector('.dock-tray-list') !== null)
        await act(async () => harness.setDocValue(10, makeStepsView([
          { title: '阅读现有代码', status: 'done' }, { title: '实现核心逻辑', status: 'done' }, { title: '执行全量验收', status: 'done' },
        ], 3, { allTerminal: true })))
        assert.ok(!host.querySelector('.dock-tray-list') && host.textContent?.includes('3/3') && host.textContent?.includes('已完成 3/3 步'))

        await act(async () => harness.setDocValue(10, makeStepsView([{ title: '下一阶段任务', status: 'in_progress' }], 4)))
        assert.ok(host.querySelector('.dock-tray-list') !== null)
      }, harness)
    })

    await withWindowWidth(390, () =>
      withStepsHost(convCtx, e(StepsActiveTray, { conversation: makeConv(10, { status: 'working' }) }), ({ host }) => {
        assert.ok(!host.querySelector('.dock-tray-list') && host.textContent?.includes('下一阶段任务'))
      }, harness),
    )
  })

  test('StepsActiveTray: paused state on idle/aborted & optimistic dismiss reset on next version', async () => {
    const harness = createStepsHarness()
    let returnedView = makeStepsView([{ title: 'Patch auth', status: 'in_progress' }], 2, { dismissed: true, settledOutcome: 'aborted' })
    const ctx = makeSpyCtx({ conversationId: 10, callAction: async () => returnedView })
    harness.setDocValue(10, makeStepsView([
      { title: 'Inspect config', status: 'done' }, { title: 'Patch auth', status: 'in_progress' },
      { title: 'Skip cleanup', status: 'skipped' }, { title: 'Deploy', status: 'failed' },
    ], 2, { settledOutcome: 'aborted' }))

    await withWindowWidth(1280, () =>
      withStepsHost(ctx, e(StepsActiveTray, { conversation: makeConv(10, { status: 'idle' }) }), async ({ host }) => {
        assert.ok(host.querySelector('.dock-tray-warn') && host.querySelector('.helmx-status-light-aborted') && !host.querySelector('.helmx-status-light-working'))
        assert.ok(host.textContent?.includes('Skipped') && host.textContent?.includes('Failed'))

        await actClick(host.querySelector<HTMLButtonElement>('.steps-tray-dismiss-btn'))
        assert.deepEqual(ctx.actionCalls, [{ actionId: 'dismiss', input: { conversationId: 10 }, options: { conversationId: 10 } }])
        assert.equal(host.textContent, '')

        returnedView = { ...returnedView, version: 3, dismissed: false }
        await act(async () => harness.setDocValue(10, makeStepsView([{ title: 'Resume auth patch', status: 'in_progress' }], 3)))
        assert.ok(host.textContent?.includes('Resume auth patch'))
      }, harness),
    )
  })

  test('StepsToolDetail: renders the checklist snapshot saved by this call with its recorded statuses; never reads the live checklist', async () => {
    const sectionTitle = (host: HTMLElement) => host.querySelector('.helmx-tool-detail-section h3')?.textContent ?? ''
    const badges = (host: HTMLElement) => [...host.querySelectorAll('.helmx-tool-detail-section-actions .badge')].map((b) => b.textContent ?? '')
    const texts = (host: HTMLElement) => [...host.querySelectorAll('.helmx-tool-detail-text')].map((n) => n.textContent ?? '')
    const rows = (host: HTMLElement) => [...host.querySelectorAll('.steps-detail-list .dock-tray-row')].map((row) => [
      row.querySelector('.dock-tray-row-title')?.textContent ?? '',
      row.querySelector('.helmx-status-light')?.getAttribute('data-tone') ?? '',
      row.querySelector('.helmx-status-light')?.getAttribute('aria-label') ?? '',
      [...row.querySelectorAll('.badge')].map((b) => b.textContent ?? '').join(','),
    ])
    // A live checklist that differs from the historical snapshot: the detail must not borrow it to pose as history.
    const harness = createStepsHarness()
    harness.setDocValue(10, makeStepsView([{ title: 'LIVE_STEP_TITLE', status: 'in_progress' }], 9))

    // Mixed statuses saved by this call: every row shows the status exactly as recorded (in_progress = in progress, never reinterpreted as paused)
    await withStepsHost(makeSpyCtx({ conversationId: 10 }), e(StepsToolDetail, {
      conversationId: 10, callId: 'c-detail-1', toolName: STEPS_TOOL_UPDATE, status: 'done', durationMs: 9, onClose: () => {},
      result: 'Updated steps: 1/4 done, current: Wait for pipeline and npm.',
      presentationMeta: {
        version: 6,
        steps: [
          { title: 'Check release preconditions', status: 'done' },
          { title: 'Run release pipeline', status: 'failed' },
          { title: 'Fix terminal wait', status: 'skipped' },
          { title: 'Wait for pipeline and npm', status: 'in_progress' },
        ],
      },
    }), ({ host }) => {
      const text = host.textContent ?? ''
      assert.equal(sectionTitle(host), 'Checklist')
      assert.deepEqual(badges(host), ['v6', '1/4'])
      assert.ok(host.querySelector('.badge-accent'), 'in-flight checklist keeps the accent progress badge')
      assert.deepEqual(texts(host), ['1/4 done · 1 in progress · 1 failed · 1 skipped'])
      assert.deepEqual(rows(host), [
        ['Check release preconditions', 'done', 'Done', ''],
        ['Run release pipeline', 'failed', 'Failed', 'Failed'],
        ['Fix terminal wait', 'idle', 'Skipped', 'Skipped'],
        ['Wait for pipeline and npm', 'working', 'In progress', 'In progress'],
      ])
      // Raw output stays with the host; no tray chrome or buttons inside the detail
      assert.doesNotMatch(text, /LIVE_STEP_TITLE|Updated steps: 1\/4/)
      assert.equal(host.querySelectorAll('button, .dock-tray-bar-toggle').length, 0)
      assert.equal(EMOJI_RE.test(text), false)
    }, harness)

    // Cleared, running, failed and legacy calls: honest notes, no fabricated checklist
    await withStepsHost(makeSpyCtx({ conversationId: 10 }), e(StepsToolDetail, {
      conversationId: 10, callId: 'c-detail-2', toolName: STEPS_TOOL_UPDATE, status: 'done', onClose: () => {},
      result: 'Cleared steps.', presentationMeta: { version: 3, steps: [] },
    }), async ({ host, rerender }) => {
      assert.deepEqual([sectionTitle(host), badges(host), texts(host)], ['Checklist', ['v3'], ['Cleared checklist']])
      assert.ok(host.querySelector('.steps-detail-list') === null)

      await rerender(e(StepsToolDetail, { conversationId: 10, callId: 'c-detail-3', toolName: STEPS_TOOL_UPDATE, status: 'running', onClose: () => {}, input: { steps: [{ title: 'Submitting', status: 'pending' }] } }))
      assert.deepEqual([sectionTitle(host), badges(host), texts(host)], ['Checklist', ['Running'], ['Updating the checklist…']])
      assert.doesNotMatch(host.textContent ?? '', /Submitting/)

      await rerender(e(StepsToolDetail, {
        conversationId: 10, callId: 'c-detail-4', toolName: STEPS_TOOL_UPDATE, status: 'error', isError: true, onClose: () => {},
        input: { steps: [{ title: 'Bad', status: 'bogus' }] }, result: 'steps[0].status must be one of: pending, in_progress, done, skipped, failed',
      }))
      // 调用失败：本次没有保存清单快照；原始错误由宿主渲染，这里不伪造清单
      assert.deepEqual([sectionTitle(host), badges(host), texts(host)], ['Checklist', ['Failed'], ['No checklist snapshot was recorded for this call.']])
      assert.doesNotMatch(host.textContent ?? '', /steps\[0\]|Bad/)

      await rerender(e(StepsToolDetail, { conversationId: 10, callId: 'c-detail-5', toolName: STEPS_TOOL_UPDATE, status: 'done', onClose: () => {}, result: 'Updated steps: 2/2 completed.' }))
      assert.deepEqual([badges(host), texts(host)], [[], ['No checklist snapshot was recorded for this call.']])
    }, harness)

    // zh-CN copy, shared snapshot helpers and zero Emoji
    await withStepsHost(makeSpyCtx({ conversationId: 10, locale: 'zh-CN' }), e(StepsToolDetail, {
      conversationId: 10, callId: 'c-detail-6', toolName: STEPS_TOOL_UPDATE, status: 'done', onClose: () => {},
      presentationMeta: { version: 4, steps: [{ title: '阅读现有代码', status: 'done' }, { title: '运行验收', status: 'done' }] },
    }), ({ host }) => {
      assert.deepEqual([sectionTitle(host), badges(host), texts(host)], ['步骤清单', ['v4', '2/2'], ['已完成 2/2']])
      assert.ok(host.querySelector('.badge-ok'))
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)
    }, harness)
    const mixed = parseStepsToolPresentationMeta({ version: 2, steps: [{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }, { title: 'C', status: 'failed' }] })!
    assert.deepEqual([
      resolveStepSnapshotTone('in_progress'), resolveStepSnapshotTone('skipped'), resolveStepSnapshotTone('done'), resolveStepSnapshotTone('pending'),
      stepSnapshotStatusLabel('in_progress', 'en'), stepSnapshotStatusLabel('in_progress', 'zh-CN'),
      resolveStepsProgressBadgeTone(mixed), resolveStepsProgressBadgeTone(parseStepsToolPresentationMeta({ version: 1, steps: [{ title: 'A', status: 'done' }] })!),
      stepsDetailStatsLabel(mixed, 'en'), stepsDetailStatsLabel(mixed, 'zh-CN'), stepsDetailStatsLabel(parseStepsToolPresentationMeta({ version: 3, steps: [] })!, 'en'),
    ], ['working', 'idle', 'done', 'pending', 'In progress', '执行中', 'accent', 'ok', '1/3 done · 1 in progress · 1 failed', '已完成 1/3 · 1 项进行中 · 1 项失败', 'Cleared checklist'])
  })
})
