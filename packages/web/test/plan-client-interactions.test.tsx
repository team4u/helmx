/**
 * builtin:plan client module (compiled TSX via @helmx/plugin-build) interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerMenuSlotProps, ComposerScopeProps, ComposerToolbarSlotProps,
  PluginClientContext as PluginClientContextType, ToolDetailProps, ToolViewProps, WorkbenchPanelProps,
} from '@helmx/protocol'
import type { CodeBlockViewProps, MarkdownViewProps, PluginClientHostPort, PluginSessionDocKey, PluginSessionDocState } from '@helmx/plugin-client'
import { KeepAliveBoundary } from '@helmx/ui'
import {
  PLAN_ACTION_HANDOFF, PLAN_BADGES_DOC, PLAN_COMMAND_ID, PLAN_COMMAND_SLASH,
  PLAN_HANDOFF_COMMAND_ID, PLAN_HANDOFF_COMMAND_SLASH, PLAN_PANEL_ID, PLAN_PLUGIN_ID,
  PLAN_SESSION_DOC, PLAN_TOOL_PROPOSE, PLAN_TOOL_SAVE,
} from '../../plugins/src/plan/client/types.ts'
import {
  PLAN_COPY, planDiffSkippedLabel, planDiffTabLabel, planHandoffConversationLabel,
  planOutcomeLabel, planSaveStatsLabel,
} from '../../plugins/src/plan/client/copy.ts'
import { MAX_PLAN_DIFF_DP_CELLS, MAX_PLAN_DIFF_LINES, PLAN_DIFF_CONTEXT_LINES, computePlanDraftDiff } from '../../plugins/src/plan/client/diff.ts'
import {
  extractHandoffConversationId, extractPlanProposeSummary, extractPlanSaveMarkdown, isPlanEligibleConversation, parsePlanSessionView,
  parsePlanToolPresentationMeta,
} from '../../plugins/src/plan/client/models.ts'
import { createBuiltinHostHarness, importBuiltinClientModule } from './helpers/builtin-clients.js'
import { actClick, actType, buttonByText, ensureHappyDom, mustQuery, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides } from './helpers/fixtures.js'

ensureHappyDom()
const { DropdownMenuContent, DropdownMenuRoot } = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const { ComposerCommandContext, MarkdownText, PluginClientContext, PluginClientHostContext, createComposerCommandRegistry } = HelmxPluginClient
const { mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

interface PlanComponents {
  PlanMenuItem: (p: ComposerMenuSlotProps) => React.ReactElement | null
  PlanToolbarButton: (p: ComposerToolbarSlotProps) => React.ReactElement | null
  PlanActiveTray: (p: Partial<ComposerScopeProps>) => React.ReactElement | null
  PlanWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  PlanToolRow: (p: ToolViewProps) => React.ReactElement
  PlanToolDetail: (p: ToolDetailProps) => React.ReactElement
}

let rawModule: Record<string, unknown>
let C: PlanComponents

const makeSpyCtx = (overrides: SpyHostOverrides = {}) =>
  makeSpyHost({ pluginId: PLAN_PLUGIN_ID, conversationId: 10, theme: 'dark', locale: 'en', ...overrides })

const makeConv = (id: number, overrides?: Parameters<typeof makeConversation>[1]) =>
  makeConversation(id, { title: `Conversation #${id}`, profileId: 'assistant', cwd: '/repo', model: 'openai/gpt-5', ...overrides })

const planDocEntry = (convId: number, value: unknown): Record<string, PluginSessionDocState> => ({
  [`${PLAN_PLUGIN_ID}/${PLAN_SESSION_DOC}/${convId}`]: { hasValue: true, deleted: false, connected: true, value },
})

const makeDraft = (title: string, markdown: string, version: number, updatedAt = 1_700_000_000_000) =>
  ({ title, markdown, version, updatedAt })

const inDropdown = (child: React.ReactElement) =>
  e(DropdownMenuRoot, { open: true }, e(DropdownMenuContent, { inline: true }, child))

function createSessionDocHarness(initial: Record<string, PluginSessionDocState> = {}) {
  const base = createBuiltinHostHarness({ pluginId: PLAN_PLUGIN_ID })
  const states = new Map<string, PluginSessionDocState>(Object.entries(initial))
  const listeners = new Map<string, Set<() => void>>()
  const subscribedKeys: PluginSessionDocKey[] = []
  const retriedKeys: PluginSessionDocKey[] = []
  const keyStr = (k: PluginSessionDocKey) => `${k.pluginId}/${k.docName}/${k.conversationId}`
  const EMPTY: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
  const emit = (k: string) => { for (const fn of [...(listeners.get(k) ?? [])]) fn() }
  const setDocValue = (conversationId: number, value: unknown) => {
    const k = `${PLAN_PLUGIN_ID}/${PLAN_SESSION_DOC}/${conversationId}`
    states.set(k, { value, hasValue: true, deleted: false, connected: true })
    emit(k)
  }
  const setDocError = (conversationId: number, error: string) => {
    const k = `${PLAN_PLUGIN_ID}/${PLAN_SESSION_DOC}/${conversationId}`
    states.set(k, { hasValue: false, deleted: false, connected: false, error })
    emit(k)
  }
  const hostPort = {
    ...base.port,
    getAuthenticated: () => false,
    subscribeSessionDoc: (key: PluginSessionDocKey, listener: () => void) => {
      subscribedKeys.push(key)
      const k = keyStr(key)
      const set = listeners.get(k) ?? new Set<() => void>()
      set.add(listener)
      listeners.set(k, set)
      return () => void set.delete(listener)
    },
    getSessionDocState: (key: PluginSessionDocKey) => states.get(keyStr(key)) ?? EMPTY,
    retrySessionDoc: (key: PluginSessionDocKey) => void retriedKeys.push(key),
    markdown: {
      view: ({ text, className, onLinkClick, conversationId }: MarkdownViewProps) =>
        e('div', {
          className: className ? `msg-ai-body ${className}` : 'msg-ai-body',
          ...(conversationId !== undefined ? { 'data-md-conv-id': String(conversationId) } : {}),
        }, e(MarkdownText, { text, onLinkClick })),
      codeBlock: ({ code }: CodeBlockViewProps) => e('pre', null, code),
    },
  } as unknown as PluginClientHostPort
  return { hostPort, subscribedKeys, retriedKeys, setDocValue, setDocError }
}

async function withSessionHost<T>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (m: { host: HTMLElement; harness: ReturnType<typeof createSessionDocHarness>; rerender: (next: React.ReactElement) => Promise<void> }) => T | Promise<T>,
  opts: { harness?: ReturnType<typeof createSessionDocHarness>; registry?: ReturnType<typeof createComposerCommandRegistry> } = {},
): Promise<T> {
  const harness = opts.harness ?? createSessionDocHarness()
  const wrap = (el: React.ReactElement) => {
    const inner = e(PluginClientHostContext.Provider, { value: harness.hostPort }, e(PluginClientContext.Provider, { value: ctx }, el))
    return opts.registry ? e(ComposerCommandContext.Provider, { value: opts.registry }, inner) : inner
  }
  return withMountedRoot(wrap(element), ({ host, rerender }) => fn({ host, harness, rerender: (next) => rerender(wrap(next)) }))
}

describe('plan-client-interactions', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    rawModule = await importBuiltinClientModule(PLAN_PLUGIN_ID)
    C = rawModule as unknown as PlanComponents
  })

  test('locked shared contract constants, Fast Refresh exports, CSS output, and pure parsers', () => {
    assert.deepEqual(
      [PLAN_PLUGIN_ID, PLAN_SESSION_DOC, PLAN_BADGES_DOC, PLAN_PANEL_ID, PLAN_COMMAND_ID, PLAN_COMMAND_SLASH, PLAN_TOOL_SAVE, PLAN_TOOL_PROPOSE],
      ['builtin:plan', 'plan', 'plan-badges', 'plan', 'toggle-plan', 'plan', 'plan_save', 'plan_propose'],
    )
    const exportNames = Object.keys(rawModule).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(exportNames, ['PlanActiveTray', 'PlanHandoffDialog', 'PlanMenuItem', 'PlanToolDetail', 'PlanToolRow', 'PlanToolbarButton', 'PlanWorkbenchPanel'])
    for (const name of exportNames) assert.ok(/^[A-Z]/.test(name) && typeof rawModule[name] === 'function')
    const cssText = rawModule['__helmxClientCss'] as string
    assert.equal(typeof cssText, 'string')
    for (const cls of [/\.plan-toolbar-btn/, /\.plan-workbench/, /\.plan-tray-preview/, /\.plan-editor/]) assert.match(cssText, cls)

    const eligibilityCases: Array<[ReturnType<typeof makeConv> | undefined, boolean]> = [
      [undefined, false],
      [makeConv(1), true],
      [makeConv(2, { ownedBy: 'human' }), true],
      [makeConv(3, { ownedBy: 'helmx' }), true],
      [makeConv(4, { parentConversationId: 1 }), false],
      [makeConv(5, { ownedBy: 'helmx', parentConversationId: 1 }), false],
    ]
    for (const [conv, ok] of eligibilityCases) assert.equal(isPlanEligibleConversation(conv), ok)

    assert.equal(parsePlanSessionView(null), undefined)
    assert.equal(parsePlanSessionView({ mode: 'invalid' }), undefined)
    const d2 = makeDraft('Auth Plan', '# Steps', 2, 1000)
    const d1 = makeDraft('Auth Plan v1', '# Initial', 1, 900)
    assert.deepEqual(parsePlanSessionView({ mode: 'planning', awaitingApproval: false, draft: d2, previousDraft: d1 }), {
      mode: 'planning', awaitingApproval: false, draft: d2, previousDraft: d1,
    })
    assert.deepEqual(
      parsePlanSessionView({ mode: 'planning', awaitingApproval: false, draft: d2, previousDraft: { ...d1, title: 'Same Version', version: 2 } }),
      { mode: 'planning', awaitingApproval: false, draft: d2 },
    )
    assert.deepEqual(parsePlanSessionView({ mode: 'normal', awaitingApproval: false, previousDraft: d1 }), { mode: 'normal', awaitingApproval: false })

    assert.deepEqual(
      [planDiffTabLabel(2, 'en'), planDiffTabLabel(2, 'zh-CN'), planDiffSkippedLabel(1, 'en'), planDiffSkippedLabel(4, 'en'), planDiffSkippedLabel(4, 'zh-CN')],
      ['Diff v2', '对比 v2', '… 1 unchanged line omitted …', '… 4 unchanged lines omitted …', '… 省略 4 行未改动内容 …'],
    )
    assert.equal(planDiffTabLabel(1, 'zh-CN').includes('规划') || planDiffSkippedLabel(2, 'zh-CN').includes('规划'), false)

    assert.equal(parsePlanToolPresentationMeta(undefined), undefined)
    assert.equal(parsePlanToolPresentationMeta({ kind: 'propose', title: 'X', version: 1, outcome: 'bogus' }), undefined)
    assert.deepEqual(
      parsePlanToolPresentationMeta({ kind: 'save', title: 'Auth Plan', version: 1, lineCount: 10, charCount: 250 }),
      { kind: 'save', title: 'Auth Plan', version: 1, lineCount: 10, charCount: 250 },
    )
    for (const [key, entry] of Object.entries(PLAN_COPY)) {
      assert.ok(entry.en.trim() && entry['zh-CN'].trim(), key)
      assert.ok(!EMOJI_RE.test(entry.en) && !EMOJI_RE.test(entry['zh-CN']) && !entry['zh-CN'].includes('规划'), key)
    }
    assert.deepEqual(
      [planOutcomeLabel('approved', 'zh-CN'), planOutcomeLabel('approved_handoff', 'zh-CN'), planSaveStatsLabel(1, 42, 'en')],
      ['已批准', '已批准 · 新上下文', '1 line · 42 chars'],
    )
  })

  test('PlanToolbarButton: active-only compact pill across standby, ineligible, helmx, and live states', async () => {
    const spy = makeSpyCtx({ conversationId: 10 })
    const standbyBase = { effectiveModel: 'openai/gpt-5', profileId: 'assistant' }

    await withSessionHost(spy, e(C.PlanToolbarButton, standbyBase), ({ host, harness }) => {
      assert.equal(host.textContent ?? '', '')
      assert.ok(host.querySelector('button') === null && harness.subscribedKeys.length === 0)
    })

    const standbyReg = createComposerCommandRegistry()
    const metaWrites: Array<{ key: string; value: unknown }> = []
    const setDraftMeta = (key: string, value: unknown) => metaWrites.push({ key, value })
    await withSessionHost(spy, e(C.PlanToolbarButton, { ...standbyBase, draftMeta: undefined, setDraftMeta }), async ({ host, harness, rerender }) => {
      assert.ok(!host.querySelector('button.plan-toolbar-btn') && !host.querySelector('.plan-shortcut-anchor'))
      assert.equal(host.textContent ?? '', '')
      assert.equal(harness.subscribedKeys.length, 0)
      assert.equal(standbyReg.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
      await act(async () => assert.equal(standbyReg.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true))
      assert.deepEqual(metaWrites[0], { key: 'builtin:plan', value: { mode: 'planning' } })

      await rerender(e(C.PlanToolbarButton, { ...standbyBase, draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } }, setDraftMeta }))
      const armedBtn = mustQuery<HTMLButtonElement>(host, 'button.plan-toolbar-btn')
      assert.equal(armedBtn.getAttribute('aria-pressed'), 'true')
      assert.equal(armedBtn.getAttribute('data-plan-mode'), 'planning')
      assert.ok(armedBtn.classList.contains('plan-toolbar-btn--planning') && armedBtn.querySelector('.plan-toolbar-btn-close') !== null)
      assert.match(armedBtn.textContent ?? '', /Plan/)
      assert.match(armedBtn.getAttribute('title') ?? '', /\(Ctrl\+\.\)/)
      assert.equal(EMOJI_RE.test(armedBtn.textContent ?? ''), false)

      await actClick(armedBtn)
      assert.deepEqual(metaWrites[1], { key: 'builtin:plan', value: undefined })

      await rerender(e(C.PlanToolbarButton, { ...standbyBase, draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } }, setDraftMeta, disabled: true }))
      assert.equal(host.querySelector<HTMLButtonElement>('button.plan-toolbar-btn')?.disabled, true)
    }, { registry: standbyReg })

    await withSessionHost(spy, e(C.PlanToolbarButton, { conversation: makeConv(11, { ownedBy: 'helmx', parentConversationId: 10 }) }), ({ host, harness }) => {
      assert.equal(host.textContent ?? '', '')
      assert.equal(harness.subscribedKeys.length, 0)
    })

    await withSessionHost(
      spy,
      e(C.PlanToolbarButton, { conversation: makeConv(12, { ownedBy: 'helmx' }) }),
      ({ host, harness }) => {
        assert.equal(harness.subscribedKeys.length, 1)
        assert.equal(host.querySelector<HTMLButtonElement>('button.plan-toolbar-btn')?.getAttribute('data-plan-mode'), 'planning')
      },
      { harness: createSessionDocHarness(planDocEntry(12, { mode: 'planning', awaitingApproval: false })) },
    )

    const liveReg = createComposerCommandRegistry()
    await withSessionHost(
      spy,
      e(C.PlanToolbarButton, { conversation: makeConv(10) }),
      async ({ host, harness }) => {
        assert.ok(!host.querySelector('button.plan-toolbar-btn') && !host.querySelector('.plan-shortcut-anchor') && (host.textContent ?? '') === '')
        await act(async () => assert.equal(liveReg.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true))
        assert.deepEqual(spy.actionCalls[0], { actionId: 'toggle', input: { conversationId: 10 }, options: { conversationId: 10 } })

        await act(async () => harness.setDocValue(10, { mode: 'planning', awaitingApproval: false }))
        const btn = mustQuery<HTMLButtonElement>(host, 'button.plan-toolbar-btn')
        assert.equal(btn.getAttribute('aria-pressed'), 'true')
        assert.equal(btn.getAttribute('data-plan-mode'), 'planning')
        assert.ok(btn.classList.contains('plan-toolbar-btn--planning') && btn.querySelector('.plan-toolbar-btn-close') !== null)
        assert.match(btn.textContent ?? '', /Plan/)
        assert.match(btn.getAttribute('title') ?? '', /\(Ctrl\+\.\)/)
        assert.equal(EMOJI_RE.test(btn.textContent ?? ''), false)

        await actClick(btn)
        assert.deepEqual(spy.actionCalls[1], { actionId: 'toggle', input: { conversationId: 10 }, options: { conversationId: 10 } })

        await act(async () => harness.setDocValue(10, { mode: 'planning', awaitingApproval: true }))
        assert.equal(btn.getAttribute('data-plan-awaiting'), 'true')
        assert.ok(btn.classList.contains('plan-toolbar-btn--awaiting'))
        assert.match(btn.textContent ?? '', /Awaiting approval/)
        assert.equal(btn.querySelector('.helmx-status-light')?.getAttribute('data-tone'), 'blocked')
      },
      { harness: createSessionDocHarness(planDocEntry(10, { mode: 'normal', awaitingApproval: false })), registry: liveReg },
    )
  })

  test('PlanToolbarButton: useComposerCommand registers local toggle handler across standby and eligible conversations only', async () => {
    const spy = makeSpyCtx({ conversationId: 10 })
    const registry = createComposerCommandRegistry()
    const metaWrites: Array<{ key: string; value: unknown }> = []
    const setDraftMeta = (key: string, value: unknown) => metaWrites.push({ key, value })
    const standbyBase = { effectiveModel: 'openai/gpt-5', profileId: 'assistant', setDraftMeta }

    await withSessionHost(spy, e(C.PlanToolbarButton, { ...standbyBase, draftMeta: undefined }), async ({ rerender }) => {
      assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
      assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true)
      assert.deepEqual(metaWrites[0], { key: 'builtin:plan', value: { mode: 'planning' } })

      await rerender(e(C.PlanToolbarButton, { ...standbyBase, draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } } }))
      registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID)
      assert.deepEqual(metaWrites[1], { key: 'builtin:plan', value: undefined })

      await rerender(e(C.PlanToolbarButton, { ...standbyBase, draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } }, disabled: true }))
      registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID)
      assert.equal(metaWrites.length, 2)
    }, { registry })
    assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), false)

    for (const [conv, eligible] of [
      [makeConv(10), true],
      [makeConv(11, { parentConversationId: 10 }), false],
      [makeConv(13, { ownedBy: 'helmx', parentConversationId: 10 }), false],
      [makeConv(12, { ownedBy: 'helmx' }), true],
    ] as const) {
      await withSessionHost(spy, e(C.PlanToolbarButton, { conversation: conv }), () => {
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), eligible)
        if (eligible) {
          assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true)
          assert.deepEqual(spy.actionCalls.at(-1), { actionId: 'toggle', input: { conversationId: conv.id }, options: { conversationId: conv.id } })
        }
      }, { registry })
      assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), false)
    }
  })

  test('PlanMenuItem: toggles standby & persisted conversation cleanly inside Radix DropdownMenu and returns null on ineligible targets', async () => {
    const spy = makeSpyCtx({ conversationId: 10 })
    for (const props of [
      { effectiveModel: 'openai/gpt-5', profileId: 'assistant' },
      { conversation: makeConv(11, { parentConversationId: 10 }) },
      { conversation: makeConv(12, { ownedBy: 'helmx', parentConversationId: 10 }) },
    ] as ComposerMenuSlotProps[]) {
      await withSessionHost(spy, inDropdown(e(C.PlanMenuItem, props)), ({ host, harness }) => {
        assert.ok(host.querySelector('[role="menuitem"]') === null && harness.subscribedKeys.length === 0)
      })
    }

    const metaWrites: Array<{ key: string; value: unknown }> = []
    let closeCount = 0
    const standbyProps = {
      effectiveModel: 'openai/gpt-5',
      profileId: 'assistant',
      setDraftMeta: (k: string, v: unknown) => metaWrites.push({ key: k, value: v }),
      onCloseMenu: () => void (closeCount += 1),
    }
    await withSessionHost(spy, inDropdown(e(C.PlanMenuItem, { ...standbyProps, draftMeta: undefined })), async ({ host, rerender }) => {
      const item = mustQuery(host, '.plan-menu-item')
      assert.match(item.textContent ?? '', /Plan mode/)
      assert.match(item.textContent ?? '', /Ctrl\+\./)
      assert.ok(item.querySelector('.helmx-dropdown-item-check') === null)
      await actClick(item)
      assert.deepEqual(metaWrites[0], { key: 'builtin:plan', value: { mode: 'planning' } })
      assert.equal(closeCount, 1)

      await rerender(inDropdown(e(C.PlanMenuItem, { ...standbyProps, draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } } })))
      const armed = mustQuery(host, '.plan-menu-item')
      assert.ok(armed.classList.contains('plan-menu-item--active') && armed.querySelector('.helmx-dropdown-item-check') !== null)
    })

    const liveHarness = createSessionDocHarness({
      ...planDocEntry(10, { mode: 'planning', awaitingApproval: false }),
      ...planDocEntry(12, { mode: 'normal', awaitingApproval: false }),
    })
    for (const [conv, expectActive] of [[makeConv(10), true], [makeConv(12, { ownedBy: 'helmx' }), false]] as const) {
      await withSessionHost(spy, inDropdown(e(C.PlanMenuItem, { conversation: conv })), async ({ host }) => {
        const item = mustQuery(host, '.plan-menu-item')
        if (expectActive) assert.ok(item.classList.contains('plan-menu-item--active') && item.querySelector('.helmx-dropdown-item-check') !== null)
        await actClick(item)
        assert.deepEqual(spy.actionCalls.at(-1), { actionId: 'toggle', input: { conversationId: conv.id }, options: { conversationId: conv.id } })
      }, { harness: liveHarness })
    }
  })

  test('PlanActiveTray: single quiet line on draft/awaiting states (no duplicated row or second exit), on-demand preview, desktop-only auto-open', async () => {
    const spy = makeSpyCtx({ conversationId: 20 })
    const origWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const setWidth = (w: number) => void Object.defineProperty(window, 'innerWidth', { value: w, configurable: true, writable: true })
    setWidth(1280)
    try {
      await withSessionHost(spy, e(C.PlanActiveTray, { conversation: makeConv(20) }), async ({ host, harness }) => {
        assert.ok((host.textContent ?? '') === '' && !host.querySelector('.dock-tray'))
        await act(async () => harness.setDocValue(20, { mode: 'planning', awaitingApproval: false }))
        assert.ok((host.textContent ?? '') === '' && !host.querySelector('.dock-tray'))

        await act(async () => harness.setDocValue(20, {
          mode: 'planning', awaitingApproval: false,
          draft: makeDraft('Migrate Auth Pipeline', '# Plan\n1. Step one', 2),
        }))
        const tray = mustQuery(host, '.dock-tray')
        assert.equal(tray.classList.contains('dock-tray-warn'), false)
        for (const re of [/Planning/, /Migrate Auth Pipeline/]) assert.match(tray.textContent ?? '', re)
        assert.equal(EMOJI_RE.test(tray.textContent ?? ''), false)
        // Quiet Surface: one line only — the version badge, the duplicated row and the second exit stay out of the tray.
        assert.doesNotMatch(tray.textContent ?? '', /v2|Exit/)
        assert.ok(tray.querySelector('.dock-tray-row') === null)
        assert.ok(host.querySelector('.plan-tray-exit-btn') === null)
        assert.equal(tray.querySelectorAll('.dock-tray-bar button').length, 2)
        assert.equal(tray.querySelector('.dock-tray-bar button:nth-of-type(1)')?.getAttribute('aria-expanded'), 'false')

        await actClick(buttonByText(host, 'View plan'))
        assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'plan' }])

        const toggleBtn = mustQuery<HTMLButtonElement>(host, '.dock-tray-bar-toggle')
        assert.equal(toggleBtn.querySelector('.dock-tray-count')?.textContent, 'Planning · Migrate Auth Pipeline')
        await actClick(toggleBtn)
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
        assert.equal(host.querySelector('.plan-tray-preview h1')?.textContent, 'Plan')
        // The summary line keeps the draft title while the preview is open (not only the Markdown's own heading).
        assert.equal(toggleBtn.querySelector('.dock-tray-count')?.textContent, 'Planning · Migrate Auth Pipeline')
        assert.equal(toggleBtn.querySelector('.dock-tray-count')?.getAttribute('title'), 'Planning · Migrate Auth Pipeline')
        assert.ok(host.querySelector('.dock-tray-row') === null)
        await actClick(toggleBtn)
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
        assert.ok(host.querySelector('.plan-tray-preview') === null)

        await act(async () => harness.setDocValue(20, {
          mode: 'planning', awaitingApproval: true,
          draft: makeDraft('Migrate Auth Pipeline', '# Plan\n1. Step one', 3, 1_700_000_000_500),
        }))
        assert.equal(tray.classList.contains('dock-tray-warn'), true)
        assert.match(tray.textContent ?? '', /Awaiting approval/)
        assert.doesNotMatch(tray.textContent ?? '', /v3/)
        assert.equal(spy.openWorkbenchCalls.length, 2)

        setWidth(600)
        await act(async () => harness.setDocValue(20, { mode: 'planning', awaitingApproval: false }))
        await act(async () => harness.setDocValue(20, { mode: 'planning', awaitingApproval: true }))
        assert.equal(spy.openWorkbenchCalls.length, 2)
        assert.equal(spy.actionCalls.length, 0)

        await act(async () => harness.setDocValue(20, { mode: 'normal', awaitingApproval: false }))
        assert.ok(host.querySelector('.plan-tray-exit-btn') === null)
        assert.ok((host.textContent ?? '') === '' && !host.querySelector('.dock-tray'))
      }, { harness: createSessionDocHarness(planDocEntry(20, { mode: 'normal', awaitingApproval: false })) })

      setWidth(1280)
      const spyInit = makeSpyCtx({ conversationId: 21 })
      await withSessionHost(spyInit, e(C.PlanActiveTray, { conversation: makeConv(21) }), () => {
        assert.equal(spyInit.openWorkbenchCalls.length, 0)
      }, { harness: createSessionDocHarness(planDocEntry(21, { mode: 'planning', awaitingApproval: true })) })
    } finally {
      if (origWidth) Object.defineProperty(window, 'innerWidth', origWidth)
    }
  })

  test('PlanWorkbenchPanel: loading, error+retry, empty, markdown XSS guard, editor/conflict/save, approved artifact, and mode toggle', async () => {
    const spy = makeSpyCtx({ conversationId: 30 })
    await withSessionHost(spy, e(C.PlanWorkbenchPanel, { conversation: makeConv(30) }), async ({ host, harness }) => {
      assert.match(host.textContent ?? '', /Loading plan/)
      await act(async () => harness.setDocError(30, 'session doc unavailable'))
      assert.match(host.textContent ?? '', /session doc unavailable/)
      await actClick(buttonByText(host, 'Retry'))
      assert.deepEqual(harness.retriedKeys, [{ pluginId: PLAN_PLUGIN_ID, docName: PLAN_SESSION_DOC, conversationId: 30 }])
    })

    const dirtyStates: boolean[] = []
    await withSessionHost(
      spy,
      e(C.PlanWorkbenchPanel, { conversation: makeConv(30), onDirtyChange: (d: boolean) => dirtyStates.push(d) }),
      async ({ host, harness }) => {
        assert.match(host.textContent ?? '', /Normal/)
        assert.match(host.textContent ?? '', /No plan draft yet/)
        assert.ok(host.querySelector('.empty-state') !== null)
        await actClick(buttonByText(host, 'Enter plan mode'))
        assert.deepEqual(spy.actionCalls[0], { actionId: 'toggle', input: { conversationId: 30 }, options: { conversationId: 30 } })

        await act(async () => harness.setDocValue(30, {
          mode: 'planning', awaitingApproval: false,
          draft: makeDraft('Refactor Session State', '# Overview\n\n- Update `hooks.ts`\n- Add tests\n\n<script>window.__xss=1</script>', 4),
        }))
        for (const re of [/Planning/, /Refactor Session State/, /v4/, /Updated /, /Exit plan mode/]) assert.match(host.textContent ?? '', re)
        assert.ok(host.querySelector('.plan-markdown h1') && host.querySelector('.plan-markdown li') && !host.querySelector('.plan-markdown script'))

        await actClick(buttonByText(host, /^Edit$/))
        const form = mustQuery<HTMLFormElement>(host, 'form.plan-editor')
        assert.equal(dirtyStates.at(-1), true)

        await act(async () => harness.setDocValue(30, {
          mode: 'planning', awaitingApproval: false,
          draft: makeDraft('Refactor Session State v5', '# Latest v5 body', 5, 1_700_000_000_500),
        }))
        assert.match(form.textContent ?? '', /v5/)
        await actClick(buttonByText(form, 'Load latest'))
        const titleInput = mustQuery<HTMLInputElement>(form, 'input')
        assert.equal(titleInput.value, 'Refactor Session State v5')
        await waitForCondition(() => (form.querySelector('.plan-editor-markdown .helmx-md-prosemirror')?.textContent ?? '').includes('Latest v5 body'))

        const sourceBtn = buttonByText(mustQuery(form, '.plan-editor-markdown .helmx-md-toolbar-mode'), 'Source')
        await act(async () => { sourceBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); sourceBtn.click() })
        const mdArea = mustQuery<HTMLTextAreaElement>(form, '.plan-editor-markdown textarea.helmx-md-source-textarea')
        assert.equal(mdArea.value, '# Latest v5 body')

        await actType(titleInput, 'Human Edited Title')
        await actType(mdArea, '# Edited by human')
        assert.equal(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, false)
        await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
        assert.deepEqual(spy.actionCalls[1], {
          actionId: 'update_draft',
          input: { conversationId: 30, title: 'Human Edited Title', markdown: '# Edited by human', expectedVersion: 5 },
          options: { conversationId: 30 },
        })
        assert.equal(dirtyStates.at(-1), false)

        await act(async () => harness.setDocValue(30, {
          mode: 'normal', awaitingApproval: false,
          draft: makeDraft('Refactor Session State', '# Overview\n\n- Done', 4),
          approved: {
            title: 'Refactor Session State', version: 4, artifactId: 'art_plan_123',
            artifactName: 'refactor-session-state-v4.md', approvedAt: 1_700_000_001_000,
            handoffUsed: true, executionModel: 'anthropic/claude-sonnet-4-6',
          },
        }))
        // 历史按需：已批准计划默认只留一行摘要（标题 + 版本 + 计划名），KV 详情不渲染
        const approvedSection = mustQuery(host, '[data-testid="plan-approved-section"]')
        assert.equal(approvedSection.getAttribute('data-open'), 'false')
        const summaryText = approvedSection.querySelector('.screen-section-head')?.textContent ?? ''
        for (const re of [/Latest Approved Plan/, /v4/, /Refactor Session State/]) assert.match(summaryText, re)
        for (const re of [/refactor-session-state-v4\.md/, /art_plan_123/, /Fresh context/, /anthropic\/claude-sonnet-4-6/]) assert.doesNotMatch(approvedSection.textContent ?? '', re)
        assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)
        await actClick(mustQuery<HTMLButtonElement>(approvedSection, '.screen-section-toggle'))
        assert.equal(approvedSection.getAttribute('data-open'), 'true')
        const detailText = approvedSection.textContent ?? ''
        for (const re of [/refactor-session-state-v4\.md/, /Fresh context/, /anthropic\/claude-sonnet-4-6/]) assert.match(detailText, re)
        assert.doesNotMatch(detailText, /art_plan_123/, '产物 ID 与产物链接重复，不再单列')
        await actClick(buttonByText(host, 'refactor-session-state-v4.md'))
        assert.deepEqual(spy.openArtifactCalls, ['art_plan_123'])

        await act(async () => harness.setDocValue(30, {
          mode: 'planning', awaitingApproval: true,
          approved: { title: 'Earlier Plan', version: 1, artifactId: 'art_old', artifactName: 'earlier-v1.md', approvedAt: 1_700_000_000_000, handoffUsed: false },
        }))
        // 展开态按会话记忆；未使用上下文交接时不再显示「沿用当前上下文」默认行
        for (const re of [/Awaiting approval/, /No plan draft yet/, /earlier-v1\.md/]) assert.match(host.textContent ?? '', re)
        assert.doesNotMatch(host.textContent ?? '', /Same context/)
        assert.equal(mustQuery(host, '[data-testid="plan-approved-section"]').getAttribute('data-open'), 'true')
      },
      { harness: createSessionDocHarness(planDocEntry(30, { mode: 'normal', awaitingApproval: false })) },
    )

    await withSessionHost(makeSpyCtx({ conversationId: undefined }), e(C.PlanWorkbenchPanel, {}), ({ host }) => {
      assert.ok(host.querySelector('.empty-state') !== null)
      assert.match(host.textContent ?? '', /Select a conversation/)
    })
  })

  test('computePlanDraftDiff & PlanWorkbenchPanel: revision diff switcher, hunk folding, oversized guard, and viewMode resets', async () => {
    const titleOnly = computePlanDraftDiff({ title: 'Old Title', markdown: 'Line 1\r\nLine 2' }, { title: 'New Title', markdown: 'Line 1\nLine 2' })
    assert.equal(titleOnly.kind, 'diff')
    if (titleOnly.kind === 'diff') {
      assert.deepEqual([titleOnly.titleChanged, titleOnly.addedLines, titleOnly.removedLines, titleOnly.hasChanges, titleOnly.trailingSkipped, titleOnly.hunks], [true, 0, 0, true, 0, []])
    }
    const noChanges = computePlanDraftDiff({ title: 'Same', markdown: 'A\nB' }, { title: 'Same', markdown: 'A\nB' })
    assert.equal(noChanges.kind, 'diff')
    if (noChanges.kind === 'diff') assert.deepEqual([noChanges.hasChanges, noChanges.hunks, noChanges.trailingSkipped], [false, [], 0])

    assert.equal(PLAN_DIFF_CONTEXT_LINES, 3)
    const manyPrev = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const manyNext = [...manyPrev]
    manyNext[5] = 'line 6 updated'
    manyNext[15] = 'line 16 updated'
    manyNext.splice(16, 0, 'line 16b added')
    const folded = computePlanDraftDiff({ title: 'Plan', markdown: manyPrev.join('\n') }, { title: 'Plan', markdown: manyNext.join('\n') })
    assert.equal(folded.kind, 'diff')
    if (folded.kind === 'diff') {
      assert.deepEqual([folded.addedLines, folded.removedLines, folded.hunks.length, folded.hunks[0]!.skippedBefore, folded.hunks[1]!.skippedBefore, folded.trailingSkipped], [3, 2, 2, 2, 3, 1])
    }

    const largePrev = Array.from({ length: MAX_PLAN_DIFF_LINES + 10 }, (_, i) => `old-${i}`).join('\n')
    const largeNext = Array.from({ length: MAX_PLAN_DIFF_LINES + 10 }, (_, i) => `new-${i}`).join('\n')
    assert.deepEqual(computePlanDraftDiff({ title: 'A', markdown: largePrev }, { title: 'B', markdown: largeNext }), {
      kind: 'too_large', prevLineCount: MAX_PLAN_DIFF_LINES + 10, nextLineCount: MAX_PLAN_DIFF_LINES + 10,
    })
    assert.equal(MAX_PLAN_DIFF_DP_CELLS, 2_500_000)

    const trimmedPrev = Array.from({ length: 2000 }, (_, i) => `shared-${i}`)
    const trimmedNext = [...trimmedPrev]
    trimmedNext[1000] = 'edited-1000'
    assert.equal(computePlanDraftDiff({ title: 'A', markdown: trimmedPrev.join('\n') }, { title: 'A', markdown: trimmedNext.join('\n') }).kind, 'diff')

    const harness = createSessionDocHarness({
      ...planDocEntry(50, { mode: 'planning', awaitingApproval: false, draft: makeDraft('Plan v1', '# First', 1) }),
      ...planDocEntry(51, {
        mode: 'planning', awaitingApproval: false,
        draft: makeDraft('Conv 51 Plan', '# Conv 51 Preview', 2, 1_700_000_000_100),
        previousDraft: makeDraft('Conv 51 Plan Old', '# Conv 51 Old', 1),
      }),
    })

    await withSessionHost(makeSpyCtx({ conversationId: 50 }), e(C.PlanWorkbenchPanel, { conversation: makeConv(50) }), async ({ host, rerender }) => {
      assert.ok(host.querySelector('.plan-view-bar') === null)
      const prevLines = Array.from({ length: 16 }, (_, i) => `Item ${i + 1}`)
      const nextLines = [...prevLines]
      nextLines[2] = 'Item 3 revised'
      nextLines[13] = 'Item 14 revised'
      nextLines.push('Item 17 added')
      await act(async () => harness.setDocValue(50, {
        mode: 'planning', awaitingApproval: false,
        draft: makeDraft('Plan v3 Updated', nextLines.join('\n'), 3, 1_700_000_000_500),
        previousDraft: makeDraft('Plan v1', prevLines.join('\n'), 1),
      }))
      assert.ok(!host.querySelector('.helmx-card-actions')?.querySelector('[role="tablist"]'))
      const viewBar = mustQuery(host, '.plan-view-bar')
      assert.deepEqual([viewBar.querySelector('.plan-diff-stat-add')?.textContent, viewBar.querySelector('.plan-diff-stat-del')?.textContent], ['+3', '-2'])

      const tabs = [...viewBar.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      assert.deepEqual(tabs.map((t) => t.textContent), ['Preview', 'Diff v1'])
      assert.ok(host.querySelector('.plan-markdown') !== null)

      await actClick(tabs[1])
      assert.ok(host.querySelector('.plan-markdown') === null)
      const titleChange = mustQuery(host, '.plan-diff-title-change').textContent ?? ''
      assert.ok(titleChange.includes('Plan v1') && titleChange.includes('Plan v3 Updated'))
      const diffView = mustQuery(host, '.plan-diff-view')
      assert.ok(diffView.querySelectorAll('.plan-diff-hunk-gap').length >= 1)
      assert.equal(diffView.querySelectorAll('.plan-diff-row--add').length, 3)
      assert.equal(diffView.querySelectorAll('.plan-diff-row--remove').length, 2)
      assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)

      await actClick(buttonByText(host, /^Edit$/))
      await actClick(buttonByText(host, /^Cancel$/))
      assert.ok(host.querySelector('.plan-markdown') !== null)

      await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
      assert.ok(host.querySelector('.plan-diff-view') !== null)
      await rerender(e(C.PlanWorkbenchPanel, { conversation: makeConv(51) }))
      assert.match(host.querySelector('.plan-markdown')?.textContent ?? '', /Conv 51 Preview/)

      await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
      await act(async () => harness.setDocValue(51, { mode: 'planning', awaitingApproval: false, draft: makeDraft('Reset v1', '# Reset body', 1, 1_700_000_000_200) }))
      assert.ok(!host.querySelector('.plan-view-bar') && host.querySelector('.plan-markdown') !== null)

      await act(async () => harness.setDocValue(51, {
        mode: 'planning', awaitingApproval: false,
        draft: makeDraft('Huge v2', largeNext, 2, 1_700_000_000_300),
        previousDraft: makeDraft('Huge v1', largePrev, 1, 1_700_000_000_200),
      }))
      await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
      assert.match(host.querySelector('.callout')?.textContent ?? '', /Diff is too large/)
    }, { harness })
  })

  test('PlanToolRow: renders plan_save & plan_propose from presentationMeta only (never JSON.parse(result)), handles error & missing meta honestly', async () => {
    const spy = makeSpyCtx({ conversationId: 40 })
    let detailsOpened = 0
    await withSessionHost(spy, e(C.PlanToolRow, {
      callId: 'call-save-1', toolName: PLAN_TOOL_SAVE, status: 'done', conversationId: 40, durationMs: 120,
      presentationMeta: { kind: 'save', title: 'Database Migration Plan', version: 3, lineCount: 28, charCount: 940 },
      result: '{"title":"IGNORED_FROM_RESULT","version":999}',
      detail: { label: 'Show input & output', onOpen: () => { detailsOpened += 1 } },
    }), async ({ host }) => {
      const text = host.textContent ?? ''
      for (const re of [/Save plan/, /Database Migration Plan/, /28 lines · 940 chars/, /v3/, /120ms/]) assert.match(text, re)
      assert.doesNotMatch(text, /IGNORED_FROM_RESULT|999/)
      assert.equal(EMOJI_RE.test(text), false)
      const rowBtn = mustQuery<HTMLButtonElement>(host, 'button.helmx-timeline-row-body')
      assert.ok(rowBtn.querySelector('.helmx-timeline-row-status') && !rowBtn.querySelector('.helmx-timeline-row-chevron'))
      assert.equal(rowBtn.getAttribute('aria-expanded'), null)
      await actClick(rowBtn)
      assert.deepEqual([detailsOpened, spy.openWorkbenchCalls.length], [1, 0])
      await actClick(mustQuery(host, 'button.helmx-timeline-row-navigation'))
      assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'plan' }])
    })

    // 失败（含 propose 的 error 结论）只保留左侧红叉：图标换 x、Tooltip/读屏「失败」并入可访问名称，不再出失败徽标与失败状态灯
    const cases: Array<{ props: ToolViewProps; locale?: 'en' | 'zh-CN'; matches: RegExp[]; notMatches?: RegExp[]; tone?: string; failedMark?: string; statusBadge?: string }> = [
      {
        props: { callId: 'c1', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, durationMs: 2500, presentationMeta: { kind: 'propose', title: 'Database Migration Plan', version: 3, outcome: 'approved_handoff', artifactId: 'art_1', artifactName: 'plan.md', executionModel: 'openai/gpt-5' } },
        matches: [/Propose plan/, /Database Migration Plan/, /openai\/gpt-5/, /v3/, /Approved · Fresh context/], tone: 'done',
      },
      {
        props: { callId: 'c2', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, presentationMeta: { kind: 'propose', title: 'Same Context Model Override', version: 4, outcome: 'approved', artifactId: 'art_2', artifactName: 'plan-v4.md', executionModel: 'tier/coder' } },
        matches: [/Same Context Model Override/, /tier\/coder/, /Approved/],
      },
      {
        props: { callId: 'c3', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, presentationMeta: { kind: 'propose', title: 'Retry Backoff Plan', version: 1, outcome: 'revised' } },
        matches: [/Revision requested/], tone: 'pending',
      },
      {
        props: { callId: 'c4', toolName: PLAN_TOOL_SAVE, status: 'done', conversationId: 40, input: { title: 'Input Only Title' }, result: '{"title":"FORBIDDEN_PARSE","version":77}' },
        matches: [/Input Only Title/, /Details unavailable/], notMatches: [/FORBIDDEN_PARSE/, /v77/],
      },
      {
        locale: 'zh-CN',
        props: { callId: 'c5', toolName: PLAN_TOOL_PROPOSE, status: 'error', isError: true, conversationId: 40, result: 'plan_draft_missing: call plan_save first\nstack trace line 2' },
        matches: [/提交计划审批/, /plan_draft_missing: call plan_save first/], notMatches: [/stack trace line 2/], failedMark: '失败',
      },
      {
        props: { callId: 'c8', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, presentationMeta: { kind: 'propose', title: 'Broken Approval', version: 5, outcome: 'error' }, result: 'ask_doc_missing: approval ask not found' },
        matches: [/Broken Approval/, /ask_doc_missing: approval ask not found/], failedMark: 'Failed', statusBadge: 'v5',
      },
      {
        props: { callId: 'c6', toolName: PLAN_TOOL_SAVE, status: 'running', conversationId: 40, input: { title: 'Streaming Draft' } },
        matches: [/Save plan/, /Streaming Draft/], tone: 'working',
      },
      {
        props: { callId: 'c7', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, presentationMeta: { kind: 'propose', title: 'Cancelled Draft', version: 2, outcome: 'cancelled' } },
        matches: [/Cancelled/], tone: 'aborted',
      },
    ]
    for (const c of cases) {
      await withSessionHost(c.locale ? makeSpyCtx({ conversationId: 40, locale: c.locale }) : spy, e(C.PlanToolRow, c.props), ({ host }) => {
        const text = host.textContent ?? ''
        for (const re of c.matches) assert.match(text, re)
        for (const re of c.notMatches ?? []) assert.doesNotMatch(text, re)
        if (c.tone !== undefined) assert.equal(host.querySelector('.helmx-status-light')?.getAttribute('data-tone'), c.tone)
        if (c.failedMark !== undefined) {
          const icon = host.querySelector<HTMLElement>('.helmx-timeline-row[data-error] .helmx-timeline-row-icon')!
          const body = host.querySelector<HTMLElement>('.helmx-timeline-row-body, .helmx-timeline-row-disclosure')!
          assert.deepEqual([icon.getAttribute('title'), icon.getAttribute('aria-hidden'), icon.querySelector('.lucide-x') !== null, host.querySelector('.helmx-status-light'), host.querySelector('.badge-err'), host.querySelectorAll('.helmx-timeline-row-status .badge').length, host.querySelector('.helmx-timeline-row-status .badge')?.textContent ?? null], [c.failedMark, 'true', true, null, null, c.statusBadge ? 1 : 0, c.statusBadge ?? null])
          assert.ok((body.getAttribute('aria-labelledby') ?? '').split(' ').some((id) => document.getElementById(id)?.textContent === c.failedMark))
          assert.ok(host.querySelector('.lucide-save, .lucide-list-tree') === null)
        }
      })
    }
  })

  test('PlanToolDetail: renders only this call\'s own facts (presentationMeta + input), never the live draft or parsed result', async () => {
    const sectionTitles = (host: HTMLElement) => [...host.querySelectorAll('.helmx-tool-detail-section h3')].map((h) => h.textContent ?? '')
    const badges = (host: HTMLElement) => [...host.querySelectorAll('.helmx-tool-detail-section-actions .badge')].map((b) => b.textContent ?? '')
    // A live draft that differs from the historical call: the detail must not borrow it to pose as history.
    const harness = createSessionDocHarness(planDocEntry(40, { mode: 'planning', awaitingApproval: false, draft: makeDraft('LIVE_DRAFT_TITLE', 'LIVE_DRAFT_BODY', 9) }))
    let closed = 0
    const onClose = () => { closed += 1 }

    // plan_save: real title / version / size + the plan body from this call's input rendered as Markdown
    const saveSpy = makeSpyCtx({ conversationId: 40 })
    await withSessionHost(saveSpy, e(C.PlanToolDetail, {
      callId: 'd1', toolName: PLAN_TOOL_SAVE, status: 'done', conversationId: 40, onClose,
      presentationMeta: { kind: 'save', title: 'Cache Migration Plan', version: 3, lineCount: 28, charCount: 940 },
      input: { title: 'Cache Migration Plan', markdown: '## Goal\n\nShip the TTL cache.\n\n## Steps\n\n1. Add cache module' },
      result: 'Saved plan draft v3: "Cache Migration Plan" (28 lines, 940 chars). RESULT_TEXT_MUST_NOT_RENDER',
    }), async ({ host }) => {
      const text = host.textContent ?? ''
      assert.deepEqual(sectionTitles(host), ['Cache Migration Plan', 'Plan body'])
      assert.deepEqual(badges(host), ['v3', 'Saved'])
      for (const s of ['28 lines · 940 chars', 'Goal', 'Ship the TTL cache.', 'Add cache module', 'Plan panel', 'Open current plan']) assert.ok(text.includes(s), s)
      assert.doesNotMatch(text, /LIVE_DRAFT|RESULT_TEXT_MUST_NOT_RENDER/)
      assert.ok(host.querySelector('.plan-markdown.msg-ai-body'), 'plan body uses the shared MarkdownView')
      assert.deepEqual(harness.subscribedKeys, [], 'detail must not subscribe the live plan session doc')
      assert.equal(closed, 0)
      await actClick(buttonByText(host, 'Open current plan'))
      // Jumping to the plan panel closes the detail first so the panel is not covered by the dialog.
      assert.deepEqual([closed, saveSpy.openWorkbenchCalls], [1, [{ panelId: 'plan' }]])
    }, { harness })

    // plan_propose approved with a cross-profile handoff: outcome, artifact, execution facts and the handoff conversation jump
    const handoffSpy = makeSpyCtx({ conversationId: 40 })
    await withSessionHost(handoffSpy, e(C.PlanToolDetail, {
      callId: 'd2', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, onClose, durationMs: 2500,
      presentationMeta: {
        kind: 'propose', title: 'Cache Migration Plan', version: 3, outcome: 'approved_handoff',
        artifactId: 'art_1', artifactName: 'plan-v3.md', executionProfileId: 'reviewer', executionModel: 'tier/senior', handoffConversationId: 99,
      },
      input: { summary: 'Move the session cache to Redis with a TTL.' },
      result: 'Plan v3 ("Cache Migration Plan") approved, saved as plan-v3.md (art_1), and handed off to profile "reviewer" ... RESULT_TEXT_MUST_NOT_RENDER',
    }), async ({ host }) => {
      const text = host.textContent ?? ''
      assert.deepEqual(sectionTitles(host), ['Cache Migration Plan', 'Summary'])
      assert.deepEqual(badges(host), ['v3', 'Approved · Fresh context'])
      for (const s of ['Move the session cache to Redis with a TTL.', 'plan-v3.md', '@reviewer', 'tier/senior', 'New conversation', 'Open conversation #99']) assert.ok(text.includes(s), s)
      assert.doesNotMatch(text, /LIVE_DRAFT|RESULT_TEXT_MUST_NOT_RENDER|Plan body|Decision/)
      assert.deepEqual(harness.subscribedKeys, [])
      closed = 0
      await actClick(buttonByText(host, 'plan-v3.md'))
      assert.deepEqual([handoffSpy.openArtifactCalls, closed], [['art_1'], 0])
      await actClick(buttonByText(host, 'Open conversation #99'))
      assert.deepEqual([closed, handoffSpy.openScreenCalls], [1, [{ target: 'conversation:99' }]])
    }, { harness })

    // plan_propose revised: the plugin-authored decision text (with the user's feedback) is shown verbatim, never parsed
    await withSessionHost(makeSpyCtx({ conversationId: 40 }), e(C.PlanToolDetail, {
      callId: 'd3', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, onClose,
      presentationMeta: { kind: 'propose', title: 'Retry Backoff Plan', version: 1, outcome: 'revised' },
      input: { summary: 'Add exponential backoff to the webhook client.' },
      result: 'User requested revisions to plan v1 ("Retry Backoff Plan"):\nPlease cover jitter as well.\n',
    }), ({ host }) => {
      const text = host.textContent ?? ''
      assert.deepEqual(sectionTitles(host), ['Retry Backoff Plan', 'Summary', 'Decision'])
      assert.deepEqual(badges(host), ['v1', 'Revision requested'])
      assert.ok(text.includes('Add exponential backoff to the webhook client.') && text.includes('Please cover jitter as well.'))
      assert.doesNotMatch(text, /Artifact|Execution profile|Handoff conversation|Plan body/)
    }, { harness })

    // Failed save: the body the model submitted is still this call's fact; the raw error stays with the host.
    await withSessionHost(makeSpyCtx({ conversationId: 40 }), e(C.PlanToolDetail, {
      callId: 'd4', toolName: PLAN_TOOL_SAVE, status: 'error', isError: true, conversationId: 40, onClose,
      input: { title: 'Oversized Draft', markdown: '## Goal\n\nBody that never got saved.' },
      result: 'Plan markdown exceeds maximum size of 98304 UTF-8 bytes.',
    }), ({ host }) => {
      const text = host.textContent ?? ''
      assert.deepEqual(sectionTitles(host), ['Oversized Draft', 'Plan body'])
      assert.deepEqual(badges(host), ['Failed'])
      assert.ok(text.includes('Body that never got saved.'))
      assert.doesNotMatch(text, /98304|Saved/)
    }, { harness })

    // Running propose: waiting note + summary; settled call without structured meta: honest "Details unavailable"
    const runningCases: Array<{ props: ToolDetailProps; titles: string[]; badges: string[]; matches: RegExp[] }> = [
      {
        props: { callId: 'd5', toolName: PLAN_TOOL_PROPOSE, status: 'running', conversationId: 40, onClose, input: { summary: 'Ship the retry queue.' } },
        titles: ['Propose plan', 'Summary'], badges: ['Running'], matches: [/Waiting for the approval decision…/, /Ship the retry queue\./],
      },
      {
        props: { callId: 'd6', toolName: PLAN_TOOL_SAVE, status: 'running', conversationId: 40, onClose, input: { title: 'Streaming Draft', markdown: '## Goal\n\nStill writing.' } },
        titles: ['Streaming Draft', 'Plan body'], badges: ['Running'], matches: [/Saving the plan draft…/, /Still writing\./],
      },
      {
        props: { callId: 'd7', toolName: PLAN_TOOL_SAVE, status: 'done', conversationId: 40, onClose, result: 'Saved plan draft v1: "Legacy". It is now visible' },
        titles: ['Save plan'], badges: [], matches: [/Details unavailable/],
      },
    ]
    for (const c of runningCases) {
      await withSessionHost(makeSpyCtx({ conversationId: 40 }), e(C.PlanToolDetail, c.props), ({ host }) => {
        const text = host.textContent ?? ''
        assert.deepEqual(sectionTitles(host), c.titles)
        assert.deepEqual(badges(host), c.badges)
        for (const re of c.matches) assert.match(text, re)
        assert.doesNotMatch(text, /LIVE_DRAFT/)
      }, { harness })
    }

    // zh-CN copy and zero Emoji
    await withSessionHost(makeSpyCtx({ conversationId: 40, locale: 'zh-CN' }), e(C.PlanToolDetail, {
      callId: 'd8', toolName: PLAN_TOOL_PROPOSE, status: 'done', conversationId: 40, onClose,
      presentationMeta: { kind: 'propose', title: '缓存迁移计划', version: 2, outcome: 'approved_handoff', artifactId: 'art_2', artifactName: 'plan-v2.md', executionProfileId: 'reviewer', handoffConversationId: 77 },
      input: { summary: '把会话缓存迁移到 Redis。' },
    }), ({ host }) => {
      const text = host.textContent ?? ''
      assert.deepEqual(sectionTitles(host), ['缓存迁移计划', '摘要'])
      assert.deepEqual(badges(host), ['v2', '已批准 · 新上下文'])
      for (const s of ['把会话缓存迁移到 Redis。', '跨角色新会话', '打开会话 #77', '计划面板', '查看当前计划', '执行角色']) assert.ok(text.includes(s), s)
      assert.equal(EMOJI_RE.test(text), false)
    }, { harness })
    for (const key of ['detailSize', 'detailSummary', 'detailDecision', 'detailPlanBody', 'detailPlanPanel', 'detailOpenCurrentPlan', 'detailSaving', 'detailAwaitingApproval'] as const) {
      assert.ok(PLAN_COPY[key].en.trim() && PLAN_COPY[key]['zh-CN'].trim() && !EMOJI_RE.test(PLAN_COPY[key].en) && !EMOJI_RE.test(PLAN_COPY[key]['zh-CN']), key)
    }
    assert.deepEqual([extractPlanSaveMarkdown({ markdown: '  ' }), extractPlanSaveMarkdown({ markdown: '# Body' }), extractPlanProposeSummary('text'), extractPlanProposeSummary({ summary: ' Sum ' })], [undefined, '# Body', undefined, 'Sum'])
  })

  test('KeepAliveBoundary hide -> wake preserves PlanActiveTray expanded state and PlanWorkbenchPanel unsaved editing draft', async () => {
    const harness = createSessionDocHarness(planDocEntry(55, { mode: 'planning', awaitingApproval: false, draft: makeDraft('Initial Plan Title', 'Initial body', 1) }))
    const tree = (active: boolean) => e(KeepAliveBoundary, {
      active,
      children: e(React.Fragment, null, e(C.PlanActiveTray, { conversation: makeConv(55) }), e(C.PlanWorkbenchPanel, { conversation: makeConv(55) })),
    })
    await withSessionHost(makeSpyCtx({ conversationId: 55 }), tree(true), async ({ host, rerender }) => {
      const toggleBtn = mustQuery<HTMLButtonElement>(host, '.plan-tray-bar-toggle')
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
      await actClick(toggleBtn)
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')

      await actClick(buttonByText(host, 'Edit'))
      const titleInput = mustQuery<HTMLInputElement>(host, 'form.plan-editor input')
      await actType(titleInput, 'Unsaved Edited Title')
      assert.equal(titleInput.value, 'Unsaved Edited Title')

      await rerender(tree(false))
      await rerender(tree(true))
      assert.equal(host.querySelector<HTMLButtonElement>('.plan-tray-bar-toggle')?.getAttribute('aria-expanded'), 'true')
      assert.equal(host.querySelector<HTMLInputElement>('form.plan-editor input')?.value, 'Unsaved Edited Title')
    }, { harness })
  })

  test('cross-profile handoff UI: parsers, PlanWorkbenchPanel jump link, PlanToolRow action, and /handoff command navigation', async () => {
    assert.deepEqual([PLAN_ACTION_HANDOFF, PLAN_HANDOFF_COMMAND_ID, PLAN_HANDOFF_COMMAND_SLASH], ['handoff', 'handoff', 'handoff'])
    assert.ok(!EMOJI_RE.test(planHandoffConversationLabel(42, 'en')) && !EMOJI_RE.test(planHandoffConversationLabel(42, 'zh-CN')))
    assert.deepEqual([extractHandoffConversationId({ conversationId: 42 }), extractHandoffConversationId({ conversationId: 0 }), extractHandoffConversationId(null)], [42, undefined, undefined])

    const parsedView = parsePlanSessionView({
      mode: 'normal', awaitingApproval: false,
      approved: {
        title: 'Cross-Profile Plan', version: 2, artifactId: 'art-9', artifactName: 'plan-v2.md',
        approvedAt: 1_700_000_000_000, handoffUsed: true, executionProfileId: 'reviewer',
        handoffConversationId: 42, executionModel: 'tier/strong',
      },
    })
    assert.deepEqual([parsedView?.approved?.executionProfileId, parsedView?.approved?.handoffConversationId], ['reviewer', 42])

    const parsedMeta = parsePlanToolPresentationMeta({
      kind: 'propose', title: 'Cross-Profile Plan', version: 2, outcome: 'approved_handoff',
      artifactId: 'art-9', artifactName: 'plan-v2.md', executionProfileId: 'reviewer', handoffConversationId: 42,
    })
    assert.equal(parsedMeta?.kind, 'propose')
    if (parsedMeta?.kind === 'propose') assert.deepEqual([parsedMeta.executionProfileId, parsedMeta.handoffConversationId], ['reviewer', 42])

    const spy = makeSpyCtx({ conversationId: 10, locale: 'en' })
    await withSessionHost(spy, e(C.PlanWorkbenchPanel, { conversation: makeConv(10) }), async ({ host }) => {
      const approvedSection = mustQuery(host, '[data-testid="plan-approved-section"]')
      assert.equal(approvedSection.getAttribute('data-open'), 'false')
      await actClick(mustQuery<HTMLButtonElement>(approvedSection, '.screen-section-toggle'))
      assert.ok((host.textContent ?? '').includes('reviewer') && (host.textContent ?? '').includes('Open conversation #42'))
      await actClick(buttonByText(host, 'Open conversation #42'))
      assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:42'])
    }, { harness: createSessionDocHarness(planDocEntry(10, parsedView)) })

    // 中文：面板头只留模式徽章（面板名由右侧舞台标签承载），已批准计划折叠摘要与展开详情均为中文且无 Emoji
    await withSessionHost(makeSpyCtx({ conversationId: 11, locale: 'zh-CN' }), e(C.PlanWorkbenchPanel, { conversation: makeConv(11) }), async ({ host }) => {
      const barText = mustQuery(host, '.plan-workbench-bar').textContent ?? ''
      assert.match(barText, /等待审批.*退出计划模式/s)
      assert.doesNotMatch(barText, /执行计划/, '面板名由右侧舞台标签承载，面板头只留模式徽章与开关')
      const approvedSection = mustQuery(host, '[data-testid="plan-approved-section"]')
      assert.match(approvedSection.querySelector('.screen-section-head')?.textContent ?? '', /最近已批准计划.*v2.*Cross-Profile Plan/s)
      await actClick(mustQuery<HTMLButtonElement>(approvedSection, '.screen-section-toggle'))
      const detailText = approvedSection.textContent ?? ''
      for (const re of [/跨角色新会话/, /执行角色/, /reviewer/, /交接会话/, /打开会话 #42/]) assert.match(detailText, re)
      assert.doesNotMatch(detailText, /产物 ID|沿用当前上下文/)
      assert.equal(EMOJI_RE.test(detailText), false)
    }, { harness: createSessionDocHarness(planDocEntry(11, { ...parsedView, mode: 'planning', awaitingApproval: true })) })

    const rowSpy = makeSpyCtx({ conversationId: 10, locale: 'zh-CN' })
    await withSessionHost(rowSpy, e(C.PlanToolRow, {
      conversationId: 10, callId: 'call-propose-handoff', toolName: PLAN_TOOL_PROPOSE, status: 'done',
      isError: false, input: { summary: 'Approve cross-profile' }, result: 'Handed off', presentationMeta: parsedMeta, durationMs: 120,
    }), async ({ host }) => {
      assert.ok((host.textContent ?? '').includes('@reviewer') && (host.textContent ?? '').includes('打开会话 #42'))
      await actClick(buttonByText(host, '打开会话 #42'))
      assert.deepEqual(rowSpy.openScreenCalls.map((c) => c.target), ['conversation:42'])
      assert.deepEqual(rowSpy.openWorkbenchCalls, [])
    })

    // 无参交回宿主预填；其余一律先问 handoff_draft：无目标直通并跳转，有目标弹确认窗（完整链路见 plan-handoff-client.test.tsx）
    const registry = createComposerCommandRegistry()
    const toolbarSpy = makeSpyCtx({
      conversationId: 10,
      callAction: async (actionId, input) => {
        if (actionId === PLAN_ACTION_HANDOFF) return { conversationId: 99, profileId: 'reviewer', nodeId: 'local', cwd: '/repo', sourceConversationId: 10 }
        const args = (input as { args?: string }).args
        return args === '@reviewer'
          ? { sourceConversationId: 10, profileId: 'reviewer', nodeId: 'local', cwd: '/repo', kind: 'plan', goal: '', title: 'Plan v2', draft: '', sources: [] }
          : { sourceConversationId: 10, profileId: 'reviewer', nodeId: 'local', cwd: '/repo', kind: 'goal', goal: 'focus on security', title: 'Security focus', draft: 'Review auth.', sources: [] }
      },
    })
    await withSessionHost(toolbarSpy, e(C.PlanToolbarButton, { conversation: makeConv(10) }), async () => {
      assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), true)
      assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID, { args: '   ' }).handled, false)
      assert.equal(toolbarSpy.actionCalls.length, 0)
      await act(async () => assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID, { args: '@reviewer' }).handled, true))
      await waitForCondition(() => toolbarSpy.actionCalls.length === 2)
      await waitForCondition(() => document.body.querySelector('.plan-handoff-dialog') === null)
      assert.deepEqual(toolbarSpy.actionCalls.map((c) => [c.actionId, c.input]), [
        ['handoff_draft', { conversationId: 10, args: '@reviewer' }],
        [PLAN_ACTION_HANDOFF, { conversationId: 10, profileId: 'reviewer', expectedNodeId: 'local', expectedCwd: '/repo' }],
      ])
      assert.deepEqual(toolbarSpy.openScreenCalls.map((c) => c.target), ['conversation:99'])

      await act(async () => assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID, { args: '@reviewer focus on security' }).handled, true))
      await waitForCondition(() => document.body.querySelector('.plan-handoff-dialog .plan-handoff-body') !== null)
      assert.deepEqual(toolbarSpy.actionCalls[2], { actionId: 'handoff_draft', input: { conversationId: 10, args: '@reviewer focus on security' }, options: { conversationId: 10 } })
      assert.match(document.body.querySelector('.plan-handoff-dialog')?.textContent ?? '', /Security focus|@reviewer/)
      assert.deepEqual(toolbarSpy.openScreenCalls.map((c) => c.target), ['conversation:99'], 'drafting never navigates before confirmation')
    }, { registry })

    const standbyReg = createComposerCommandRegistry()
    await withSessionHost(makeSpyCtx({ conversationId: undefined }), e(C.PlanToolbarButton, { profileId: 'assistant', draftMeta: {}, setDraftMeta: () => {} }), () => {
      assert.equal(standbyReg.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
      assert.equal(standbyReg.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), false)
    }, { registry: standbyReg })
  })
})
