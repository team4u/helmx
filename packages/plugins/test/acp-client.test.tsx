/**
 * Happy-DOM & `@helmx/plugin-build` verification tests for `builtin:acp` Web UI.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, test } from 'vitest'
import { createProxyMock } from '@helmx/test-kit'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { buildPluginClientBundleDir } from '@helmx/plugin-build'
import { useTempDir } from './helpers/plugin-test-env.js'
import {
  ScreenHostContext,
  UiLocaleProvider,
  UiScope,
  UiStateProvider,
  UiStateScope,
  UiStateStore,
  resolveLocalizedText,
  type HelmxLocale,
  type ScreenHostState,
} from '@helmx/ui'
import { PluginClientContext, PluginClientHostContext, type PluginClientHostPort } from '@helmx/plugin-client'
import type { NodeInfo, PluginClientContext as PluginClientContextType } from '@helmx/protocol/browser'
import type { AcpAgentConfig } from '../src/acp/client/models.ts'

const { AcpAgentsScreen } = await import('../src/acp/client/screen.tsx')
const { AcpComposerStatus } = await import('../src/acp/client/composer-status.tsx')
const { AcpProviderDetailSection } = await import('../src/acp/client/provider-detail-section.tsx')
const {
  ACP_RUNTIME_SESSION_DOC,
  ACP_TURNS_SESSION_DOC,
  formatAcpContextTokens,
  parseAcpRuntimeDoc,
  parseAcpTurnTrace,
  parseAcpTurnsDoc,
  resolveAcpContextOccupancy,
  resolveAcpContextPillDisplay,
  resolveEffectiveAcpModel,
  toneForAcpContextPercent,
} = await import('../src/acp/client/turn-models.ts')
const {
  ACP_AGENTS_DOC,
  ACP_AGENT_PRESETS,
  ACP_PLUGIN_ID,
  ACP_SCREEN_ID,
  ACP_STATUS_DOC,
  agentToDraft,
  allocateUniqueAgentId,
  applyPresetToDraft,
  buildSavePayloadFromDraft,
  createEmptyDraft,
  findAcpAgentPreset,
  hasInlineModelEffort,
  parseAgentsDoc,
  parseModelOptions,
} = await import('../src/acp/client/models.ts')

const ACP_CLIENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../src/acp/client')
const EMPTY_SESSION_DOC_STATE = Object.freeze({ hasValue: false, deleted: false, connected: true })
const CODEX_TIER_MODELS = { models: [], modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true }] }

function createAcpUiHarness(opts?: {
  locale?: HelmxLocale
  docs?: Record<string, unknown>
  sessionDocs?: Record<string, unknown>
  models?: unknown
  conversationId?: number
  onAction?: (actionId: string, input: unknown) => unknown | Promise<unknown>
}) {
  const locale = opts?.locale ?? 'en'
  const docs = new Map<string, unknown>(Object.entries(opts?.docs ?? {}))
  const sessionDocs = new Map<string, unknown>(Object.entries(opts?.sessionDocs ?? {}))
  const sessionDocCache = new Map<string, { hasValue: boolean; value?: unknown; deleted: boolean; connected: boolean }>()
  const docListeners = new Set<() => void>()
  const updateAgents = (agents: AcpAgentConfig[]) => {
    docs.set(`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`, { version: 1, agents })
    for (const listener of docListeners) listener()
  }
  const sessionDocListeners = new Set<() => void>()
  const nodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true, hostname: 'dev-host', platform: 'linux' },
    { id: 'gpu-1', kind: 'byom', online: true, hostname: 'gpu-box', platform: 'linux' },
  ]
  const actionCalls: Array<{ actionId: string; input: unknown }> = []
  const openScreenCalls: string[] = []
  const notifications: Array<{ message: string; tone: string }> = []
  const invokeAction = async (actionId: string, input: unknown) => {
    actionCalls.push({ actionId, input })
    return opts?.onAction ? opts.onAction(actionId, input) : { ok: true }
  }
  const readSessionDoc = (docName: string, convId?: number) =>
    (convId !== undefined && sessionDocs.has(`${convId}:${docName}`) ? sessionDocs.get(`${convId}:${docName}`)
      : convId !== undefined && sessionDocs.has(`${ACP_PLUGIN_ID}/${docName}@${convId}`) ? sessionDocs.get(`${ACP_PLUGIN_ID}/${docName}@${convId}`)
        : sessionDocs.get(docName))
  const translate = (text: Parameters<typeof resolveLocalizedText>[0]) => resolveLocalizedText(text, locale)

  const ctx = createProxyMock<PluginClientContextType>({
    pluginId: ACP_PLUGIN_ID,
    ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
    callAction: invokeAction,
    fetchRoute: async () => new Response('{}', { status: 200 }),
    submitInput: async () => {},
    openScreen: (target: string) => openScreenCalls.push(target),
    notify: (message: string, tone = 'info') => notifications.push({ message, tone }),
    getPluginDoc: async (docName: string) => docs.get(`${ACP_PLUGIN_ID}/${docName}`),
    getPluginSessionDoc: async (docName: string, convId?: number) => readSessionDoc(docName, convId ?? opts?.conversationId),
    theme: 'light', locale, translate,
  })

  const hostPort = createProxyMock<PluginClientHostPort>({
    getAuthenticated: () => true,
    getTheme: () => 'light' as const,
    getLocale: () => locale,
    getTranslate: () => translate,
    getConversationWorkingSet: () => [],
    getConversationPendingAsks: () => [],
    getPluginsSnapshot: () => ({ plugins: [], screens: [] }),
    getNodes: () => nodes,
    listNodeDirs: async () => ({ path: '/workspace', entries: [] }),
    getProfiles: () => [],
    getModels: () => opts?.models,
    getPluginDocValue: (docKey: string) => docs.get(docKey),
    subscribePluginDoc: (_key: string, listener: () => void) => { docListeners.add(listener); return () => { docListeners.delete(listener) } },
    hasPluginDoc: (docKey: string) => docs.has(docKey),
    ensurePluginDoc: async (pid: string, name: string) => docs.get(`${pid}/${name}`),
    getPluginSessionDoc: async (_pid: string, name: string, convId: number) => readSessionDoc(name, convId),
    subscribeSessionDoc: (_key: unknown, listener: () => void) => { sessionDocListeners.add(listener); return () => { sessionDocListeners.delete(listener) } },
    getSessionDocState: (key: { docName: string; conversationId: number }) => {
      const val = readSessionDoc(key.docName, key.conversationId)
      if (val === undefined) return EMPTY_SESSION_DOC_STATE
      const k = `${key.conversationId}:${key.docName}`
      const cached = sessionDocCache.get(k)
      if (cached !== undefined && cached.value === val) return cached
      const next = { hasValue: true, value: val, deleted: false, connected: true }
      sessionDocCache.set(k, next)
      return next
    },
    invokePluginAction: (_pid: string, actionId: string, input: unknown) => invokeAction(actionId, input),
    submitConversationInput: async () => {},
    openTarget: (target: string) => openScreenCalls.push(target),
    notify: (message: string, tone: 'info' | 'warning' | 'error') => notifications.push({ message, tone }),
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { view: () => null, codeBlock: () => null, render: () => null },
    artifacts: { getUrl: () => '' },
  }, (prop) => (prop.startsWith('subscribe') ? () => () => {} : () => undefined))

  return { ctx, hostPort, updateAgents, actionCalls, openScreenCalls, notifications, uiStore: new UiStateStore({ localStorage: null, sessionStorage: null }) }
}

async function withMountedUi<T>(
  element: React.ReactElement,
  harness: ReturnType<typeof createAcpUiHarness>,
  fn: (container: HTMLDivElement) => T | Promise<T>,
): Promise<T> {
  ensureHappyDom()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  const screenHostState: ScreenHostState = { hosted: false, headerTitle: 'ACP Agents' }
  act(() => {
    root.render(
      React.createElement(UiLocaleProvider, { locale: harness.ctx.locale },
        React.createElement(UiStateProvider, { store: harness.uiStore },
          React.createElement(UiScope, { scopeId: ACP_PLUGIN_ID },
            React.createElement(UiStateScope, { scopeKey: 'test' },
              React.createElement(PluginClientHostContext.Provider, { value: harness.hostPort },
                React.createElement(PluginClientContext.Provider, { value: harness.ctx },
                  React.createElement(ScreenHostContext.Provider, { value: screenHostState }, element),
                ),
              ),
            ),
          ),
        ),
      ),
    )
  })
  try { return await fn(container) } finally { act(() => { root.unmount() }); container.remove() }
}

const actClick = (el: HTMLElement) => act(async () => { el.click(); await Promise.resolve() })
const btnByText = (scope: ParentNode, text: string, exact = false) => {
  const b = [...scope.querySelectorAll('button')].find((el) => exact ? (el.textContent ?? '').trim() === text : (el.textContent ?? '').includes(text))
  assert.ok(b !== undefined, `missing button ${exact ? 'exact ' : ''}"${text}"`)
  return b
}
const acpScreen = { pluginId: ACP_PLUGIN_ID, screenId: ACP_SCREEN_ID, isSplit: false, inlineDialog: true }
const makeAcpAgent = (overrides: Partial<AcpAgentConfig> = {}): AcpAgentConfig => ({
  id: 'agy', name: 'Antigravity CLI', enabled: true, defaultNodeId: 'local', command: 'agy', args: ['acp'],
  env: {}, secretEnvKeys: [], approvalMode: 'auto', idleTimeoutSec: 600, maxConcurrentSessions: 4, selectedModels: [], ...overrides,
})
const makeAcpDocs = (agents: AcpAgentConfig[], byAgent: Record<string, unknown> = {}) => ({
  [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: { version: 1, agents },
  [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: { byAgent },
})
const makeRuntimeDoc = (overrides: Record<string, unknown> = {}) => ({
  agentId: 'codex', agentName: 'Codex', nodeId: 'local', cwd: '/srv/repo', processState: 'warm', mcpStatus: 'mounted', updatedAt: 1700000001000, ...overrides,
})

describe('builtin:acp Web UI & bundle checks', () => {
  afterEach(() => { resetHappyDom() })

  test('builds standalone plugin client bundle cleanly with @helmx/plugin-build and verifies dead execution files are removed', async (t) => {
    for (const dead of ['active-tray.tsx', 'turn-trace-slot.tsx', 'execution-slot.tsx', 'execution-drawer.tsx', 'execution-models.ts']) {
      assert.equal(existsSync(resolve(ACP_CLIENT_DIR, dead)), false, `${dead} must be deleted`)
    }
    const built = await buildPluginClientBundleDir({
      pluginId: ACP_PLUGIN_ID, clientRoot: ACP_CLIENT_DIR, outDir: useTempDir(t, 'acp-client-bundle-'),
      modules: ['screen.tsx', 'composer-status.tsx', 'provider-detail-section.tsx'],
    })
    assert.equal(Object.keys(built.manifest.modules).length, 3)
  })

  test('renders roster, opens edit drawer, probes models, toggles whitelist, saves without echoing secrets (no summary settings panel)', async () => {
    const harness = createAcpUiHarness({
      docs: makeAcpDocs([makeAcpAgent({ defaultNodeId: 'gpu-1', defaultCwd: '/srv/remote-repo', secretEnvKeys: ['API_TOKEN'], selectedModels: [{ id: 'gemini-3-pro', supportedThinkingValues: ['low', 'high'] }], defaultModelId: 'gemini-3-pro' })], { agy: { active: 0, idle: 2 } }),
      onAction: async (actionId) => {
        if (actionId === 'probe') {
          return {
            ok: true, nodeId: 'local', agentVersion: '1.5.26', resumable: true, loadable: false, supportsImages: true, diagnostics: [],
            availableModels: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', supportedThinkingValues: ['low', 'high'] }, { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4' }],
          }
        }
        return actionId === 'save' ? { agent: { id: 'agy' }, parkedProcesses: 0 } : actionId === 'park' ? { parkedProcesses: 2, busySkipped: 0 } : {}
      },
    })

    await withMountedUi(React.createElement(AcpAgentsScreen, { ...acpScreen, params: { edit: 'agy' }, setParams: () => {} }), harness, async (container) => {
      const text = container.textContent ?? ''
      for (const s of ['Antigravity CLI', 'acp:agy', '/srv/remote-repo', 'API_TOKEN']) assert.ok(text.includes(s))
      assert.equal(container.querySelectorAll('select').length, 0)

      assert.ok(btnByText(container, 'Save', true).disabled)
      await actClick(btnByText(container, 'Probe Models'))
      assert.equal((harness.actionCalls.find((c) => c.actionId === 'probe')?.input as Record<string, unknown>)['cwd'], '/srv/remote-repo')
      assert.ok((container.textContent ?? '').includes('Claude Sonnet 4'))

      const checkboxes = [...container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
      assert.ok(checkboxes.length >= 2)
      await actClick(checkboxes[1]!)
      await actClick(btnByText(container, 'Cancel', true))
      const confirm = container.querySelector('[role="alertdialog"]')
      assert.ok(confirm)
      await actClick(btnByText(confirm, 'Cancel', true))
      assert.equal(checkboxes[1]?.getAttribute('aria-checked'), 'true')
      await actClick(btnByText(container, 'Save', true))
      const saveInput = harness.actionCalls.find((c) => c.actionId === 'save')!.input as { selectedModels: Array<{ id: string }>; secretEnv?: unknown; defaultCwd?: string }
      assert.deepEqual(saveInput.selectedModels.map((m) => m.id), ['gemini-3-pro', 'claude-sonnet-4'])
      assert.equal(saveInput.secretEnv, undefined)
      assert.equal(saveInput.defaultCwd, '/srv/remote-repo')

      assert.equal(buildSavePayloadFromDraft({ ...createEmptyDraft(), id: 'agy', name: 'AGY', command: 'agy', defaultCwd: './rel' }).ok, false)
      const emptyBuilt = buildSavePayloadFromDraft({ ...createEmptyDraft(), id: 'agy', name: 'AGY', command: 'agy', defaultCwd: '   ' })
      assert.equal(emptyBuilt.ok, true)
      if (emptyBuilt.ok) assert.equal(emptyBuilt.payload['defaultCwd'], undefined)
    })

    // The former AcpSettingsPanel (counts + "Manage ACP Agents") duplicated the drawer's own "Open view" target and is gone.
    assert.equal(existsSync(resolve(ACP_CLIENT_DIR, 'settings.tsx')), false)
  })

  test('probe refresh keeps local edits, but an external command change blocks the save', async () => {
    const agent = makeAcpAgent({ selectedModels: [{ id: 'one', supportedThinkingValues: ['high'] }], defaultThinkingLevel: 'high' })
    const harness = createAcpUiHarness({ docs: makeAcpDocs([agent]) })
    await withMountedUi(<AcpAgentsScreen {...acpScreen} params={{ edit: 'agy' }} setParams={() => {}} />, harness, async container => {
      const save = btnByText(container, 'Save', true)
      const toggle = container.querySelector<HTMLButtonElement>('[role="dialog"] [role="switch"]')!
      await actClick(toggle)
      const refreshed = { ...agent, selectedModels: [{ id: 'one', supportedThinkingValues: ['low'] }], defaultThinkingLevel: undefined }
      act(() => harness.updateAgents([refreshed]))
      assert.ok(!save.disabled)
      assert.equal(toggle.getAttribute('aria-checked'), 'false')
      act(() => harness.updateAgents([{ ...refreshed, command: 'other' }]))
      assert.ok(save.disabled)
      assert.equal(toggle.getAttribute('aria-checked'), 'false')
      assert.match(container.textContent ?? '', /agent changed or was deleted/)
    })
  })

  test('quick presets: EmptyState shortcuts, drawer prefill preserves node/cwd and skips blank secret keys', async () => {
    assert.deepEqual([allocateUniqueAgentId('claude', []), allocateUniqueAgentId('claude', ['claude']), allocateUniqueAgentId('claude', ['claude', 'claude-2'])], ['claude', 'claude-2', 'claude-3'])
    const [claudePreset, codexPreset, grokPreset] = [findAcpAgentPreset('claude')!, findAcpAgentPreset('codex')!, findAcpAgentPreset('grok')!]
    assert.deepEqual([claudePreset.command, codexPreset.command, grokPreset.command, grokPreset.argsText, ACP_AGENT_PRESETS.length], ['claude-agent-acp', 'codex-acp', 'grok', 'agent stdio', 4])
    assert.deepEqual(codexPreset.envRows, [{ key: 'NO_BROWSER', value: '1' }])

    const applied = applyPresetToDraft({ ...createEmptyDraft(), defaultNodeId: 'gpu-1', defaultCwd: '/srv/work' }, codexPreset, ['codex'])
    assert.deepEqual([applied.id, applied.defaultNodeId, applied.defaultCwd, applied.command, applied.secretWriteRows], ['codex-2', 'gpu-1', '/srv/work', 'codex-acp', []])
    const built = buildSavePayloadFromDraft(applied)
    assert.equal(built.ok, true)
    if (built.ok) assert.deepEqual([built.payload['secretEnv'], built.payload['env']], [undefined, { NO_BROWSER: '1' }])

    let paramsState: Record<string, string> = {}
    const harness = createAcpUiHarness({ docs: makeAcpDocs([]) })
    await withMountedUi(
      React.createElement(AcpAgentsScreen, {
        ...acpScreen, params: paramsState,
        setParams: (patch: Record<string, string | undefined>) => {
          const next = { ...paramsState }
          for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
          paramsState = next
        },
      }),
      harness,
      async (container) => {
        assert.ok(btnByText(container, 'Codex', true) !== undefined)
        await actClick(btnByText(container, 'Claude Code', true))
        assert.deepEqual(paramsState, { create: '1', preset: 'claude' })
      },
    )

    await withMountedUi(React.createElement(AcpAgentsScreen, { ...acpScreen, params: { create: '1', preset: 'claude' }, setParams: () => {} }), harness, async (container) => {
      assert.ok((container.textContent ?? '').includes('Quick Presets') && (container.textContent ?? '').includes('npm i -g @agentclientprotocol/claude-agent-acp'))
      assert.ok([...container.querySelectorAll<HTMLInputElement>('input')].some((i) => i.value === 'claude-agent-acp'))
      const presetBar = container.querySelector('.acp-preset-bar')!
      assert.ok(presetBar !== null)
      await actClick(btnByText(presetBar, 'Codex', true))
      assert.ok((container.textContent ?? '').includes('npm i -g @agentclientprotocol/codex-acp'))
      const vals = [...container.querySelectorAll<HTMLInputElement>('input')].map((i) => i.value)
      assert.ok(vals.includes('codex-acp') && vals.includes('NO_BROWSER'))
    })
  })

  test('AcpComposerStatus & AcpProviderDetailSection: Quiet Surface pill, tones, Popover without drawer, and acp provider section', async () => {
    assert.deepEqual(resolveEffectiveAcpModel('tier/coding', [{ id: 'coding', model: 'acp/codex/o3' }]), { agentId: 'codex', modelId: 'o3', canonicalModel: 'acp/codex/o3' })
    assert.equal(resolveEffectiveAcpModel('openai/gpt-4o', []), null)
    for (const [n, exp] of [[0, '0'], [850, '850'], [24_500, '24.5k'], [200_000, '200k'], [1_000_000, '1M'], [1_500_000, '1.5M']] as const) assert.equal(formatAcpContextTokens(n), exp)
    for (const [pct, tone] of [[70, 'default'], [70.1, 'warn'], [90, 'warn'], [90.1, 'err']] as const) assert.equal(toneForAcpContextPercent(pct), tone)

    assert.deepEqual(resolveAcpContextPillDisplay({ used: 23_000, size: 1_000_000 }, 'mounted', 'MCP 未连通'), { text: '2.3%/1M', tone: 'default', isOccupancy: true, showMcpWarningDot: false, percent: 2.3, usedLabel: '23k', windowLabel: '1M' })
    assert.equal(resolveAcpContextPillDisplay({ used: 0, size: 1_000_000 }, 'mounted', 'MCP 未连通')?.text, '0.0%/1M')
    assert.equal(resolveAcpContextPillDisplay({ used: 24_500 }, 'mounted', 'MCP 未连通')?.text, '24.5k')
    assert.equal(resolveAcpContextPillDisplay(null, 'mounted', 'MCP 未连通'), null)
    assert.equal(resolveAcpContextPillDisplay(null, 'unsupported', 'MCP 未连通'), null)
    assert.equal(resolveAcpContextOccupancy(null, null, { agentId: 'codex', agentName: 'Codex', nodeId: 'local', cwd: '/repo', mcpStatus: 'mounted', contextUsed: 23_000, contextSize: 1_000_000, updatedAt: 1 })?.used, 23_000)

    // Hides on LLM & healthy silent ACP models
    await withMountedUi(React.createElement(AcpComposerStatus, { effectiveModel: 'openai/gpt-4o' }), createAcpUiHarness({ locale: 'zh-CN', models: CODEX_TIER_MODELS }), (c) => {
      assert.ok(c.querySelector('.acp-context-trigger') === null); assert.equal(c.textContent, '')
    })
    for (const mcpStatus of ['mounted', 'unsupported'] as const) {
      await withMountedUi(
        React.createElement(AcpComposerStatus, { conversation: { id: 9, model: 'tier/coding' } as never, effectiveModel: 'tier/coding' }),
        createAcpUiHarness({ locale: 'zh-CN', conversationId: 9, models: CODEX_TIER_MODELS, sessionDocs: { [`9:${ACP_RUNTIME_SESSION_DOC}`]: makeRuntimeDoc({ mcpStatus }) } }),
        (c) => { assert.ok(c.querySelector('.acp-context-trigger') === null); assert.equal(c.textContent, '') },
      )
    }

    // The occupancy reading is always textual; only the capacity tone classes change.
    for (const tc of [
      { contextUsed: 23_000, contextSize: 1_000_000, expectedText: '2.3%/1M' },
      { contextUsed: 750_000, contextSize: 1_000_000, expectedText: '75.0%/1M', expectedClass: 'helmx-toolbar-pill--warn' },
      { contextUsed: 950_000, contextSize: 1_000_000, expectedText: '95.0%/1M', expectedClass: 'helmx-toolbar-pill--err' },
      { contextUsed: 24_500, expectedText: '24.5k' },
    ]) {
      await withMountedUi(
        React.createElement(AcpComposerStatus, { conversation: { id: 10, model: 'tier/coding' } as never, effectiveModel: 'tier/coding', inlinePopover: true }),
        createAcpUiHarness({ locale: 'zh-CN', conversationId: 10, models: CODEX_TIER_MODELS, sessionDocs: { [`10:${ACP_RUNTIME_SESSION_DOC}`]: makeRuntimeDoc({ nodeId: 'gpu-1', contextUsed: tc.contextUsed, ...(tc.contextSize !== undefined ? { contextSize: tc.contextSize } : {}) }) } }),
        (c) => {
          const trigger = c.querySelector<HTMLButtonElement>('.acp-context-trigger')!
          assert.ok(trigger !== null && trigger.classList.contains('helmx-toolbar-pill'))
          if (tc.expectedClass) assert.ok(trigger.classList.contains(tc.expectedClass))
          else assert.equal(trigger.classList.contains('helmx-toolbar-pill--warn') || trigger.classList.contains('helmx-toolbar-pill--err'), false)
          assert.equal(trigger.textContent?.trim(), tc.expectedText)
          assert.ok(trigger.querySelector('svg') === null && trigger.querySelector('[data-acp-mcp-warn-dot]') === null)
          assert.ok((trigger.getAttribute('aria-label') ?? '').startsWith(`ACP 上下文 ${tc.expectedText} · Codex · 热保活`))
          assert.equal(trigger.getAttribute('title'), trigger.getAttribute('aria-label'))
        },
      )
    }

    // No occupancy + hub_url_missing warning pill + Popover
    await withMountedUi(
      React.createElement(AcpComposerStatus, { conversation: { id: 11, model: 'acp/codex/o3' } as never, effectiveModel: 'acp/codex/o3', inlinePopover: true }),
      createAcpUiHarness({ locale: 'zh-CN', conversationId: 11, sessionDocs: { [`11:${ACP_RUNTIME_SESSION_DOC}`]: makeRuntimeDoc({ agentName: 'Codex Remote', nodeId: 'remote-1', cwd: '/srv/remote', processState: 'standby', mcpStatus: 'hub_url_missing' }) } }),
      async (c) => {
        const trigger = c.querySelector<HTMLButtonElement>('.acp-context-trigger')!
        assert.ok(trigger.classList.contains('helmx-toolbar-pill--warn') && trigger.textContent?.trim() === 'MCP 未连通')
        await actClick(trigger)
        for (const s of ['未上报', '远端未配置 Hub URL', 'remote-1', '/srv/remote']) assert.ok((c.textContent ?? '').includes(s))
      },
    )

    // Occupancy from lastBinding + hub_url_missing dot + Popover details + ZERO drawer button
    const lastTurn = {
      turnId: 'acp_turn_pop_1', taskId: 55, attempt: 1, agentId: 'agy', agentName: 'Antigravity CLI', model: 'acp/agy/gemini-3-pro',
      upstreamModelId: 'gemini-3-pro', nodeId: 'gpu-2', cwd: '/srv/project', status: 'completed',
      toolSteps: [{ callId: 'tc_p1', toolName: 'grep_search', status: 'done', input: { query: 'usage_update' }, resultText: '3 matches', afterContentIndex: 0 }],
      usage: { inputTokens: 1200, cacheReadTokens: 400, outputTokens: 340, thoughtTokens: 120, totalTokens: 1940 },
      contextUsed: 24_500, contextSize: 1_000_000, mcpStatus: 'hub_url_missing', assistantTimestamp: 1700000010000, startedAt: 1700000000000, updatedAt: 1700000010000, finishedAt: 1700000010000,
    }
    await withMountedUi(
      React.createElement(AcpComposerStatus, { conversation: { id: 13, model: 'acp/agy/gemini-3-pro' } as never, effectiveModel: 'acp/agy/gemini-3-pro', inlinePopover: true }),
      createAcpUiHarness({ locale: 'zh-CN', conversationId: 13, sessionDocs: { [`13:${ACP_TURNS_SESSION_DOC}`]: { turns: [lastTurn], lastBinding: { agentId: 'agy', agentName: 'Antigravity CLI', nodeId: 'gpu-2', cwd: '/srv/project', mcpStatus: 'hub_url_missing', contextUsed: 24_500, contextSize: 1_000_000, updatedAt: 1700000010000 } } } }),
      async (c) => {
        const trigger = c.querySelector<HTMLButtonElement>('.acp-context-trigger')!
        assert.equal(trigger.textContent?.trim(), '2.5%/1M')
        assert.ok(trigger.querySelector('[data-acp-mcp-warn-dot="true"]') !== null)
        await actClick(trigger)
        const popText = c.textContent ?? ''
        for (const s of ['24.5k / 1M (2.5%)', 'usage_update', '1.2k', '400', '340', '120', 'Antigravity CLI', '待启动', '远端未配置 Hub URL', 'gpu-2', '/srv/project']) assert.ok(popText.includes(s), `missing ${s}`)
        assert.equal([...c.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('查看执行轨迹') || (b.textContent ?? '').includes('Inspect execution')), false)
      },
    )

    // AcpProviderDetailSection
    const provHarness = createAcpUiHarness({
      locale: 'zh-CN',
      docs: makeAcpDocs([
        makeAcpAgent({ id: 'claude', name: 'Claude Code', command: 'claude-agent-acp', args: [], selectedModels: [{ id: 'sonnet' }, { id: 'opus' }] }),
        makeAcpAgent({ id: 'disabled-one', name: 'Disabled Agent', enabled: false, command: 'noop', args: [] }),
      ], { claude: { active: 0, idle: 1 } }),
    })
    await withMountedUi(React.createElement(AcpProviderDetailSection, { providerId: 'openai', isDynamic: false, isNew: false }), provHarness, (c) => { assert.equal(c.textContent, '') })
    await withMountedUi(React.createElement(AcpProviderDetailSection, { providerId: 'acp', pluginId: ACP_PLUGIN_ID, isDynamic: true, isNew: false }), provHarness, async (c) => {
      const text = c.textContent ?? ''
      assert.ok(text.includes('Claude Code') && text.includes('2 个模型') && text.includes('1 热保活') && !text.includes('Disabled Agent'))
      await actClick(btnByText(c, '管理 ACP 代理'))
      assert.deepEqual(provHarness.openScreenCalls, ['screen:builtin:acp/acp'])
    })
  })

  test('ACP turn parsers preserve strict/lenient rules, unknown-field ignoring, raw strings, and numeric bounds', () => {
    const turn = parseAcpTurnTrace({
      turnId: 't1', taskId: 7, agentId: 'codex', model: 'acp/codex/o3', status: 'completed',
      toolSteps: [{ callId: 'tc_a', toolName: 'read', status: 'done' }, { callId: 'tc_b', toolName: 'bash', status: 'running' }],
      usage: { inputTokens: 0, outputTokens: 5, cacheReadTokens: 0, thoughtTokens: Number.NaN, totalTokens: 5 },
      contextUsed: 0, contextSize: 0, unknownKey: 123,
    })!
    assert.deepEqual([turn.agentName, turn.nodeId, turn.mcpStatus, turn.toolStepCount, turn.contextUsed, turn.contextSize], ['codex', 'local', 'unsupported', 2, 0, undefined])
    assert.deepEqual(turn.usage, { inputTokens: 0, outputTokens: 5, cacheReadTokens: 0, totalTokens: 5 })

    const turnsDoc = parseAcpTurnsDoc({
      turns: [{ turnId: 't1', taskId: 1, agentId: 'codex', model: 'acp/codex/o3', status: 'running' }, { turnId: '', taskId: 2, agentId: 'codex', model: 'acp/codex/o3', status: 'running' }],
      lastBinding: { agentId: 'codex', mcpStatus: 'mounted', contextUsed: -1, contextSize: 1.5 },
    })!
    assert.equal(turnsDoc.turns.length, 1)
    assert.deepEqual(turnsDoc.lastBinding, { agentId: 'codex', agentName: 'codex', nodeId: 'local', cwd: '', mcpStatus: 'mounted', updatedAt: 0 })

    assert.equal(parseAcpRuntimeDoc({ agentId: 'codex', mcpStatus: 'mounted', processState: 'invalid' }), null)
    assert.deepEqual(
      parseAcpRuntimeDoc({ agentId: 'codex', mcpStatus: 'hub_url_missing', processState: 'warm', contextUsed: 42, contextSize: 200_000, activeTurn: { invalid: true }, updatedAt: 99 }),
      { agentId: 'codex', agentName: 'codex', nodeId: 'local', cwd: '', mcpStatus: 'hub_url_missing', processState: 'warm', contextUsed: 42, contextSize: 200_000, activeTurn: null, updatedAt: 99 },
    )
  })

  test('locked inline-suffixed models strip bogus thinking badges & hide default thinking dropdown, while aggregated family models preserve effortModelIds & defaultEffort', async () => {
    for (const [id, exp] of [['claude-sonnet-5-5-medium', true], ['claude-sonnet-5-5-high', true], ['gemini-4-hydrogen-high', true], ['gemini-4-hydrogen-XHIGH', true], ['claude-sonnet-5-5', false], ['-high', false], ['   -low', false], ['high', false]] as const) {
      assert.equal(hasInlineModelEffort(id), exp)
    }

    const ALL = ['low', 'medium', 'high', 'xhigh']
    const stale = (id: string, displayName = id) => ({ id, displayName, thinkingOptionId: 'thought_level', supportedThinkingValues: ALL })
    const parsedModels = parseModelOptions([
      { ...stale('claude-sonnet-5-5-medium'), defaultEffort: 'medium' },
      stale('claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'),
      { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', supportedThinkingValues: ['medium', 'high'], effortModelIds: { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high', ' ': 'ignored' }, defaultEffort: 'HIGH' },
    ])
    assert.equal(parsedModels.length, 3)
    assert.deepEqual([parsedModels[0]!.supportedThinkingValues, parsedModels[0]!.thinkingOptionId, parsedModels[0]!.defaultEffort], [undefined, undefined, undefined])
    assert.deepEqual([parsedModels[1]!.supportedThinkingValues, parsedModels[1]!.thinkingOptionId], [undefined, undefined])
    assert.deepEqual([parsedModels[2]!.supportedThinkingValues, parsedModels[2]!.effortModelIds, parsedModels[2]!.defaultEffort], [['medium', 'high'], { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' }, 'high'])

    const staleAgentsDoc = {
      version: 1,
      agents: [makeAcpAgent({
        selectedModels: [stale('gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'), stale('claude-sonnet-5-5-medium')],
        defaultModelId: 'gemini-4-hydrogen-high', defaultThinkingLevel: 'high',
        lastProbe: { at: 1700000000000, nodeId: 'local', ok: true, availableModels: [stale('claude-sonnet-5-5-medium'), stale('claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'), stale('gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)')] },
      })],
    }
    const parsedAgents = parseAgentsDoc(staleAgentsDoc)
    assert.equal(parsedAgents[0]!.selectedModels[0]!.supportedThinkingValues, undefined)
    assert.equal(parsedAgents[0]!.lastProbe?.availableModels?.[0]?.supportedThinkingValues, undefined)
    const draftFromStale = agentToDraft(parsedAgents[0]!)
    assert.equal(draftFromStale.defaultThinkingLevel, '')
    const staleBuilt = buildSavePayloadFromDraft({ ...draftFromStale, defaultThinkingLevel: 'high' })
    assert.equal(staleBuilt.ok, true)
    if (staleBuilt.ok) assert.equal(staleBuilt.payload['defaultThinkingLevel'], undefined)

    // agentToDraft prefers freshly probed per-model capabilities over stale selectedModels metadata
    const refreshedDraft = agentToDraft(makeAcpAgent({
      selectedModels: [stale('claude-opus-5-5', 'Claude Opus 5.5'), stale('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'), { id: 'manual-custom-model' }],
      defaultModelId: 'claude-opus-5-5', defaultThinkingLevel: 'xhigh',
      lastProbe: {
        at: 1700000000001, nodeId: 'local', ok: true,
        availableModels: [
          { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
          { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
        ],
      },
    }))
    assert.deepEqual(
      refreshedDraft.candidateModels.map(({ id, supportedThinkingValues, defaultEffort }) => ({ id, supportedThinkingValues, defaultEffort })),
      [
        { id: 'claude-opus-5-5', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'gemini-pro-orchestrator-neon', supportedThinkingValues: undefined, defaultEffort: undefined },
        { id: 'manual-custom-model', supportedThinkingValues: undefined, defaultEffort: undefined },
      ],
    )
    assert.equal(refreshedDraft.defaultThinkingLevel, '')

    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      docs: { [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: staleAgentsDoc, [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: { byAgent: {} } },
      onAction: async (actionId) => actionId === 'probe' ? {
        ok: true, nodeId: 'local', agentVersion: '2.0.0', resumable: true, loadable: false, supportsImages: true, diagnostics: [],
        availableModels: [{ id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', supportedThinkingValues: ['medium', 'high'], effortModelIds: { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' }, defaultEffort: 'high' }],
      } : actionId === 'save' ? { agent: { id: 'agy' }, parkedProcesses: 0 } : {},
    })

    await withMountedUi(React.createElement(AcpAgentsScreen, { ...acpScreen, params: { edit: 'agy' }, setParams: () => {} }), harness, async (container) => {
      const readBadges = () => [...container.querySelectorAll('.acp-model-meta')].map((el) => el.textContent?.trim() ?? '').filter(Boolean)
      assert.deepEqual(readBadges(), [])
      const drawerText = container.textContent ?? ''
      assert.ok(!drawerText.includes('low/medium/high/xhigh') && !drawerText.includes('默认思考档位') && !drawerText.includes('claude-sonnet-5-5-medium (claude-sonnet-5-5-medium)') && drawerText.includes('claude-sonnet-5-5-medium'))

      await actClick(btnByText(container, '探测模型'))
      assert.deepEqual(readBadges(), ['medium/high'])

      for (const frag of ['Claude Sonnet 5.5 (claude-sonnet-5-5)', 'Gemini 4 Hydrogen (High)', 'claude-sonnet-5-5-medium']) {
        const row = [...container.querySelectorAll('.acp-model-row')].find((r) => (r.textContent ?? '').includes(frag))
        assert.ok(row !== undefined, `missing model row ${frag}`)
        await actClick(row.querySelector<HTMLButtonElement>('button[role="checkbox"]')!)
      }
      assert.ok((container.textContent ?? '').includes('默认思考档位'))
      await actClick(btnByText(container, '保存', true))

      const savePayload = harness.actionCalls.find((c) => c.actionId === 'save')?.input as {
        defaultModelId?: string; defaultThinkingLevel?: string
        selectedModels: Array<{ id: string; supportedThinkingValues?: string[]; effortModelIds?: Record<string, string>; defaultEffort?: string }>
      }
      assert.deepEqual([savePayload.defaultModelId, savePayload.defaultThinkingLevel, savePayload.selectedModels.length], ['claude-sonnet-5-5', undefined, 1])
      assert.deepEqual([savePayload.selectedModels[0]!.supportedThinkingValues, savePayload.selectedModels[0]!.effortModelIds, savePayload.selectedModels[0]!.defaultEffort], [['medium', 'high'], { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' }, 'high'])
    })
  })
})
