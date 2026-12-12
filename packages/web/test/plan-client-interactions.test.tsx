/**
 * builtin:plan client module (compiled TSX via @helmx/plugin-build) interactive DOM & contract tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { beforeAll, describe, test } from 'vitest'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { act } from 'react'
import type {
  ComposerMenuSlotProps,
  ComposerScopeProps,
  ComposerToolbarSlotProps,
  PluginClientContext as PluginClientContextType,
  ToolViewProps,
  WorkbenchPanelProps,
} from '@helmx/protocol'
import type {
  CodeBlockViewProps,
  MarkdownViewProps,
  PluginClientHostPort,
  PluginSessionDocKey,
  PluginSessionDocState,
} from '@helmx/plugin-client'
import {
  PLAN_ACTION_HANDOFF,
  PLAN_BADGES_DOC,
  PLAN_COMMAND_ID,
  PLAN_COMMAND_SLASH,
  PLAN_HANDOFF_COMMAND_ID,
  PLAN_HANDOFF_COMMAND_SLASH,
  PLAN_PANEL_ID,
  PLAN_PLUGIN_ID,
  PLAN_SESSION_DOC,
  PLAN_TOOL_PROPOSE,
  PLAN_TOOL_SAVE,
} from '../../plugins/src/plan/client/types.ts'
import {
  PLAN_COPY,
  planDiffSkippedLabel,
  planDiffTabLabel,
  planHandoffConversationLabel,
  planOutcomeLabel,
  planSaveStatsLabel,
} from '../../plugins/src/plan/client/copy.ts'
import {
  MAX_PLAN_DIFF_DP_CELLS,
  MAX_PLAN_DIFF_LINES,
  PLAN_DIFF_CONTEXT_LINES,
  computePlanDraftDiff,
} from '../../plugins/src/plan/client/diff.ts'
import {
  extractHandoffConversationId,
  isPlanEligibleConversation,
  parsePlanSessionView,
  parsePlanToolPresentationMeta,
} from '../../plugins/src/plan/client/models.ts'
import {
  actClick,
  actType,
  buttonByText,
  ensureHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makeSpyHost, type SpyHostOverrides } from './helpers/fixtures.js'
import { KeepAliveBoundary } from '@helmx/ui'

ensureHappyDom()

const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const { DropdownMenuContent, DropdownMenuRoot } = HelmxUi
const {
  ComposerCommandContext,
  MarkdownText,
  PluginClientContext,
  PluginClientHostContext,
  createComposerCommandRegistry,
} = HelmxPluginClient
const { importCompiledPluginClient, mountPluginNamespaceGlobals } = await import('./helpers/plugin-namespace.js')

const e = React.createElement
const PLAN_CLIENT_ROOT = fileURLToPath(new URL('../../plugins/src/plan/client', import.meta.url))
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]/u

interface PlanClientComponents {
  PlanMenuItem: (p: ComposerMenuSlotProps) => React.ReactElement | null
  PlanToolbarButton: (p: ComposerToolbarSlotProps) => React.ReactElement | null
  PlanActiveTray: (p: Partial<ComposerScopeProps>) => React.ReactElement | null
  PlanWorkbenchPanel: (p: Partial<WorkbenchPanelProps>) => React.ReactElement
  PlanToolRow: (p: ToolViewProps) => React.ReactElement
}

let rawModule: Record<string, unknown>
let components: PlanClientComponents

const makeSpyCtx = (overrides: SpyHostOverrides = {}) =>
  makeSpyHost({ pluginId: PLAN_PLUGIN_ID, conversationId: 10, theme: 'dark', locale: 'en', ...overrides })

const makeConv = (id: number, overrides?: Parameters<typeof makeConversation>[1]) =>
  makeConversation(
    id,
    { title: `Conversation #${id}`, profileId: 'assistant', cwd: '/repo', model: 'openai/gpt-5', ...overrides },
  )

const planDocEntry = (convId: number, value: unknown): Record<string, PluginSessionDocState> => ({
  [`${PLAN_PLUGIN_ID}/${PLAN_SESSION_DOC}/${convId}`]: { hasValue: true, deleted: false, connected: true, value },
})

const inDropdown = (child: React.ReactElement) =>
  e(DropdownMenuRoot, { open: true }, e(DropdownMenuContent, { inline: true }, child))

function createSessionDocHarness(initial: Record<string, PluginSessionDocState> = {}) {
  const states = new Map<string, PluginSessionDocState>(Object.entries(initial))
  const listeners = new Map<string, Set<() => void>>()
  const subscribedKeys: PluginSessionDocKey[] = []
  const retriedKeys: PluginSessionDocKey[] = []
  const keyStr = (key: PluginSessionDocKey): string => `${key.pluginId}/${key.docName}/${key.conversationId}`
  const EMPTY: PluginSessionDocState = { hasValue: false, deleted: false, connected: false }
  const emit = (k: string): void => {
    for (const listener of [...(listeners.get(k) ?? [])]) listener()
  }
  const setDocValue = (conversationId: number, value: unknown): void => {
    const k = `${PLAN_PLUGIN_ID}/${PLAN_SESSION_DOC}/${conversationId}`
    states.set(k, { value, hasValue: true, deleted: false, connected: true })
    emit(k)
  }
  const setDocError = (conversationId: number, error: string): void => {
    const k = `${PLAN_PLUGIN_ID}/${PLAN_SESSION_DOC}/${conversationId}`
    states.set(k, { hasValue: false, deleted: false, connected: false, error })
    emit(k)
  }
  const noopUnsub = (): void => {}
  const hostPort = {
    getAuthenticated: () => false,
    subscribeAuthenticated: () => noopUnsub,
    getTheme: () => 'dark',
    subscribePrefs: () => noopUnsub,
    getConversations: () => [],
    subscribeConversations: () => noopUnsub,
    getConversationSummary: () => undefined,
    subscribeConversationSummary: () => noopUnsub,
    getConversationDetail: () => undefined,
    subscribeConversationDetail: () => noopUnsub,
    getConversationLive: () => undefined,
    subscribeConversationLive: () => noopUnsub,
    getConversationPendingAsks: () => [],
    subscribeConversationPendingAsks: () => noopUnsub,
    getLoadError: () => undefined,
    subscribeLoadError: () => noopUnsub,
    getPluginDocValue: () => undefined,
    subscribePluginDoc: () => noopUnsub,
    ensurePluginDoc: async () => undefined,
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
    loadConversationDetail: async () => {},
    markdown: {
      view: ({ text, className, onLinkClick, conversationId }: MarkdownViewProps) =>
        e(
          'div',
          {
            className: className ? `msg-ai-body ${className}` : 'msg-ai-body',
            ...(conversationId !== undefined ? { 'data-md-conv-id': String(conversationId) } : {}),
          },
          e(MarkdownText, { text, onLinkClick }),
        ),
      codeBlock: ({ code }: CodeBlockViewProps) => e('pre', null, code),
    },
  } as unknown as PluginClientHostPort

  return { hostPort, subscribedKeys, retriedKeys, setDocValue, setDocError }
}

async function withSessionHost<T>(
  ctx: PluginClientContextType,
  element: React.ReactElement,
  fn: (m: {
    host: HTMLElement
    harness: ReturnType<typeof createSessionDocHarness>
    rerender: (next: React.ReactElement) => Promise<void>
  }) => T | Promise<T>,
  opts: {
    harness?: ReturnType<typeof createSessionDocHarness>
    registry?: ReturnType<typeof createComposerCommandRegistry>
  } = {},
): Promise<T> {
  const harness = opts.harness ?? createSessionDocHarness()
  const wrap = (el: React.ReactElement) => {
    const inner = e(
      PluginClientHostContext.Provider,
      { value: harness.hostPort },
      e(PluginClientContext.Provider, { value: ctx }, el),
    )
    return opts.registry !== undefined ? e(ComposerCommandContext.Provider, { value: opts.registry }, inner) : inner
  }
  return withMountedRoot(wrap(element), ({ host, rerender }) =>
    fn({ host, harness, rerender: (next) => rerender(wrap(next)) }),
  )
}

describe('plan-client-interactions', () => {
  beforeAll(async () => {
    mountPluginNamespaceGlobals({ ...HelmxPluginClient })
    const mod = await importCompiledPluginClient(PLAN_PLUGIN_ID, PLAN_CLIENT_ROOT, 'index.tsx')
    rawModule = mod
    components = {
      PlanMenuItem: mod['PlanMenuItem'] as PlanClientComponents['PlanMenuItem'],
      PlanToolbarButton: mod['PlanToolbarButton'] as PlanClientComponents['PlanToolbarButton'],
      PlanActiveTray: mod['PlanActiveTray'] as PlanClientComponents['PlanActiveTray'],
      PlanWorkbenchPanel: mod['PlanWorkbenchPanel'] as PlanClientComponents['PlanWorkbenchPanel'],
      PlanToolRow: mod['PlanToolRow'] as PlanClientComponents['PlanToolRow'],
    }
  })

  test('locked shared contract constants, Fast Refresh exports, CSS output, and pure parsers', () => {
    assert.deepEqual(
      [
        PLAN_PLUGIN_ID,
        PLAN_SESSION_DOC,
        PLAN_BADGES_DOC,
        PLAN_PANEL_ID,
        PLAN_COMMAND_ID,
        PLAN_COMMAND_SLASH,
        PLAN_TOOL_SAVE,
        PLAN_TOOL_PROPOSE,
      ],
      ['builtin:plan', 'plan', 'plan-badges', 'plan', 'toggle-plan', 'plan', 'plan_save', 'plan_propose'],
    )

    const exportNames = Object.keys(rawModule).filter((k) => k !== '__helmxClientCss').sort()
    assert.deepEqual(
      exportNames,
      ['PlanActiveTray', 'PlanMenuItem', 'PlanToolRow', 'PlanToolbarButton', 'PlanWorkbenchPanel'],
    )
    for (const name of exportNames) {
      assert.match(name, /^[A-Z]/)
      assert.equal(typeof rawModule[name], 'function')
    }
    const cssText = rawModule['__helmxClientCss'] as string
    assert.equal(typeof cssText, 'string')
    for (const cls of [/\.plan-toolbar-btn/, /\.plan-workbench/, /\.plan-tray-preview/, /\.plan-editor/]) {
      assert.match(cssText, cls)
    }

    assert.equal(isPlanEligibleConversation(undefined), false)
    assert.equal(isPlanEligibleConversation(makeConv(1)), true)
    assert.equal(isPlanEligibleConversation(makeConv(2, { ownedBy: 'human' })), true)
    assert.equal(isPlanEligibleConversation(makeConv(3, { ownedBy: 'helmx' })), true)
    assert.equal(isPlanEligibleConversation(makeConv(4, { parentConversationId: 1 })), false)
    assert.equal(isPlanEligibleConversation(makeConv(5, { ownedBy: 'helmx', parentConversationId: 1 })), false)

    assert.equal(parsePlanSessionView(null), undefined)
    assert.equal(parsePlanSessionView({ mode: 'invalid' }), undefined)
    assert.deepEqual(
      parsePlanSessionView({
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Auth Plan', markdown: '# Steps', version: 2, updatedAt: 1000 },
        previousDraft: { title: 'Auth Plan v1', markdown: '# Initial', version: 1, updatedAt: 900 },
      }),
      {
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Auth Plan', markdown: '# Steps', version: 2, updatedAt: 1000 },
        previousDraft: { title: 'Auth Plan v1', markdown: '# Initial', version: 1, updatedAt: 900 },
      },
    )
    assert.deepEqual(
      parsePlanSessionView({
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Auth Plan', markdown: '# Steps', version: 2, updatedAt: 1000 },
        previousDraft: { title: 'Same Version', markdown: '# Initial', version: 2, updatedAt: 900 },
      }),
      {
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Auth Plan', markdown: '# Steps', version: 2, updatedAt: 1000 },
      },
    )
    assert.deepEqual(
      parsePlanSessionView({
        mode: 'normal',
        awaitingApproval: false,
        previousDraft: { title: 'Orphan', markdown: '# Old', version: 1, updatedAt: 900 },
      }),
      { mode: 'normal', awaitingApproval: false },
    )

    assert.equal(planDiffTabLabel(2, 'en'), 'Diff v2')
    assert.equal(planDiffTabLabel(2, 'zh-CN'), '对比 v2')
    assert.equal(planDiffSkippedLabel(1, 'en'), '… 1 unchanged line omitted …')
    assert.equal(planDiffSkippedLabel(4, 'en'), '… 4 unchanged lines omitted …')
    assert.equal(planDiffSkippedLabel(4, 'zh-CN'), '… 省略 4 行未改动内容 …')
    assert.equal(planDiffTabLabel(1, 'zh-CN').includes('规划'), false)
    assert.equal(planDiffSkippedLabel(2, 'zh-CN').includes('规划'), false)

    assert.equal(parsePlanToolPresentationMeta(undefined), undefined)
    assert.equal(
      parsePlanToolPresentationMeta({ kind: 'propose', title: 'X', version: 1, outcome: 'bogus' }),
      undefined,
    )
    assert.deepEqual(
      parsePlanToolPresentationMeta({ kind: 'save', title: 'Auth Plan', version: 1, lineCount: 10, charCount: 250 }),
      { kind: 'save', title: 'Auth Plan', version: 1, lineCount: 10, charCount: 250 },
    )

    for (const [key, entry] of Object.entries(PLAN_COPY)) {
      assert.ok(entry.en.trim().length > 0 && entry['zh-CN'].trim().length > 0, key)
      assert.equal(EMOJI_RE.test(entry.en), false)
      assert.equal(EMOJI_RE.test(entry['zh-CN']), false)
      assert.equal(entry['zh-CN'].includes('规划'), false)
    }
    assert.equal(planOutcomeLabel('approved', 'zh-CN'), '已批准')
    assert.equal(planOutcomeLabel('approved_handoff', 'zh-CN'), '已批准 · 新上下文')
    assert.equal(planSaveStatsLabel(1, 42, 'en'), '1 line · 42 chars')
  })

  test('PlanToolbarButton: active-only compact pill (null DOM in normal/unarmed state, composer command toggle still active, sleek pill + exit when active)', async () => {
    const spy = makeSpyCtx({ conversationId: 10 })

    await withSessionHost(
      spy,
      e(components.PlanToolbarButton, { effectiveModel: 'openai/gpt-5', profileId: 'assistant' }),
      ({ host, harness }) => {
        assert.equal(host.textContent ?? '', '')
        assert.ok(host.querySelector('button') === null)
        assert.equal(harness.subscribedKeys.length, 0)
      },
    )

    const standbyRegistry = createComposerCommandRegistry()
    const metaWrites: Array<{ key: string; value: unknown }> = []
    const setDraftMeta = (key: string, value: unknown) => metaWrites.push({ key, value })
    await withSessionHost(
      spy,
      e(
        components.PlanToolbarButton,
        { effectiveModel: 'openai/gpt-5', profileId: 'assistant', draftMeta: undefined, setDraftMeta },
      ),
      async ({ host, harness, rerender }) => {
        assert.ok(host.querySelector('button.plan-toolbar-btn') === null)
        assert.ok(host.querySelector('.plan-shortcut-anchor') === null)
        assert.equal(host.textContent ?? '', '')
        assert.equal(harness.subscribedKeys.length, 0)

        assert.equal(standbyRegistry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
        await act(async () => assert.equal(standbyRegistry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true))
        assert.deepEqual(metaWrites[0], { key: 'builtin:plan', value: { mode: 'planning' } })

        await rerender(
          e(components.PlanToolbarButton, {
            effectiveModel: 'openai/gpt-5',
            profileId: 'assistant',
            draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } },
            setDraftMeta,
          }),
        )
        const armedBtn = host.querySelector<HTMLButtonElement>('button.plan-toolbar-btn')!
        assert.equal(armedBtn.getAttribute('aria-pressed'), 'true')
        assert.equal(armedBtn.getAttribute('data-plan-mode'), 'planning')
        assert.ok(armedBtn.classList.contains('plan-toolbar-btn--planning'))
        assert.ok(armedBtn.querySelector('.plan-toolbar-btn-close') !== null)
        assert.match(armedBtn.textContent ?? '', /Plan/)
        assert.match(armedBtn.getAttribute('title') ?? '', /\(Ctrl\+\.\)/)
        assert.equal(EMOJI_RE.test(armedBtn.textContent ?? ''), false)

        await actClick(armedBtn)
        assert.deepEqual(metaWrites[1], { key: 'builtin:plan', value: undefined })

        await rerender(
          e(components.PlanToolbarButton, {
            effectiveModel: 'openai/gpt-5',
            profileId: 'assistant',
            draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } },
            setDraftMeta,
            disabled: true,
          }),
        )
        assert.equal(host.querySelector<HTMLButtonElement>('button.plan-toolbar-btn')?.disabled, true)
      },
      { registry: standbyRegistry },
    )

    await withSessionHost(
      spy,
      e(components.PlanToolbarButton, { conversation: makeConv(11, { ownedBy: 'helmx', parentConversationId: 10 }) }),
      ({ host, harness }) => {
        assert.equal(host.textContent ?? '', '')
        assert.equal(harness.subscribedKeys.length, 0)
      },
    )

    await withSessionHost(
      spy,
      e(components.PlanToolbarButton, { conversation: makeConv(12, { ownedBy: 'helmx' }) }),
      ({ host, harness }) => {
        assert.equal(harness.subscribedKeys.length, 1)
        assert.equal(
          host.querySelector<HTMLButtonElement>('button.plan-toolbar-btn')?.getAttribute('data-plan-mode'),
          'planning',
        )
      },
      { harness: createSessionDocHarness(planDocEntry(12, { mode: 'planning', awaitingApproval: false })) },
    )

    const liveRegistry = createComposerCommandRegistry()
    await withSessionHost(
      spy,
      e(components.PlanToolbarButton, { conversation: makeConv(10) }),
      async ({ host, harness }) => {
        assert.ok(host.querySelector('button.plan-toolbar-btn') === null)
        assert.ok(host.querySelector('.plan-shortcut-anchor') === null)
        assert.equal(host.textContent ?? '', '')

        await act(async () => assert.equal(liveRegistry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true))
        assert.deepEqual(
          spy.actionCalls[0],
          { actionId: 'toggle', input: { conversationId: 10 }, options: { conversationId: 10 } },
        )

        await act(async () => harness.setDocValue(10, { mode: 'planning', awaitingApproval: false }))
        const btn = host.querySelector<HTMLButtonElement>('button.plan-toolbar-btn')!
        assert.equal(btn.getAttribute('aria-pressed'), 'true')
        assert.equal(btn.getAttribute('data-plan-mode'), 'planning')
        assert.ok(btn.classList.contains('plan-toolbar-btn--planning') && btn.querySelector('.plan-toolbar-btn-close') !== null)
        assert.match(btn.textContent ?? '', /Plan/)
        assert.match(btn.getAttribute('title') ?? '', /\(Ctrl\+\.\)/)
        assert.equal(EMOJI_RE.test(btn.textContent ?? ''), false)

        await actClick(btn)
        assert.deepEqual(
          spy.actionCalls[1],
          { actionId: 'toggle', input: { conversationId: 10 }, options: { conversationId: 10 } },
        )

        await act(async () => harness.setDocValue(10, { mode: 'planning', awaitingApproval: true }))
        assert.equal(btn.getAttribute('data-plan-awaiting'), 'true')
        assert.ok(btn.classList.contains('plan-toolbar-btn--awaiting'))
        assert.match(btn.textContent ?? '', /Awaiting approval/)
        assert.equal(btn.querySelector('.helmx-status-light')?.getAttribute('data-tone'), 'blocked')
      },
      {
        harness: createSessionDocHarness(planDocEntry(10, { mode: 'normal', awaitingApproval: false })),
        registry: liveRegistry,
      },
    )
  })

  test('PlanToolbarButton: useComposerCommand registers local toggle handler across standby and eligible conversations only', async () => {
    const spy = makeSpyCtx({ conversationId: 10 })
    const registry = createComposerCommandRegistry()
    const metaWrites: Array<{ key: string; value: unknown }> = []
    const setDraftMeta = (key: string, value: unknown) => metaWrites.push({ key, value })

    await withSessionHost(
      spy,
      e(
        components.PlanToolbarButton,
        { effectiveModel: 'openai/gpt-5', profileId: 'assistant', draftMeta: undefined, setDraftMeta },
      ),
      async ({ rerender }) => {
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
        assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true)
        assert.deepEqual(metaWrites[0], { key: 'builtin:plan', value: { mode: 'planning' } })

        await rerender(
          e(components.PlanToolbarButton, {
            effectiveModel: 'openai/gpt-5',
            profileId: 'assistant',
            draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } },
            setDraftMeta,
          }),
        )
        registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID)
        assert.deepEqual(metaWrites[1], { key: 'builtin:plan', value: undefined })

        await rerender(
          e(components.PlanToolbarButton, {
            effectiveModel: 'openai/gpt-5',
            profileId: 'assistant',
            draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } },
            setDraftMeta,
            disabled: true,
          }),
        )
        registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID)
        assert.equal(metaWrites.length, 2)
      },
      { registry },
    )
    assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), false)

    await withSessionHost(
      spy,
      e(components.PlanToolbarButton, { conversation: makeConv(10) }),
      () => {
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
        assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true)
        assert.deepEqual(
          spy.actionCalls[0],
          { actionId: 'toggle', input: { conversationId: 10 }, options: { conversationId: 10 } },
        )
      },
      { registry },
    )
    assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), false)

    for (const conv of [
      makeConv(11, { parentConversationId: 10 }),
      makeConv(13, { ownedBy: 'helmx', parentConversationId: 10 }),
    ]) {
      await withSessionHost(spy, e(components.PlanToolbarButton, { conversation: conv }), () => {
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), false)
      }, { registry })
    }

    await withSessionHost(
      spy,
      e(components.PlanToolbarButton, { conversation: makeConv(12, { ownedBy: 'helmx' }) }),
      () => {
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
        assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_COMMAND_ID).handled, true)
        assert.deepEqual(
          spy.actionCalls[1],
          { actionId: 'toggle', input: { conversationId: 12 }, options: { conversationId: 12 } },
        )
      },
      { registry },
    )
    assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), false)
  })

  test('PlanMenuItem: toggles standby inputMeta & persisted conversation cleanly inside Radix DropdownMenu and returns null on ineligible targets', async () => {
    const spy = makeSpyCtx({ conversationId: 10 })

    for (const menuProps of [
      { effectiveModel: 'openai/gpt-5', profileId: 'assistant' },
      { conversation: makeConv(11, { parentConversationId: 10 }) },
      { conversation: makeConv(12, { ownedBy: 'helmx', parentConversationId: 10 }) },
    ] as ComposerMenuSlotProps[]) {
      await withSessionHost(spy, inDropdown(e(components.PlanMenuItem, menuProps)), ({ host, harness }) => {
        assert.ok(host.querySelector('[role="menuitem"]') === null)
        assert.equal(harness.subscribedKeys.length, 0)
      })
    }

    const metaWrites: Array<{ key: string; value: unknown }> = []
    let closeCount = 0
    const standbyMenuProps = {
      effectiveModel: 'openai/gpt-5',
      profileId: 'assistant',
      setDraftMeta: (k: string, v: unknown) => metaWrites.push({ key: k, value: v }),
      onCloseMenu: () => void (closeCount += 1),
    }
    await withSessionHost(
      spy,
      inDropdown(e(components.PlanMenuItem, { ...standbyMenuProps, draftMeta: undefined })),
      async ({ host, rerender }) => {
        const item = host.querySelector<HTMLElement>('.plan-menu-item')!
        assert.match(item.textContent ?? '', /Plan mode/)
        assert.match(item.textContent ?? '', /Ctrl\+\./)
        assert.ok(item.querySelector('.helmx-dropdown-item-check') === null)

        await actClick(item)
        assert.deepEqual(metaWrites[0], { key: 'builtin:plan', value: { mode: 'planning' } })
        assert.equal(closeCount, 1)

        await rerender(inDropdown(e(
          components.PlanMenuItem,
          { ...standbyMenuProps, draftMeta: { [PLAN_PLUGIN_ID]: { mode: 'planning' } } },
        )))
        const armedItem = host.querySelector<HTMLElement>('.plan-menu-item')!
        assert.ok(armedItem.classList.contains('plan-menu-item--active') && armedItem.querySelector('.helmx-dropdown-item-check') !== null)
      },
    )

    const liveHarness = createSessionDocHarness({
      ...planDocEntry(10, { mode: 'planning', awaitingApproval: false }),
      ...planDocEntry(12, { mode: 'normal', awaitingApproval: false }),
    })
    await withSessionHost(
      spy,
      inDropdown(e(components.PlanMenuItem, { conversation: makeConv(10) })),
      async ({ host }) => {
        const item = host.querySelector<HTMLElement>('.plan-menu-item')!
        assert.ok(item.classList.contains('plan-menu-item--active') && item.querySelector('.helmx-dropdown-item-check') !== null)
        await actClick(item)
        assert.deepEqual(
          spy.actionCalls[0],
          { actionId: 'toggle', input: { conversationId: 10 }, options: { conversationId: 10 } },
        )
      },
      { harness: liveHarness },
    )

    await withSessionHost(
      spy,
      inDropdown(e(components.PlanMenuItem, { conversation: makeConv(12, { ownedBy: 'helmx' }) })),
      async ({ host }) => {
        await actClick(host.querySelector<HTMLElement>('.plan-menu-item'))
        assert.deepEqual(
          spy.actionCalls[1],
          { actionId: 'toggle', input: { conversationId: 12 }, options: { conversationId: 12 } },
        )
      },
      { harness: liveHarness },
    )
  })

  test('PlanActiveTray: renders on draft/awaiting states, includes inline markdown preview, auto-opens workbench on desktop transition only', async () => {
    const spy = makeSpyCtx({ conversationId: 20 })
    const origInnerWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth')
    const setViewportWidth = (width: number): void =>
      void Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
    setViewportWidth(1280)

    try {
      await withSessionHost(
        spy,
        e(components.PlanActiveTray, { conversation: makeConv(20) }),
        async ({ host, harness }) => {
          assert.equal(host.textContent ?? '', '')
          assert.ok(host.querySelector('.dock-tray') === null)

          await act(async () => harness.setDocValue(20, { mode: 'planning', awaitingApproval: false }))
          assert.equal(host.textContent ?? '', '')
          assert.ok(host.querySelector('.dock-tray') === null)

          await act(async () =>
            harness.setDocValue(20, {
              mode: 'planning',
              awaitingApproval: false,
              draft: {
                title: 'Migrate Auth Pipeline',
                markdown: '# Plan\n1. Step one',
                version: 2,
                updatedAt: 1_700_000_000_000,
              },
            }),
          )
          const tray = host.querySelector('.dock-tray')!
          assert.equal(tray.classList.contains('dock-tray-warn'), false)
          assert.match(tray.textContent ?? '', /Planning/)
          assert.match(tray.textContent ?? '', /Migrate Auth Pipeline/)
          assert.match(tray.textContent ?? '', /v2/)
          assert.equal(EMOJI_RE.test(tray.textContent ?? ''), false)

          await actClick(buttonByText(host, 'View plan'))
          assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'plan' }])

          const toggleBtn = host.querySelector<HTMLButtonElement>('.dock-tray-bar-toggle')!
          assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
          await actClick(toggleBtn)
          assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')
          assert.equal(host.querySelector('.plan-tray-preview h1')?.textContent, 'Plan')

          const rowMain = host.querySelector<HTMLButtonElement>('.dock-tray-row-main')!
          assert.match(rowMain.textContent ?? '', /Migrate Auth Pipeline/)
          assert.match(rowMain.textContent ?? '', /v2/)
          await actClick(rowMain)
          assert.equal(spy.openWorkbenchCalls.length, 2)

          await act(async () =>
            harness.setDocValue(20, {
              mode: 'planning',
              awaitingApproval: true,
              draft: {
                title: 'Migrate Auth Pipeline',
                markdown: '# Plan\n1. Step one',
                version: 3,
                updatedAt: 1_700_000_000_500,
              },
            }),
          )
          assert.equal(tray.classList.contains('dock-tray-warn'), true)
          assert.match(tray.textContent ?? '', /Awaiting approval/)
          assert.match(tray.textContent ?? '', /v3/)
          assert.equal(spy.openWorkbenchCalls.length, 3)

          setViewportWidth(600)
          await act(async () => harness.setDocValue(20, { mode: 'planning', awaitingApproval: false }))
          await act(async () => harness.setDocValue(20, { mode: 'planning', awaitingApproval: true }))
          assert.equal(spy.openWorkbenchCalls.length, 3)

          await actClick(host.querySelector('.plan-tray-exit-btn'))
          assert.deepEqual(spy.actionCalls[0], {
            actionId: 'set_mode',
            input: { conversationId: 20, mode: 'normal' },
            options: { conversationId: 20 },
          })

          await act(async () => harness.setDocValue(20, { mode: 'normal', awaitingApproval: false }))
          assert.equal(host.textContent ?? '', '')
          assert.ok(host.querySelector('.dock-tray') === null)
        },
        { harness: createSessionDocHarness(planDocEntry(20, { mode: 'normal', awaitingApproval: false })) },
      )

      setViewportWidth(1280)
      const spyInitial = makeSpyCtx({ conversationId: 21 })
      await withSessionHost(
        spyInitial,
        e(components.PlanActiveTray, { conversation: makeConv(21) }),
        () => assert.equal(spyInitial.openWorkbenchCalls.length, 0),
        { harness: createSessionDocHarness(planDocEntry(21, { mode: 'planning', awaitingApproval: true })) },
      )
    } finally {
      if (origInnerWidthDesc) Object.defineProperty(window, 'innerWidth', origInnerWidthDesc)
    }
  })

  test('PlanWorkbenchPanel: loading, error+retry, empty state, formatted draft markdown, approved artifact metadata, and mode toggle', async () => {
    const spy = makeSpyCtx({ conversationId: 30 })

    await withSessionHost(spy, e(
      components.PlanWorkbenchPanel,
      { conversation: makeConv(30) },
    ), async ({ host, harness }) => {
      assert.match(host.textContent ?? '', /Loading plan/)
      await act(async () => harness.setDocError(30, 'session doc unavailable'))
      assert.match(host.textContent ?? '', /session doc unavailable/)
      await actClick(buttonByText(host, 'Retry'))
      assert.deepEqual(
        harness.retriedKeys,
        [{ pluginId: PLAN_PLUGIN_ID, docName: PLAN_SESSION_DOC, conversationId: 30 }],
      )
    })

    const dirtyStates: boolean[] = []
    await withSessionHost(
      spy,
      e(
        components.PlanWorkbenchPanel,
        { conversation: makeConv(30), onDirtyChange: (d: boolean) => dirtyStates.push(d) },
      ),
      async ({ host, harness }) => {
        assert.match(host.textContent ?? '', /Normal/)
        assert.match(host.textContent ?? '', /No plan draft yet/)
        assert.ok(host.querySelector('.empty-state') !== null)

        await actClick(buttonByText(host, 'Enter plan mode'))
        assert.deepEqual(
          spy.actionCalls[0],
          { actionId: 'toggle', input: { conversationId: 30 }, options: { conversationId: 30 } },
        )

        await act(async () =>
          harness.setDocValue(30, {
            mode: 'planning',
            awaitingApproval: false,
            draft: {
              title: 'Refactor Session State',
              markdown: '# Overview\n\n- Update `hooks.ts`\n- Add tests\n\n<script>window.__xss=1</script>',
              version: 4,
              updatedAt: 1_700_000_000_000,
            },
          }),
        )
        assert.match(host.textContent ?? '', /Planning/)
        assert.match(host.textContent ?? '', /Refactor Session State/)
        assert.match(host.textContent ?? '', /v4/)
        assert.match(host.textContent ?? '', /Updated /)
        assert.match(host.textContent ?? '', /Exit plan mode/)
        assert.ok(host.querySelector('.plan-markdown h1') !== null && host.querySelector('.plan-markdown li') !== null)
        assert.ok(host.querySelector('.plan-markdown script') === null)

        await actClick(buttonByText(host, /^Edit$/))
        const editorForm = host.querySelector<HTMLFormElement>('form.plan-editor')!
        assert.equal(dirtyStates.at(-1), true)

        await act(async () =>
          harness.setDocValue(30, {
            mode: 'planning',
            awaitingApproval: false,
            draft: {
              title: 'Refactor Session State v5',
              markdown: '# Latest v5 body',
              version: 5,
              updatedAt: 1_700_000_000_500,
            },
          }),
        )
        assert.match(editorForm.textContent ?? '', /v5/)
        await actClick(buttonByText(editorForm, 'Load latest'))
        const titleInput = editorForm.querySelector<HTMLInputElement>('input')!
        assert.equal(titleInput.value, 'Refactor Session State v5')

        await waitForCondition(() =>
          (editorForm.querySelector('.plan-editor-markdown .helmx-md-prosemirror')?.textContent ?? '').includes('Latest v5 body'),
        )

        const sourceBtn = buttonByText(
          editorForm.querySelector('.plan-editor-markdown .helmx-md-toolbar-mode')!,
          'Source',
        )
        await act(async () => {
          sourceBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
          sourceBtn.click()
        })
        const mdTextarea = editorForm.querySelector<HTMLTextAreaElement>('.plan-editor-markdown textarea.helmx-md-source-textarea')!
        assert.equal(mdTextarea.value, '# Latest v5 body')

        await actType(titleInput, 'Human Edited Title')
        await actType(mdTextarea, '# Edited by human')
        assert.equal(editorForm.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled, false)
        await act(async () => editorForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
        assert.deepEqual(spy.actionCalls[1], {
          actionId: 'update_draft',
          input: { conversationId: 30, title: 'Human Edited Title', markdown: '# Edited by human', expectedVersion: 5 },
          options: { conversationId: 30 },
        })
        assert.equal(dirtyStates.at(-1), false)

        await act(async () =>
          harness.setDocValue(30, {
            mode: 'normal',
            awaitingApproval: false,
            draft: {
              title: 'Refactor Session State',
              markdown: '# Overview\n\n- Done',
              version: 4,
              updatedAt: 1_700_000_000_000,
            },
            approved: {
              title: 'Refactor Session State',
              version: 4,
              artifactId: 'art_plan_123',
              artifactName: 'refactor-session-state-v4.md',
              approvedAt: 1_700_000_001_000,
              handoffUsed: true,
              executionModel: 'anthropic/claude-sonnet-4-6',
            },
          }),
        )
        const panelText = host.textContent ?? ''
        for (const re of [
          /Latest Approved Plan/,
          /refactor-session-state-v4\.md/,
          /art_plan_123/,
          /Fresh context/,
          /anthropic\/claude-sonnet-4-6/,
        ]) {
          assert.match(panelText, re)
        }
        assert.equal(EMOJI_RE.test(panelText), false)

        await actClick(buttonByText(host, 'refactor-session-state-v4.md'))
        assert.deepEqual(spy.openArtifactCalls, ['art_plan_123'])

        await act(async () =>
          harness.setDocValue(30, {
            mode: 'planning',
            awaitingApproval: true,
            approved: {
              title: 'Earlier Plan',
              version: 1,
              artifactId: 'art_old',
              artifactName: 'earlier-v1.md',
              approvedAt: 1_700_000_000_000,
              handoffUsed: false,
            },
          }),
        )
        const sameSessionText = host.textContent ?? ''
        assert.match(sameSessionText, /Awaiting approval/)
        assert.match(sameSessionText, /No plan draft yet/)
        assert.match(sameSessionText, /Same context/)
        assert.match(sameSessionText, /earlier-v1\.md/)
      },
      { harness: createSessionDocHarness(planDocEntry(30, { mode: 'normal', awaitingApproval: false })) },
    )

    await withSessionHost(makeSpyCtx({ conversationId: undefined }), e(components.PlanWorkbenchPanel, {}), ({ host }) => {
      assert.ok(host.querySelector('.empty-state') !== null)
      assert.match(host.textContent ?? '', /Select a conversation/)
    })
  })

  test('computePlanDraftDiff & PlanWorkbenchPanel: revision diff switcher, hunk folding, oversized guard, and viewMode resets', async () => {
    const titleOnly = computePlanDraftDiff(
      { title: 'Old Title', markdown: 'Line 1\r\nLine 2' },
      { title: 'New Title', markdown: 'Line 1\nLine 2' },
    )
    assert.equal(titleOnly.kind, 'diff')
    if (titleOnly.kind === 'diff') {
      assert.deepEqual(
        [
          titleOnly.titleChanged,
          titleOnly.addedLines,
          titleOnly.removedLines,
          titleOnly.hasChanges,
          titleOnly.trailingSkipped,
        ],
        [true, 0, 0, true, 0],
      )
      assert.deepEqual(titleOnly.hunks, [])
    }

    const noChanges = computePlanDraftDiff({ title: 'Same', markdown: 'A\nB' }, { title: 'Same', markdown: 'A\nB' })
    assert.equal(noChanges.kind, 'diff')
    if (noChanges.kind === 'diff') assert.deepEqual(
      [noChanges.hasChanges, noChanges.hunks, noChanges.trailingSkipped],
      [false, [], 0],
    )

    assert.equal(PLAN_DIFF_CONTEXT_LINES, 3)
    const manyPrev = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
    const manyNext = [...manyPrev]
    manyNext[5] = 'line 6 updated'
    manyNext[15] = 'line 16 updated'
    manyNext.splice(16, 0, 'line 16b added')
    const folded = computePlanDraftDiff(
      { title: 'Plan', markdown: manyPrev.join('\n') },
      { title: 'Plan', markdown: manyNext.join('\n') },
    )
    assert.equal(folded.kind, 'diff')
    if (folded.kind === 'diff') {
      assert.deepEqual(
        [
          folded.addedLines,
          folded.removedLines,
          folded.hunks.length,
          folded.hunks[0]!.skippedBefore,
          folded.hunks[1]!.skippedBefore,
          folded.trailingSkipped,
        ],
        [3, 2, 2, 2, 3, 1],
      )
    }

    const largePrev = Array.from({ length: MAX_PLAN_DIFF_LINES + 10 }, (_, i) => `old-${i}`).join('\n')
    const largeNext = Array.from({ length: MAX_PLAN_DIFF_LINES + 10 }, (_, i) => `new-${i}`).join('\n')
    assert.deepEqual(computePlanDraftDiff({ title: 'A', markdown: largePrev }, { title: 'B', markdown: largeNext }), {
      kind: 'too_large',
      prevLineCount: MAX_PLAN_DIFF_LINES + 10,
      nextLineCount: MAX_PLAN_DIFF_LINES + 10,
    })
    assert.equal(MAX_PLAN_DIFF_DP_CELLS, 2_500_000)

    const trimmedPrev = Array.from({ length: 2000 }, (_, i) => `shared-${i}`)
    const trimmedNext = [...trimmedPrev]
    trimmedNext[1000] = 'edited-1000'
    assert.equal(
      computePlanDraftDiff(
        { title: 'A', markdown: trimmedPrev.join('\n') },
        { title: 'A', markdown: trimmedNext.join('\n') },
      ).kind,
      'diff',
    )

    const spy = makeSpyCtx({ conversationId: 50 })
    const harness = createSessionDocHarness({
      ...planDocEntry(50, {
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Plan v1', markdown: '# First', version: 1, updatedAt: 1_700_000_000_000 },
      }),
      ...planDocEntry(51, {
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Conv 51 Plan', markdown: '# Conv 51 Preview', version: 2, updatedAt: 1_700_000_000_100 },
        previousDraft: {
          title: 'Conv 51 Plan Old',
          markdown: '# Conv 51 Old',
          version: 1,
          updatedAt: 1_700_000_000_000,
        },
      }),
    })

    await withSessionHost(
      spy,
      e(components.PlanWorkbenchPanel, { conversation: makeConv(50) }),
      async ({ host, rerender }) => {
        assert.ok(host.querySelector('.plan-view-bar') === null)

        const prevLines = Array.from({ length: 16 }, (_, i) => `Item ${i + 1}`)
        const nextLines = [...prevLines]
        nextLines[2] = 'Item 3 revised'
        nextLines[13] = 'Item 14 revised'
        nextLines.push('Item 17 added')
        await act(async () =>
          harness.setDocValue(50, {
            mode: 'planning',
            awaitingApproval: false,
            draft: {
              title: 'Plan v3 Updated',
              markdown: nextLines.join('\n'),
              version: 3,
              updatedAt: 1_700_000_000_500,
            },
            previousDraft: {
              title: 'Plan v1',
              markdown: prevLines.join('\n'),
              version: 1,
              updatedAt: 1_700_000_000_000,
            },
          }),
        )

        assert.ok(host.querySelector('.helmx-card-actions')?.querySelector('[role="tablist"]') === null)
        const viewBar = host.querySelector('.plan-view-bar')!
        assert.equal(viewBar.querySelector('.plan-diff-stat-add')?.textContent, '+3')
        assert.equal(viewBar.querySelector('.plan-diff-stat-del')?.textContent, '-2')

        const tabs = Array.from(viewBar.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
        assert.deepEqual(tabs.map((t) => t.textContent), ['Preview', 'Diff v1'])
        assert.ok(host.querySelector('.plan-markdown') !== null)

        await actClick(tabs[1])
        assert.ok(host.querySelector('.plan-markdown') === null)
        const titleChange = host.querySelector('.plan-diff-title-change')!
        assert.match(titleChange.textContent ?? '', /Plan v1/)
        assert.match(titleChange.textContent ?? '', /Plan v3 Updated/)
        const diffView = host.querySelector('.plan-diff-view')!
        assert.ok(diffView.querySelectorAll('.plan-diff-hunk-gap').length >= 1)
        assert.equal(diffView.querySelectorAll('.plan-diff-row--add').length, 3)
        assert.equal(diffView.querySelectorAll('.plan-diff-row--remove').length, 2)
        assert.equal(EMOJI_RE.test(host.textContent ?? ''), false)

        await actClick(buttonByText(host, /^Edit$/))
        await actClick(buttonByText(host, /^Cancel$/))
        assert.ok(host.querySelector('.plan-markdown') !== null)

        await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
        assert.ok(host.querySelector('.plan-diff-view') !== null)
        await rerender(e(components.PlanWorkbenchPanel, { conversation: makeConv(51) }))
        assert.match(host.querySelector('.plan-markdown')?.textContent ?? '', /Conv 51 Preview/)

        await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
        await act(async () =>
          harness.setDocValue(51, {
            mode: 'planning',
            awaitingApproval: false,
            draft: { title: 'Reset v1', markdown: '# Reset body', version: 1, updatedAt: 1_700_000_000_200 },
          }),
        )
        assert.ok(host.querySelector('.plan-view-bar') === null && host.querySelector('.plan-markdown') !== null)

        await act(async () =>
          harness.setDocValue(51, {
            mode: 'planning',
            awaitingApproval: false,
            draft: { title: 'Huge v2', markdown: largeNext, version: 2, updatedAt: 1_700_000_000_300 },
            previousDraft: { title: 'Huge v1', markdown: largePrev, version: 1, updatedAt: 1_700_000_000_200 },
          }),
        )
        await actClick(host.querySelectorAll('.plan-view-bar [role="tab"]')[1])
        assert.match(host.querySelector('.callout')?.textContent ?? '', /Diff is too large/)
      },
      { harness },
    )
  })

  test('PlanToolRow: renders plan_save & plan_propose from presentationMeta only (never JSON.parse(result)), handles error & missing meta honestly', async () => {
    const spy = makeSpyCtx({ conversationId: 40 })

    await withSessionHost(
      spy,
      e(components.PlanToolRow, {
        callId: 'call-save-1',
        toolName: PLAN_TOOL_SAVE,
        status: 'done',
        conversationId: 40,
        durationMs: 120,
        presentationMeta: { kind: 'save', title: 'Database Migration Plan', version: 3, lineCount: 28, charCount: 940 },
        result: '{"title":"IGNORED_FROM_RESULT","version":999}',
      }),
      async ({ host }) => {
        const text = host.textContent ?? ''
        for (const re of [
          /Save plan/,
          /Database Migration Plan/,
          /28 lines · 940 chars/,
          /v3/,
          /120ms/,
        ]) assert.match(text, re)
        assert.doesNotMatch(text, /IGNORED_FROM_RESULT|999/)
        assert.equal(EMOJI_RE.test(text), false)

        const rowBtn = host.querySelector<HTMLButtonElement>('button.helmx-timeline-row-body')!
        assert.ok(rowBtn.querySelector('.helmx-timeline-row-status') !== null)
        assert.ok(rowBtn.querySelector('.helmx-timeline-row-link.lucide-external-link') !== null)
        assert.ok(rowBtn.querySelector('.helmx-timeline-row-chevron') === null)
        assert.equal(rowBtn.getAttribute('aria-expanded'), null)
        await actClick(rowBtn)
        assert.deepEqual(spy.openWorkbenchCalls, [{ panelId: 'plan' }])
      },
    )

    const cases: Array<{
      props: ToolViewProps
      locale?: 'en' | 'zh-CN'
      matches: RegExp[]
      notMatches?: RegExp[]
      tone?: string
      dataError?: boolean
    }> = [
      {
        props: {
          callId: 'call-prop-1',
          toolName: PLAN_TOOL_PROPOSE,
          status: 'done',
          conversationId: 40,
          durationMs: 2500,
          presentationMeta: {
            kind: 'propose',
            title: 'Database Migration Plan',
            version: 3,
            outcome: 'approved_handoff',
            artifactId: 'art_1',
            artifactName: 'plan.md',
            executionModel: 'openai/gpt-5',
          },
        },
        matches: [/Propose plan/, /Database Migration Plan/, /openai\/gpt-5/, /v3/, /Approved · Fresh context/],
        tone: 'done',
      },
      {
        props: {
          callId: 'call-prop-same-model',
          toolName: PLAN_TOOL_PROPOSE,
          status: 'done',
          conversationId: 40,
          presentationMeta: {
            kind: 'propose',
            title: 'Same Context Model Override',
            version: 4,
            outcome: 'approved',
            artifactId: 'art_2',
            artifactName: 'plan-v4.md',
            executionModel: 'tier/coder',
          },
        },
        matches: [/Same Context Model Override/, /tier\/coder/, /Approved/],
      },
      {
        props: {
          callId: 'call-prop-2',
          toolName: PLAN_TOOL_PROPOSE,
          status: 'done',
          conversationId: 40,
          presentationMeta: { kind: 'propose', title: 'Retry Backoff Plan', version: 1, outcome: 'revised' },
        },
        matches: [/Revision requested/],
        tone: 'pending',
      },
      {
        props: {
          callId: 'call-missing-meta',
          toolName: PLAN_TOOL_SAVE,
          status: 'done',
          conversationId: 40,
          input: { title: 'Input Only Title' },
          result: '{"title":"FORBIDDEN_PARSE","version":77}',
        },
        matches: [/Input Only Title/, /Details unavailable/],
        notMatches: [/FORBIDDEN_PARSE/, /v77/],
      },
      {
        locale: 'zh-CN',
        props: {
          callId: 'call-err-1',
          toolName: PLAN_TOOL_PROPOSE,
          status: 'error',
          isError: true,
          conversationId: 40,
          result: 'plan_draft_missing: call plan_save first\nstack trace line 2',
        },
        matches: [/提交计划审批/, /plan_draft_missing: call plan_save first/],
        notMatches: [/stack trace line 2/],
        tone: 'failed',
        dataError: true,
      },
      {
        props: {
          callId: 'call-run-1',
          toolName: PLAN_TOOL_SAVE,
          status: 'running',
          conversationId: 40,
          input: { title: 'Streaming Draft' },
        },
        matches: [/Save plan/, /Streaming Draft/],
        tone: 'working',
      },
      {
        props: {
          callId: 'call-cancel-1',
          toolName: PLAN_TOOL_PROPOSE,
          status: 'done',
          conversationId: 40,
          presentationMeta: { kind: 'propose', title: 'Cancelled Draft', version: 2, outcome: 'cancelled' },
        },
        matches: [/Cancelled/],
        tone: 'aborted',
      },
    ]

    for (const c of cases) {
      await withSessionHost(
        c.locale ? makeSpyCtx({ conversationId: 40, locale: c.locale }) : spy,
        e(components.PlanToolRow, c.props),
        ({ host }) => {
          const text = host.textContent ?? ''
          for (const re of c.matches) assert.match(text, re)
          for (const re of c.notMatches ?? []) assert.doesNotMatch(text, re)
          if (c.tone !== undefined) assert.equal(
            host.querySelector('.helmx-status-light')?.getAttribute('data-tone'),
            c.tone,
          )
          if (c.dataError) assert.equal(host.querySelector('.helmx-timeline-row')?.hasAttribute('data-error'), true)
        },
      )
    }
  })

  test('KeepAliveBoundary hide -> wake preserves PlanActiveTray expanded state and PlanWorkbenchPanel unsaved editing draft', async () => {
    const spy = makeSpyCtx({ conversationId: 55 })
    const harness = createSessionDocHarness(
      planDocEntry(55, {
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Initial Plan Title', markdown: 'Initial body', version: 1, updatedAt: 1_700_000_000_000 },
      }),
    )
    const tree = (active: boolean) =>
      e(KeepAliveBoundary, {
        active,
        children: e(
          React.Fragment,
          null,
          e(components.PlanActiveTray, { conversation: makeConv(55) }),
          e(components.PlanWorkbenchPanel, { conversation: makeConv(55) }),
        ),
      })

    await withSessionHost(
      spy,
      tree(true),
      async ({ host, rerender }) => {
        const toggleBtn = host.querySelector<HTMLButtonElement>('.plan-tray-bar-toggle')!
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false')
        await actClick(toggleBtn)
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true')

        await actClick(buttonByText(host, 'Edit'))
        const titleInput = host.querySelector<HTMLInputElement>('form.plan-editor input')!
        await actType(titleInput, 'Unsaved Edited Title')
        assert.equal(titleInput.value, 'Unsaved Edited Title')

        await rerender(tree(false))
        await rerender(tree(true))
        assert.equal(
          host.querySelector<HTMLButtonElement>('.plan-tray-bar-toggle')?.getAttribute('aria-expanded'),
          'true',
        )
        assert.equal(host.querySelector<HTMLInputElement>('form.plan-editor input')?.value, 'Unsaved Edited Title')
      },
      { harness },
    )
  })

  test('cross-profile handoff UI: parsers, PlanWorkbenchPanel jump link, PlanToolRow action, and /handoff command navigation', async () => {
    assert.deepEqual(
      [PLAN_ACTION_HANDOFF, PLAN_HANDOFF_COMMAND_ID, PLAN_HANDOFF_COMMAND_SLASH],
      ['handoff', 'handoff', 'handoff'],
    )
    assert.equal(EMOJI_RE.test(planHandoffConversationLabel(42, 'en')), false)
    assert.equal(EMOJI_RE.test(planHandoffConversationLabel(42, 'zh-CN')), false)
    assert.equal(extractHandoffConversationId({ conversationId: 42 }), 42)
    assert.equal(extractHandoffConversationId({ conversationId: 0 }), undefined)
    assert.equal(extractHandoffConversationId(null), undefined)

    const parsedView = parsePlanSessionView({
      mode: 'normal',
      awaitingApproval: false,
      approved: {
        title: 'Cross-Profile Plan',
        version: 2,
        artifactId: 'art-9',
        artifactName: 'plan-v2.md',
        approvedAt: 1_700_000_000_000,
        handoffUsed: true,
        executionProfileId: 'reviewer',
        handoffConversationId: 42,
        executionModel: 'tier/strong',
      },
    })
    assert.equal(parsedView?.approved?.executionProfileId, 'reviewer')
    assert.equal(parsedView?.approved?.handoffConversationId, 42)

    const parsedMeta = parsePlanToolPresentationMeta({
      kind: 'propose',
      title: 'Cross-Profile Plan',
      version: 2,
      outcome: 'approved_handoff',
      artifactId: 'art-9',
      artifactName: 'plan-v2.md',
      executionProfileId: 'reviewer',
      handoffConversationId: 42,
    })
    assert.equal(parsedMeta?.kind, 'propose')
    if (parsedMeta?.kind === 'propose') {
      assert.equal(parsedMeta.executionProfileId, 'reviewer')
      assert.equal(parsedMeta.handoffConversationId, 42)
    }

    const spy = makeSpyCtx({ conversationId: 10, locale: 'en' })
    await withSessionHost(
      spy,
      e(components.PlanWorkbenchPanel, { conversation: makeConv(10) }),
      async ({ host }) => {
        assert.ok((host.textContent ?? '').includes('reviewer') && (host.textContent ?? '').includes('Open conversation #42'))
        await actClick(buttonByText(host, 'Open conversation #42'))
        assert.deepEqual(spy.openScreenCalls.map((c) => c.target), ['conversation:42'])
      },
      { harness: createSessionDocHarness(planDocEntry(10, parsedView)) },
    )

    const rowSpy = makeSpyCtx({ conversationId: 10, locale: 'zh-CN' })
    await withSessionHost(
      rowSpy,
      e(components.PlanToolRow, {
        conversationId: 10,
        callId: 'call-propose-handoff',
        toolName: PLAN_TOOL_PROPOSE,
        status: 'done',
        isError: false,
        input: { summary: 'Approve cross-profile' },
        result: 'Handed off',
        presentationMeta: parsedMeta,
        durationMs: 120,
      }),
      async ({ host }) => {
        assert.ok((host.textContent ?? '').includes('@reviewer') && (host.textContent ?? '').includes('打开会话 #42'))
        await actClick(buttonByText(host, '打开会话 #42'))
        assert.deepEqual(rowSpy.openScreenCalls.map((c) => c.target), ['conversation:42'])
        assert.deepEqual(rowSpy.openWorkbenchCalls, [])
      },
    )

    const registry = createComposerCommandRegistry()
    const toolbarSpy = makeSpyCtx({
      conversationId: 10,
      callAction: async (actionId) =>
        actionId === PLAN_ACTION_HANDOFF
          ? { conversationId: 99, profileId: 'reviewer', nodeId: 'local', cwd: '/repo', sourceConversationId: 10 }
          : {},
    })
    await withSessionHost(
      toolbarSpy,
      e(components.PlanToolbarButton, { conversation: makeConv(10) }),
      async () => {
        assert.equal(registry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), true)
        assert.equal(registry.invoke(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID, { args: '   ' }).handled, false)
        assert.equal(toolbarSpy.actionCalls.length, 0)

        const runResult = registry.invoke(
          PLAN_PLUGIN_ID,
          PLAN_HANDOFF_COMMAND_ID,
          { args: '@reviewer focus on security' },
        )
        assert.equal(runResult.handled, true)
        if (runResult.handled && runResult.result) await runResult.result
        assert.equal(toolbarSpy.actionCalls.length, 1)
        assert.equal(toolbarSpy.actionCalls[0]!.actionId, PLAN_ACTION_HANDOFF)
        assert.deepEqual(toolbarSpy.actionCalls[0]!.input, { conversationId: 10, args: '@reviewer focus on security' })
        assert.deepEqual(toolbarSpy.openScreenCalls.map((c) => c.target), ['conversation:99'])
      },
      { registry },
    )

    const standbyRegistry = createComposerCommandRegistry()
    await withSessionHost(
      makeSpyCtx({ conversationId: undefined }),
      e(components.PlanToolbarButton, { profileId: 'assistant', draftMeta: {}, setDraftMeta: () => {} }),
      () => {
        assert.equal(standbyRegistry.has(PLAN_PLUGIN_ID, PLAN_COMMAND_ID), true)
        assert.equal(standbyRegistry.has(PLAN_PLUGIN_ID, PLAN_HANDOFF_COMMAND_ID), false)
      },
      { registry: standbyRegistry },
    )
  })
})
