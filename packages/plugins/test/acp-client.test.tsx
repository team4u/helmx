/**
 * Happy-DOM & `@helmx/plugin-build` verification tests for `builtin:acp` Web UI:
 * 1. Standalone client bundle compilation via `buildPluginClientBundleDir` (CSS policy, `:hover` gate, containment);
 * 2. `AcpAgentsScreen` empty state, configured roster rendering, `Park Idle`, Create/Edit `DetailDrawer`,
 *    `Probe Models` -> checkbox model whitelist -> save payload, and write-only `secretEnv` (zero secret echo);
 * 3. `AcpSettingsPanel` summary metrics and screen jump.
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
import {
  PluginClientContext,
  PluginClientHostContext,
  type PluginClientHostPort,
} from '@helmx/plugin-client'
import type {
  NodeInfo,
  PluginClientContext as PluginClientContextType,
} from '@helmx/protocol/browser'
import { registerTerminalCssStub } from './helpers/terminal-test-harness.js'

registerTerminalCssStub()

const { AcpAgentsScreen } = await import('../src/acp/client/screen.tsx')
const { AcpSettingsPanel } = await import('../src/acp/client/settings.tsx')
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
  const sessionDocStateCache = new Map<string, { hasValue: boolean; value?: unknown; deleted: boolean; connected: boolean }>()
  const EMPTY_SESSION_DOC_STATE = Object.freeze({ hasValue: false, deleted: false, connected: true })
  const sessionDocListeners = new Set<() => void>()
  const nodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true, hostname: 'dev-host', platform: 'linux' },
    { id: 'gpu-1', kind: 'byom', online: true, hostname: 'gpu-box', platform: 'linux' },
  ]
  const actionCalls: Array<{ actionId: string; input: unknown }> = []
  const openScreenCalls: string[] = []
  const notifications: Array<{ message: string; tone: string }> = []

  const invokeAction = async (actionId: string, input: unknown): Promise<unknown> => {
    actionCalls.push({ actionId, input })
    if (opts?.onAction) return opts.onAction(actionId, input)
    return { ok: true }
  }

  const readSessionDoc = (docName: string, conversationId?: number): unknown => {
    if (conversationId !== undefined && sessionDocs.has(`${conversationId}:${docName}`)) {
      return sessionDocs.get(`${conversationId}:${docName}`)
    }
    if (conversationId !== undefined && sessionDocs.has(`${ACP_PLUGIN_ID}/${docName}@${conversationId}`)) {
      return sessionDocs.get(`${ACP_PLUGIN_ID}/${docName}@${conversationId}`)
    }
    return sessionDocs.get(docName)
  }

  const ctx: PluginClientContextType = {
    pluginId: ACP_PLUGIN_ID,
    ...(opts?.conversationId !== undefined ? { conversationId: opts.conversationId } : {}),
    callAction: (actionId, input) => invokeAction(actionId, input),
    fetchRoute: async () => new Response('{}', { status: 200 }),
    submitInput: async () => {},
    openScreen: (target) => openScreenCalls.push(target),
    closeScreen: () => {},
    openSplitScreen: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifact: () => {},
    openWorkbench: () => {},
    closeWorkbench: () => {},
    notify: (message, tone = 'info') => notifications.push({ message, tone }),
    getPluginDoc: async (docName) => docs.get(`${ACP_PLUGIN_ID}/${docName}`),
    getPluginSessionDoc: async (docName, convId) => readSessionDoc(docName, convId ?? opts?.conversationId),
    theme: 'light',
    locale,
    translate: (text) => resolveLocalizedText(text, locale),
  }

  const hostPort = {
    getAuthenticated: () => true,
    subscribeAuthenticated: () => () => {},
    getTheme: () => 'light' as const,
    getLocale: () => locale,
    getTranslate: () => ctx.translate,
    subscribePrefs: () => () => {},
    getLoadError: () => undefined,
    subscribeLoadError: () => () => {},
    getConversations: () => [],
    subscribeConversations: () => () => {},
    getConversationSummary: () => undefined,
    subscribeConversationSummary: () => () => {},
    getConversationDetail: () => undefined,
    subscribeConversationDetail: () => () => {},
    getConversationLive: () => undefined,
    subscribeConversationLive: () => () => {},
    getConversationPendingAsks: () => [],
    subscribeConversationPendingAsks: () => () => {},
    loadConversationDetail: () => undefined,
    getPluginsSnapshot: () => ({ plugins: [], screens: [] }),
    subscribePlugins: () => () => {},
    getNodes: () => nodes,
    subscribeNodes: () => () => {},
    listNodeDirs: async () => ({ path: '/workspace', entries: [] }),
    getProfiles: () => [],
    subscribeProfiles: () => () => {},
    getModels: () => opts?.models,
    subscribeModels: () => () => {},
    getPluginDocValue: (docKey: string) => docs.get(docKey),
    hasPluginDoc: (docKey: string) => docs.has(docKey),
    subscribePluginDoc: () => () => {},
    ensurePluginDoc: async (pid: string, name: string) => docs.get(`${pid}/${name}`),
    getPluginSessionDoc: async (_pid: string, name: string, convId: number) => readSessionDoc(name, convId),
    subscribeSessionDoc: (_key: { pluginId: string; docName: string; conversationId: number }, listener: () => void) => {
      sessionDocListeners.add(listener)
      return () => {
        sessionDocListeners.delete(listener)
      }
    },
    getSessionDocState: (key: { pluginId: string; docName: string; conversationId: number }) => {
      const val = readSessionDoc(key.docName, key.conversationId)
      if (val === undefined) return EMPTY_SESSION_DOC_STATE
      const cacheKey = `${key.conversationId}:${key.docName}`
      const cached = sessionDocStateCache.get(cacheKey)
      if (cached !== undefined && cached.value === val) return cached
      const next = { hasValue: true, value: val, deleted: false, connected: true }
      sessionDocStateCache.set(cacheKey, next)
      return next
    },
    invokePluginAction: (_pid: string, actionId: string, input: unknown) => invokeAction(actionId, input),
    submitConversationInput: async () => {},
    openTarget: (target: string) => openScreenCalls.push(target),
    closeTarget: () => {},
    openAgentStandby: () => {},
    openConversationDrawer: () => {},
    openArtifactPreview: () => {},
    setWorkbenchOpen: () => {},
    setWorkbenchTab: () => {},
    notify: (message: string, tone: 'info' | 'warning' | 'error') => notifications.push({ message, tone }),
    slots: { collectItems: () => [], renderItem: () => null },
    markdown: { view: () => null, codeBlock: () => null, render: () => null },
    artifacts: { getUrl: () => '' },
  } as unknown as PluginClientHostPort

  return {
    ctx,
    hostPort,
    actionCalls,
    openScreenCalls,
    notifications,
    setSessionDoc: (key: string, value: unknown) => {
      if (value === undefined) sessionDocs.delete(key)
      else sessionDocs.set(key, value)
      for (const listener of sessionDocListeners) listener()
    },
    uiStore: new UiStateStore({ localStorage: null, sessionStorage: null }),
  }
}

function mountUi(element: React.ReactElement, harness: ReturnType<typeof createAcpUiHarness>): {
  container: HTMLDivElement
  unmount: () => void
} {
  ensureHappyDom()
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  const screenHostState: ScreenHostState = {
    title: 'ACP Agents',
    actions: null,
    toolbar: null,
    setMeta: () => {},
  } as unknown as ScreenHostState

  act(() => {
    root.render(
      React.createElement(
        UiLocaleProvider,
        { locale: harness.ctx.locale },
        React.createElement(
          UiStateProvider,
          { store: harness.uiStore },
          React.createElement(
            UiScope,
            { scope: 'test' },
            React.createElement(
              UiStateScope,
              { scope: 'test' },
              React.createElement(
                PluginClientHostContext.Provider,
                { value: harness.hostPort },
                React.createElement(
                  PluginClientContext.Provider,
                  { value: harness.ctx },
                  React.createElement(
                    ScreenHostContext.Provider,
                    { value: screenHostState },
                    element,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    )
  })

  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount()
      })
      container.remove()
    },
  }
}

async function withMountedUi<T>(
  element: React.ReactElement,
  harness: ReturnType<typeof createAcpUiHarness>,
  fn: (container: HTMLDivElement) => T | Promise<T>,
): Promise<T> {
  const mounted = mountUi(element, harness)
  try {
    return await fn(mounted.container)
  } finally {
    mounted.unmount()
  }
}

const actClick = (el: HTMLElement) => act(async () => { el.click(); await Promise.resolve() })
const btnByText = (scope: ParentNode, text: string) => {
  const b = [...scope.querySelectorAll('button')].find((el) => (el.textContent ?? '').includes(text))
  assert.ok(b !== undefined, `missing button containing "${text}"`)
  return b
}
const exactBtn = (scope: ParentNode, text: string) => {
  const b = [...scope.querySelectorAll('button')].find((el) => (el.textContent ?? '').trim() === text)
  assert.ok(b !== undefined, `missing button "${text}"`)
  return b
}

function makeAcpAgent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'agy',
    name: 'Antigravity CLI',
    enabled: true,
    defaultNodeId: 'local',
    command: 'agy',
    args: ['acp'],
    env: {},
    secretEnvKeys: [],
    approvalMode: 'auto',
    idleTimeoutSec: 600,
    maxConcurrentSessions: 4,
    selectedModels: [],
    ...overrides,
  }
}

function makeAcpDocs(agents: Record<string, unknown>[], byAgent: Record<string, unknown> = {}) {
  return {
    [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: { version: 1, agents },
    [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: { byAgent },
  }
}

function makeRuntimeDoc(overrides: Record<string, unknown> = {}) {
  return {
    agentId: 'codex',
    agentName: 'Codex',
    nodeId: 'local',
    cwd: '/srv/repo',
    processState: 'warm',
    mcpStatus: 'mounted',
    updatedAt: 1700000001000,
    ...overrides,
  }
}

const CODEX_TIER_MODELS = { models: [], modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true }] }

describe('builtin:acp Web UI & bundle checks', () => {
  afterEach(() => {
    resetHappyDom()
  })

  test('builds standalone plugin client bundle cleanly with @helmx/plugin-build (CSS policy + containment) and verifies dead execution files are removed', async (t) => {
    for (const dead of ['active-tray.tsx', 'turn-trace-slot.tsx', 'execution-slot.tsx', 'execution-drawer.tsx',
      'execution-models.ts']) {
      assert.equal(existsSync(resolve(ACP_CLIENT_DIR, dead)), false, `${dead} must be deleted`)
    }
    const outDir = useTempDir(t, 'acp-client-bundle-')
    const built = await buildPluginClientBundleDir({
      pluginId: ACP_PLUGIN_ID,
      clientRoot: ACP_CLIENT_DIR,
      outDir,
      modules: ['screen.tsx', 'settings.tsx', 'composer-status.tsx', 'provider-detail-section.tsx'],
    })
    assert.equal(Object.keys(built.manifest.modules).length, 4)
  })

  test('renders roster, opens edit drawer, probes models, toggles whitelist, saves without echoing secrets', async () => {
    const harness = createAcpUiHarness({
      docs: makeAcpDocs(
        [
          makeAcpAgent({
            defaultNodeId: 'gpu-1',
            defaultCwd: '/srv/remote-repo',
            secretEnvKeys: ['API_TOKEN'],
            selectedModels: [{ id: 'gemini-3-pro', supportedThinkingValues: ['low', 'high'] }],
            defaultModelId: 'gemini-3-pro',
          }),
        ],
        { agy: { active: 0, idle: 2 } },
      ),
      onAction: async (actionId) => {
        if (actionId === 'probe') {
          return {
            ok: true,
            nodeId: 'local',
            agentVersion: '1.5.26',
            resumable: true,
            loadable: false,
            supportsImages: true,
            availableModels: [
              { id: 'gemini-3-pro', displayName: 'Gemini 3 Pro', supportedThinkingValues: ['low', 'high'] },
              { id: 'claude-sonnet-4', displayName: 'Claude Sonnet 4' },
            ],
            diagnostics: [],
          }
        }
        if (actionId === 'save') return { agent: { id: 'agy' }, parkedProcesses: 0 }
        if (actionId === 'park') return { parkedProcesses: 2, busySkipped: 0 }
        return {}
      },
    })

    await withMountedUi(
      React.createElement(AcpAgentsScreen,
        { screenId: 'acp', params: { edit: 'agy' }, inlineDrawer: true, setParams: () => {} }),
      harness,
      async (container) => {
        const text = container.textContent ?? ''
        for (const s of ['Antigravity CLI', 'acp:agy', '/srv/remote-repo', 'API_TOKEN']) assert.ok(text.includes(s))
        assert.equal(container.querySelectorAll('select').length, 0)

        await actClick(btnByText(container, 'Probe Models'))
        const probeCall = harness.actionCalls.find((c) => c.actionId === 'probe')
        assert.equal((probeCall?.input as Record<string, unknown>)['cwd'], '/srv/remote-repo')
        assert.ok((container.textContent ?? '').includes('Claude Sonnet 4'))

        const checkboxes = [...container.querySelectorAll<HTMLButtonElement>('button[role="checkbox"]')]
        assert.ok(checkboxes.length >= 2)
        await actClick(checkboxes[1]!)

        await actClick(exactBtn(container, 'Save'))
        const saveCall = harness.actionCalls.find((c) => c.actionId === 'save')
        assert.ok(saveCall !== undefined)
        const savedModels = (saveCall.input as { selectedModels: Array<{ id: string }> }).selectedModels
        assert.deepEqual(savedModels.map((m) => m.id), ['gemini-3-pro', 'claude-sonnet-4'])
        assert.equal((saveCall.input as Record<string, unknown>)['secretEnv'], undefined)
        assert.equal((saveCall.input as Record<string, unknown>)['defaultCwd'], '/srv/remote-repo')

        assert.equal(buildSavePayloadFromDraft({ ...createEmptyDraft(), id: 'agy', name: 'AGY', command: 'agy',
          defaultCwd: './rel' }).ok, false)
        const emptyBuilt = buildSavePayloadFromDraft({ ...createEmptyDraft(), id: 'agy', name: 'AGY', command: 'agy',
          defaultCwd: '   ' })
        assert.equal(emptyBuilt.ok, true)
        if (emptyBuilt.ok) assert.equal(emptyBuilt.payload['defaultCwd'], undefined)
      },
    )
  })

  test('renders AcpSettingsPanel metrics and navigates to ACP Agents screen', async () => {
    const harness = createAcpUiHarness({
      docs: makeAcpDocs(
        [makeAcpAgent({ name: 'Antigravity', defaultNodeId: 'gpu-1', defaultCwd: '/srv/remote-repo',
          selectedModels: [{ id: 'gemini-3-pro' }] })],
        { agy: { active: 1, idle: 3 } },
      ),
    })
    await withMountedUi(React.createElement(AcpSettingsPanel), harness, async (container) => {
      const text = container.textContent ?? ''
      assert.ok(text.includes('ACP Agents') && text.includes('Manage ACP Agents'))
      await actClick(btnByText(container, 'Manage ACP Agents'))
      assert.deepEqual(harness.openScreenCalls, ['screen:builtin:acp/acp'])
    })
  })

  test('quick presets: EmptyState offers Claude Code & Codex shortcuts, drawer prefill preserves node/cwd and skips blank secret keys', async () => {
    assert.equal(allocateUniqueAgentId('claude', []), 'claude')
    assert.equal(allocateUniqueAgentId('claude', ['claude']), 'claude-2')
    assert.equal(allocateUniqueAgentId('claude', ['claude', 'claude-2']), 'claude-3')

    const claudePreset = findAcpAgentPreset('claude')!
    const codexPreset = findAcpAgentPreset('codex')!
    const grokPreset = findAcpAgentPreset('grok')!
    assert.equal(claudePreset.command, 'claude-agent-acp')
    assert.equal(codexPreset.command, 'codex-acp')
    assert.equal(grokPreset.command, 'grok')
    assert.equal(grokPreset.argsText, 'agent stdio')
    assert.deepEqual(codexPreset.envRows, [{ key: 'NO_BROWSER', value: '1' }])
    assert.equal(ACP_AGENT_PRESETS.length, 4)

    const applied = applyPresetToDraft({ ...createEmptyDraft(), defaultNodeId: 'gpu-1', defaultCwd: '/srv/work' },
      codexPreset, ['codex'])
    assert.equal(applied.id, 'codex-2')
    assert.equal(applied.defaultNodeId, 'gpu-1')
    assert.equal(applied.defaultCwd, '/srv/work')
    assert.equal(applied.command, 'codex-acp')
    assert.deepEqual(applied.secretWriteRows, [])
    const built = buildSavePayloadFromDraft(applied)
    assert.equal(built.ok, true)
    if (built.ok) {
      assert.equal(built.payload['secretEnv'], undefined)
      assert.deepEqual(built.payload['env'], { NO_BROWSER: '1' })
    }

    let paramsState: Record<string, string> = {}
    const harness = createAcpUiHarness({ docs: makeAcpDocs([]) })
    await withMountedUi(
      React.createElement(AcpAgentsScreen, {
        screenId: 'acp',
        params: paramsState,
        inlineDrawer: true,
        setParams: (patch: Record<string, string | undefined>) => {
          const next = { ...paramsState }
          for (const [k, v] of Object.entries(patch)) {
            if (v === undefined) delete next[k]
            else next[k] = v
          }
          paramsState = next
        },
      }),
      harness,
      async (container) => {
        const claudeEmptyBtn = exactBtn(container, 'Claude Code')
        assert.ok(exactBtn(container, 'Codex') !== undefined)
        await actClick(claudeEmptyBtn)
        assert.deepEqual(paramsState, { create: '1', preset: 'claude' })
      },
    )

    await withMountedUi(
      React.createElement(AcpAgentsScreen,
        { screenId: 'acp', params: { create: '1', preset: 'claude' }, inlineDrawer: true, setParams: () => {} }),
      harness,
      async (container) => {
        const text = container.textContent ?? ''
        assert.ok(text.includes('Quick Presets') && text.includes('npm i -g @agentclientprotocol/claude-agent-acp'))
        assert.ok([...container.querySelectorAll<HTMLInputElement>('input')].some((i) =>
          i.value === 'claude-agent-acp'))

        const presetBar = container.querySelector('.acp-preset-bar')
        assert.ok(presetBar !== null)
        await actClick(exactBtn(presetBar, 'Codex'))
        assert.ok((container.textContent ?? '').includes('npm i -g @agentclientprotocol/codex-acp'))
        const afterInputs = [...container.querySelectorAll<HTMLInputElement>('input')]
        assert.ok(afterInputs.some((i) => i.value === 'codex-acp'))
        assert.ok(afterInputs.some((i) => i.value === 'NO_BROWSER'))
      },
    )
  })

  test('AcpComposerStatus (COMPOSER_STATUS_SLOT): Quiet Surface occupancy pill, tones, null when silent & healthy, hub_url_missing warning, and Popover with zero drawer', async () => {
    assert.deepEqual(resolveEffectiveAcpModel('tier/coding', [{ id: 'coding', model: 'acp/codex/o3' }]), {
      agentId: 'codex',
      modelId: 'o3',
      canonicalModel: 'acp/codex/o3',
    })
    assert.equal(resolveEffectiveAcpModel('openai/gpt-4o', []), null)

    for (const [n, expected] of [[0, '0'], [850, '850'], [24_500, '24.5k'], [200_000, '200k'], [1_000_000, '1M'],
      [1_500_000, '1.5M']] as const) {
      assert.equal(formatAcpContextTokens(n), expected)
    }
    for (const [pct, tone] of [[70, 'default'], [70.1, 'warn'], [90, 'warn'], [90.1, 'err']] as const) {
      assert.equal(toneForAcpContextPercent(pct), tone)
    }
    assert.deepEqual(resolveAcpContextPillDisplay({ used: 23_000, size: 1_000_000 }, 'mounted', 'MCP 未连通'), {
      text: '2.3%/1M',
      tone: 'default',
      isOccupancy: true,
      showMcpWarningDot: false,
      percent: 2.3,
      usedLabel: '23k',
      windowLabel: '1M',
    })
    assert.equal(resolveAcpContextPillDisplay({ used: 0, size: 1_000_000 }, 'mounted', 'MCP 未连通')?.text, '0.0%/1M')
    assert.equal(resolveAcpContextPillDisplay({ used: 24_500 }, 'mounted', 'MCP 未连通')?.text, '24.5k')
    assert.equal(resolveAcpContextPillDisplay(null, 'mounted', 'MCP 未连通'), null)
    assert.equal(resolveAcpContextPillDisplay(null, 'unsupported', 'MCP 未连通'), null)
    assert.equal(
      resolveAcpContextOccupancy(null, null,
        { agentId: 'codex', agentName: 'Codex', nodeId: 'local', cwd: '/repo', mcpStatus: 'mounted',
          contextUsed: 23_000, contextSize: 1_000_000, updatedAt: 1 })?.used,
      23_000,
    )

    // 1) Hides on LLM models
    await withMountedUi(
      React.createElement(AcpComposerStatus, { effectiveModel: 'openai/gpt-4o' }),
      createAcpUiHarness({ locale: 'zh-CN', models: CODEX_TIER_MODELS }),
      (container) => {
        assert.ok(container.querySelector('.acp-context-trigger') === null)
        assert.equal(container.textContent, '')
      },
    )

    // 2) Returns null (zero noise!) on ACP models when no occupancy reported AND mcpStatus is healthy
    for (const mcpStatus of ['mounted', 'unsupported'] as const) {
      await withMountedUi(
        React.createElement(AcpComposerStatus,
          { conversation: { id: 9, model: 'tier/coding' } as never, effectiveModel: 'tier/coding' }),
        createAcpUiHarness({
          locale: 'zh-CN',
          conversationId: 9,
          models: CODEX_TIER_MODELS,
          sessionDocs: { [`9:${ACP_RUNTIME_SESSION_DOC}`]: makeRuntimeDoc({ mcpStatus }) },
        }),
        (container) => {
          assert.ok(container.querySelector('.acp-context-trigger') === null)
          assert.equal(container.textContent, '')
        },
      )
    }

    // 3) Renders Quiet Surface 2.3%/1M pill, >70% warn / >90% err tones, and 24.5k without window
    for (const tc of [
      { contextUsed: 23_000, contextSize: 1_000_000, expectedText: '2.3%/1M' },
      { contextUsed: 750_000, contextSize: 1_000_000, expectedText: '75.0%/1M', expectedClass: 'helmx-toolbar-pill--warn' },
      { contextUsed: 950_000, contextSize: 1_000_000, expectedText: '95.0%/1M', expectedClass: 'helmx-toolbar-pill--err' },
      { contextUsed: 24_500, expectedText: '24.5k' },
    ]) {
      await withMountedUi(
        React.createElement(AcpComposerStatus,
          { conversation: { id: 10, model: 'tier/coding' } as never, effectiveModel: 'tier/coding',
            inlinePopover: true }),
        createAcpUiHarness({
          locale: 'zh-CN',
          conversationId: 10,
          models: CODEX_TIER_MODELS,
          sessionDocs: {
            [`10:${ACP_RUNTIME_SESSION_DOC}`]: makeRuntimeDoc({
              nodeId: 'gpu-1',
              contextUsed: tc.contextUsed,
              ...(tc.contextSize !== undefined ? { contextSize: tc.contextSize } : {}),
            }),
          },
        }),
        (container) => {
          const trigger = container.querySelector<HTMLButtonElement>('.acp-context-trigger')
          assert.ok(trigger !== null && trigger.classList.contains('helmx-toolbar-pill'))
          if (tc.expectedClass) assert.ok(trigger.classList.contains(tc.expectedClass), `expected ${tc.expectedClass}`)
          else assert.equal(trigger.classList.contains('helmx-toolbar-pill--warn') ||
            trigger.classList.contains('helmx-toolbar-pill--err'), false)
          assert.equal(trigger.textContent?.trim(), tc.expectedText)
          assert.ok(trigger.querySelector('svg') === null, 'pill must not render cpu icon')
          assert.ok(trigger.querySelector('[data-acp-mcp-warn-dot]') === null)
        },
      )
    }

    // 4) No occupancy + hub_url_missing renders compact warning pill and opens Popover showing 未上报
    await withMountedUi(
      React.createElement(AcpComposerStatus,
        { conversation: { id: 11, model: 'acp/codex/o3' } as never, effectiveModel: 'acp/codex/o3',
          inlinePopover: true }),
      createAcpUiHarness({
        locale: 'zh-CN',
        conversationId: 11,
        sessionDocs: {
          [`11:${ACP_RUNTIME_SESSION_DOC}`]: makeRuntimeDoc({
            agentName: 'Codex Remote',
            nodeId: 'remote-1',
            cwd: '/srv/remote',
            processState: 'standby',
            mcpStatus: 'hub_url_missing',
          }),
        },
      }),
      async (container) => {
        const trigger = container.querySelector<HTMLButtonElement>('.acp-context-trigger')!
        assert.ok(trigger.classList.contains('helmx-toolbar-pill--warn'))
        assert.equal(trigger.textContent?.trim(), 'MCP 未连通')
        await actClick(trigger)
        const popText = container.textContent ?? ''
        for (const s of ['未上报', '远端未配置 Hub URL', 'remote-1', '/srv/remote']) assert.ok(popText.includes(s))
      },
    )

    // 5) Occupancy from lastBinding + hub_url_missing warning dot + Popover details & ZERO execution drawer
    const lastTurn = {
      turnId: 'acp_turn_pop_1',
      taskId: 55,
      attempt: 1,
      agentId: 'agy',
      agentName: 'Antigravity CLI',
      model: 'acp/agy/gemini-3-pro',
      upstreamModelId: 'gemini-3-pro',
      nodeId: 'gpu-2',
      cwd: '/srv/project',
      status: 'completed',
      toolSteps: [{ callId: 'tc_p1', toolName: 'grep_search', status: 'done', input: { query: 'usage_update' },
        resultText: '3 matches', afterContentIndex: 0 }],
      usage: { inputTokens: 1200, cacheReadTokens: 400, outputTokens: 340, thoughtTokens: 120, totalTokens: 1940 },
      contextUsed: 24_500,
      contextSize: 1_000_000,
      mcpStatus: 'hub_url_missing',
      assistantTimestamp: 1700000010000,
      startedAt: 1700000000000,
      updatedAt: 1700000010000,
      finishedAt: 1700000010000,
    }
    await withMountedUi(
      React.createElement(AcpComposerStatus,
        { conversation: { id: 13, model: 'acp/agy/gemini-3-pro' } as never, effectiveModel: 'acp/agy/gemini-3-pro',
          inlinePopover: true }),
      createAcpUiHarness({
        locale: 'zh-CN',
        conversationId: 13,
        sessionDocs: {
          [`13:${ACP_TURNS_SESSION_DOC}`]: {
            turns: [lastTurn],
            lastBinding: { agentId: 'agy', agentName: 'Antigravity CLI', nodeId: 'gpu-2', cwd: '/srv/project',
              mcpStatus: 'hub_url_missing', contextUsed: 24_500, contextSize: 1_000_000, updatedAt: 1700000010000 },
          },
        },
      }),
      async (container) => {
        const trigger = container.querySelector<HTMLButtonElement>('.acp-context-trigger')!
        assert.equal(trigger.textContent?.trim(), '2.5%/1M')
        assert.ok(trigger.querySelector('[data-acp-mcp-warn-dot="true"]') !== null,
          'occupancy + hub_url_missing must show subtle warning dot')
        await actClick(trigger)
        const popText = container.textContent ?? ''
        for (const s of ['24.5k / 1M (2.5%)', 'usage_update', '1.2k', '400', '340', '120', 'Antigravity CLI', '待启动',
          '远端未配置 Hub URL', 'gpu-2', '/srv/project']) {
          assert.ok(popText.includes(s), `missing ${s}`)
        }
        assert.equal(
          [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('查看执行轨迹') ||
            (b.textContent ?? '').includes('Inspect execution')),
          undefined,
          'AcpComposerStatus must NOT render an execution drawer button in chat',
        )
      },
    )
  })

  test('AcpProviderDetailSection (MODEL_PROVIDER_DETAIL_SECTION_SLOT): renders only for acp provider and navigates to screen', async () => {
    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      docs: makeAcpDocs(
        [
          makeAcpAgent({ id: 'claude', name: 'Claude Code', command: 'claude-agent-acp', args: [],
            selectedModels: [{ id: 'sonnet' }, { id: 'opus' }] }),
          makeAcpAgent({ id: 'disabled-one', name: 'Disabled Agent', enabled: false, command: 'noop', args: [] }),
        ],
        { claude: { active: 0, idle: 1 } },
      ),
    })

    await withMountedUi(
      React.createElement(AcpProviderDetailSection, { providerId: 'openai', isDynamic: false, isNew: false }),
      harness,
      (container) => { assert.equal(container.textContent, '') },
    )

    await withMountedUi(
      React.createElement(AcpProviderDetailSection,
        { providerId: 'acp', pluginId: ACP_PLUGIN_ID, isDynamic: true, isNew: false }),
      harness,
      async (container) => {
        const text = container.textContent ?? ''
        assert.ok(text.includes('Claude Code') && text.includes('2 个模型') && text.includes('1 热保活') &&
          !text.includes('Disabled Agent'))
        await actClick(btnByText(container, '管理 ACP 代理'))
        assert.deepEqual(harness.openScreenCalls, ['screen:builtin:acp/acp'])
      },
    )
  })

  test('ACP turn parsers preserve strict/lenient rules, unknown-field ignoring, raw strings, and numeric bounds', () => {
    const turn = parseAcpTurnTrace({
      turnId: 't1',
      taskId: 7,
      agentId: 'codex',
      model: 'acp/codex/o3',
      status: 'completed',
      toolSteps: [{ callId: 'tc_a', toolName: 'read', status: 'done' },
        { callId: 'tc_b', toolName: 'bash', status: 'running' }],
      usage: { inputTokens: 0, outputTokens: 5, cacheReadTokens: 0, thoughtTokens: Number.NaN, totalTokens: 5 },
      contextUsed: 0,
      contextSize: 0,
      unknownKey: 123,
    })
    assert.ok(turn !== undefined)
    assert.equal(turn.agentName, 'codex')
    assert.equal(turn.nodeId, 'local')
    assert.equal(turn.mcpStatus, 'unsupported')
    assert.equal(turn.toolStepCount, 2)
    assert.deepEqual(turn.usage, { inputTokens: 0, outputTokens: 5, cacheReadTokens: 0, totalTokens: 5 })
    assert.equal(turn.contextUsed, 0)
    assert.equal(turn.contextSize, undefined)

    const turnsDoc = parseAcpTurnsDoc({
      turns: [
        { turnId: 't1', taskId: 1, agentId: 'codex', model: 'acp/codex/o3', status: 'running' },
        { turnId: '', taskId: 2, agentId: 'codex', model: 'acp/codex/o3', status: 'running' },
      ],
      lastBinding: { agentId: 'codex', mcpStatus: 'mounted', contextUsed: -1, contextSize: 1.5 },
    })
    assert.ok(turnsDoc !== null)
    assert.equal(turnsDoc.turns.length, 1)
    assert.deepEqual(turnsDoc.lastBinding,
      { agentId: 'codex', agentName: 'codex', nodeId: 'local', cwd: '', mcpStatus: 'mounted', updatedAt: 0 })

    assert.equal(parseAcpRuntimeDoc({ agentId: 'codex', mcpStatus: 'mounted', processState: 'invalid' }), null)
    assert.deepEqual(
      parseAcpRuntimeDoc({ agentId: 'codex', mcpStatus: 'hub_url_missing', processState: 'warm', contextUsed: 42,
        contextSize: 200_000, activeTurn: { invalid: true }, updatedAt: 99 }),
      { agentId: 'codex', agentName: 'codex', nodeId: 'local', cwd: '', mcpStatus: 'hub_url_missing',
        processState: 'warm', contextUsed: 42, contextSize: 200_000, activeTurn: null, updatedAt: 99 },
    )
  })

  test('locked inline-suffixed models strip bogus thinking badges & hide default thinking dropdown, while aggregated family models preserve effortModelIds & defaultEffort', async () => {
    for (const [id, expected] of [
      ['claude-sonnet-5-5-medium', true], ['claude-sonnet-5-5-high', true],
      ['gemini-4-hydrogen-high', true], ['gemini-4-hydrogen-XHIGH', true],
      ['claude-sonnet-5-5', false], ['-high', false], ['   -low', false], ['high', false],
    ] as const) {
      assert.equal(hasInlineModelEffort(id), expected)
    }

    const ALL_LEVELS = ['low', 'medium', 'high', 'xhigh']
    const staleSuffixed = (id: string, displayName = id) => ({
      id, displayName, thinkingOptionId: 'thought_level', supportedThinkingValues: ALL_LEVELS,
    })

    const parsedModels = parseModelOptions([
      { ...staleSuffixed('claude-sonnet-5-5-medium'), defaultEffort: 'medium' },
      staleSuffixed('claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'),
      {
        id: 'claude-sonnet-5-5',
        displayName: 'Claude Sonnet 5.5',
        supportedThinkingValues: ['medium', 'high'],
        effortModelIds: { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high', ' ': 'ignored' },
        defaultEffort: 'HIGH',
      },
    ])
    assert.equal(parsedModels.length, 3)
    assert.equal(parsedModels[0]!.supportedThinkingValues, undefined)
    assert.equal(parsedModels[0]!.thinkingOptionId, undefined)
    assert.equal(parsedModels[0]!.defaultEffort, undefined)
    assert.equal(parsedModels[1]!.supportedThinkingValues, undefined)
    assert.equal(parsedModels[1]!.thinkingOptionId, undefined)
    assert.deepEqual(parsedModels[2]!.supportedThinkingValues, ['medium', 'high'])
    assert.deepEqual(parsedModels[2]!.effortModelIds,
      { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' })
    assert.equal(parsedModels[2]!.defaultEffort, 'high')

    const staleAgentsDoc = {
      version: 1,
      agents: [
        makeAcpAgent({
          selectedModels: [
            staleSuffixed('gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'),
            staleSuffixed('claude-sonnet-5-5-medium'),
          ],
          defaultModelId: 'gemini-4-hydrogen-high',
          defaultThinkingLevel: 'high',
          lastProbe: {
            at: 1700000000000,
            nodeId: 'local',
            ok: true,
            availableModels: [
              staleSuffixed('claude-sonnet-5-5-medium'),
              staleSuffixed('claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'),
              staleSuffixed('gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'),
            ],
          },
        }),
      ],
    }

    const parsedAgents = parseAgentsDoc(staleAgentsDoc)
    assert.equal(parsedAgents.length, 1)
    assert.equal(parsedAgents[0]!.selectedModels[0]!.supportedThinkingValues, undefined)
    assert.equal(parsedAgents[0]!.lastProbe?.availableModels?.[0]?.supportedThinkingValues, undefined)
    const draftFromStale = agentToDraft(parsedAgents[0]!)
    assert.equal(draftFromStale.defaultThinkingLevel, '')
    const staleBuilt = buildSavePayloadFromDraft({ ...draftFromStale, defaultThinkingLevel: 'high' })
    assert.equal(staleBuilt.ok, true)
    if (staleBuilt.ok) assert.equal(staleBuilt.payload['defaultThinkingLevel'], undefined)

    // agentToDraft prefers freshly probed per-model capabilities over stale selectedModels metadata
    const freshProbeAgent = makeAcpAgent({
      selectedModels: [
        {
          id: 'claude-opus-5-5',
          displayName: 'Claude Opus 5.5',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'gemini-pro-orchestrator-neon',
          displayName: 'Orchestrator (Neon)',
          thinkingOptionId: 'thought_level',
          supportedThinkingValues: ['low', 'medium', 'high', 'xhigh'],
        },
        { id: 'manual-custom-model' },
      ],
      defaultModelId: 'claude-opus-5-5',
      defaultThinkingLevel: 'xhigh',
      lastProbe: {
        at: 1700000000001,
        nodeId: 'local',
        ok: true,
        availableModels: [
          {
            id: 'claude-opus-5-5',
            displayName: 'Claude Opus 5.5',
            thinkingOptionId: 'thought_level',
            supportedThinkingValues: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
          {
            id: 'gemini-pro-orchestrator-neon',
            displayName: 'Orchestrator (Neon)',
          },
        ],
      },
    })
    const refreshedDraft = agentToDraft(freshProbeAgent)
    assert.deepEqual(
      refreshedDraft.candidateModels.map((m) => ({
        id: m.id,
        supportedThinkingValues: m.supportedThinkingValues,
        defaultEffort: m.defaultEffort,
      })),
      [
        { id: 'claude-opus-5-5', supportedThinkingValues: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'gemini-pro-orchestrator-neon', supportedThinkingValues: undefined, defaultEffort: undefined },
        { id: 'manual-custom-model', supportedThinkingValues: undefined, defaultEffort: undefined },
      ],
    )
    assert.equal(refreshedDraft.defaultThinkingLevel, '')

    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      docs: { [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: staleAgentsDoc, [`${ACP_PLUGIN_ID}/${
        ACP_STATUS_DOC}`]: { byAgent: {} } },
      onAction: async (actionId) => {
        if (actionId === 'probe') {
          return {
            ok: true,
            nodeId: 'local',
            agentVersion: '2.0.0',
            resumable: true,
            loadable: false,
            supportsImages: true,
            availableModels: [
              {
                id: 'claude-sonnet-5-5',
                displayName: 'Claude Sonnet 5.5',
                supportedThinkingValues: ['medium', 'high'],
                effortModelIds: { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' },
                defaultEffort: 'high',
              },
            ],
            diagnostics: [],
          }
        }
        return actionId === 'save' ? { agent: { id: 'agy' }, parkedProcesses: 0 } : {}
      },
    })

    await withMountedUi(
      React.createElement(AcpAgentsScreen,
        { screenId: 'acp', params: { edit: 'agy' }, inlineDrawer: true, setParams: () => {} }),
      harness,
      async (container) => {
        const readBadges = () =>
          [...container.querySelectorAll('.acp-model-meta')].map((el) => el.textContent?.trim() ?? '').filter(Boolean)
        assert.deepEqual(readBadges(), [], 'locked inline-suffixed models must render ZERO thinking badges')

        const drawerText = container.textContent ?? ''
        assert.equal(drawerText.includes('low/medium/high/xhigh'), false)
        assert.equal(drawerText.includes('默认思考档位'), false)
        assert.equal(drawerText.includes('claude-sonnet-5-5-medium (claude-sonnet-5-5-medium)'), false)
        assert.ok(drawerText.includes('claude-sonnet-5-5-medium'))

        await actClick(btnByText(container, '探测模型'))
        assert.deepEqual(readBadges(), ['medium/high'])

        const checkboxFor = (frag: string) => {
          const row = [...container.querySelectorAll('.acp-model-row')].find((r) =>
            (r.textContent ?? '').includes(frag))
          assert.ok(row !== undefined, `missing model row containing ${frag}`)
          return row.querySelector<HTMLButtonElement>('button[role="checkbox"]')!
        }
        for (const frag of ['Claude Sonnet 5.5 (claude-sonnet-5-5)', 'Gemini 4 Hydrogen (High)',
          'claude-sonnet-5-5-medium']) {
          await actClick(checkboxFor(frag))
        }

        assert.ok((container.textContent ?? '').includes('默认思考档位'))
        await actClick(exactBtn(container, '保存'))

        const savePayload = harness.actionCalls.find((c) => c.actionId === 'save')?.input as {
          defaultModelId?: string
          defaultThinkingLevel?: string
          selectedModels: Array<{ id: string; supportedThinkingValues?: string[]; effortModelIds?: Record<string,
            string>; defaultEffort?: string }>
        }
        assert.equal(savePayload.defaultModelId, 'claude-sonnet-5-5')
        assert.equal(savePayload.defaultThinkingLevel, undefined)
        assert.equal(savePayload.selectedModels.length, 1)
        assert.deepEqual(savePayload.selectedModels[0]!.supportedThinkingValues, ['medium', 'high'])
        assert.deepEqual(savePayload.selectedModels[0]!.effortModelIds,
          { medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' })
        assert.equal(savePayload.selectedModels[0]!.defaultEffort, 'high')
      },
    )
  })
})
