/**
 * builtin:steps compiled client TSX interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerScopeProps, ConversationSummary, PluginClientContext as PluginClientContextType, ToolDetailProps, ToolViewProps } from '@helmx/protocol'
import { STEPS_COPY, stepSnapshotStatusLabel, stepsDetailStatsLabel, stepsToolRowSummary } from '../../plugins/src/steps/client/copy.ts'
import { deriveStepsTraySummary, isStepsEligibleConversation, parseStepsSessionView, parseStepsToolPresentationMeta, resolveStepSnapshotTone, resolveStepsProgressBadgeTone } from '../../plugins/src/steps/client/models.ts'
import { STEPS_PLUGIN_ID, STEPS_SESSION_DOC, STEPS_TOOL_UPDATE, type StepsSessionView } from '../../plugins/src/steps/client/types.ts'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, ensureHappyDom, mustQuery, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides } from './helpers/fixtures.js'
import { readHostStyles } from './helpers/host-styles.js'

ensureHappyDom()
const HelmxPluginClient = await import('@helmx/plugin-client')
const { PluginClientContext, PluginClientHostContext } = HelmxPluginClient
const { mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

let rawModule: Record<string, unknown>
let StepsActiveTray: (p: Partial<ComposerScopeProps>) => React.ReactElement | null
let StepsToolRow: (p: ToolViewProps) => React.ReactElement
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

function createStepsHarness() {
  const base = createBuiltinHostHarness({ pluginId: STEPS_PLUGIN_ID })
  const states = new Map<string, { value?: unknown; hasValue: boolean; deleted: boolean; connected: boolean }>()
  const listeners = new Map<string, Set<() => void>>()
  const EMPTY = { hasValue: false, deleted: false, connected: false }
  const keyStr = (k: { pluginId: string; docName: string; conversationId: number }) => `${k.pluginId}/${k.docName}/${k.conversationId}`
  const hostPort = {
    ...base.port,
    subscribeSessionDoc: (key: { pluginId: string; docName: string; conversationId: number }, fn: () => void) => {
      const k = keyStr(key)
      const set = listeners.get(k) ?? new Set<() => void>()
      listeners.set(k, set)
      set.add(fn)
      return () => { set.delete(fn) }
    },
    getSessionDocState: (key: { pluginId: string; docName: string; conversationId: number }) => states.get(keyStr(key)) ?? EMPTY,
  }
  return {
    hostPort,
    setDocValue: (conversationId: number, value: unknown) => {
      const k = `${STEPS_PLUGIN_ID}/${STEPS_SESSION_DOC}/${conversationId}`
      states.set(k, { value, hasValue: true, deleted: false, connected: true })
      for (const l of [...(listeners.get(k) ?? [])]) l()
    },
  }
}

async function withStepsHost<T>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (m: { host: HTMLElement; harness: ReturnType<typeof createStepsHarness>; rerender: (next: React.ReactElement) => Promise<void> }) => T | Promise<T>,
  harness = createStepsHarness(),
): Promise<T> {
  const wrap = (next: React.ReactElement) =>
    e(PluginClientHostContext.Provider, { value: harness.hostPort }, e(PluginClientContext.Provider, { value: ctx }, next))
  return withMountedRoot(wrap(element), ({ host, rerender }) => fn({ host, harness, rerender: (n) => rerender(wrap(n)) }))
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
    StepsToolRow = rawModule['StepsToolRow'] as typeof StepsToolRow
    StepsToolDetail = rawModule['StepsToolDetail'] as typeof StepsToolDetail
  })

  test('locked shared contracts, Fast Refresh exports, CSS, parsers, and zero-Emoji copy', () => {
    assert.deepEqual([STEPS_PLUGIN_ID, STEPS_SESSION_DOC, STEPS_TOOL_UPDATE], ['builtin:steps', 'steps', 'update_steps'])
    const exportNames = Object.keys(rawModule).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(exportNames, ['StepsActiveTray', 'StepsToolDetail', 'StepsToolRow'])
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

  test('StepsActiveTray: hidden on standby/ineligible/empty, desktop auto-expand & auto-collapse, mobile collapsed', async () => {
    await withStepsHost(makeSpyCtx({ conversationId: undefined }), e(StepsActiveTray, {}), ({ host }) => assert.equal(host.textContent, ''))

    const harness = createStepsHarness()
    const convCtx = makeSpyCtx({ conversationId: 10, locale: 'zh-CN' })
    harness.setDocValue(10, makeStepsView([
      { title: '阅读现有代码', status: 'done' },
      { title: '实现核心逻辑', status: 'in_progress' },
      { title: '执行全量验收', status: 'pending' },
    ]))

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

  test('StepsToolRow: running, completed, cleared, error states & failed-step badge semantics', async () => {
    await withStepsHost(
      makeSpyCtx({ locale: 'en' }),
      e(StepsToolRow, { conversationId: 10, callId: 'c1', toolName: STEPS_TOOL_UPDATE, status: 'running' }),
      async ({ host, rerender }) => {
        assert.ok(host.textContent?.includes('Update steps') && host.querySelector('.helmx-status-light-working'))

        await rerender(e(StepsToolRow, {
          conversationId: 10, callId: 'c2', toolName: STEPS_TOOL_UPDATE, status: 'done',
          result: 'Updated steps: 2/3 done, current: Run verify.', durationMs: 42,
          presentationMeta: {
            version: 2, total: 3, done: 2, inProgressCount: 1, failedCount: 0, skippedCount: 0,
            allTerminal: false, cleared: false, inProgressTitle: 'Run verify',
            steps: [{ title: 'A', status: 'done' }, { title: 'B', status: 'done' }, { title: 'Run verify', status: 'in_progress' }],
          },
        }))
        assert.ok(host.textContent?.includes('Run verify') && host.textContent?.includes('2/3') && host.querySelector('.helmx-status-light-done'))
        assert.equal(stepsToolRowSummary(parseStepsToolPresentationMeta({ version: 3, steps: [] })!, 'en'), 'Cleared checklist')

        await rerender(e(StepsToolRow, { conversationId: 10, callId: 'c3', toolName: STEPS_TOOL_UPDATE, status: 'error', isError: true, result: 'steps may contain at most 12 items' }))
        // 调用失败只保留左侧红叉（含 Tooltip 与读屏「Failed」），不再出失败徽标与失败灯，也不把业务图标染红
        const failedRow = host.querySelector<HTMLElement>('.helmx-timeline-row[data-error]')!
        const failedIcon = failedRow.querySelector<HTMLElement>('.helmx-timeline-row-icon')!
        assert.ok(failedIcon.querySelector('.lucide-x') !== null && failedIcon.getAttribute('title') === 'Failed' && failedIcon.getAttribute('aria-hidden') === 'true' && failedRow.querySelector('.helmx-sr-only')?.textContent === 'Failed')
        assert.ok(host.textContent?.includes('steps may contain at most 12 items') && host.querySelector('.helmx-status-light') === null && host.querySelector('.badge-err') === null && host.querySelector('.lucide-check-square') === null)

        const statusSel = '.helmx-timeline-row-result .helmx-timeline-row-status .badge'
        const lightSel = '.helmx-timeline-row-light'
        await rerender(e(StepsToolRow, {
          conversationId: 10, callId: 'c-failed-step', toolName: STEPS_TOOL_UPDATE, status: 'done', durationMs: 9,
          presentationMeta: {
            version: 6,
            steps: [
              { title: 'Check release preconditions', status: 'done' },
              { title: 'Run release pipeline', status: 'failed' },
              { title: 'Fix terminal wait', status: 'done' },
              { title: 'Wait for pipeline and npm', status: 'in_progress' },
            ],
          },
        }))
        assert.ok(host.querySelector(`${lightSel} .helmx-status-light-done`) && !host.querySelector(`${lightSel} .helmx-status-light-failed`))
        const inFlightBadge = host.querySelector(statusSel)
        assert.ok(inFlightBadge?.textContent === '2/4' && inFlightBadge.classList.contains('badge-accent') && host.textContent?.includes('Wait for pipeline and npm'))

        await rerender(e(StepsToolRow, {
          conversationId: 10, callId: 'c-settled', toolName: STEPS_TOOL_UPDATE, status: 'done', durationMs: 8,
          presentationMeta: { version: 7, steps: [{ title: 'Run release pipeline', status: 'failed' }, { title: 'Merge main and move tag', status: 'done' }] },
        }))
        assert.ok(host.querySelector(`${lightSel} .helmx-status-light-done`) && !host.querySelector(`${lightSel} .helmx-status-light-failed`))
        const settledBadge = host.querySelector(statusSel)
        assert.ok(settledBadge?.textContent === '1/2' && settledBadge.classList.contains('badge-neutral') && host.textContent?.includes('1 failed'))
      },
    )
  })

  test('StepsToolRow 结构回归：replaceRow 完整显示工具名与耗时、仅摘要可省略、详情按钮与其他操作不嵌套', async () => {
    const style = document.createElement('style')
    style.textContent = readHostStyles()
    document.head.appendChild(style)
    let toggles = 0
    try {
      await withStepsHost(makeSpyCtx({ locale: 'en' }), e(StepsToolRow, {
        conversationId: 10, callId: 'c-struct', toolName: STEPS_TOOL_UPDATE, status: 'done', durationMs: 1234,
        presentationMeta: { version: 2, steps: [{ title: 'Write tests', status: 'done' }, { title: 'Run verify', status: 'in_progress' }] },
        detail: { label: 'Show input & output for update_steps', onOpen: () => { toggles += 1 } },
      }), async ({ host }) => {
        const row = mustQuery(host, '.helmx-timeline-row')
        const body = mustQuery<HTMLButtonElement>(row, 'button.helmx-timeline-row-body')
        assert.ok(row.querySelector('button.helmx-timeline-row-disclosure') === null)
        assert.deepEqual([...body.children].map((el) => el.classList[0]), ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'])
        assert.ok(!body.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') && body.querySelector('.helmx-timeline-row-leading .lucide-check-square'))

        const title = mustQuery(body, '.helmx-timeline-row-title')
        const summary = mustQuery(body, '.helmx-timeline-row-summary')
        const trailing = mustQuery(body, '.helmx-timeline-row-result .helmx-timeline-row-trailing')
        const badge = mustQuery(body, '.helmx-timeline-row-result .helmx-timeline-row-status .badge')
        assert.deepEqual([title.textContent, trailing.textContent, badge.textContent], ['Update steps', '1.2s', '1/2'])
        assert.ok(summary.textContent?.includes('Run verify'))

        const [ts, trs, ss, bs] = [title, trailing, summary, badge].map((el) => getComputedStyle(el))
        assert.ok(ts!.flexShrink === '0' && ts!.textOverflow !== 'ellipsis')
        assert.ok(trs!.flexShrink === '0' && trs!.whiteSpace === 'nowrap' && bs!.flexShrink === '0')
        assert.ok(ss!.textOverflow === 'ellipsis' && ss!.flexShrink !== '0' && !row.querySelector('.helmx-timeline-row-actions'))

        const buttons = [...row.querySelectorAll('button')]
        for (const a of buttons) for (const b of buttons) assert.ok(a === b || !a.contains(b))
        assert.deepEqual([body.getAttribute('aria-haspopup'), body.getAttribute('aria-controls'), body.getAttribute('title')], ['dialog', null, 'Show input & output for update_steps'])
        await actClick(body)
        assert.equal(toggles, 1)
      })
    } finally {
      style.remove()
    }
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
