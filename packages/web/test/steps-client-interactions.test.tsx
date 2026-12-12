/**
 * builtin:steps compiled client TSX interactive DOM & contract tests:
 * - Fast Refresh exports, CSS, parsers, zero-Emoji copy;
 * - StepsActiveTray (eligibility, desktop/mobile collapse, paused/aborted, optimistic dismiss);
 * - StepsToolRow (presentationMeta rendering, failure-step badge semantics, TimelineRow structure).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerScopeProps,
  ConversationSummary,
  PluginClientContext as PluginClientContextType,
  ToolViewProps,
} from '@helmx/protocol'
import { STEPS_COPY, stepsToolRowSummary } from '../../plugins/src/steps/client/copy.ts'
import {
  deriveStepsTraySummary,
  isStepsEligibleConversation,
  parseStepsSessionView,
  parseStepsToolPresentationMeta,
} from '../../plugins/src/steps/client/models.ts'
import {
  STEPS_PLUGIN_ID,
  STEPS_SESSION_DOC,
  STEPS_TOOL_UPDATE,
  type StepsSessionView,
} from '../../plugins/src/steps/client/types.ts'
import { createBuiltinHostHarness } from './helpers/builtin-clients.js'
import { actClick, ensureHappyDom, mountDomRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides } from './helpers/fixtures.js'
import { readHostStyles } from './helpers/host-styles.js'

ensureHappyDom()

const HelmxPluginClient = await import('@helmx/plugin-client')
const { PluginClientContext, PluginClientHostContext } = HelmxPluginClient
const { importCompiledPluginClient, mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const STEPS_CLIENT_ROOT = fileURLToPath(new URL('../../plugins/src/steps/client', import.meta.url))
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

interface StepsClientComponents {
  StepsActiveTray: (p: Partial<ComposerScopeProps>) => React.ReactElement | null
  StepsToolRow: (p: ToolViewProps) => React.ReactElement
}

let rawModule: Record<string, unknown>
let components: StepsClientComponents

const makeSpyCtx = (overrides: SpyHostOverrides = {}) =>
  makeSpyHost({
    pluginId: STEPS_PLUGIN_ID,
    conversationId: 10,
    theme: 'dark',
    callAction: async () =>
      ({
        steps: [{ title: 'Step 1', status: 'in_progress' }],
        version: 1,
        updatedAt: 1000,
        dismissed: true,
        allTerminal: false,
      }) satisfies StepsSessionView,
    ...overrides,
  })

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}) =>
  makeConversation({ id, title: `Conv #${id}`, status: 'working', stateChangeSeq: 1, completionSeq: 0, ...overrides })

function createStepsHarness() {
  const base = createBuiltinHostHarness({ pluginId: STEPS_PLUGIN_ID })
  const states = new Map<string, { value?: unknown; hasValue: boolean; deleted: boolean; connected: boolean }>()
  const listeners = new Map<string, Set<() => void>>()
  const EMPTY = { hasValue: false, deleted: false, connected: false }
  const keyStr = (k: { pluginId: string; docName: string; conversationId: number }) =>
    `${k.pluginId}/${k.docName}/${k.conversationId}`
  const hostPort = {
    ...base.port,
    subscribeSessionDoc: (
      key: { pluginId: string; docName: string; conversationId: number },
      listener: () => void,
    ) => {
      const k = keyStr(key)
      const set = listeners.get(k) ?? new Set<() => void>()
      listeners.set(k, set)
      set.add(listener)
      return () => { set.delete(listener) }
    },
    getSessionDocState: (key: { pluginId: string; docName: string; conversationId: number }) =>
      states.get(keyStr(key)) ?? EMPTY,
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

async function mountWithHost(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  harness = createStepsHarness(),
) {
  const wrap = (next: React.ReactElement) =>
    e(
      PluginClientHostContext.Provider,
      { value: harness.hostPort },
      e(PluginClientContext.Provider, { value: ctx }, next),
    )
  const mounted = await mountDomRoot(wrap(element))
  return {
    host: mounted.host,
    harness,
    rerender: (next: React.ReactElement) => mounted.rerender(wrap(next)),
    unmount: mounted.unmount,
  }
}

function withWindowWidth<T>(width: number, fn: () => Promise<T>): Promise<T> {
  const prev = window.innerWidth
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
  return fn().finally(() => {
    Object.defineProperty(window, 'innerWidth', { value: prev, configurable: true })
  })
}

describe('steps-client-interactions', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    const mod = await importCompiledPluginClient(STEPS_PLUGIN_ID, STEPS_CLIENT_ROOT, 'index.tsx')
    rawModule = mod
    components = {
      StepsActiveTray: mod['StepsActiveTray'] as StepsClientComponents['StepsActiveTray'],
      StepsToolRow: mod['StepsToolRow'] as StepsClientComponents['StepsToolRow'],
    }
  })

  test('locked shared contracts, Fast Refresh exports, CSS, parsers, and zero-Emoji copy', () => {
    assert.equal(STEPS_PLUGIN_ID, 'builtin:steps')
    assert.equal(STEPS_SESSION_DOC, 'steps')
    assert.equal(STEPS_TOOL_UPDATE, 'update_steps')

    const exportNames = Object.keys(rawModule).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(exportNames, ['StepsActiveTray', 'StepsToolRow'])
    for (const name of exportNames) {
      assert.match(name, /^[A-Z]/)
      assert.equal(typeof rawModule[name], 'function')
    }
    const cssText = rawModule['__helmxClientCss'] as string
    assert.equal(typeof cssText, 'string')
    assert.match(cssText, /\.steps-tray-row/)

    assert.equal(isStepsEligibleConversation(undefined), false)
    assert.equal(isStepsEligibleConversation(makeConv(1)), true)
    assert.equal(isStepsEligibleConversation(makeConv(2, { ownedBy: 'helmx' })), true)
    assert.equal(isStepsEligibleConversation(makeConv(3, { parentConversationId: 1 })), false)
    assert.equal(isStepsEligibleConversation(makeConv(4, { ownedBy: 'helmx', parentConversationId: 1 })), false)

    assert.equal(parseStepsSessionView(null), undefined)
    assert.equal(parseStepsToolPresentationMeta({ version: 1, steps: [{ title: 'X', status: 'bad' }] }), undefined)

    const summary = deriveStepsTraySummary(
      {
        steps: [
          { title: 'Step 1', status: 'done' },
          { title: 'Step 2', status: 'in_progress' },
        ],
        version: 1,
        updatedAt: 1000,
        dismissed: false,
        allTerminal: false,
      },
      'idle',
    )
    assert.equal(summary.phase, 'paused')
    assert.equal(summary.warn, true)
    assert.equal(summary.activeTitle, 'Step 2')

    for (const [key, entry] of Object.entries(STEPS_COPY)) {
      assert.ok(entry.en.trim().length > 0, `STEPS_COPY.${key}.en`)
      assert.ok(entry['zh-CN'].trim().length > 0, `STEPS_COPY.${key}['zh-CN']`)
      assert.equal(EMOJI_RE.test(entry.en), false)
      assert.equal(EMOJI_RE.test(entry['zh-CN']), false)
    }
  })

  test('StepsActiveTray: hidden on standby/ineligible/empty, desktop auto-expand & auto-collapse, mobile collapsed', async () => {
    const mStandby = await mountWithHost(makeSpyCtx({ conversationId: undefined }), e(components.StepsActiveTray, {}))
    try {
      assert.equal(mStandby.host.textContent, '')
    } finally {
      mStandby.unmount()
    }

    const harness = createStepsHarness()
    const convCtx = makeSpyCtx({ conversationId: 10, locale: 'zh-CN' })
    harness.setDocValue(10, {
      steps: [
        { title: '阅读现有代码', status: 'done' },
        { title: '实现核心逻辑', status: 'in_progress' },
        { title: '执行全量验收', status: 'pending' },
      ],
      version: 1,
      updatedAt: 1000,
      dismissed: false,
      allTerminal: false,
    } satisfies StepsSessionView)

    const mIneligible = await mountWithHost(
      convCtx,
      e(components.StepsActiveTray, { conversation: makeConv(10, { ownedBy: 'helmx', parentConversationId: 1 }) }),
      harness,
    )
    try {
      assert.equal(mIneligible.host.textContent, '')
    } finally {
      mIneligible.unmount()
    }

    await withWindowWidth(1280, async () => {
      const mHelmx = await mountWithHost(
        convCtx,
        e(components.StepsActiveTray, { conversation: makeConv(10, { ownedBy: 'helmx', status: 'working' }) }),
        harness,
      )
      try {
        assert.ok(mHelmx.host.querySelector('.dock-tray-list') !== null)
        assert.ok(mHelmx.host.textContent?.includes('实现核心逻辑'))
      } finally {
        mHelmx.unmount()
      }

      const mount = await mountWithHost(
        convCtx,
        e(components.StepsActiveTray, { conversation: makeConv(10, { status: 'working' }) }),
        harness,
      )
      try {
        assert.ok(mount.host.querySelector('.dock-tray-list') !== null)
        assert.ok(mount.host.textContent?.includes('阅读现有代码'))
        assert.ok(mount.host.textContent?.includes('实现核心逻辑'))
        assert.equal(EMOJI_RE.test(mount.host.textContent ?? ''), false)

        const toggleBtn = mount.host.querySelector<HTMLButtonElement>('.dock-tray-bar-toggle')
        await actClick(toggleBtn)
        assert.ok(mount.host.querySelector('.dock-tray-list') === null)

        await act(async () => {
          harness.setDocValue(10, {
            steps: [
              { title: '阅读现有代码', status: 'done' },
              { title: '实现核心逻辑', status: 'done' },
              { title: '执行全量验收', status: 'in_progress' },
            ],
            version: 2,
            updatedAt: 2000,
            dismissed: false,
            allTerminal: false,
          } satisfies StepsSessionView)
        })
        assert.ok(mount.host.querySelector('.dock-tray-list') === null, 'Must respect manual collapse mid-task')

        await actClick(toggleBtn)
        assert.ok(mount.host.querySelector('.dock-tray-list') !== null)
        await act(async () => {
          harness.setDocValue(10, {
            steps: [
              { title: '阅读现有代码', status: 'done' },
              { title: '实现核心逻辑', status: 'done' },
              { title: '执行全量验收', status: 'done' },
            ],
            version: 3,
            updatedAt: 3000,
            dismissed: false,
            allTerminal: true,
          } satisfies StepsSessionView)
        })
        assert.ok(mount.host.querySelector('.dock-tray-list') === null)
        assert.ok(mount.host.textContent?.includes('3/3'))
        assert.ok(mount.host.textContent?.includes('已完成 3/3 步'))

        await act(async () => {
          harness.setDocValue(10, {
            steps: [{ title: '下一阶段任务', status: 'in_progress' }],
            version: 4,
            updatedAt: 4000,
            dismissed: false,
            allTerminal: false,
          } satisfies StepsSessionView)
        })
        assert.ok(mount.host.querySelector('.dock-tray-list') !== null)
      } finally {
        mount.unmount()
      }
    })

    await withWindowWidth(390, async () => {
      const mMobile = await mountWithHost(
        convCtx,
        e(components.StepsActiveTray, { conversation: makeConv(10, { status: 'working' }) }),
        harness,
      )
      try {
        assert.ok(mMobile.host.querySelector('.dock-tray-list') === null)
        assert.ok(mMobile.host.textContent?.includes('下一阶段任务'))
      } finally {
        mMobile.unmount()
      }
    })
  })

  test('StepsActiveTray: paused state on idle/aborted & optimistic dismiss reset on next version', async () => {
    const harness = createStepsHarness()
    let returnedView: StepsSessionView = {
      steps: [{ title: 'Patch auth', status: 'in_progress' }],
      version: 2,
      updatedAt: 2000,
      dismissed: true,
      allTerminal: false,
      settledOutcome: 'aborted',
    }
    const ctx = makeSpyCtx({ conversationId: 10, callAction: async () => returnedView })
    harness.setDocValue(10, {
      steps: [
        { title: 'Inspect config', status: 'done' },
        { title: 'Patch auth', status: 'in_progress' },
        { title: 'Skip cleanup', status: 'skipped' },
        { title: 'Deploy', status: 'failed' },
      ],
      version: 2,
      updatedAt: 2000,
      dismissed: false,
      allTerminal: false,
      settledOutcome: 'aborted',
    } satisfies StepsSessionView)

    await withWindowWidth(1280, async () => {
      const mount = await mountWithHost(
        ctx,
        e(components.StepsActiveTray, { conversation: makeConv(10, { status: 'idle' }) }),
        harness,
      )
      try {
        assert.ok(mount.host.querySelector('.dock-tray-warn') !== null)
        assert.ok(mount.host.querySelector('.helmx-status-light-aborted') !== null)
        assert.ok(mount.host.querySelector('.helmx-status-light-working') === null)
        assert.ok(mount.host.textContent?.includes('Skipped'))
        assert.ok(mount.host.textContent?.includes('Failed'))

        await actClick(mount.host.querySelector<HTMLButtonElement>('.steps-tray-dismiss-btn'))
        assert.equal(ctx.actionCalls.length, 1)
        assert.equal(ctx.actionCalls[0]?.actionId, 'dismiss')
        assert.deepEqual(ctx.actionCalls[0]?.input, { conversationId: 10 })
        assert.equal(mount.host.textContent, '')

        returnedView = { ...returnedView, version: 3, dismissed: false }
        await act(async () => {
          harness.setDocValue(10, {
            steps: [{ title: 'Resume auth patch', status: 'in_progress' }],
            version: 3,
            updatedAt: 3000,
            dismissed: false,
            allTerminal: false,
          } satisfies StepsSessionView)
        })
        assert.ok(mount.host.textContent?.includes('Resume auth patch'))
      } finally {
        mount.unmount()
      }
    })
  })

  test('StepsToolRow: renders running, completed, cleared, error states strictly from presentationMeta', async () => {
    const mount = await mountWithHost(
      makeSpyCtx({ locale: 'en' }),
      e(components.StepsToolRow, {
        conversationId: 10,
        callId: 'c1',
        toolName: STEPS_TOOL_UPDATE,
        status: 'running',
      }),
    )
    try {
      assert.ok(mount.host.textContent?.includes('Update steps'))
      assert.ok(mount.host.querySelector('.helmx-status-light-working') !== null)

      await mount.rerender(
        e(components.StepsToolRow, {
          conversationId: 10,
          callId: 'c2',
          toolName: STEPS_TOOL_UPDATE,
          status: 'done',
          result: 'Updated steps: 2/3 done, current: Run verify.',
          durationMs: 42,
          presentationMeta: {
            version: 2,
            total: 3,
            done: 2,
            inProgressCount: 1,
            failedCount: 0,
            skippedCount: 0,
            allTerminal: false,
            cleared: false,
            inProgressTitle: 'Run verify',
            steps: [
              { title: 'A', status: 'done' },
              { title: 'B', status: 'done' },
              { title: 'Run verify', status: 'in_progress' },
            ],
          },
        }),
      )
      assert.ok(mount.host.textContent?.includes('Run verify'))
      assert.ok(mount.host.textContent?.includes('2/3'))
      assert.ok(mount.host.querySelector('.helmx-status-light-done') !== null)
      assert.equal(
        stepsToolRowSummary(parseStepsToolPresentationMeta({ version: 3, steps: [] })!, 'en'),
        'Cleared checklist',
      )

      await mount.rerender(
        e(components.StepsToolRow, {
          conversationId: 10,
          callId: 'c3',
          toolName: STEPS_TOOL_UPDATE,
          status: 'error',
          isError: true,
          result: 'steps may contain at most 12 items',
        }),
      )
      assert.ok(mount.host.querySelector('.helmx-timeline-row[data-error]') !== null)
      assert.ok(mount.host.textContent?.includes('steps may contain at most 12 items'))
      assert.ok(mount.host.querySelector('.helmx-status-light-failed') !== null)
    } finally {
      mount.unmount()
    }
  })

  test('StepsToolRow 回归：灯与徽标只表示这次调用自身，清单里的失败步骤不把成功的调用标红', async () => {
    const mount = await mountWithHost(
      makeSpyCtx({ locale: 'en' }),
      e(components.StepsToolRow, {
        conversationId: 10,
        callId: 'c-failed-step',
        toolName: STEPS_TOOL_UPDATE,
        status: 'done',
        durationMs: 9,
        presentationMeta: {
          version: 6,
          steps: [
            { title: 'Check release preconditions', status: 'done' },
            { title: 'Run release pipeline', status: 'failed' },
            { title: 'Fix terminal wait', status: 'done' },
            { title: 'Wait for pipeline and npm', status: 'in_progress' },
          ],
        },
      }),
    )
    try {
      const statusSel = '.helmx-timeline-row-result .helmx-timeline-row-status'
      const lightSel = '.helmx-timeline-row-light'
      assert.ok(mount.host.querySelector(`${lightSel} .helmx-status-light-done`) !== null)
      assert.ok(mount.host.querySelector(`${lightSel} .helmx-status-light-failed`) === null)
      const inFlightBadge = mount.host.querySelector(`${statusSel} .badge`)
      assert.equal(inFlightBadge?.textContent, '2/4')
      assert.equal(inFlightBadge?.classList.contains('badge-accent'), true)
      assert.ok(mount.host.textContent?.includes('Wait for pipeline and npm'))

      await mount.rerender(
        e(components.StepsToolRow, {
          conversationId: 10,
          callId: 'c-settled-with-failure',
          toolName: STEPS_TOOL_UPDATE,
          status: 'done',
          durationMs: 8,
          presentationMeta: {
            version: 7,
            steps: [
              { title: 'Run release pipeline', status: 'failed' },
              { title: 'Merge main and move tag', status: 'done' },
            ],
          },
        }),
      )
      assert.ok(mount.host.querySelector(`${lightSel} .helmx-status-light-done`) !== null)
      assert.ok(mount.host.querySelector(`${lightSel} .helmx-status-light-failed`) === null)
      const settledBadge = mount.host.querySelector(`${statusSel} .badge`)
      assert.equal(settledBadge?.textContent, '1/2')
      assert.equal(settledBadge?.classList.contains('badge-neutral'), true)
      assert.ok(mount.host.textContent?.includes('1 failed'))
    } finally {
      mount.unmount()
    }
  })

  test('StepsToolRow 结构回归：replaceRow 完整显示工具名与耗时、仅摘要可省略、disclosure 与按钮永不嵌套', async () => {
    const style = document.createElement('style')
    style.textContent = readHostStyles()
    document.head.appendChild(style)
    let toggles = 0
    const mount = await mountWithHost(
      makeSpyCtx({ locale: 'en' }),
      e(components.StepsToolRow, {
        conversationId: 10,
        callId: 'c-struct',
        toolName: STEPS_TOOL_UPDATE,
        status: 'done',
        durationMs: 1234,
        presentationMeta: {
          version: 2,
          steps: [
            { title: 'Write tests', status: 'done' },
            { title: 'Run verify', status: 'in_progress' },
          ],
        },
        disclosure: {
          open: false,
          controls: 'host-io-panel',
          label: 'Show input & output for update_steps',
          onToggle: () => {
            toggles += 1
          },
        },
      }),
    )
    try {
      const row = mount.host.querySelector<HTMLElement>('.helmx-timeline-row')
      assert.ok(row !== null)
      const body = row.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')
      assert.ok(body !== null)
      assert.ok(row.querySelector('button.helmx-timeline-row-disclosure') === null)
      assert.deepEqual(
        [...body.children].map((el) => el.classList[0]),
        ['helmx-timeline-row-leading', 'helmx-timeline-row-content', 'helmx-timeline-row-result'],
      )
      assert.ok(body.querySelector('.helmx-timeline-row-leading .helmx-timeline-row-chevron') !== null)
      assert.ok(body.querySelector('.helmx-timeline-row-leading .lucide-check-square') !== null)
      const title = body.querySelector<HTMLElement>('.helmx-timeline-row-title')
      const summary = body.querySelector<HTMLElement>('.helmx-timeline-row-summary')
      const trailing = body.querySelector<HTMLElement>('.helmx-timeline-row-result .helmx-timeline-row-trailing')
      const badge = body.querySelector<HTMLElement>('.helmx-timeline-row-result .helmx-timeline-row-status .badge')
      assert.equal(title?.textContent, 'Update steps')
      assert.ok(summary?.textContent?.includes('Run verify'))
      assert.equal(trailing?.textContent, '1.2s')
      assert.equal(badge?.textContent, '1/2')

      const titleStyle = getComputedStyle(title!)
      const trailingStyle = getComputedStyle(trailing!)
      const summaryStyle = getComputedStyle(summary!)
      const badgeStyle = getComputedStyle(badge!)
      assert.ok(titleStyle.flexShrink === '0' && titleStyle.textOverflow !== 'ellipsis')
      assert.ok(trailingStyle.flexShrink === '0' && trailingStyle.whiteSpace === 'nowrap')
      assert.equal(badgeStyle.flexShrink, '0')
      assert.ok(summaryStyle.textOverflow === 'ellipsis' && summaryStyle.flexShrink !== '0')
      assert.ok(row.querySelector('.helmx-timeline-row-actions') === null)

      const buttons = [...row.querySelectorAll('button')]
      for (const a of buttons) for (const b of buttons) assert.ok(a === b || a.contains(b) === false)
      assert.equal(body.getAttribute('aria-expanded'), 'false')
      assert.equal(body.getAttribute('aria-controls'), 'host-io-panel')
      assert.equal(body.getAttribute('title'), 'Show input & output for update_steps')
      await actClick(body)
      assert.equal(toggles, 1)
    } finally {
      mount.unmount()
      style.remove()
    }
  })
})
