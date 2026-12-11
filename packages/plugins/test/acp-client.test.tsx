/**
 * Happy-DOM & `@helmx/plugin-build` verification tests for `builtin:acp` Web UI:
 * 1. Standalone client bundle compilation via `buildPluginClientBundleDir` (CSS policy, `:hover` gate, containment);
 * 2. `AcpAgentsScreen` empty state, configured roster rendering, `Park Idle`, Create/Edit `DetailDrawer`,
 *    `Probe Models` -> checkbox model whitelist -> save payload, and write-only `secretEnv` (zero secret echo);
 * 3. `AcpSettingsPanel` summary metrics and screen jump.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, test } from 'vitest'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import { buildPluginClientBundleDir } from '@helmx/plugin-build'
import { cleanupDir, makeTempDir } from './helpers/plugin-test-env.js'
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
const { AcpExecutionInspectSlot } = await import('../src/acp/client/execution-slot.tsx')
const { AcpActiveTray } = await import('../src/acp/client/active-tray.tsx')
const { AcpComposerStatus } = await import('../src/acp/client/composer-status.tsx')
const { AcpTurnTraceSlot } = await import('../src/acp/client/turn-trace-slot.tsx')
const { AcpProviderDetailSection } = await import('../src/acp/client/provider-detail-section.tsx')
const { isAcpExternalExecution } = await import('../src/acp/client/execution-models.ts')
const {
  ACP_RUNTIME_SESSION_DOC,
  ACP_TURNS_SESSION_DOC,
  matchAcpTurnForAssistant,
  resolveEffectiveAcpModel,
} = await import('../src/acp/client/turn-models.ts')
const {
  ACP_AGENTS_DOC,
  ACP_AGENT_PRESETS,
  ACP_PLUGIN_ID,
  ACP_STATUS_DOC,
  allocateUniqueAgentId,
  applyPresetToDraft,
  buildSavePayloadFromDraft,
  createEmptyDraft,
  findAcpAgentPreset,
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

describe('builtin:acp Web UI & bundle checks', () => {
  afterEach(() => {
    resetHappyDom()
  })

  test('builds standalone plugin client bundle cleanly with @helmx/plugin-build (CSS policy + containment)', async () => {
    const outDir = await makeTempDir('acp-client-bundle-')
    try {
      const built = await buildPluginClientBundleDir({
        pluginId: ACP_PLUGIN_ID,
        clientRoot: ACP_CLIENT_DIR,
        outDir,
        modules: [
          'screen.tsx',
          'settings.tsx',
          'execution-slot.tsx',
          'active-tray.tsx',
          'composer-status.tsx',
          'turn-trace-slot.tsx',
          'provider-detail-section.tsx',
        ],
      })
      assert.equal(Object.keys(built.manifest.modules).length, 7)
    } finally {
      await cleanupDir(outDir)
    }
  })

  test('renders roster, opens edit drawer, probes models, toggles whitelist, saves without echoing secrets', async () => {
    const harness = createAcpUiHarness({
      docs: {
        [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: {
          version: 1,
          agents: [
            {
              id: 'agy',
              name: 'Antigravity CLI',
              enabled: true,
              defaultNodeId: 'gpu-1',
              defaultCwd: '/srv/remote-repo',
              command: 'agy',
              args: ['acp'],
              env: {},
              secretEnvKeys: ['API_TOKEN'],
              approvalMode: 'auto',
              idleTimeoutSec: 600,
              maxConcurrentSessions: 4,
              selectedModels: [{ id: 'gemini-3-pro', supportedThinkingValues: ['low', 'high'] }],
              defaultModelId: 'gemini-3-pro',
            },
          ],
        },
        [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: {
          byAgent: { agy: { active: 0, idle: 2 } },
        },
      },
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
        if (actionId === 'save') {
          return { agent: { id: 'agy' }, parkedProcesses: 0 }
        }
        if (actionId === 'park') {
          return { parkedProcesses: 2, busySkipped: 0 }
        }
        return {}
      },
    })

    const mounted = mountUi(
      React.createElement(AcpAgentsScreen, {
        screenId: 'acp',
        params: { edit: 'agy' },
        inlineDrawer: true,
        setParams: () => {},
      }),
      harness,
    )

    try {
      const text = mounted.container.textContent ?? ''
      assert.ok(text.includes('Antigravity CLI'))
      assert.ok(text.includes('acp:agy'))
      assert.ok(text.includes('/srv/remote-repo'))
      assert.ok(text.includes('API_TOKEN'))
      // Ensure NO native <select> exists anywhere
      assert.equal(mounted.container.querySelectorAll('select').length, 0)

      // Click "Probe Models"
      const probeBtn = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Probe Models'),
      )
      assert.ok(probeBtn !== undefined)
      await act(async () => {
        probeBtn.click()
        await Promise.resolve()
      })

      const probeCall = harness.actionCalls.find((c) => c.actionId === 'probe')
      assert.ok(probeCall !== undefined)
      assert.equal((probeCall.input as Record<string, unknown>)['cwd'], '/srv/remote-repo')
      assert.ok((mounted.container.textContent ?? '').includes('Claude Sonnet 4'))

      // Toggle newly probed model checkbox ("Claude Sonnet 4")
      const checkboxes = [...mounted.container.querySelectorAll('button[role="checkbox"]')]
      assert.ok(checkboxes.length >= 2)
      await act(async () => {
        checkboxes[1]!.click()
      })

      // Click Save
      const saveBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === 'Save',
      )
      assert.ok(saveBtn !== undefined)
      await act(async () => {
        saveBtn.click()
        await Promise.resolve()
      })

      const saveCall = harness.actionCalls.find((c) => c.actionId === 'save')
      assert.ok(saveCall !== undefined)
      const savedModels = (saveCall.input as { selectedModels: Array<{ id: string }> }).selectedModels
      assert.deepEqual(
        savedModels.map((m) => m.id),
        ['gemini-3-pro', 'claude-sonnet-4'],
      )
      // Write-only secretEnv omitted when user did not enter a new value; defaultCwd preserved
      assert.equal((saveCall.input as Record<string, unknown>)['secretEnv'], undefined)
      assert.equal((saveCall.input as Record<string, unknown>)['defaultCwd'], '/srv/remote-repo')

      // Client-side draft validation rejects relative defaultCwd and accepts empty / absolute paths
      const badDraft = { ...createEmptyDraft(), id: 'agy', name: 'AGY', command: 'agy', defaultCwd: './rel' }
      assert.equal(buildSavePayloadFromDraft(badDraft).ok, false)
      const emptyDraft = { ...createEmptyDraft(), id: 'agy', name: 'AGY', command: 'agy', defaultCwd: '   ' }
      const emptyBuilt = buildSavePayloadFromDraft(emptyDraft)
      assert.equal(emptyBuilt.ok, true)
      if (emptyBuilt.ok) assert.equal(emptyBuilt.payload['defaultCwd'], undefined)
    } finally {
      mounted.unmount()
    }
  })

  test('renders AcpSettingsPanel metrics and navigates to ACP Agents screen', () => {
    const harness = createAcpUiHarness({
      docs: {
        [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: {
          version: 1,
          agents: [
            {
              id: 'agy',
              name: 'Antigravity',
              enabled: true,
              defaultNodeId: 'gpu-1',
              defaultCwd: '/srv/remote-repo',
              command: 'agy',
              args: ['acp'],
              env: {},
              secretEnvKeys: [],
              approvalMode: 'auto',
              idleTimeoutSec: 600,
              maxConcurrentSessions: 4,
              selectedModels: [{ id: 'gemini-3-pro' }],
            },
          ],
        },
        [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: {
          byAgent: { agy: { active: 1, idle: 3 } },
        },
      },
    })

    const mounted = mountUi(React.createElement(AcpSettingsPanel), harness)
    try {
      const text = mounted.container.textContent ?? ''
      assert.ok(text.includes('ACP Agents'))
      assert.ok(text.includes('Manage ACP Agents'))

      const openBtn = [...mounted.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('Manage ACP Agents'),
      )
      assert.ok(openBtn !== undefined)
      act(() => {
        openBtn.click()
      })
      assert.deepEqual(harness.openScreenCalls, ['screen:builtin:acp/acp'])
    } finally {
      mounted.unmount()
    }
  })

  test('AcpExecutionInspectSlot claims only ACP executions, lazy-mounts drawer, and renders full trajectory', async () => {
    assert.equal(isAcpExternalExecution('acp:agy', 'acp_123'), true)
    assert.equal(isAcpExternalExecution(undefined, 'acp_456'), true)
    assert.equal(isAcpExternalExecution('other:runner', 'other_1'), false)
    assert.equal(isAcpExternalExecution('other:runner', 'acp_999'), false)
    assert.equal(isAcpExternalExecution('acp:agy', ''), false)

    // Non-ACP execution renders nothing
    const ignoredHarness = createAcpUiHarness()
    const ignored = mountUi(
      React.createElement(AcpExecutionInspectSlot, {
        executionId: 'ext_1',
        agentType: 'other:runner',
        inlineDrawer: true,
      }),
      ignoredHarness,
    )
    try {
      assert.equal(ignored.container.querySelectorAll('button').length, 0)
    } finally {
      ignored.unmount()
    }

    // ACP execution lazy-mounts drawer on click, calls inspect, and renders all trajectory sections
    let inspectCalls = 0
    const harness = createAcpUiHarness({
      onAction: async (actionId, input) => {
        if (actionId === 'inspect') {
          inspectCalls += 1
          assert.deepEqual(input, { executionId: 'acp_exec_42' })
          return {
            executionId: 'acp_exec_42',
            agentId: 'agy',
            nodeId: 'gpu-1',
            cwd: '/srv/repo',
            model: 'gemini-3-pro',
            thinkingLevel: 'high',
            status: 'completed',
            toolCalls: [
              {
                toolCallId: 'tc_1',
                title: 'Read package.json',
                kind: 'read',
                status: 'completed',
                inputPreview: '{"path":"package.json"}',
                outputPreview: '{"name":"helmx"}',
              },
            ],
            thoughtSummary: 'Checked dependencies before patching.',
            outputPreview: 'Applied fix cleanly.',
            usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 30, totalTokens: 195 },
            lastError: 'Non-fatal diagnostic warning',
            updatedAt: 1_760_000_000_000,
          }
        }
        return {}
      },
    })

    const mounted = mountUi(
      React.createElement(AcpExecutionInspectSlot, {
        executionId: 'acp_exec_42',
        agentType: 'acp:agy',
        label: 'Fix build',
        nodeId: 'gpu-1',
        surface: 'card',
        inlineDrawer: true,
      }),
      harness,
    )

    try {
      // Before click: drawer is NOT mounted and inspect has NOT been called
      assert.equal(inspectCalls, 0)
      assert.equal(mounted.container.textContent?.includes('Checked dependencies'), false)

      const triggerBtn = mounted.container.querySelector('button')
      assert.ok(triggerBtn !== null)
      assert.ok(triggerBtn.classList.contains('acp-compact-slot-btn'))

      await act(async () => {
        triggerBtn.click()
        await Promise.resolve()
        await Promise.resolve()
      })

      assert.equal(inspectCalls, 1)
      const text = mounted.container.textContent ?? ''
      assert.ok(text.includes('Fix build'))
      assert.ok(text.includes('acp:agy'))
      assert.ok(text.includes('acp_exec_42'))
      assert.ok(text.includes('/srv/repo'))
      assert.ok(text.includes('gemini-3-pro'))
      assert.ok(text.includes('high'))
      assert.ok(text.includes('Read package.json'))
      assert.ok(text.includes('package.json'))
      assert.ok(text.includes('helmx'))
      assert.ok(text.includes('Checked dependencies before patching.'))
      assert.ok(text.includes('Applied fix cleanly.'))
      assert.ok(text.includes('Non-fatal diagnostic warning'))
      assert.ok(text.includes('in 120'))

      // Refresh button triggers a second inspect call
      const refreshBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').includes('Refresh'),
      )
      assert.ok(refreshBtn !== undefined)
      await act(async () => {
        refreshBtn.click()
        await Promise.resolve()
      })
      assert.equal(inspectCalls, 2)
    } finally {
      mounted.unmount()
    }
  })

  test('quick presets: EmptyState offers Claude Code & Codex shortcuts, drawer prefill preserves node/cwd and skips blank secret keys', async () => {
    // Pure model checks: unique ID allocation + node/cwd preservation + blank secret omission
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

    const baseDraft = { ...createEmptyDraft(), defaultNodeId: 'gpu-1', defaultCwd: '/srv/work' }
    const applied = applyPresetToDraft(baseDraft, codexPreset, ['codex'])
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

    // EmptyState UI renders Claude Code & Codex buttons; clicking Claude Code opens create drawer prefilled via preset param
    let paramsState: Record<string, string> = {}
    const harness = createAcpUiHarness({
      docs: {
        [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: { version: 1, agents: [] },
        [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: { byAgent: {} },
      },
    })

    const mounted = mountUi(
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
    )
    try {
      const claudeEmptyBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === 'Claude Code',
      )
      const codexEmptyBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === 'Codex',
      )
      assert.ok(claudeEmptyBtn !== undefined)
      assert.ok(codexEmptyBtn !== undefined)
      await act(async () => {
        claudeEmptyBtn.click()
      })
      assert.deepEqual(paramsState, { create: '1', preset: 'claude' })
    } finally {
      mounted.unmount()
    }

    // Create drawer opened with ?create=1&preset=claude shows install command, prefilled fields, and switches to Codex cleanly
    const drawerMounted = mountUi(
      React.createElement(AcpAgentsScreen, {
        screenId: 'acp',
        params: { create: '1', preset: 'claude' },
        inlineDrawer: true,
        setParams: () => {},
      }),
      harness,
    )
    try {
      const text = drawerMounted.container.textContent ?? ''
      assert.ok(text.includes('Quick Presets'))
      assert.ok(text.includes('npm i -g @agentclientprotocol/claude-agent-acp'))
      const inputs = [...drawerMounted.container.querySelectorAll<HTMLInputElement>('input')]
      assert.ok(inputs.some((i) => i.value === 'claude-agent-acp'))

      // Click Codex preset inside drawer's preset bar
      const presetBar = drawerMounted.container.querySelector('.acp-preset-bar')
      assert.ok(presetBar !== null)
      const codexPresetBtn = [...presetBar.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').trim() === 'Codex',
      )
      assert.ok(codexPresetBtn !== undefined)
      await act(async () => {
        codexPresetBtn.click()
      })
      const afterText = drawerMounted.container.textContent ?? ''
      assert.ok(afterText.includes('npm i -g @agentclientprotocol/codex-acp'))
      const afterInputs = [...drawerMounted.container.querySelectorAll<HTMLInputElement>('input')]
      assert.ok(afterInputs.some((i) => i.value === 'codex-acp'))
      assert.ok(afterInputs.some((i) => i.value === 'NO_BROWSER'))
    } finally {
      drawerMounted.unmount()
    }
  })

  test('AcpActiveTray (COMPOSER_DOCK_SLOT): renders live activeTurn, opens AcpExecutionDrawer, collapses on settle', async () => {
    const activeTurn = {
      turnId: 'acp_turn_1',
      taskId: 42,
      attempt: 1,
      agentId: 'codex',
      agentName: 'Codex CLI',
      model: 'acp/codex/o3',
      upstreamModelId: 'o3',
      nodeId: 'local',
      cwd: '/srv/repo',
      status: 'running',
      currentTool: 'edit src/app.ts',
      completedToolCount: 3,
      toolCalls: [
        {
          toolCallId: 'tc_1',
          title: 'read_file',
          status: 'completed',
          inputPreview: '{"path":"src/app.ts"}',
          outputPreview: 'export const x = 1',
        },
        {
          toolCallId: 'tc_2',
          title: 'edit src/app.ts',
          status: 'running',
          inputPreview: '{"path":"src/app.ts","diff":"+2"}',
        },
      ],
      outputPreview: 'Updating app.ts...',
      usage: { inputTokens: 1200, outputTokens: 340, totalTokens: 1540 },
      mcpStatus: 'mounted',
      assistantTimestamp: 1700000001000,
      startedAt: 1700000000000,
      updatedAt: 1700000001000,
    }

    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      conversationId: 7,
      sessionDocs: {
        [`7:${ACP_TURNS_SESSION_DOC}`]: { activeTurn, turns: [] },
      },
    })

    const mounted = mountUi(
      React.createElement(AcpActiveTray, {
        conversation: { id: 7 } as never,
        inlineDrawer: true,
      }),
      harness,
    )
    try {
      const trayBtn = mounted.container.querySelector<HTMLButtonElement>('.acp-active-tray-toggle')
      assert.ok(trayBtn !== null, 'activeTurn non-null must render live tray button')
      const text = trayBtn.textContent ?? ''
      assert.ok(text.includes('Codex CLI'))
      assert.ok(text.includes('edit src/app.ts'))
      assert.ok(text.includes('3 步'))

      // Clicking opens AcpExecutionDrawer with live tool calls & MCP status
      await act(async () => {
        trayBtn.click()
      })
      const drawerText = mounted.container.textContent ?? ''
      assert.ok(drawerText.includes('read_file'))
      assert.ok(drawerText.includes('MCP 已挂载'))
      assert.ok(drawerText.includes('total 1,540'))
      // Direct turn mode must not invoke inspect RPC
      assert.equal(harness.actionCalls.length, 0)

      // Close drawer, then settle activeTurn -> tray collapses to 0 DOM nodes
      const closeBtn = [...mounted.container.querySelectorAll('button')].find(
        (b) => b.getAttribute('aria-label')?.includes('关闭') || b.getAttribute('aria-label')?.includes('Close'),
      )
      assert.ok(closeBtn !== undefined)
      await act(async () => {
        closeBtn.click()
      })
      await act(async () => {
        harness.setSessionDoc(`7:${ACP_TURNS_SESSION_DOC}`, {
          activeTurn: null,
          turns: [{ ...activeTurn, status: 'completed', finishedAt: 1700000002000 }],
        })
      })
      assert.ok(mounted.container.querySelector('.acp-active-tray') === null)
    } finally {
      mounted.unmount()
    }
  })

  test('AcpComposerStatus (COMPOSER_STATUS_SLOT): hides on LLM models and renders honest processState + mcpStatus on ACP/tier', () => {
    assert.deepEqual(
      resolveEffectiveAcpModel('tier/coding', [{ id: 'coding', model: 'acp/codex/o3' }]),
      { agentId: 'codex', modelId: 'o3', canonicalModel: 'acp/codex/o3' },
    )
    assert.equal(resolveEffectiveAcpModel('openai/gpt-4o', []), null)

    const harnessLlm = createAcpUiHarness({
      locale: 'zh-CN',
      models: { models: [], modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true }] },
    })
    const llmMount = mountUi(
      React.createElement(AcpComposerStatus, { effectiveModel: 'openai/gpt-4o' }),
      harnessLlm,
    )
    try {
      assert.ok(llmMount.container.querySelector('.acp-composer-status') === null)
    } finally {
      llmMount.unmount()
    }

    const scenarios: Array<{
      processState: 'warm' | 'standby'
      mcpStatus: 'mounted' | 'unsupported' | 'hub_url_missing'
      expectedState: string
      expectedMcp: string
    }> = [
      { processState: 'warm', mcpStatus: 'mounted', expectedState: '热保活', expectedMcp: 'MCP 已挂载' },
      { processState: 'standby', mcpStatus: 'unsupported', expectedState: '待启动', expectedMcp: '仅原生工具' },
      { processState: 'warm', mcpStatus: 'hub_url_missing', expectedState: '热保活', expectedMcp: '远端未配置 Hub URL' },
    ]

    for (const sc of scenarios) {
      const harness = createAcpUiHarness({
        locale: 'zh-CN',
        conversationId: 9,
        models: { models: [], modelTiers: [{ id: 'coding', model: 'acp/codex/o3', available: true }] },
        sessionDocs: {
          [`9:${ACP_RUNTIME_SESSION_DOC}`]: {
            agentId: 'codex',
            agentName: 'Codex',
            nodeId: 'gpu-1',
            cwd: '/srv/repo',
            processState: sc.processState,
            mcpStatus: sc.mcpStatus,
            updatedAt: 1700000001000,
          },
        },
      })
      const mounted = mountUi(
        React.createElement(AcpComposerStatus, {
          conversation: { id: 9, model: 'tier/coding' } as never,
          effectiveModel: 'tier/coding',
        }),
        harness,
      )
      try {
        const statusEl = mounted.container.querySelector('.acp-composer-status')
        assert.ok(statusEl !== null)
        const text = statusEl.textContent ?? ''
        assert.ok(text.includes(sc.expectedState), `expected ${sc.expectedState} in "${text}"`)
        assert.ok(text.includes(sc.expectedMcp), `expected ${sc.expectedMcp} in "${text}"`)
        // Never fabricate percentage
        assert.ok(!text.includes('%'))
      } finally {
        mounted.unmount()
      }
    }
  })

  test('AcpTurnTraceSlot: shows collapsed trace trigger for archived turn and opens AcpExecutionDrawer', async () => {
    const archivedTurn = {
      turnId: 'acp_turn_99',
      taskId: 88,
      attempt: 1,
      agentId: 'claude',
      agentName: 'Claude Code',
      model: 'acp/claude/sonnet',
      upstreamModelId: 'sonnet',
      nodeId: 'local',
      cwd: '/srv/app',
      status: 'completed',
      completedToolCount: 2,
      toolCalls: [
        { toolCallId: 'c1', title: 'bash', status: 'completed', inputPreview: 'pnpm test', outputPreview: 'PASS' },
        { toolCallId: 'c2', title: 'edit', status: 'completed', inputPreview: 'a.ts', outputPreview: 'ok' },
      ],
      outputPreview: 'All tests pass.',
      usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
      mcpStatus: 'mounted',
      assistantTimestamp: 1700000099000,
      startedAt: 1700000090000,
      updatedAt: 1700000099000,
      finishedAt: 1700000099000,
    }
    assert.equal(
      matchAcpTurnForAssistant([archivedTurn as never], { responseId: 'acp_turn_99' })?.turnId,
      'acp_turn_99',
    )
    assert.equal(
      matchAcpTurnForAssistant([archivedTurn as never], { taskId: 88 })?.turnId,
      'acp_turn_99',
    )

    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      conversationId: 12,
      sessionDocs: {
        [`12:${ACP_TURNS_SESSION_DOC}`]: { activeTurn: null, turns: [archivedTurn] },
      },
    })

    // While live=true, trigger stays hidden (live tray owns in-flight state)
    const liveMount = mountUi(
      React.createElement(AcpTurnTraceSlot, {
        conversationId: 12,
        responseId: 'acp_turn_99',
        live: true,
        inlineDrawer: true,
      }),
      harness,
    )
    try {
      assert.ok(liveMount.container.querySelector('.acp-turn-trace-trigger') === null)
    } finally {
      liveMount.unmount()
    }

    const settledMount = mountUi(
      React.createElement(AcpTurnTraceSlot, {
        conversationId: 12,
        responseId: 'acp_turn_99',
        live: false,
        inlineDrawer: true,
      }),
      harness,
    )
    try {
      const btn = settledMount.container.querySelector<HTMLButtonElement>('.acp-turn-trace-trigger')
      assert.ok(btn !== null)
      assert.ok((btn.textContent ?? '').includes('ACP · 2 次工具调用'))
      await act(async () => {
        btn.click()
      })
      const text = settledMount.container.textContent ?? ''
      assert.ok(text.includes('pnpm test'))
      assert.ok(text.includes('total 1,000'))
    } finally {
      settledMount.unmount()
    }
  })

  test('AcpProviderDetailSection (MODEL_PROVIDER_DETAIL_SECTION_SLOT): renders only for acp provider and navigates to screen', async () => {
    const harness = createAcpUiHarness({
      locale: 'zh-CN',
      docs: {
        [`${ACP_PLUGIN_ID}/${ACP_AGENTS_DOC}`]: {
          version: 1,
          agents: [
            {
              id: 'claude',
              name: 'Claude Code',
              enabled: true,
              defaultNodeId: 'local',
              command: 'claude-agent-acp',
              args: [],
              env: {},
              secretEnvKeys: [],
              approvalMode: 'auto',
              idleTimeoutSec: 600,
              maxConcurrentSessions: 4,
              selectedModels: [{ id: 'sonnet' }, { id: 'opus' }],
            },
            {
              id: 'disabled-one',
              name: 'Disabled Agent',
              enabled: false,
              defaultNodeId: 'local',
              command: 'noop',
              args: [],
              env: {},
              secretEnvKeys: [],
              approvalMode: 'auto',
              idleTimeoutSec: 600,
              maxConcurrentSessions: 4,
              selectedModels: [],
            },
          ],
        },
        [`${ACP_PLUGIN_ID}/${ACP_STATUS_DOC}`]: {
          byAgent: { claude: { active: 0, idle: 1 } },
        },
      },
    })

    // Non-ACP provider renders nothing
    const otherMount = mountUi(
      React.createElement(AcpProviderDetailSection, {
        providerId: 'openai',
        isDynamic: false,
        isNew: false,
      }),
      harness,
    )
    try {
      assert.equal(otherMount.container.textContent, '')
    } finally {
      otherMount.unmount()
    }

    // ACP provider renders enabled agents summary + shortcut to builtin:acp/acp
    const acpMount = mountUi(
      React.createElement(AcpProviderDetailSection, {
        providerId: 'acp',
        pluginId: ACP_PLUGIN_ID,
        isDynamic: true,
        isNew: false,
      }),
      harness,
    )
    try {
      const text = acpMount.container.textContent ?? ''
      assert.ok(text.includes('Claude Code'))
      assert.ok(text.includes('2 个模型'))
      assert.ok(text.includes('1 热保活'))
      assert.ok(!text.includes('Disabled Agent'))

      const manageBtn = [...acpMount.container.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('管理 ACP 代理'),
      )
      assert.ok(manageBtn !== undefined)
      await act(async () => {
        manageBtn.click()
      })
      assert.deepEqual(harness.openScreenCalls, ['screen:builtin:acp/acp'])
    } finally {
      acpMount.unmount()
    }
  })
})
